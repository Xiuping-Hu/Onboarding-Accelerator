import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

const root = fileURLToPath(new URL('.', import.meta.url));
const dist = join(root, 'dist');
const config = ts.getParsedCommandLineOfConfigFile(
  join(root, 'tsconfig.json'),
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(error) {
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
    },
  },
);
const program = ts.createProgram(config.fileNames, config.options);
mkdirSync(dist, { recursive: true });
const result = program.emit(undefined, (path, text, _bom, _error, sources) => {
  // Keep the browser distribution independent of the monorepo's private type package.
  const name =
    resolve(sources[0].fileName) === resolve(root, '../shared/src/index.ts')
      ? 'shared.d.ts'
      : basename(path);
  const portable = text
    .replaceAll('@onboarding/shared', './shared.js')
    .replace(/from (['"])(\.\/(?:sse|ask|components))\1/gu, 'from $1$2.js$1');
  writeFileSync(join(dist, name), portable);
});
function validate(errors) {
  if (!errors.length) return;
  throw new Error(
    ts.formatDiagnostics(errors, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n',
    }),
  );
}
validate([...config.errors, ...result.diagnostics]);
if (result.emitSkipped) throw new Error('TypeScript skipped SDK declaration output.');
await build({
  entryPoints: [join(root, 'index.ts')],
  outfile: join(dist, 'index.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
writeFileSync(join(dist, 'package.json'), JSON.stringify({ private: true, type: 'module' }) + '\n');
const consumer = ts.createProgram([join(dist, 'index.d.ts')], {
  types: [],
  strict: true,
  noEmit: true,
  module: ts.ModuleKind.NodeNext,
  target: ts.ScriptTarget.ES2022,
});
validate(ts.getPreEmitDiagnostics(consumer));
execFileSync(
  process.execPath,
  ['--import', 'tsx', '--test', '--test-concurrency=2', 'sdk.test.mjs'],
  {
    cwd: root,
    stdio: 'inherit',
  },
);
