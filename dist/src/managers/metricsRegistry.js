import { readdirSync, readFileSync } from 'node:fs';
import { constants, monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { getHeapSpaceStatistics } from 'node:v8';
const escapeText = (text) => text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
const escapeLabel = (text) => escapeText(text).replaceAll('"', '\\"');
const formatNumber = (value) => value === Infinity ? '+Inf' : value === -Infinity ? '-Inf' : String(value);
function formatLabels(labels) {
    const entries = Object.entries(labels);
    return entries.length
        ? `{${entries.map(([key, value]) => `${key}="${escapeLabel(String(value))}"`).join(',')}}`
        : '';
}
class Family {
    series = new Map();
    labelNames;
    options;
    type;
    constructor(options, type) {
        this.options = options;
        this.type = type;
        this.labelNames = options.labelNames ?? [];
    }
    sample(labels, initial) {
        const values = this.labelNames.map((name) => {
            if (labels[name] === undefined)
                throw new Error(`Missing metric label: ${name}`);
            return String(labels[name]);
        });
        if (Object.keys(labels).length !== values.length)
            throw new Error(`Unexpected labels for ${this.options.name}`);
        const key = JSON.stringify(values);
        let sample = this.series.get(key);
        if (!sample) {
            sample = {
                labels: Object.fromEntries(this.labelNames.map((name, index) => [name, values[index]])),
                value: initial()
            };
            this.series.set(key, sample);
        }
        return sample;
    }
    reset() {
        this.series.clear();
    }
}
class NumericMetric extends Family {
    constructor(options, type) {
        super(options, type);
        this.reset();
    }
    reset() {
        super.reset();
        if (!this.options.labelNames?.length)
            this.sample({}, () => 0);
    }
    set(labels, value = 0) {
        if (typeof labels === 'number')
            this.sample({}, () => 0).value = labels;
        else
            this.sample(labels, () => 0).value = value;
    }
    inc(labels = {}, amount = 1) {
        if (amount < 0 && this.type === 'counter')
            throw new Error('Negative counter increment');
        this.sample(labels, () => 0).value += amount;
    }
    render() {
        return Array.from(this.series.values(), ({ labels, value }) => `${this.options.name}${formatLabels(labels)} ${formatNumber(value)}`);
    }
}
class Histogram extends Family {
    bounds;
    constructor(options, buckets) {
        super(options, 'histogram');
        this.bounds = [...new Set(buckets)].sort((a, b) => a - b);
        if (this.bounds.some((bound) => !Number.isFinite(bound)))
            throw new Error('Histogram bounds must be finite');
        if (options.labelNames?.includes('le'))
            throw new Error('Histogram label le is reserved');
        this.reset();
    }
    reset() {
        super.reset();
        if (!this.options.labelNames?.length)
            this.histogram({});
    }
    histogram(labels) {
        return this.sample(labels, () => ({
            counts: new Array(this.bounds.length).fill(0),
            count: 0,
            sum: 0
        })).value;
    }
    observe(labels, value = 0) {
        if (typeof labels === 'number') {
            value = labels;
            labels = {};
        }
        if (!Number.isFinite(value))
            return;
        const sample = this.histogram(labels);
        const index = this.bounds.findIndex((bound) => value <= bound);
        if (index !== -1)
            sample.counts[index] = (sample.counts[index] ?? 0) + 1;
        sample.count++;
        sample.sum += value;
    }
    render() {
        const { name } = this.options;
        const lines = [];
        for (const { labels, value } of this.series.values()) {
            let cumulative = 0;
            for (const [index, bound] of this.bounds.entries()) {
                cumulative += value.counts[index] ?? 0;
                lines.push(`${name}_bucket${formatLabels({ le: bound, ...labels })} ${cumulative}`);
            }
            lines.push(`${name}_bucket${formatLabels({ le: '+Inf', ...labels })} ${value.count}`, `${name}_sum${formatLabels(labels)} ${value.sum}`, `${name}_count${formatLabels(labels)} ${value.count}`);
        }
        return lines;
    }
}
/** Stores metric families and serializes Prometheus text on scrape. */
export default class MetricsRegistry {
    contentType = 'text/plain; version=0.0.4; charset=utf-8';
    families = new Map();
    runtime;
    scrape;
    register(metric) {
        const { name } = metric.options;
        if (this.families.has(name))
            throw new Error(`Duplicate metric: ${name}`);
        this.families.set(name, metric);
        return metric;
    }
    counter(options) {
        return this.register(new NumericMetric(options, 'counter'));
    }
    gauge(options) {
        return this.register(new NumericMetric(options, 'gauge'));
    }
    histogram(options, buckets) {
        return this.register(new Histogram(options, buckets));
    }
    snapshot(options, type, read) {
        this.register({
            options,
            type,
            render: () => Array.from(read(), ([labels, value]) => `${options.name}${formatLabels(labels)} ${formatNumber(value)}`)
        });
    }
    collectRuntime() {
        this.runtime ??= registerRuntimeMetrics(this);
    }
    close() {
        this.runtime?.close();
    }
    async metrics() {
        this.scrape ??= this.render().finally(() => {
            this.scrape = undefined;
        });
        return this.scrape;
    }
    async render() {
        await this.runtime?.collect();
        const families = Array.from(this.families.values(), (metric) => {
            const { name, help } = metric.options;
            return [
                `# HELP ${name} ${escapeText(help)}`,
                `# TYPE ${name} ${metric.type}`,
                ...metric.render()
            ].join('\n');
        });
        return families.length ? `${families.join('\n\n')}\n` : '';
    }
}
function registerRuntimeMetrics(registry) {
    const gauge = (name, help, labelNames) => registry.gauge({ name, help, labelNames });
    const counter = (name, help) => registry.counter({ name, help });
    const user = counter('process_cpu_user_seconds_total', 'Total user CPU time spent in seconds.');
    const system = counter('process_cpu_system_seconds_total', 'Total system CPU time spent in seconds.');
    const cpu = counter('process_cpu_seconds_total', 'Total user and system CPU time spent in seconds.');
    const startTime = gauge('process_start_time_seconds', 'Start time of the process since unix epoch in seconds.');
    startTime.set(Math.round(Date.now() / 1000 - process.uptime()));
    const rss = gauge('process_resident_memory_bytes', 'Resident memory size in bytes.');
    const linux = process.platform === 'linux' ? registerLinuxMetrics(gauge) : undefined;
    const lag = gauge('nodejs_eventloop_lag_seconds', 'Lag of event loop in seconds.');
    const delays = [
        ['min', 'The minimum recorded event loop delay.'],
        ['max', 'The maximum recorded event loop delay.'],
        ['mean', 'The mean of the recorded event loop delays.'],
        ['stddev', 'The standard deviation of the recorded event loop delays.'],
        ['p50', 'The 50th percentile of the recorded event loop delays.'],
        ['p90', 'The 90th percentile of the recorded event loop delays.'],
        ['p99', 'The 99th percentile of the recorded event loop delays.']
    ].map(([suffix, help]) => gauge(`nodejs_eventloop_lag_${suffix}_seconds`, help));
    const eventLoop = monitorEventLoopDelay({ resolution: 10 });
    eventLoop.enable();
    const grouped = (name, help, totalHelp) => {
        const metric = gauge(`nodejs_active_${name}`, help, ['type']);
        const total = gauge(`nodejs_active_${name}_total`, totalHelp);
        return (names) => {
            const counts = new Map();
            for (const name of names)
                counts.set(name, (counts.get(name) ?? 0) + 1);
            metric.reset();
            for (const [type, count] of counts)
                metric.set({ type }, count);
            total.set(names.length);
        };
    };
    const resources = grouped('resources', 'Number of active resources that are currently keeping the event loop alive, grouped by async resource type.', 'Total number of active resources.');
    // The legacy handle/request series are distinct from getActiveResourcesInfo.
    const diagnosticProcess = process;
    const handles = diagnosticProcess._getActiveHandles &&
        grouped('handles', 'Number of active libuv handles grouped by handle type. Every handle type is C++ class name.', 'Total number of active handles.');
    const requests = diagnosticProcess._getActiveRequests &&
        grouped('requests', 'Number of active libuv requests grouped by request type. Every request type is C++ class name.', 'Total number of active requests.');
    const heapTotal = gauge('nodejs_heap_size_total_bytes', 'Process heap size from Node.js in bytes.');
    const heapUsed = gauge('nodejs_heap_size_used_bytes', 'Process heap size used from Node.js in bytes.');
    const external = gauge('nodejs_external_memory_bytes', 'Node.js external memory size in bytes.');
    const heapSpaces = ['total', 'used', 'available'].map((kind) => gauge(`nodejs_heap_space_size_${kind}_bytes`, `Process heap space size ${kind} from Node.js in bytes.`, ['space']));
    const [major, minor, patch] = process.versions.node.split('.');
    gauge('nodejs_version_info', 'Node.js version info.', [
        'version',
        'major',
        'minor',
        'patch'
    ]).set({ version: process.version, major: major, minor: minor, patch: patch }, 1);
    const gc = registry.histogram({
        name: 'nodejs_gc_duration_seconds',
        help: 'Garbage collection duration by kind, one of major, minor, incremental or weakcb.',
        labelNames: ['kind']
    }, [0.001, 0.01, 0.1, 1, 2, 5]);
    const kinds = {
        [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
        [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
        [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
        [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb'
    };
    const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            const detail = entry
                .detail;
            const kind = detail && kinds[detail.kind];
            if (kind)
                gc.observe({ kind }, entry.duration / 1000);
        }
    });
    observer.observe({ entryTypes: ['gc'] });
    const initialCpu = process.cpuUsage();
    return {
        close() {
            eventLoop.disable();
            observer.disconnect();
        },
        async collect() {
            const start = process.hrtime.bigint();
            await setImmediate();
            lag.set(Number(process.hrtime.bigint() - start) / 1e9);
            const delayValues = [
                eventLoop.min,
                eventLoop.max,
                eventLoop.mean,
                eventLoop.stddev,
                eventLoop.percentile(50),
                eventLoop.percentile(90),
                eventLoop.percentile(99)
            ];
            for (const [index, value] of delayValues.entries())
                delays[index]?.set(eventLoop.count ? value / 1e9 : 0);
            eventLoop.reset();
            const usage = process.cpuUsage(initialCpu);
            user.set(usage.user / 1e6);
            system.set(usage.system / 1e6);
            cpu.set((usage.user + usage.system) / 1e6);
            const memory = process.memoryUsage();
            rss.set(memory.rss);
            heapTotal.set(memory.heapTotal);
            heapUsed.set(memory.heapUsed);
            external.set(memory.external);
            linux?.();
            resources(process.getActiveResourcesInfo());
            handles?.(diagnosticProcess
                ._getActiveHandles?.()
                .map((item) => item.constructor.name) ?? []);
            requests?.(diagnosticProcess
                ._getActiveRequests?.()
                .map((item) => item.constructor.name) ?? []);
            for (const entry of getHeapSpaceStatistics()) {
                const labels = { space: entry.space_name.replace(/_space$/, '') };
                const values = [
                    entry.space_size,
                    entry.space_used_size,
                    entry.space_available_size
                ];
                for (const [index, value] of values.entries())
                    heapSpaces[index]?.set(labels, value);
            }
        }
    };
}
function registerLinuxMetrics(gauge) {
    const virtual = gauge('process_virtual_memory_bytes', 'Virtual memory size in bytes.');
    const heap = gauge('process_heap_bytes', 'Process heap size in bytes.');
    const open = gauge('process_open_fds', 'Number of open file descriptors.');
    let max;
    try {
        const limit = /^Max open files\s+(\d+|unlimited)/m.exec(readFileSync('/proc/self/limits', 'utf8'))?.[1];
        if (limit)
            max = limit === 'unlimited' ? Infinity : Number(limit);
    }
    catch { }
    if (max !== undefined)
        gauge('process_max_fds', 'Maximum number of open file descriptors.').set(max);
    return () => {
        try {
            const status = readFileSync('/proc/self/status', 'utf8');
            for (const [field, metric] of [
                ['VmSize', virtual],
                ['VmData', heap]
            ]) {
                const value = new RegExp(`^${field}:\\s+(\\d+)`, 'm').exec(status)?.[1];
                if (value)
                    metric.set(Number(value) * 1024);
            }
        }
        catch { }
        try {
            open.set(Math.max(0, readdirSync('/proc/self/fd').length - 1));
        }
        catch { }
    };
}
