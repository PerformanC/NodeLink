import { availableMemory } from 'node:process';
import { parsePositiveInt } from '../workers/sourceProtocol.js';
export class SourceLifecycle {
    slots = new Map();
    queue = [];
    pending = new Map();
    maxPreparing;
    maxPending;
    maxActivePerProvider;
    idleMs;
    backoffMs;
    options;
    update;
    onError;
    timer;
    preparing = 0;
    closed = false;
    closing;
    skippedProbes = 0;
    constructor(options, update, onError) {
        this.options = options;
        this.update = update;
        this.onError = onError;
        this.maxPreparing = parsePositiveInt(options.maxPreparing, 2);
        this.maxPending = parsePositiveInt(options.maxPending, 32);
        this.maxActivePerProvider = parsePositiveInt(options.maxActivePerProvider, 0);
        this.idleMs = parsePositiveInt(options.idleMs, 5 * 60_000);
        this.backoffMs = parsePositiveInt(options.backoffMs, 30_000);
    }
    register(name, create, pinned = false) {
        this.slots.set(name, {
            name,
            create,
            pinned: pinned || this.options.pinned?.includes(name) === true,
            state: 'cold',
            active: 0,
            interactive: 0,
            lastUse: 0,
            retryAt: 0,
            setupCount: 0,
            setupFailures: 0,
            setupDurationMs: 0,
            prewarmCount: 0,
            disposalCount: 0,
            lastDemandPreparationMs: 0
        });
    }
    start() {
        if (this.closed || this.timer)
            return;
        this.timer = setInterval(() => {
            const now = performance.now();
            for (const slot of this.slots.values()) {
                if (slot.state === 'warm' &&
                    !slot.pinned &&
                    !slot.active &&
                    now - slot.lastUse >= this.idleMs) {
                    void this.drain(slot);
                }
            }
            this.pump();
        }, Math.min(5000, this.idleMs)).unref();
        const prewarmAll = this.options.prewarm?.includes('*') === true;
        for (const slot of this.slots.values()) {
            if (!slot.pinned &&
                !prewarmAll &&
                !this.options.prewarm?.includes(slot.name))
                continue;
            void this.prepare(slot.name, undefined, true).catch((error) => {
                this.onError(slot.name, error);
            });
        }
    }
    async prepare(name, signal, speculative = false) {
        signal?.throwIfAborted();
        const slot = this.slots.get(name);
        if (!slot)
            return;
        if (this.closed)
            throw new Error('Source runtime is shutting down');
        if (slot.state === 'warm') {
            if (!speculative)
                slot.lastUse = performance.now();
            return slot.instance;
        }
        if (slot.state === 'draining')
            throw new Error(`Source ${name} is draining`);
        if (slot.retryAt > performance.now())
            throw new Error(`Source ${name} is in backoff`);
        const start = performance.now();
        let preparation = this.pending.get(slot);
        if (!slot.pending) {
            if (!speculative && this.queue.length >= this.maxPending)
                throw new Error('Source preparation queue is full');
            const { promise, resolve, reject } = Promise.withResolvers();
            // Prevent unhandled rejections if all waiters abort before settlement.
            promise.catch(() => { });
            slot.pending = promise;
            preparation = {
                slot,
                speculative,
                prewarmRequested: speculative,
                consumers: 0,
                resolve,
                reject
            };
            this.pending.set(slot, preparation);
            this.queue.push(preparation);
        }
        if (preparation) {
            if (speculative)
                preparation.prewarmRequested = true;
            else {
                preparation.speculative = false;
                preparation.consumers++;
            }
        }
        this.pump();
        const waiting = slot.pending;
        let onAbort;
        try {
            const instance = signal
                ? await Promise.race([
                    waiting,
                    new Promise((_, reject) => {
                        onAbort = () => reject(signal.reason);
                        signal.addEventListener('abort', onAbort, { once: true });
                        if (signal.aborted)
                            onAbort();
                    })
                ])
                : await waiting;
            if (!speculative) {
                slot.lastUse = performance.now();
                slot.lastDemandPreparationMs = slot.lastUse - start;
            }
            return instance;
        }
        finally {
            if (signal && onAbort)
                signal.removeEventListener('abort', onAbort);
            if (preparation && !speculative) {
                preparation.consumers--;
                const queued = this.queue.indexOf(preparation);
                if (!preparation.consumers &&
                    queued !== -1 &&
                    !preparation.prewarmRequested) {
                    this.queue.splice(queued, 1);
                    this.pending.delete(slot);
                    slot.pending = undefined;
                    preparation.reject(signal?.reason ?? new Error('Source preparation cancelled'));
                }
                else if (!preparation.consumers) {
                    preparation.speculative = true;
                }
            }
        }
    }
    has(name) {
        return this.slots.has(name);
    }
    skipProbe() {
        this.skippedProbes++;
    }
    lease(name, probe = false, stream = false) {
        const slot = this.slots.get(name);
        if (this.closed ||
            !slot ||
            slot.state !== 'warm' ||
            (this.maxActivePerProvider > 0 &&
                !stream &&
                slot.interactive >= this.maxActivePerProvider)) {
            if (probe)
                this.skippedProbes++;
            return;
        }
        if (!probe)
            slot.lastUse = performance.now();
        slot.active++;
        if (!stream)
            slot.interactive++;
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            slot.active--;
            if (!stream)
                slot.interactive--;
            if (!probe)
                slot.lastUse = performance.now();
            if (this.closed && slot.state === 'warm' && !slot.active)
                void this.drain(slot);
        };
    }
    pump() {
        while (!this.closed &&
            this.preparing < this.maxPreparing &&
            this.queue.length) {
            const interactive = this.queue.findIndex((entry) => !entry.speculative);
            if (interactive === -1 &&
                this.options.minAvailableMemoryMb &&
                availableMemory() < this.options.minAvailableMemoryMb * 1024 * 1024) {
                return;
            }
            const [preparation] = this.queue.splice(Math.max(0, interactive), 1);
            if (preparation)
                void this.initialize(preparation);
        }
    }
    async initialize(preparation) {
        const { slot } = preparation;
        this.preparing++;
        slot.state = 'prewarming';
        slot.setupCount++;
        if (preparation.speculative)
            slot.prewarmCount++;
        const start = performance.now();
        try {
            const instance = await slot.create();
            if (this.closed) {
                await instance.dispose?.();
                throw new Error('Source runtime shut down during setup');
            }
            slot.instance = instance;
            slot.state = 'warm';
            slot.lastUse = performance.now();
            this.update(slot.name, instance);
            preparation.resolve(instance);
        }
        catch (error) {
            if (this.closed) {
                slot.state = 'cold';
            }
            else {
                slot.state = 'backoff';
                slot.setupFailures++;
                slot.retryAt = performance.now() + this.backoffMs;
            }
            preparation.reject(error);
        }
        finally {
            slot.setupDurationMs = performance.now() - start;
            slot.pending = undefined;
            this.pending.delete(slot);
            this.preparing--;
            this.pump();
        }
    }
    drain(slot) {
        if (slot.draining)
            return slot.draining;
        const run = (async () => {
            slot.state = 'draining';
            this.update(slot.name);
            try {
                await slot.instance?.dispose?.();
                slot.instance = undefined;
                slot.state = 'cold';
                slot.disposalCount++;
            }
            catch (error) {
                slot.instance = undefined;
                slot.state = 'backoff';
                slot.retryAt = performance.now() + this.backoffMs;
                this.onError(slot.name, error);
            }
            finally {
                slot.draining = undefined;
            }
        })();
        slot.draining = run;
        return run;
    }
    snapshot() {
        const now = performance.now();
        return {
            sources: [...this.slots.values()].map(({ name, state, active, pinned, setupCount, setupFailures, setupDurationMs, prewarmCount, disposalCount, lastDemandPreparationMs, retryAt }) => ({
                name,
                state: state === 'backoff' && retryAt <= now ? 'cold' : state,
                active,
                pinned,
                setupCount,
                setupFailures,
                setupDurationMs,
                prewarmCount,
                disposalCount,
                lastDemandPreparationMs
            })),
            preparing: this.preparing,
            pending: this.queue.length,
            skippedProbes: this.skippedProbes
        };
    }
    close() {
        this.closing ??= this._close();
        return this.closing;
    }
    async _close() {
        this.closed = true;
        clearInterval(this.timer);
        for (const preparation of this.queue.splice(0)) {
            this.pending.delete(preparation.slot);
            preparation.reject(new Error('Source runtime is shutting down'));
            preparation.slot.pending = undefined;
        }
        await Promise.allSettled([...this.slots.values()].map(async (slot) => {
            await slot.pending?.catch(() => { });
            if (slot.draining)
                await slot.draining;
            if (slot.state === 'warm' && !slot.active)
                await this.drain(slot);
        }));
    }
}
