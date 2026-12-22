import { $, Glob } from 'bun';
import pkg from '../package.json' with { type: 'json' };
if (Bun.semver.order(Bun.version, '1.5.0') < 0) {
    console.error(`AOT compilation requires Bun 1.5.0 or newer. Found ${Bun.version}.`);
    process.exit(1);
}
/* INFO: Routes and providers are loaded by computed paths at runtime. */
const entries = [pkg.main, 'config.default.ts'];
for (const file of new Glob('src/{api,lyrics,meanings,sources}/**/*.ts').scanSync()) {
    if (!/\.(test|d)\.ts$/.test(file))
        entries.push(file);
}
await $ `${process.execPath} compile --no-compile-function-source --aot-allow-code-from-disk --asset src/profiler/ui.css --outfile compiled/nodelink ${entries}`;
