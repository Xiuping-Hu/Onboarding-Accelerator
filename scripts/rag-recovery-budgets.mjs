// Each budget gets a fresh module cache. The default process imports the original contracts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const profiles = { strict: 1, default: 2, lenient: 3 };
const args = process.argv.slice(2);

if (!args.length) {
  const report = {};
  for (const profile of Object.keys(profiles)) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', import.meta.filename, profile], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 35_000,
    });
    if (child.error) throw child.error;
    if (child.status !== 0) {
      process.stderr.write(child.stderr);
      throw new Error('Offline recovery comparison failed for ' + profile);
    }
    report[profile] = JSON.parse(child.stdout);
  }
  process.stdout.write(JSON.stringify(report) + '\n');
} else {
  assert.ok(args.length === 1 && Object.hasOwn(profiles, args[0]), 'Unknown recovery profile');
  const budget = profiles[args[0]];
  if (args[0] !== 'default') {
    const { default: ts } = await import('typescript');
    const contracts = new URL(
      '../apps/web/src/server/modules/rag-workflows/ragWorkflow.contracts.ts',
      import.meta.url,
    );
    // Change only this worker's copy, before loading the workflow and its attempt schema.
    const source = readFileSync(contracts, 'utf8');
    const declaration = /^export const MAX_RETRIES = 2;$/gm;
    assert.equal(source.match(declaration)?.length, 1, 'Review changed retry defaults');
    registerHooks({
      load(url, context, nextLoad) {
        if (url !== contracts.href) return nextLoad(url, context);
        const { outputText } = ts.transpileModule(
          source.replace(declaration, 'export const MAX_RETRIES = ' + budget + ';'),
          { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
        );
        return { format: 'module', source: outputText, shortCircuit: true };
      },
    });
  }
  const { evaluateRecovery } = await import('./rag-recovery-cases.ts');
  const result = await evaluateRecovery(budget);
  process.stdout.write(JSON.stringify(result) + '\n');
}
