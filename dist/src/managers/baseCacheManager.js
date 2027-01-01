import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { logger } from '../utils.js';
const DEFAULT_DATABASE_PATH = './.cache/cache.db';
const DEFAULT_MAX_HOT_ENTRIES = 250;
const DEFAULT_BUSY_TIMEOUT_MS = 50;
const MAX_CHANGE_EVENTS_PER_SYNC = 128;
const MAX_STORED_CHANGE_EVENTS = 500;
const WRITE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 400];
const isSqliteBusyError = (error) => {
    if (typeof error === 'object' && error !== null) {
        const errcode = error.errcode;
        if (errcode === 5 || errcode === 6)
            return true;
    }
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
};
let sharedDatabase = null;
function getSharedDatabase(dbPath, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS) {
    if (!sharedDatabase) {
        const resolvedPath = path.resolve(process.cwd(), dbPath);
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
        const database = new DatabaseSync(resolvedPath);
        try {
            const timeout = Math.max(0, Math.floor(busyTimeoutMs));
            database.exec(`
        PRAGMA busy_timeout = ${timeout};
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -512;
      `);
            sharedDatabase = database;
        }
        catch (error) {
            database.close();
            throw error;
        }
    }
    return sharedDatabase;
}
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const getErrorMessage = (error) => error instanceof Error ? error.message : String(error ?? 'Unknown error');
/**
 * High-performance, multi-tier cache manager using an in-memory Hot Cache (LRU)
 * backed by native SQLite on disk with WAL mode and automatic legacy .bin migration.
 */
export default class BaseCacheManager {
    cacheName;
    tableName;
    passwordHashKey;
    salt;
    key;
    legacyKey;
    filePath;
    cleanupIntervalMs;
    maxEntries;
    maxHotEntries;
    version;
    diskCacheEnabled;
    criticalWrites;
    busyTimeoutMs;
    cache;
    cleanupInterval;
    pendingWrites;
    retryTimer = null;
    retryAttempt = 0;
    lastLoadedAt;
    lastSavedAt;
    db = null;
    stmtGet = null;
    stmtSet = null;
    stmtDelete = null;
    stmtPurgeExpired = null;
    stmtPurgeExcess = null;
    stmtClear = null;
    stmtRecent = null;
    stmtCount = null;
    stmtDataVersion = null;
    stmtChangeBounds = null;
    stmtChangesSince = null;
    stmtPruneChanges = null;
    observedDataVersion;
    observedChangeSeq = 0;
    constructor(options) {
        this.cacheName = options.name;
        this.tableName = `${options.name.toLowerCase().replace(/[^a-z0-9_]/g, '_')}_cache`;
        this.passwordHashKey = options.passwordHashKey;
        this.salt = options.salt;
        this.filePath = options.filePath;
        this.cleanupIntervalMs = options.cleanupIntervalMs ?? 60000;
        this.maxEntries = options.maxEntries ?? 0;
        this.maxHotEntries = options.maxHotEntries ?? DEFAULT_MAX_HOT_ENTRIES;
        this.version = options.version ?? 1;
        this.diskCacheEnabled = options.diskCacheEnabled ?? true;
        this.criticalWrites = options.criticalWrites ?? false;
        this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
        this.key = this._deriveFastKey(this.passwordHashKey);
        this.legacyKey = null;
        this.cache = new Map();
        this.pendingWrites = new Map();
        this.lastLoadedAt = null;
        this.lastSavedAt = null;
        if (this.diskCacheEnabled) {
            this._initDatabase();
        }
        this.cleanupInterval = setInterval(() => {
            this._purgeExpired();
            this._enforceMaxEntries();
        }, this.cleanupIntervalMs);
        this.cleanupInterval.unref?.();
    }
    _initDatabase() {
        try {
            this.db = getSharedDatabase(DEFAULT_DATABASE_PATH, this.busyTimeoutMs);
            this.db.exec(`
        CREATE TABLE IF NOT EXISTS ${this.tableName} (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_${this.tableName}_expires ON ${this.tableName}(expires_at);
        CREATE INDEX IF NOT EXISTS idx_${this.tableName}_updated ON ${this.tableName}(updated_at);
        CREATE TABLE IF NOT EXISTS cache_legacy_migrations (
          migration_key TEXT PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS cache_changes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          table_name TEXT NOT NULL,
          key TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_cache_changes_table_seq ON cache_changes(table_name, seq);
        CREATE TRIGGER IF NOT EXISTS trg_${this.tableName}_ai AFTER INSERT ON ${this.tableName}
        BEGIN
          INSERT INTO cache_changes(table_name, key) VALUES ('${this.tableName}', NEW.key);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_${this.tableName}_au AFTER UPDATE ON ${this.tableName}
        BEGIN
          INSERT INTO cache_changes(table_name, key) VALUES ('${this.tableName}', NEW.key);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_${this.tableName}_ad AFTER DELETE ON ${this.tableName}
        BEGIN
          INSERT INTO cache_changes(table_name, key) VALUES ('${this.tableName}', OLD.key);
        END;
      `);
            this.stmtGet = this.db.prepare(`SELECT value, created_at, updated_at, expires_at FROM ${this.tableName} WHERE key = ?`);
            this.stmtSet = this.db.prepare(`INSERT INTO ${this.tableName} (key, value, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           updated_at = excluded.updated_at, expires_at = excluded.expires_at
         RETURNING created_at`);
            this.stmtDelete = this.db.prepare(`DELETE FROM ${this.tableName} WHERE key = ?`);
            this.stmtPurgeExpired = this.db.prepare(`DELETE FROM ${this.tableName} WHERE expires_at IS NOT NULL AND expires_at <= ?`);
            this.stmtClear = this.db.prepare(`DELETE FROM ${this.tableName}`);
            this.stmtRecent = this.db.prepare(`SELECT key, value, created_at, updated_at, expires_at FROM ${this.tableName} WHERE expires_at IS NULL OR expires_at > ? ORDER BY updated_at DESC LIMIT ?`);
            this.stmtCount = this.db.prepare(`SELECT COUNT(*) as count FROM ${this.tableName}`);
            this.stmtDataVersion = this.db.prepare('PRAGMA data_version');
            this.stmtChangeBounds = this.db.prepare('SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM cache_changes');
            this.stmtChangesSince = this.db.prepare(`SELECT seq, key FROM cache_changes WHERE table_name = ? AND seq > ? ORDER BY seq ASC LIMIT ${MAX_CHANGE_EVENTS_PER_SYNC + 1}`);
            this.stmtPruneChanges = this.db.prepare(`DELETE FROM cache_changes WHERE seq < (SELECT COALESCE(MAX(seq), 0) - ${MAX_STORED_CHANGE_EVENTS} FROM cache_changes)`);
            const bounds = this.stmtChangeBounds.get();
            this.observedChangeSeq =
                typeof bounds?.max_seq === 'number' ? bounds.max_seq : 0;
            const ver = this.stmtDataVersion.get();
            this.observedDataVersion = ver?.data_version;
        }
        catch (error) {
            logger('error', this.cacheName, `Failed to initialize SQLite database: ${getErrorMessage(error)}`);
            this.db = null;
        }
    }
    async load() {
        if (!this.diskCacheEnabled)
            return;
        if (fs.existsSync(this.filePath)) {
            await this._migrateLegacyFile();
        }
        this._syncHotCache();
        this._preloadHotEntries();
        this.lastLoadedAt = Date.now();
        logger('debug', this.cacheName, `Initialized cache with ${this.cache.size} hot entries in RAM.`);
    }
    async _migrateLegacyFile() {
        try {
            const data = await fsPromises.readFile(this.filePath);
            if (data.length < 32)
                return;
            let payload;
            try {
                payload = this._decodePayload(data, this.key);
            }
            catch {
                const legacyKey = this._getLegacyKey();
                payload = this._decodePayload(data, legacyKey);
            }
            const db = this.db;
            if (!db)
                return;
            db.exec('BEGIN IMMEDIATE');
            try {
                const digest = crypto.createHash('sha256').update(data).digest('hex');
                const marker = db
                    .prepare('INSERT OR IGNORE INTO cache_legacy_migrations (migration_key) VALUES (?)')
                    .run(`${this.tableName}:${digest}`);
                if (Number(marker.changes) > 0) {
                    const insert = db.prepare('INSERT OR IGNORE INTO ' +
                        this.tableName +
                        ' (key, value, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?)');
                    const now = Date.now();
                    let migrated = 0;
                    for (const [key, entry] of Object.entries(payload.entries)) {
                        if (entry.expiresAt !== null && entry.expiresAt <= now)
                            continue;
                        const result = insert.run(key, JSON.stringify(entry.value), entry.createdAt, entry.updatedAt, entry.expiresAt);
                        migrated += Number(result.changes);
                    }
                    logger('info', this.cacheName, `Migrated ${migrated} legacy cache entries.`);
                }
                db.exec('COMMIT');
            }
            catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
            try {
                await fsPromises.unlink(this.filePath);
            }
            catch { }
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return;
            logger('error', this.cacheName, `Failed to migrate legacy cache ${this.filePath}: ${getErrorMessage(error)}`);
        }
    }
    _preloadHotEntries() {
        if (!this.stmtRecent || this.maxHotEntries <= 0)
            return;
        const now = Date.now();
        const rows = this.stmtRecent.all(now, this.maxHotEntries);
        for (let i = rows.length - 1; i >= 0; i--) {
            const row = rows[i];
            if (!row)
                continue;
            try {
                const parsed = JSON.parse(row.value);
                this.cache.set(row.key, {
                    value: parsed,
                    createdAt: row.created_at,
                    updatedAt: row.updated_at,
                    expiresAt: row.expires_at
                });
            }
            catch { }
        }
    }
    save() {
        this.lastSavedAt = Date.now();
    }
    async forceSave() {
        this._flushPendingWrites();
        this._purgeExpired();
        this._enforceMaxEntries();
        this.lastSavedAt = Date.now();
    }
    clear() {
        this.cache.clear();
        this.pendingWrites.clear();
        if (this.stmtClear) {
            try {
                this.stmtClear.run();
            }
            catch (error) {
                logger('error', this.cacheName, `Clear failed: ${getErrorMessage(error)}`);
            }
        }
        this.save();
    }
    destroy() {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
            this.cleanupInterval = null;
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this._flushPendingWrites();
        this.cache.clear();
    }
    _syncHotCache() {
        if (!this.stmtDataVersion)
            return;
        try {
            const row = this.stmtDataVersion.get();
            if (!row || row.data_version === this.observedDataVersion)
                return;
            this.observedDataVersion = row.data_version;
            if (!this.stmtChangeBounds || !this.stmtChangesSince) {
                this.cache.clear();
                return;
            }
            const bounds = this.stmtChangeBounds.get();
            const maxSeq = typeof bounds?.max_seq === 'number' ? bounds.max_seq : 0;
            const minSeq = typeof bounds?.min_seq === 'number' ? bounds.min_seq : null;
            if (maxSeq <= this.observedChangeSeq)
                return;
            if (minSeq !== null && minSeq > this.observedChangeSeq + 1) {
                this.cache.clear();
                this.observedChangeSeq = maxSeq;
                return;
            }
            const changes = this.stmtChangesSince.all(this.tableName, this.observedChangeSeq);
            if (changes.length > MAX_CHANGE_EVENTS_PER_SYNC) {
                this.cache.clear();
                this.observedChangeSeq = maxSeq;
                return;
            }
            for (const change of changes) {
                if (change.key === null) {
                    this.cache.clear();
                    break;
                }
                this.cache.delete(change.key);
            }
            this.observedChangeSeq = maxSeq;
        }
        catch (error) {
            if (isSqliteBusyError(error))
                return;
            this.cache.clear();
        }
    }
    _getValidEntry(key, shared = false) {
        if (!shared && this.cache.size)
            this._syncHotCache();
        const hot = shared ? undefined : this.cache.get(key);
        if (hot) {
            this.cache.delete(key);
            if (hot.expiresAt === null || Date.now() < hot.expiresAt) {
                this.cache.set(key, hot);
                return hot;
            }
        }
        if (!this.stmtGet)
            return null;
        try {
            const row = this._readDiskRow(key);
            if (!row)
                return null;
            const now = Date.now();
            if (row.expires_at !== null && now >= row.expires_at)
                return null;
            const parsed = JSON.parse(row.value);
            const entry = {
                value: parsed,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                expiresAt: row.expires_at
            };
            if (!shared)
                this._insertHotCache(key, entry);
            return entry;
        }
        catch {
            return null;
        }
    }
    get _canUpdateSharedEntries() {
        return !!(this.db && this.stmtGet && this.stmtSet);
    }
    /**
     * Updates a disk-backed entry in one transaction, bypassing worker-local RAM.
     * The callback must be synchronous and may mutate the supplied value.
     */
    _updateSharedEntry(key, initial, update, expiration) {
        const db = this.db;
        if (!db || !this._canUpdateSharedEntries)
            throw new Error('Shared cache storage is unavailable');
        let inTransaction = false;
        try {
            db.exec('BEGIN IMMEDIATE');
            inTransaction = true;
            const now = Date.now();
            const row = this._readDiskRow(key);
            const current = row && (row.expires_at === null || row.expires_at > now)
                ? row
                : undefined;
            const value = current ? JSON.parse(current.value) : initial;
            const previous = current?.value ?? JSON.stringify(initial);
            const result = update(value);
            const serialized = JSON.stringify(value);
            if (serialized !== previous) {
                this._writeDiskRow(key, serialized, current?.created_at ?? now, now, expiration(value));
            }
            db.exec('COMMIT');
            inTransaction = false;
            this.cache.delete(key);
            return result;
        }
        catch (error) {
            if (inTransaction) {
                try {
                    db.exec('ROLLBACK');
                }
                catch { }
            }
            throw error;
        }
    }
    _readDiskRow(key) {
        return this.stmtGet?.get(key);
    }
    _advanceOwnChangeCursor() {
        if (!this.stmtDataVersion || !this.stmtChangeBounds)
            return;
        try {
            const ver = this.stmtDataVersion.get();
            if (!ver || ver.data_version !== this.observedDataVersion)
                return;
            const bounds = this.stmtChangeBounds.get();
            if (typeof bounds?.max_seq === 'number') {
                this.observedChangeSeq = bounds.max_seq;
            }
        }
        catch { }
    }
    _writeDiskRow(key, serialized, createdAt, updatedAt, expiresAt) {
        const row = this.stmtSet?.get(key, serialized, createdAt, updatedAt, expiresAt);
        this._advanceOwnChangeCursor();
        return typeof row?.created_at === 'number' ? row.created_at : undefined;
    }
    _setEntry(key, value, ttlMs) {
        const now = Date.now();
        const expiresAt = typeof ttlMs === 'number' && ttlMs > 0 ? now + ttlMs : null;
        const hot = this.cache.get(key);
        const entry = {
            value: value,
            createdAt: hot?.createdAt ?? now,
            updatedAt: now,
            expiresAt
        };
        this._insertHotCache(key, entry);
        if (this.stmtSet) {
            const serialized = JSON.stringify(value);
            try {
                entry.createdAt =
                    this._writeDiskRow(key, serialized, entry.createdAt, entry.updatedAt, entry.expiresAt) ?? entry.createdAt;
                this.pendingWrites.delete(key);
            }
            catch (error) {
                if (isSqliteBusyError(error)) {
                    if (this.criticalWrites) {
                        this._enqueuePendingWrite(key, {
                            op: 'set',
                            serialized,
                            createdAt: entry.createdAt,
                            updatedAt: entry.updatedAt,
                            expiresAt: entry.expiresAt,
                            entry: entry
                        });
                    }
                    else {
                        logger('debug', this.cacheName, `SQLite busy on set for "${key}", kept in RAM only`);
                    }
                }
                else {
                    logger('error', this.cacheName, `SQLite set failed: ${getErrorMessage(error)}`);
                }
            }
        }
        this.save();
    }
    _deleteEntry(key) {
        const inHot = this.cache.delete(key);
        let inDb = false;
        if (this.stmtDelete) {
            try {
                const info = this.stmtDelete.run(key);
                this._advanceOwnChangeCursor();
                inDb = Number(info.changes) > 0;
                this.pendingWrites.delete(key);
            }
            catch (error) {
                if (isSqliteBusyError(error)) {
                    if (this.criticalWrites) {
                        this._enqueuePendingWrite(key, { op: 'delete' });
                    }
                    else {
                        logger('debug', this.cacheName, `SQLite busy on delete for "${key}"`);
                    }
                }
                else {
                    logger('error', this.cacheName, `SQLite delete failed: ${getErrorMessage(error)}`);
                }
            }
        }
        if (inHot || inDb)
            this.save();
        return inHot || inDb;
    }
    _enqueuePendingWrite(key, write) {
        this.pendingWrites.set(key, write);
        this._scheduleWriteRetry();
    }
    _scheduleWriteRetry() {
        if (this.retryTimer || this.pendingWrites.size === 0)
            return;
        const delay = WRITE_RETRY_DELAYS_MS[Math.min(this.retryAttempt, WRITE_RETRY_DELAYS_MS.length - 1)] ?? 400;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this._flushPendingWrites();
        }, delay);
        this.retryTimer.unref?.();
    }
    _flushPendingWrites() {
        if (this.pendingWrites.size === 0) {
            this.retryAttempt = 0;
            return;
        }
        for (const [key, write] of this.pendingWrites.entries()) {
            try {
                if (write.op === 'set' && this.stmtSet) {
                    const createdAt = this._writeDiskRow(key, write.serialized, write.createdAt, write.updatedAt, write.expiresAt);
                    if (createdAt !== undefined)
                        write.entry.createdAt = createdAt;
                }
                else if (write.op === 'delete' && this.stmtDelete) {
                    this.stmtDelete.run(key);
                    this._advanceOwnChangeCursor();
                }
                this.pendingWrites.delete(key);
            }
            catch (error) {
                if (isSqliteBusyError(error)) {
                    this.retryAttempt++;
                    if (this.retryAttempt < WRITE_RETRY_DELAYS_MS.length) {
                        this._scheduleWriteRetry();
                    }
                    else {
                        logger('warn', this.cacheName, `Dropping ${this.pendingWrites.size} pending SQLite write(s) after max retries`);
                        this.pendingWrites.clear();
                        this.retryAttempt = 0;
                    }
                    return;
                }
                logger('error', this.cacheName, `Pending SQLite write failed for "${key}": ${getErrorMessage(error)}`);
                this.pendingWrites.delete(key);
            }
        }
        if (this.pendingWrites.size === 0) {
            this.retryAttempt = 0;
        }
    }
    _insertHotCache(key, entry) {
        if (this.maxHotEntries <= 0)
            return;
        if (this.cache.size >= this.maxHotEntries && !this.cache.has(key)) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined)
                this.cache.delete(oldestKey);
        }
        this.cache.set(key, entry);
    }
    _purgeExpired() {
        const now = Date.now();
        let expiredCount = 0;
        for (const [key, entry] of this.cache.entries()) {
            if (entry.expiresAt && now > entry.expiresAt) {
                this.cache.delete(key);
                expiredCount++;
            }
        }
        if (this.stmtPurgeExpired) {
            try {
                const info = this.stmtPurgeExpired.run(now);
                expiredCount += Number(info.changes);
            }
            catch (error) {
                if (isSqliteBusyError(error)) {
                    logger('debug', this.cacheName, 'SQLite busy during purgeExpired, skipping');
                }
                else {
                    logger('error', this.cacheName, `Purge expired failed: ${getErrorMessage(error)}`);
                }
            }
        }
        if (this.stmtPruneChanges) {
            try {
                this.stmtPruneChanges.run();
            }
            catch (error) {
                if (!isSqliteBusyError(error)) {
                    logger('debug', this.cacheName, `Prune cache_changes failed: ${getErrorMessage(error)}`);
                }
            }
        }
        return expiredCount;
    }
    _enforceMaxEntries() {
        if (this.maxEntries <= 0 || !this.db)
            return 0;
        try {
            if (!this.stmtPurgeExcess) {
                this.stmtPurgeExcess = this.db.prepare(`
          DELETE FROM ${this.tableName} WHERE key NOT IN (
            SELECT key FROM ${this.tableName} ORDER BY updated_at DESC LIMIT ?
          )
        `);
            }
            const info = this.stmtPurgeExcess.run(this.maxEntries);
            return Number(info.changes);
        }
        catch {
            return 0;
        }
    }
    _deriveFastKey(password) {
        return crypto
            .createHash('sha256')
            .update(`${this.salt}:${password}`)
            .digest();
    }
    _getLegacyKey() {
        if (!this.legacyKey) {
            this.legacyKey = crypto.scryptSync(this.passwordHashKey, this.salt, 32);
        }
        return this.legacyKey;
    }
    _decodePayload(data, key) {
        const iv = data.subarray(0, 16);
        const tag = data.subarray(16, 32);
        const encrypted = data.subarray(32);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([
            decipher.update(encrypted),
            decipher.final()
        ]).toString('utf8');
        const parsed = JSON.parse(decrypted);
        return this._normalizePayload(parsed);
    }
    _normalizePayload(raw) {
        const now = Date.now();
        if (isRecord(raw) && !('version' in raw) && !('entries' in raw)) {
            return {
                version: this.version,
                savedAt: now,
                entries: this._normalizeEntries(raw, now)
            };
        }
        if (isRecord(raw)) {
            const payloadCandidate = raw;
            const entriesValue = payloadCandidate.entries;
            if (isRecord(entriesValue)) {
                return {
                    version: payloadCandidate.version ?? this.version,
                    savedAt: typeof payloadCandidate.savedAt === 'number'
                        ? payloadCandidate.savedAt
                        : now,
                    entries: this._normalizeEntries(entriesValue, now)
                };
            }
        }
        return {
            version: this.version,
            savedAt: now,
            entries: {}
        };
    }
    _normalizeEntries(rawEntries, fallbackTime) {
        const entries = {};
        for (const [key, value] of Object.entries(rawEntries)) {
            entries[key] = this._normalizeEntry(value, fallbackTime);
        }
        return entries;
    }
    _normalizeEntry(rawValue, fallbackTime) {
        if (isRecord(rawValue)) {
            const entryCandidate = rawValue;
            const value = Object.hasOwn(entryCandidate, 'value')
                ? entryCandidate.value
                : rawValue;
            const createdAt = typeof entryCandidate.createdAt === 'number'
                ? entryCandidate.createdAt
                : fallbackTime;
            const updatedAt = typeof entryCandidate.updatedAt === 'number'
                ? entryCandidate.updatedAt
                : createdAt;
            const expiresAt = typeof entryCandidate.expiresAt === 'number' &&
                entryCandidate.expiresAt > 0
                ? entryCandidate.expiresAt
                : null;
            return {
                value: value,
                createdAt,
                updatedAt,
                expiresAt
            };
        }
        return {
            value: rawValue,
            createdAt: fallbackTime,
            updatedAt: fallbackTime,
            expiresAt: null
        };
    }
}
