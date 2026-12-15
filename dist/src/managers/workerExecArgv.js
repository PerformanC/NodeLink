/**
 * @internal
 * @returns The inherited Node options and the launcher arguments that follow them.
 */
export function splitWorkerExecArgv() {
    /* INFO: ts-node sets argv[0] to its launcher and includes it in execArgv for child processes. */
    const args = process.execArgv;
    const index = args.findIndex((arg) => arg === process.argv[0] && arg !== process.execPath);
    const end = index < 0 ? args.length : index;
    return { nodeArgs: args.slice(0, end), launcherArgs: args.slice(end) };
}
