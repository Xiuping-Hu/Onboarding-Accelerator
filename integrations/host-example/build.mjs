import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';

const local = (path) => new URL(path, import.meta.url);
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(local('browser.mjs'))],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  write: false,
});
const script = outputFiles[0].text;
if (/<\/script/i.test(script)) throw new Error('Unsafe inline script delimiter');
const hash = createHash('sha256').update(script).digest('base64');
const html = (await readFile(local('browser.html'), 'utf8'))
  .replace('__HASH__', hash)
  .replace('<!-- bundle -->', () => '<script>' + script + '</script>');
await mkdir(local('dist'), { recursive: true });
await writeFile(local('dist/index.html'), html);
