// Offline comparison only. Run with Node from any directory in this checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { info } from 'node:console';
import { registerHooks } from 'node:module';
import { basename, dirname } from 'node:path';
import process from 'node:process';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const baseline = 'b7a400bbad7f5baf994e29b4dc39ce98979bd353';
const target = process.argv[2];
const prefix = 'OA_RECOVERY ';

if (!target) {
  // Separate module caches. The original 37 tests predate the saved-grant regression.
  for (const version of [baseline, 'working-tree']) {
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--test-reporter=tap',
        '--test-skip-pattern=^service correction retains',
        import.meta.filename,
        version,
      ],
      { cwd: import.meta.dirname, encoding: 'utf8' },
    );
    if (child.error) throw child.error;
    const lines = child.stdout.split(/\r?\n/);
    const measurement = lines.find((line) => line.startsWith(prefix));
    const count = (key) =>
      Number(lines.find((line) => line.startsWith('# ' + key + ' '))?.split(' ')[2]);
    const pass = count('pass'),
      fail = count('fail');
    if (
      !measurement ||
      pass + fail !== 37 ||
      (version === baseline ? child.status !== 1 || pass !== 12 : child.status !== 0)
    ) {
      process.stderr.write(child.stderr + child.stdout);
      throw new Error('Incomplete or changed recovery comparison for ' + version);
    }
    info(JSON.stringify({ version, pass, fail, ...JSON.parse(measurement.slice(prefix.length)) }));
  }
} else {
  assert.ok(target === baseline || target === 'working-tree');
  const loaded = new Set();
  if (target === baseline) {
    registerHooks({
      load(url, context, nextLoad) {
        const file = url.startsWith('file:') && fileURLToPath(url);
        if (
          !file ||
          dirname(file) !== import.meta.dirname ||
          !/^ragWorkflow\.\w+\.ts$/.test(basename(file))
        )
          return nextLoad(url, context);
        // Use the current fixtures, installed packages and non-workflow dependencies on both sides.
        const source = execFileSync('git', ['show', baseline + ':./' + basename(file)], {
          cwd: import.meta.dirname,
          encoding: 'utf8',
        });
        loaded.add(basename(file));
        const { outputText } = ts.transpileModule(source, {
          fileName: file,
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        });
        return { format: 'module', source: outputText, shortCircuit: true };
      },
    });
  }
  for (const suite of ['planning', 'refinement', 'service', 'workflow']) {
    await import('./ragWorkflow.' + suite + '.test.ts');
  }
  const { serviceSamples } = await import('./ragWorkflow.recovery.test.ts');
  after(() => {
    if (target === baseline) assert.equal(loaded.size, 7);
    assert.equal(serviceSamples.size, 12);
    const samples = Object.fromEntries(serviceSamples);
    const rows = Object.values(samples);
    const count = (status) => rows.filter((row) => row.status === status).length;
    const completed = count('completed'),
      failed = count('failed'),
      suspended = count('suspended');
    assert.equal(completed + failed + suspended, rows.length);
    const cited = rows.filter((row) => row.status === 'completed' && row.cited).length;
    const settled = completed + failed;
    const completionRate = completed / settled;
    info(
      prefix +
        JSON.stringify({ completed, failed, suspended, cited, settled, completionRate, samples }),
    );
  });
}
