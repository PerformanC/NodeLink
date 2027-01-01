import crypto from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { logger } from '../utils.ts'

export type BaseCacheEntry<T> = {
  value: T
  createdAt: number
  updatedAt: number
  expiresAt: number | null
}

type StoredCacheRow = {
  value: string
  created_at: number
  updated_at: number
  expires_at: number | null
}

export type BaseCachePayload<T> = {
  version: number
  savedAt: number
  entries: Record<string, BaseCacheEntry<T>>
}

export interface BaseCacheOptions {
  name: string
  passwordHashKey: string
  salt: string
  filePath: string
  saveDelayMs?: number
  cleanupIntervalMs?: number
  maxEntries?: number
  version?: number
  diskCacheEnabled?: boolean
  maxHotEntries?: number
  /** Retry writes asynchronously when SQLite reports SQLITE_BUSY/LOCKED. */
  criticalWrites?: boolean
  /** SQLite busy timeout in milliseconds (kept low to avoid stalling the event loop). */
  busyTimeoutMs?: number
}

type PendingWrite =
  | {
      op: 'set'
      serialized: string
      createdAt: number
      updatedAt: number
      expiresAt: number | null
      entry: BaseCacheEntry<unknown>
    }
  | {
      op: 'delete'
    }

const DEFAULT_DATABASE_PATH = './.cache/cache.db'
const DEFAULT_MAX_HOT_ENTRIES = 250
const DEFAULT_BUSY_TIMEOUT_MS = 50
const MAX_CHANGE_EVENTS_PER_SYNC = 128
const MAX_STORED_CHANGE_EVENTS = 500
const WRITE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 400]

const isSqliteBusyError = (error: unknown): boolean => {
  if (typeof error === 'object' && error !== null) {
    const errcode = (error as { errcode?: unknown }).errcode
    if (errcode === 5 || errcode === 6) return true
  }
  const message =
    error instanceof Error ? error.message : String(error ?? '')
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(
    message
  )
}

let sharedDatabase: DatabaseSync | null = null

function getSharedDatabase(
  dbPath: string,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS
): DatabaseSync {
  if (!sharedDatabase) {
    const resolvedPath = path.resolve(process.cwd(), dbPath)
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
    const database = new DatabaseSync(resolvedPath)
    try {
      const timeout = Math.max(0, Math.floor(busyTimeoutMs))
      database.exec(`
        PRAGMA busy_timeout = ${timeout};
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -512;
      `)
      sharedDatabase = database
    } catch (error) {
      database.close()
      throw error
    }
  }
  return sharedDatabase
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? 'Unknown error')

/**
 * High-performance, multi-tier cache manager using an in-memory Hot Cache (LRU)
 * backed by native SQLite on disk with WAL mode and automatic legacy .bin migration.
 */
export default abstract class BaseCacheManager<T = unknown> {
  protected readonly cacheName: string
  protected readonly tableName: string
  private readonly passwordHashKey: string
  private readonly salt: string
  private key: Buffer
  private legacyKey: Buffer | null
  protected readonly filePath: string
  protected readonly cleanupIntervalMs: number
  protected readonly maxEntries: number
  protected readonly maxHotEntries: number
  protected readonly version: number
  protected readonly diskCacheEnabled: boolean
  private readonly criticalWrites: boolean
  private readonly busyTimeoutMs: number

  protected cache: Map<string, BaseCacheEntry<T>>
  private cleanupInterval: NodeJS.Timeout | null
  private pendingWrites: Map<string, PendingWrite>
  private retryTimer: NodeJS.Timeout | null = null
  private retryAttempt = 0

  protected lastLoadedAt: number | null
  protected lastSavedAt: number | null

  private db: DatabaseSync | null = null
  private stmtGet: StatementSync | null = null
  private stmtSet: StatementSync | null = null
  private stmtDelete: StatementSync | null = null
  private stmtPurgeExpired: StatementSync | null = null
  private stmtPurgeExcess: StatementSync | null = null
  private stmtClear: StatementSync | null = null
  private stmtRecent: StatementSync | null = null
  private stmtCount: StatementSync | null = null
  private stmtDataVersion: StatementSync | null = null
  private stmtChangeBounds: StatementSync | null = null
  private stmtChangesSince: StatementSync | null = null
  private stmtPruneChanges: StatementSync | null = null
  private observedDataVersion: number | undefined
  private observedChangeSeq = 0

  constructor(options: BaseCacheOptions) {
    this.cacheName = options.name
    this.tableName = `${options.name.toLowerCase().replace(/[^a-z0-9_]/g, '_')}_cache`
    this.passwordHashKey = options.passwordHashKey
    this.salt = options.salt
    this.filePath = options.filePath
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? 60000
    this.maxEntries = options.maxEntries ?? 0
    this.maxHotEntries = options.maxHotEntries ?? DEFAULT_MAX_HOT_ENTRIES
    this.version = options.version ?? 1
    this.diskCacheEnabled = options.diskCacheEnabled ?? true
    this.criticalWrites = options.criticalWrites ?? false
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS

    this.key = this._deriveFastKey(this.passwordHashKey)
    this.legacyKey = null
    this.cache = new Map()
    this.pendingWrites = new Map()

    this.lastLoadedAt = null
    this.lastSavedAt = null

    if (this.diskCacheEnabled) {
      this._initDatabase()
    }

    this.cleanupInterval = setInterval(() => {
      this._purgeExpired()
      this._enforceMaxEntries()
    }, this.cleanupIntervalMs)
    this.cleanupInterval.unref?.()
  }

  private _initDatabase(): void {
    try {
      this.db = getSharedDatabase(DEFAULT_DATABASE_PATH, this.busyTimeoutMs)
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
      `)

      this.stmtGet = this.db.prepare(
        `SELECT value, created_at, updated_at, expires_at FROM ${this.tableName} WHERE key = ?`
      )
      this.stmtSet = this.db.prepare(
        `INSERT INTO ${this.tableName} (key, value, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           updated_at = excluded.updated_at, expires_at = excluded.expires_at
         RETURNING created_at`
      )
      this.stmtDelete = this.db.prepare(
        `DELETE FROM ${this.tableName} WHERE key = ?`
      )
      this.stmtPurgeExpired = this.db.prepare(
        `DELETE FROM ${this.tableName} WHERE expires_at IS NOT NULL AND expires_at <= ?`
      )
      this.stmtClear = this.db.prepare(`DELETE FROM ${this.tableName}`)
      this.stmtRecent = this.db.prepare(
        `SELECT key, value, created_at, updated_at, expires_at FROM ${this.tableName} WHERE expires_at IS NULL OR expires_at > ? ORDER BY updated_at DESC LIMIT ?`
      )
      this.stmtCount = this.db.prepare(
        `SELECT COUNT(*) as count FROM ${this.tableName}`
      )
      this.stmtDataVersion = this.db.prepare('PRAGMA data_version')
      this.stmtChangeBounds = this.db.prepare(
        'SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM cache_changes'
      )
      this.stmtChangesSince = this.db.prepare(
        `SELECT seq, key FROM cache_changes WHERE table_name = ? AND seq > ? ORDER BY seq ASC LIMIT ${MAX_CHANGE_EVENTS_PER_SYNC + 1}`
      )
      this.stmtPruneChanges = this.db.prepare(
        `DELETE FROM cache_changes WHERE seq < (SELECT COALESCE(MAX(seq), 0) - ${MAX_STORED_CHANGE_EVENTS} FROM cache_changes)`
      )

      const bounds = this.stmtChangeBounds.get() as
        | { min_seq: number | null; max_seq: number | null }
        | undefined
      this.observedChangeSeq =
        typeof bounds?.max_seq === 'number' ? bounds.max_seq : 0

      const ver = this.stmtDataVersion.get() as
        | { data_version: number }
        | undefined
      this.observedDataVersion = ver?.data_version
    } catch (error) {
      logger(
        'error',
        this.cacheName,
        `Failed to initialize SQLite database: ${getErrorMessage(error)}`
      )
      this.db = null
    }
  }

  async load(): Promise<void> {
    if (!this.diskCacheEnabled) return

    if (fs.existsSync(this.filePath)) {
      await this._migrateLegacyFile()
    }

    this._syncHotCache()
    this._preloadHotEntries()
    this.lastLoadedAt = Date.now()
    logger(
      'debug',
      this.cacheName,
      `Initialized cache with ${this.cache.size} hot entries in RAM.`
    )
  }

  private async _migrateLegacyFile(): Promise<void> {
    try {
      const data = await fsPromises.readFile(this.filePath)
      if (data.length < 32) return

      let payload: BaseCachePayload<T>
      try {
        payload = this._decodePayload(data, this.key)
      } catch {
        const legacyKey = this._getLegacyKey()
        payload = this._decodePayload(data, legacyKey)
      }

      const db = this.db
      if (!db) return
      db.exec('BEGIN IMMEDIATE')
      try {
        const digest = crypto.createHash('sha256').update(data).digest('hex')
        const marker = db
          .prepare(
            'INSERT OR IGNORE INTO cache_legacy_migrations (migration_key) VALUES (?)'
          )
          .run(`${this.tableName}:${digest}`)
        if (Number(marker.changes) > 0) {
          const insert = db.prepare(
            'INSERT OR IGNORE INTO ' +
              this.tableName +
              ' (key, value, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?)'
          )
          const now = Date.now()
          let migrated = 0
          for (const [key, entry] of Object.entries(payload.entries)) {
            if (entry.expiresAt !== null && entry.expiresAt <= now) continue
            const result = insert.run(
              key,
              JSON.stringify(entry.value),
              entry.createdAt,
              entry.updatedAt,
              entry.expiresAt
            )
            migrated += Number(result.changes)
          }
          logger(
            'info',
            this.cacheName,
            `Migrated ${migrated} legacy cache entries.`
          )
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }

      try {
        await fsPromises.unlink(this.filePath)
      } catch {}
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
      logger(
        'error',
        this.cacheName,
        `Failed to migrate legacy cache ${this.filePath}: ${getErrorMessage(error)}`
      )
    }
  }

  private _preloadHotEntries(): void {
    if (!this.stmtRecent || this.maxHotEntries <= 0) return
    const now = Date.now()
    const rows = this.stmtRecent.all(now, this.maxHotEntries) as Array<{
      key: string
      value: string
      created_at: number
      updated_at: number
      expires_at: number | null
    }>

    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (!row) continue
      try {
        const parsed = JSON.parse(row.value) as T
        this.cache.set(row.key, {
          value: parsed,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          expiresAt: row.expires_at
        })
      } catch {}
    }
  }

  save(): void {
    this.lastSavedAt = Date.now()
  }

  async forceSave(): Promise<void> {
    this._flushPendingWrites()
    this._purgeExpired()
    this._enforceMaxEntries()
    this.lastSavedAt = Date.now()
  }

  clear(): void {
    this.cache.clear()
    this.pendingWrites.clear()
    if (this.stmtClear) {
      try {
        this.stmtClear.run()
      } catch (error) {
        logger(
          'error',
          this.cacheName,
          `Clear failed: ${getErrorMessage(error)}`
        )
      }
    }
    this.save()
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this._flushPendingWrites()
    this.cache.clear()
  }

  private _syncHotCache(): void {
    if (!this.stmtDataVersion) return
    try {
      const row = this.stmtDataVersion.get() as
        | { data_version: number }
        | undefined
      if (!row || row.data_version === this.observedDataVersion) return
      this.observedDataVersion = row.data_version

      if (!this.stmtChangeBounds || !this.stmtChangesSince) {
        this.cache.clear()
        return
      }

      const bounds = this.stmtChangeBounds.get() as
        | { min_seq: number | null; max_seq: number | null }
        | undefined
      const maxSeq = typeof bounds?.max_seq === 'number' ? bounds.max_seq : 0
      const minSeq = typeof bounds?.min_seq === 'number' ? bounds.min_seq : null

      if (maxSeq <= this.observedChangeSeq) return

      if (minSeq !== null && minSeq > this.observedChangeSeq + 1) {
        this.cache.clear()
        this.observedChangeSeq = maxSeq
        return
      }

      const changes = this.stmtChangesSince.all(
        this.tableName,
        this.observedChangeSeq
      ) as Array<{ seq: number; key: string | null }>

      if (changes.length > MAX_CHANGE_EVENTS_PER_SYNC) {
        this.cache.clear()
        this.observedChangeSeq = maxSeq
        return
      }

      for (const change of changes) {
        if (change.key === null) {
          this.cache.clear()
          break
        }
        this.cache.delete(change.key)
      }
      this.observedChangeSeq = maxSeq
    } catch (error) {
      if (isSqliteBusyError(error)) return
      this.cache.clear()
    }
  }

  protected _getValidEntry(
    key: string,
    shared = false
  ): BaseCacheEntry<T> | null {
    if (!shared && this.cache.size) this._syncHotCache()
    const hot = shared ? undefined : this.cache.get(key)
    if (hot) {
      this.cache.delete(key)
      if (hot.expiresAt === null || Date.now() < hot.expiresAt) {
        this.cache.set(key, hot)
        return hot
      }
    }

    if (!this.stmtGet) return null

    try {
      const row = this._readDiskRow(key)
      if (!row) return null

      const now = Date.now()
      if (row.expires_at !== null && now >= row.expires_at) return null

      const parsed = JSON.parse(row.value) as T
      const entry: BaseCacheEntry<T> = {
        value: parsed,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        expiresAt: row.expires_at
      }

      if (!shared) this._insertHotCache(key, entry)
      return entry
    } catch {
      return null
    }
  }

  protected get _canUpdateSharedEntries(): boolean {
    return !!(this.db && this.stmtGet && this.stmtSet)
  }

  /**
   * Updates a disk-backed entry in one transaction, bypassing worker-local RAM.
   * The callback must be synchronous and may mutate the supplied value.
   */
  protected _updateSharedEntry<Value, Result>(
    key: string,
    initial: Value,
    update: (value: Value) => Result,
    expiration: (value: Value) => number | null
  ): Result {
    const db = this.db
    if (!db || !this._canUpdateSharedEntries)
      throw new Error('Shared cache storage is unavailable')

    let inTransaction = false
    try {
      db.exec('BEGIN IMMEDIATE')
      inTransaction = true
      const now = Date.now()
      const row = this._readDiskRow(key)
      const current =
        row && (row.expires_at === null || row.expires_at > now)
          ? row
          : undefined
      const value = current ? (JSON.parse(current.value) as Value) : initial
      const previous = current?.value ?? JSON.stringify(initial)
      const result = update(value)
      const serialized = JSON.stringify(value)
      if (serialized !== previous) {
        this._writeDiskRow(
          key,
          serialized,
          current?.created_at ?? now,
          now,
          expiration(value)
        )
      }
      db.exec('COMMIT')
      inTransaction = false
      this.cache.delete(key)
      return result
    } catch (error) {
      if (inTransaction) {
        try {
          db.exec('ROLLBACK')
        } catch {}
      }
      throw error
    }
  }

  private _readDiskRow(key: string): StoredCacheRow | undefined {
    return this.stmtGet?.get(key) as StoredCacheRow | undefined
  }

  private _advanceOwnChangeCursor(): void {
    if (!this.stmtDataVersion || !this.stmtChangeBounds) return
    try {
      const ver = this.stmtDataVersion.get() as
        | { data_version: number }
        | undefined
      if (!ver || ver.data_version !== this.observedDataVersion) return
      const bounds = this.stmtChangeBounds.get() as
        | { min_seq: number | null; max_seq: number | null }
        | undefined
      if (typeof bounds?.max_seq === 'number') {
        this.observedChangeSeq = bounds.max_seq
      }
    } catch {}
  }

  private _writeDiskRow(
    key: string,
    serialized: string,
    createdAt: number,
    updatedAt: number,
    expiresAt: number | null
  ): number | undefined {
    const row = this.stmtSet?.get(
      key,
      serialized,
      createdAt,
      updatedAt,
      expiresAt
    )
    this._advanceOwnChangeCursor()
    return typeof row?.created_at === 'number' ? row.created_at : undefined
  }

  protected _setEntry(key: string, value: unknown, ttlMs?: number): void {
    const now = Date.now()
    const expiresAt =
      typeof ttlMs === 'number' && ttlMs > 0 ? now + ttlMs : null
    const hot = this.cache.get(key)

    const entry: BaseCacheEntry<T> = {
      value: value as T,
      createdAt: hot?.createdAt ?? now,
      updatedAt: now,
      expiresAt
    }

    this._insertHotCache(key, entry)

    if (this.stmtSet) {
      const serialized = JSON.stringify(value)
      try {
        entry.createdAt =
          this._writeDiskRow(
            key,
            serialized,
            entry.createdAt,
            entry.updatedAt,
            entry.expiresAt
          ) ?? entry.createdAt
        this.pendingWrites.delete(key)
      } catch (error) {
        if (isSqliteBusyError(error)) {
          if (this.criticalWrites) {
            this._enqueuePendingWrite(key, {
              op: 'set',
              serialized,
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
              expiresAt: entry.expiresAt,
              entry: entry as BaseCacheEntry<unknown>
            })
          } else {
            logger(
              'debug',
              this.cacheName,
              `SQLite busy on set for "${key}", kept in RAM only`
            )
          }
        } else {
          logger(
            'error',
            this.cacheName,
            `SQLite set failed: ${getErrorMessage(error)}`
          )
        }
      }
    }
    this.save()
  }

  protected _deleteEntry(key: string): boolean {
    const inHot = this.cache.delete(key)
    let inDb = false

    if (this.stmtDelete) {
      try {
        const info = this.stmtDelete.run(key)
        this._advanceOwnChangeCursor()
        inDb = Number(info.changes) > 0
        this.pendingWrites.delete(key)
      } catch (error) {
        if (isSqliteBusyError(error)) {
          if (this.criticalWrites) {
            this._enqueuePendingWrite(key, { op: 'delete' })
          } else {
            logger(
              'debug',
              this.cacheName,
              `SQLite busy on delete for "${key}"`
            )
          }
        } else {
          logger(
            'error',
            this.cacheName,
            `SQLite delete failed: ${getErrorMessage(error)}`
          )
        }
      }
    }

    if (inHot || inDb) this.save()
    return inHot || inDb
  }

  private _enqueuePendingWrite(key: string, write: PendingWrite): void {
    this.pendingWrites.set(key, write)
    this._scheduleWriteRetry()
  }

  private _scheduleWriteRetry(): void {
    if (this.retryTimer || this.pendingWrites.size === 0) return
    const delay =
      WRITE_RETRY_DELAYS_MS[
        Math.min(this.retryAttempt, WRITE_RETRY_DELAYS_MS.length - 1)
      ] ?? 400
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this._flushPendingWrites()
    }, delay)
    this.retryTimer.unref?.()
  }

  private _flushPendingWrites(): void {
    if (this.pendingWrites.size === 0) {
      this.retryAttempt = 0
      return
    }

    for (const [key, write] of this.pendingWrites.entries()) {
      try {
        if (write.op === 'set' && this.stmtSet) {
          const createdAt = this._writeDiskRow(
            key,
            write.serialized,
            write.createdAt,
            write.updatedAt,
            write.expiresAt
          )
          if (createdAt !== undefined) write.entry.createdAt = createdAt
        } else if (write.op === 'delete' && this.stmtDelete) {
          this.stmtDelete.run(key)
          this._advanceOwnChangeCursor()
        }
        this.pendingWrites.delete(key)
      } catch (error) {
        if (isSqliteBusyError(error)) {
          this.retryAttempt++
          if (this.retryAttempt < WRITE_RETRY_DELAYS_MS.length) {
            this._scheduleWriteRetry()
          } else {
            logger(
              'warn',
              this.cacheName,
              `Dropping ${this.pendingWrites.size} pending SQLite write(s) after max retries`
            )
            this.pendingWrites.clear()
            this.retryAttempt = 0
          }
          return
        }
        logger(
          'error',
          this.cacheName,
          `Pending SQLite write failed for "${key}": ${getErrorMessage(error)}`
        )
        this.pendingWrites.delete(key)
      }
    }

    if (this.pendingWrites.size === 0) {
      this.retryAttempt = 0
    }
  }

  private _insertHotCache(key: string, entry: BaseCacheEntry<T>): void {
    if (this.maxHotEntries <= 0) return
    if (this.cache.size >= this.maxHotEntries && !this.cache.has(key)) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
    this.cache.set(key, entry)
  }

  protected _purgeExpired(): number {
    const now = Date.now()
    let expiredCount = 0

    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAt && now > entry.expiresAt) {
        this.cache.delete(key)
        expiredCount++
      }
    }

    if (this.stmtPurgeExpired) {
      try {
        const info = this.stmtPurgeExpired.run(now)
        expiredCount += Number(info.changes)
      } catch (error) {
        if (isSqliteBusyError(error)) {
          logger(
            'debug',
            this.cacheName,
            'SQLite busy during purgeExpired, skipping'
          )
        } else {
          logger(
            'error',
            this.cacheName,
            `Purge expired failed: ${getErrorMessage(error)}`
          )
        }
      }
    }

    if (this.stmtPruneChanges) {
      try {
        this.stmtPruneChanges.run()
      } catch (error) {
        if (!isSqliteBusyError(error)) {
          logger(
            'debug',
            this.cacheName,
            `Prune cache_changes failed: ${getErrorMessage(error)}`
          )
        }
      }
    }

    return expiredCount
  }

  protected _enforceMaxEntries(): number {
    if (this.maxEntries <= 0 || !this.db) return 0

    try {
      if (!this.stmtPurgeExcess) {
        this.stmtPurgeExcess = this.db.prepare(`
          DELETE FROM ${this.tableName} WHERE key NOT IN (
            SELECT key FROM ${this.tableName} ORDER BY updated_at DESC LIMIT ?
          )
        `)
      }
      const info = this.stmtPurgeExcess.run(this.maxEntries)
      return Number(info.changes)
    } catch {
      return 0
    }
  }

  private _deriveFastKey(password: string): Buffer {
    return crypto
      .createHash('sha256')
      .update(`${this.salt}:${password}`)
      .digest()
  }

  private _getLegacyKey(): Buffer {
    if (!this.legacyKey) {
      this.legacyKey = crypto.scryptSync(this.passwordHashKey, this.salt, 32)
    }
    return this.legacyKey
  }

  private _decodePayload(data: Buffer, key: Buffer): BaseCachePayload<T> {
    const iv = data.subarray(0, 16)
    const tag = data.subarray(16, 32)
    const encrypted = data.subarray(32)

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)

    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final()
    ]).toString('utf8')
    const parsed = JSON.parse(decrypted) as unknown
    return this._normalizePayload(parsed)
  }

  private _normalizePayload(raw: unknown): BaseCachePayload<T> {
    const now = Date.now()

    if (isRecord(raw) && !('version' in raw) && !('entries' in raw)) {
      return {
        version: this.version,
        savedAt: now,
        entries: this._normalizeEntries(raw, now)
      }
    }

    if (isRecord(raw)) {
      const payloadCandidate = raw as Partial<BaseCachePayload<T>> & {
        entries?: unknown
        savedAt?: unknown
      }
      const entriesValue = payloadCandidate.entries
      if (isRecord(entriesValue)) {
        return {
          version: payloadCandidate.version ?? this.version,
          savedAt:
            typeof payloadCandidate.savedAt === 'number'
              ? payloadCandidate.savedAt
              : now,
          entries: this._normalizeEntries(entriesValue, now)
        }
      }
    }

    return {
      version: this.version,
      savedAt: now,
      entries: {}
    }
  }

  private _normalizeEntries(
    rawEntries: Record<string, unknown>,
    fallbackTime: number
  ): Record<string, BaseCacheEntry<T>> {
    const entries: Record<string, BaseCacheEntry<T>> = {}
    for (const [key, value] of Object.entries(rawEntries)) {
      entries[key] = this._normalizeEntry(value, fallbackTime)
    }
    return entries
  }

  private _normalizeEntry(
    rawValue: unknown,
    fallbackTime: number
  ): BaseCacheEntry<T> {
    if (isRecord(rawValue)) {
      const entryCandidate = rawValue as Partial<BaseCacheEntry<T>> & {
        value?: unknown
      }
      const value = Object.hasOwn(entryCandidate, 'value')
        ? entryCandidate.value
        : rawValue

      const createdAt =
        typeof entryCandidate.createdAt === 'number'
          ? entryCandidate.createdAt
          : fallbackTime
      const updatedAt =
        typeof entryCandidate.updatedAt === 'number'
          ? entryCandidate.updatedAt
          : createdAt
      const expiresAt =
        typeof entryCandidate.expiresAt === 'number' &&
        entryCandidate.expiresAt > 0
          ? entryCandidate.expiresAt
          : null

      return {
        value: value as T,
        createdAt,
        updatedAt,
        expiresAt
      }
    }

    return {
      value: rawValue as T,
      createdAt: fallbackTime,
      updatedAt: fallbackTime,
      expiresAt: null
    }
  }
}
