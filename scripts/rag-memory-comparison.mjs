/**
 * OA 289. From the repository root with local dependencies and b7a400b available,
 * run `node scripts/rag-memory-comparison.mjs --check`. Omit --check for a report
 * without a regression gate. Exit 1 means a current mismatch or regression.
 * Exit 2 means the comparison could not be validated.
 *
 * Both revisions use the current synthetic fixture and scoring contract. The
 * baseline predates that contract. Observe Chat/Ask at the provider boundary
 * with empty retrieval and a fixed reply. Raw question hits measure delivery
 * of the original text separately from valid structured question hits.
 *
 * Reference run on 15 cases (fixture SHA-256 prefix 2436d37bf413, LF endings)
 * matched 2 baseline and 15 working-tree cases. Both delivered all four target
 * questions, the former as raw history. The scores do not measure answer
 * quality or isolate the effect of any one change between the revisions.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const revision = 'b7a400bbad7f5baf994e29b4dc39ce98979bd353';
const server = 'apps/web/src/server/';
const services = [
  'modules/chat/chat.service.ts',
  'modules/ask/ask.service.ts',
  'sessionRepository.ts',
  'logService.ts',
  'sourceLinkService.ts',
  'core/errors/aiFailure.ts',
  'modules/assistant/assistantResponse.ts',
  'core/policies/assistantOutputPolicy.ts',
];
const policy = 'apps/web/src/lib/assistantResponsePolicy.ts';

function read(path) {
  return readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n');
}

function snapshot(dir) {
  for (const path of [...services.map((name) => server + name), policy]) {
    const data = execFileSync('git', ['show', revision + ':' + path], {
      cwd: root,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data, { flag: 'wx' });
  }
}

function removeSnapshot(parent, dir) {
  const resolved = realpathSync(dir);
  if (dirname(resolved) !== parent || resolved !== dir) throw new Error();
  rmSync(resolved, { recursive: true, force: true });
}

async function bundle(dir, contents, outfile) {
  await build({
    stdin: { contents, resolveDir: dir, loader: 'ts' },
    platform: 'node',
    format: 'esm',
    bundle: true,
    outfile,
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href);
}

const entry = [
  "export { ChatService } from './apps/web/src/server/modules/chat/chat.service';",
  "export { AskService } from './apps/web/src/server/modules/ask/ask.service';",
  "export { InMemorySessionRepository, SessionNotFoundError } from './apps/web/src/server/sessionRepository';",
  "export { NoopLogService } from './apps/web/src/server/logService';",
  "export { UNSUPPORTED_INFORMATION_RESPONSE } from './apps/web/src/lib/assistantResponsePolicy';",
].join('\n');

// The runner has no public library exports. Keep its fixture parser, session
// construction, fixed clock and ranker intact. Bind only its two dependencies.
function evaluator(source) {
  const start = source.indexOf('const now = Date.parse(');
  const end = source.indexOf('\ntry {', start);
  if (start < 0 || end <= start) throw new Error();
  return [
    "import { z } from 'zod';",
    "import { isDeepStrictEqual } from 'node:util';",
    'export function bind(InMemorySessionRepository, readAssistantMemory) {',
    source.slice(start, end),
    'return { parseExamples, replay, now };',
    '}',
  ].join('\n');
}

async function measure(api, bind, fixture) {
  const counts = {
    passed: 0,
    emptyPassed: 0,
    providerCalls: 0,
    denied: 0,
    questionHits: 0,
    preferenceHits: 0,
    rawTurns: 0,
    rawQuestionHits: 0,
    rawAssistantTurns: 0,
  };
  const rows = [];
  const passed = [];
  let observed = [];
  const rag = {
    async retrieve(query) {
      return { query, sources: [], knowledgeBaseSources: [], webSources: [] };
    },
  };
  const answers = {
    async answer(request) {
      // The old implementation appends the new turn to this same array later.
      observed.push(structuredClone(request.chatHistory ?? []));
      return { kind: 'unsupported', subject: 'information' };
    },
  };
  const logs = new api.NoopLogService();
  const { parseExamples, replay, now } = bind(
    api.InMemorySessionRepository,
    async (sessions, { ownerId, sessionId, currentMessage }) => {
      let text;
      try {
        if (sessionId === undefined) {
          const ask = new api.AskService(
            rag,
            answers,
            logs,
            undefined,
            undefined,
            undefined,
            sessions,
          );
          text = (await ask.ask({ question: currentMessage, webSearchEnabled: false }, ownerId))
            .answer;
        } else {
          const chat = new api.ChatService(sessions, rag, answers, logs);
          const reply = await chat.chat(
            sessionId,
            { sessionId, message: currentMessage, webSearchEnabled: false },
            ownerId,
          );
          text = reply.message.content;
        }
      } catch (error) {
        if (!(error instanceof api.SessionNotFoundError) || observed.length) throw error;
        counts.denied++;
        return { status: 'unavailable', preferences: {}, chatHistory: [] };
      }
      if (text !== api.UNSUPPORTED_INFORMATION_RESPONSE || observed.length !== 1) throw new Error();
      counts.providerCalls++;
      const [chatHistory] = observed;
      const first = chatHistory[0];
      const preferences =
        first?.id === 'memory-preferences' ? JSON.parse(first.content).replyPreferences : {};
      return { status: 'ready', preferences, chatHistory };
    },
  );

  const originalNow = Date.now;
  try {
    Date.now = () => now;
    for (const {
      id,
      input,
      metadata: { expectedIds },
    } of parseExamples(fixture)) {
      observed = [];
      const rankedIds = await replay(input);
      rows.push({ id, expectedIds, rankedIds });
      if (isDeepStrictEqual([...rankedIds].sort(), [...expectedIds].sort())) {
        passed.push(id);
        counts.passed++;
        if (!expectedIds.length) counts.emptyPassed++;
      }
      for (const key of expectedIds) {
        if (rankedIds.includes(key))
          counts[key.startsWith('p') ? 'preferenceHits' : 'questionHits']++;
      }
      // Raw user questions can carry useful context even when the exact envelope
      // is wrong. Report those separately without treating raw turns as safe.
      for (const item of observed[0] ?? []) {
        const match = /^turn-(\d+)$/.exec(item.id);
        if (!match) continue;
        counts.rawTurns++;
        if (item.role === 'assistant') counts.rawAssistantTurns++;
        const turn = input.turns[Number(match[1])];
        if (
          input.target === 'current' &&
          item.role === 'user' &&
          turn?.scope === 'current' &&
          turn.role === 'user' &&
          turn.text === item.content &&
          turn.alias &&
          expectedIds.includes(turn.alias)
        )
          counts.rawQuestionHits++;
      }
    }
  } finally {
    Date.now = originalNow;
  }
  return { counts, rows, passed };
}

async function compare(dir) {
  const fixture = read('scripts/fixtures/onboarding-memory.jsonl');
  const scorer = read('scripts/rag-evaluate-memory.ts');
  const official = JSON.parse(
    execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/rag-evaluate-memory.ts', '--stdin'],
      {
        cwd: root,
        input: fixture,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15000,
      },
    ),
  );
  const historical = join(dir, 'historical');
  snapshot(historical);
  const { bind } = await bundle(root, evaluator(scorer), join(dir, 'evaluation.mjs'));
  const baseline = await measure(
    await bundle(historical, entry, join(dir, 'before.mjs')),
    bind,
    fixture,
  );
  const current = await measure(await bundle(root, entry, join(dir, 'after.mjs')), bind, fixture);
  if (!isDeepStrictEqual(current.rows, official)) throw new Error();
  const keys = official.flatMap((row) => row.expectedIds);
  const digest = (text) => createHash('sha256').update(text).digest('hex');
  return {
    revision,
    fixtureSha256: digest(fixture),
    evaluatorSha256: digest(scorer),
    cases: official.length,
    emptyCases: official.filter((row) => !row.expectedIds.length).length,
    expectedQuestions: keys.filter((key) => key.startsWith('q')).length,
    expectedPreferences: keys.filter((key) => key.startsWith('p')).length,
    baseline: baseline.counts,
    current: current.counts,
    comparison: {
      improved: current.passed.filter((id) => !baseline.passed.includes(id)),
      regressed: baseline.passed.filter((id) => !current.passed.includes(id)),
    },
  };
}

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--check')) throw new Error();
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'oa-memory-'));
  let report;
  try {
    report = await compare(dir);
  } finally {
    removeSnapshot(parent, dir);
  }
  process.stdout.write(JSON.stringify(report) + '\n');
  if (args.length && (report.current.passed !== report.cases || report.comparison.regressed.length))
    process.exitCode = 1;
} catch {
  console.error(
    'Offline memory comparison failed. Verify the pinned commit, local dependencies and evaluator. Only --check is supported.',
  );
  process.exitCode = 2;
}
