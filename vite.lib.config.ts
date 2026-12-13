// Library build: dist/stockview.js (the chart, self-contained) and, with --mode adapter,
// dist/stockview-twelvedata.js (the Twelve Data adapter). ESM only, no dependencies.
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => {
  const adapter = mode === 'adapter';
  return {
    publicDir: false,
    build: {
      outDir: 'dist',
      emptyOutDir: false,
      reportCompressedSize: false, // scripts/lib-size.mjs prints the numbers
      lib: {
        entry: adapter ? 'src/adapters/twelvedata.ts' : 'src/index.ts',
        formats: ['es'],
        fileName: () => (adapter ? 'stockview-twelvedata.js' : 'stockview.js'),
      },
    },
  };
});
