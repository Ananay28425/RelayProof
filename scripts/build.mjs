import { copyFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('dist/ui', { recursive: true });
await Promise.all([
  copyFile('ui/index.html', 'dist/ui/index.html'),
  copyFile('ui/style.css', 'dist/ui/style.css'),
  build({ entryPoints: ['ui/app.js'], outfile: 'dist/ui/app.js', bundle: true, target: 'es2022' }),
]);
