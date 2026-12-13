// Prints the size of the library build, and writes the entry .d.ts files next to the bundles.
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

writeFileSync('dist/stockview.d.ts', "export * from './types/index';\n");
writeFileSync('dist/stockview-twelvedata.d.ts', "export * from './types/adapters/twelvedata';\n");
for (const [label, file] of [
  ['core (chart, no data source)', 'dist/stockview.js'],
  ['Twelve Data adapter', 'dist/stockview-twelvedata.js'],
]) {
  const buf = readFileSync(file);
  console.log(`${file.padEnd(32)} ${(buf.length / 1024).toFixed(1).padStart(6)} kB   ${(gzipSync(buf).length / 1024).toFixed(1).padStart(5)} kB gz   ${label}`);
}
