// Fails the build if src/core or src/data touch the browser, or if a charting library sneaks in.
// Run with: node scripts/check-pure.ts
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOTS = ['src/core', 'src/data'];
const FORBIDDEN = /\b(window|document|navigator|localStorage|sessionStorage|HTMLElement|HTMLCanvasElement|CanvasRenderingContext2D|requestAnimationFrame|ResizeObserver|getContext)\b/;
const BANNED_LIBS = ['lightweight-charts', 'chart.js', 'highcharts', 'echarts', 'd3', 'plotly.js', 'recharts', 'apexcharts', 'react', 'vue', '@angular/core'];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

// Strip comments and string literals so prose about "the window" does not trip the check.
function strip(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

let failed = false;
let files = 0;
// The engine and the data layer must not reach up into renderers, the app shell, adapters or the library entry.
const UPWARD = /from\s+['"](?:\.\.?\/)+(?:adapters|render|app|index)(?:\/|['"])/;
for (const root of ROOTS) {
  for (const file of walk(root)) {
    files++;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (UPWARD.test(line)) {
          failed = true;
          console.error(`${file}:${i + 1}  imports from an upper layer: ${line.trim()}`);
        }
      });
    strip(readFileSync(file, 'utf8'))
      .split('\n')
      .forEach((line, i) => {
        const m = FORBIDDEN.exec(line);
        if (m) {
          failed = true;
          console.error(`${file}:${i + 1}  uses browser API "${m[1]}"`);
        }
      });
  }
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
for (const lib of BANNED_LIBS) {
  if (deps[lib]) {
    failed = true;
    console.error(`package.json depends on "${lib}", which the rules do not allow`);
  }
}

if (failed) {
  console.error('\ncheck-pure FAILED');
  process.exit(1);
}
console.log(`check-pure OK: ${files} files in ${ROOTS.join(' and ')} are free of browser APIs and import nothing from render, app or adapters; no charting library in package.json`);
