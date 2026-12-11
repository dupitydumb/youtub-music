// Bundles src/engine.js (+ youtubei.js, bgutils-js) and prepends it to the plugin source.
//   node build.mjs            -> dist/index.js  (the file you install in Audion)
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const result = await build({
  entryPoints: ['src/engine.js'],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: '__YTM_ENGINE__',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
  define: { 'process.env.NODE_ENV': '"production"' },
});
const engine = result.outputFiles[0].text;
const plugin = readFileSync('index.js', 'utf8');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.js', `/* ytm-engine (youtubei.js + bgutils-js) */\n${engine}\n${plugin}`);
console.log(`dist/index.js written: engine ${(engine.length / 1024).toFixed(0)} KB + plugin ${(plugin.length / 1024).toFixed(0)} KB`);
