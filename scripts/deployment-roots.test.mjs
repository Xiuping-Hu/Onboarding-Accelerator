import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const rag = '/api/internal/rag/cron';
const roadmap = '/api/internal/static-roadmap/cron';
const daily = (path, hour) => ({ path, schedule: `0 ${hour} * * *` });
const roots = [
  ['vercel.json', [daily(rag, 9), daily(roadmap, 10)]],
  ['apps/web/vercel.json', [daily(rag, 9)]],
];

test('the two Vercel roots have distinct daily schedules without missing or duplicate entries', () => {
  for (const [path, expected] of roots) {
    const { crons } = JSON.parse(read(path));
    const actual = crons.map(({ path, schedule }) => ({
      path,
      schedule: schedule.trim().replace(/\s+/g, ' '),
    }));
    assert.deepEqual(
      actual.sort((a, b) => a.path.localeCompare(b.path)),
      expected,
      path,
    );
  }
});

test('the operator table reports each root’s UTC times and any missing heartbeat', () => {
  const document = new URL('../docs/production-readiness.md', import.meta.url);
  const rows = read('docs/production-readiness.md')
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('|'));
  for (const [path, crons] of roots) {
    const file = new URL('../' + path, import.meta.url);
    const matches = rows
      .map((row) =>
        row
          .split('|')
          .slice(1)
          .map((cell) => cell.trim().replaceAll('`', '')),
      )
      .filter(([cell]) => {
        const href = cell.match(/\]\(([^)]+)\)/)?.[1];
        return href && new URL(href, document).href === file.href;
      });
    assert.equal(matches.length, 1, path);
    const expected = [rag, roadmap].map((route) => {
      const cron = crons.find((entry) => entry.path === route);
      return cron ? cron.schedule.split(' ')[1].padStart(2, '0') + ':00 UTC' : '—';
    });
    assert.deepEqual(matches[0].slice(1, 3), expected, path);
  }
});

// Execute checked-in entry points against explicit fakes only. No Next server,
// app container, real process environment, subprocess or database is involved.
async function isolated(file, imports = {}, env = {}, args = []) {
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  await runInNewContext(`(async () => {\n${outputText}\n})()`, {
    exports,
    Buffer,
    process: { env, platform: 'linux', argv: ['node', file, ...args] },
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'Unexpected dependency in ' + file);
      return imports[name];
    },
  });
  return exports;
}

const server = 'apps/web/src/server/';
for (const [path, key] of [
  [rag, 'ragIngestion'],
  [roadmap, 'staticRoadmapCron'],
]) {
  test(path + ' requires exact bearer authorization before any worker activity', async () => {
    const calls = [];
    const crypto = { randomUUID: () => 'test-worker', timingSafeEqual };
    const cron = await isolated(server + 'ragIngestion/vercelCron.ts', {
      'node:crypto': crypto,
      './ingestionScheduler': {
        dispatchDueSchedules: () => {
          calls.push('dispatch');
          return {};
        },
      },
      './ingestionWorker': {
        processNextIngestionRun: () => {
          calls.push('ingest');
          return { processed: true };
        },
      },
    });
    const env = {};
    let backgroundDecision = null;
    const imports = {
      'node:crypto': crypto,
      '../../core/http/httpResult': await isolated(server + 'core/http/httpResult.ts'),
      '../../deploymentProfile': await isolated(server + 'deploymentProfile.ts', {}, env),
      '../../ragIngestion/vercelCron': cron,
      '../../hobbyBudget': {
        reserveHobbyAction: async (_database, kind) => {
          calls.push(kind);
          return backgroundDecision;
        },
      },
      '../../ragIngestion/runtime': {
        createRagRuntime: () => {
          calls.push('runtime');
          return {};
        },
      },
    };
    const service = {
      processNextRefresh: () => calls.push('refresh'),
      processUserSyncs: () => calls.push('sync'),
    };
    const controller =
      path === rag
        ? await isolated(
            server + 'modules/rag-ingestion/ragIngestionCron.controller.ts',
            imports,
            env,
          )
        : await isolated(
            server + 'modules/static-roadmap/staticRoadmapCron.controller.ts',
            imports,
            env,
          );
    const route = await isolated('apps/web/src/app' + path + '/route.ts', {
      '@/server/core/http/createRouteHandler': {
        createRouteHandler(access, select) {
          assert.equal(access, 'public');
          return select;
        },
      },
    });
    assert.equal(route.runtime, 'nodejs');
    assert.equal(route.maxDuration, 300);
    let responseBody;
    const invoke = async (secret, header, enabled = true) => {
      env.CRON_SECRET = secret;
      const selected =
        path === rag
          ? controller.createRagIngestionCronController()
          : controller.createStaticRoadmapCronController({ secret, enabled, service });
      const request = new Request('https://offline.invalid' + path, {
        headers: header ? { authorization: header } : {},
      });
      const result = await route.GET({ [key]: selected })({ request });
      assert.equal(new Headers(result.headers).get('cache-control'), 'no-store');
      responseBody = result.body;
      return result.status;
    };
    const token = 'offline-example';
    assert.equal(await invoke(undefined, undefined), 503);
    assert.equal(await invoke(token, undefined), 401);
    assert.equal(await invoke(token, token), 401);
    assert.equal(await invoke(token, 'Bearer offline-examplX'), 401);
    if (path === roadmap) assert.equal(await invoke(token, 'Bearer ' + token, false), 503);
    assert.deepEqual(calls, []);
    assert.equal(await invoke(token, 'Bearer ' + token), 200);
    assert.deepEqual(
      calls,
      path === rag ? ['runtime', 'background', 'dispatch', 'ingest'] : ['refresh', 'sync'],
    );
    calls.length = 0;
    env.DEPLOYMENT_PROFILE = 'hobby';
    if (path === roadmap) {
      assert.equal(await invoke(token, 'Bearer ' + token, false), 200);
      assert.equal(responseBody.skipped, 'hobby');
      assert.deepEqual(calls, []);
      return;
    }
    for (const state of ['limited', 'paused', 'unavailable']) {
      backgroundDecision = { allowed: false, state };
      assert.equal(await invoke(token, 'Bearer ' + token), state === 'unavailable' ? 503 : 200);
      assert.equal(responseBody.skipped, 'hobby_budget');
      assert.equal(responseBody.state, state);
      assert.deepEqual(calls, ['runtime', 'background']);
      calls.length = 0;
    }
  });
}

test('only the root build prepares a Vercel production database and source schedules', async () => {
  const root = JSON.parse(read('package.json')).scripts;
  const web = JSON.parse(read('apps/web/package.json'));
  const words = (command) => command.trim().split(/\s+/);
  assert.deepEqual(words(web.scripts.build), ['next', 'build']);
  assert.equal(web.scripts.prebuild, undefined);
  assert.deepEqual(words(root.prebuild), ['node', 'scripts/deploy-production-migrations.mjs']);
  assert.deepEqual(root.build.split('&&').map(words), [
    ['npm', 'run', 'prisma:generate'],
    ['npm', 'run', 'build', '-w', '@onboarding/shared'],
    ['npm', 'run', 'build', '-w', web.name],
  ]);
  const commands = [];
  const imports = {
    './legacy-prisma-baseline.mjs': {
      adoptLegacyMigrationHistoryIfNeeded: () => {
        commands.push(['baseline']);
        return {};
      },
    },
    'node:child_process': {
      spawn(command, args) {
        commands.push([command, ...args]);
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('exit', 0));
        return child;
      },
    },
  };
  const prepare = (env, args) =>
    isolated('scripts/deploy-production-migrations.mjs', imports, env, args);
  await prepare({ VERCEL: '1', VERCEL_ENV: 'preview' });
  const production = { VERCEL: '1', VERCEL_ENV: 'production' };
  await assert.rejects(prepare(production));
  assert.deepEqual(commands, []);
  const deployment = { ...production, DATABASE_URL: 'offline-only' };
  for (const profile of ['standard', 'hobby']) {
    commands.length = 0;
    await prepare({ ...deployment, DEPLOYMENT_PROFILE: profile });
    assert.deepEqual(commands, [
      ['baseline'],
      ['npm', 'run', 'db:migrate:deploy'],
      ['npm', 'run', 'prisma:generate'],
      ['npm', 'run', 'rag:schedules:sync'],
    ]);
  }
  await prepare({ ...deployment, DEPLOYMENT_PROFILE: 'hobby' }, ['--config', 'custom.json']);
  assert.deepEqual(commands.at(-1), [
    'npm',
    'run',
    'rag:schedules:sync',
    '--',
    '--config',
    'custom.json',
  ]);
});
