// Copies examples/ into dist/examples so a static host serves them next to the library bundles.
// In the repo the pages import ../dist/stockview.js; in the deployed site dist is the root, so that becomes ../stockview.js.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

mkdirSync('dist/examples', { recursive: true });
for (const f of readdirSync('examples')) {
  writeFileSync(`dist/examples/${f}`, readFileSync(`examples/${f}`, 'utf8').replaceAll('../dist/', '../'));
}
console.log(`examples copied to dist/examples (${readdirSync('dist/examples').length} files)`);
