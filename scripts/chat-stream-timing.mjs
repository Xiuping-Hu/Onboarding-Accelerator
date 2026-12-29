import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const unregister = register({
  tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
});
const [
  { sendChat },
  { decodeEventStream },
  { InMemorySessionRepository },
  { SourceLinkService },
  { createChatController },
  { ChatService },
  { createSessionController },
  { SessionService },
] = await Promise.all([
  import('../apps/web/src/features/workspace/api.ts'),
  import('../packages/assistant-sdk/index.ts'),
  import('../apps/web/src/server/sessionRepository.ts'),
  import('../apps/web/src/server/sourceLinkService.ts'),
  import('../apps/web/src/server/modules/chat/chat.controller.ts'),
  import('../apps/web/src/server/modules/chat/chat.service.ts'),
  import('../apps/web/src/server/modules/sessions/session.controller.ts'),
  import('../apps/web/src/server/modules/sessions/session.service.ts'),
]).finally(unregister);

const owner = 'fixture-owner';
const question = { message: 'Where do I start?', webSearchEnabled: false };
const content = 'Read the handbook. 📚';
const source = { id: 'fixture-source', title: 'Handbook', excerpt: content };

// A second decoder timestamps observable protocol events without changing what sendChat reads.
async function observe(body, sample, release) {
  const decoder = new TextDecoder();
  const tapped = body.pipeThrough(
    new TransformStream({
      transform(bytes, controller) {
        // The controller emits each comment in a separate write. The SDK ignores comments.
        if (decoder.decode(bytes) === ': keepalive\n\n') {
          sample.metrics.heartbeatMs = sample.mark('heartbeat');
          release();
        }
        controller.enqueue(bytes);
      },
    }),
  );
  for await (const record of decodeEventStream(tapped)) {
    if (record.event === 'status') {
      assert.deepEqual(JSON.parse(record.data), { status: 'processing' });
      assert.equal(record.id, '');
      sample.metrics.firstFeedbackMs = sample.mark('status');
    } else {
      assert.equal(record.event, 'message');
      assert.equal(record.id, sample.reserved);
      assert.equal(JSON.parse(record.data).message.id, sample.reserved);
      sample.mark('message');
    }
  }
}

function fixture() {
  const samples = new Map();
  const heartbeat = Promise.withResolvers();
  const firstRead = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let arrivals = 0;
  class Sessions extends InMemorySessionRepository {
    async save(session, user) {
      const sample = samples.get(session.id);
      if (sample.timed) {
        if (++arrivals === 2) waiting.resolve();
        await Promise.all([waiting.promise, heartbeat.promise]);
      }
      if (sample.mode === 'timeoutBeforeSave') await firstRead.promise;
      if (sample.mode === 'missingSave') throw new Error('Synthetic save failure');
      const result = await super.save(session, user);
      sample.metrics.saves++;
      sample.metrics.savedMs = sample.mark('saved');
      return result;
    }
  }
  const sessions = new Sessions();
  const links = new SourceLinkService(
    { resolveSource: async (id) => (id === source.id ? source : null) },
    async (user) => (user === owner ? ['all_users'] : []),
  );
  const service = new ChatService(
    sessions,
    {
      retrieve: async (query) => ({
        query,
        sources: [source],
        knowledgeBaseSources: [source],
        webSources: [],
      }),
    },
    {
      answer: async () => ({
        kind: 'answered',
        content,
        citationSegments: [{ markdown: content, sourceIds: [source.id] }],
      }),
    },
    undefined,
    undefined,
    links,
  );
  const chat = createChatController(service);
  const detail = createSessionController(new SessionService(sessions, links));
  const abort = new AbortController();

  async function run(mode) {
    const previousSession = await sessions.create({}, owner);
    const sessionId = previousSession.id;
    const path = '/api/sessions/' + encodeURIComponent(sessionId);
    const timed = mode === 'sse' || mode === 'json';
    const metrics = { posts: 0, reads: 0, saves: 0, heartbeatMs: null, order: [] };
    const mark = (step) => {
      metrics.order.push(step);
      return Math.round((performance.now() - started) * 100) / 100;
    };
    const sample = { mode, timed, metrics, mark };
    samples.set(sessionId, sample);
    let observed;
    let recovering = 0;

    async function transport(url, init) {
      const headers = new Headers(init.headers);
      if (mode === 'json') headers.set('accept', 'application/json');
      const request = new Request(new URL(url, 'https://fixture.invalid'), { ...init, headers });
      const ctx = { request, params: { sessionId }, user: { id: owner }, requestId: mode };
      if (init.method === 'GET') {
        assert.equal(url, path);
        assert.equal(init.cache, 'no-store');
        metrics.reads++;
        const result = await detail.get(ctx);
        assert.equal(result.kind, 'json');
        if (mode === 'timeoutBeforeSave' && metrics.reads === 1) {
          assert.equal(result.body.chatHistory.length, 0);
          firstRead.resolve();
        }
        return Response.json(result.body);
      }
      assert.equal(init.method, 'POST');
      assert.equal(url, path + '/chat');
      assert.equal(++metrics.posts, 1);
      const result = await chat.send(ctx);
      if (mode === 'json') {
        assert.equal(result.kind, 'json');
        assert.equal(result.headers?.['x-assistant-message-id'], undefined);
        mark('json');
        return Response.json(result.body);
      }
      assert.equal(result.kind, 'stream');
      sample.reserved = result.headers['x-assistant-message-id'];
      assert.ok(sample.reserved);
      if (mode === 'sse') {
        const [client, monitor] = result.body.tee();
        observed = observe(monitor, sample, heartbeat.resolve);
        observed.catch((error) => abort.abort(error));
        return new Response(client, { headers: result.headers });
      }

      // Keep the real handshake. Only the local transport loses the terminal record.
      const reader = result.body.getReader();
      const status = await reader.read();
      assert.equal(status.done, false);
      if (mode === 'lostFinal') {
        const terminal = new TextDecoder().decode((await reader.read()).value);
        assert.ok(terminal.endsWith('id: ' + sample.reserved + '\n\n'));
      }
      await reader.cancel();
      if (mode === 'timeoutBeforeSave') {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(status.value);
          },
          pull(controller) {
            controller.error(new DOMException('Transport timeout', 'TimeoutError'));
          },
        });
        return new Response(body, { headers: result.headers });
      }
      return new Response(status.value, { headers: result.headers });
    }

    const started = performance.now();
    const delivery = sendChat(
      { sessionId, ...question },
      {
        // A broken fixture must fail outright. Simulated failures occur in the body reader.
        fetch: async (...args) => {
          try {
            return await transport(...args);
          } catch (error) {
            abort.abort(error);
            throw error;
          }
        },
        previousSession,
        signal: abort.signal,
        onRecovering: () => {
          recovering++;
        },
      },
    );
    let confirmed = false;
    if (mode === 'missingSave') {
      await assert.rejects(delivery, /No confirmed reply/);
      assert.equal((await sessions.get(sessionId, owner)).chatHistory.length, 0);
    } else {
      const response = await delivery;
      metrics.terminalMs = mark('confirmed');
      await observed;
      if (mode === 'json') metrics.firstFeedbackMs = metrics.terminalMs;
      const saved = await sessions.get(sessionId, owner);
      assert.equal(response.session.id, sessionId);
      assert.equal(response.message.content, content);
      assert.equal(response.sources[0]?.id, source.id);
      assert.equal(saved.revision, 1);
      assert.equal(saved.chatHistory.length, 2);
      assert.equal(saved.chatHistory[0].content, question.message);
      assert.equal(saved.chatHistory.at(-1).id, response.message.id);
      if (mode !== 'json') assert.equal(response.message.id, sample.reserved);
      confirmed = true;
    }
    assert.equal(recovering, timed ? 0 : 1);
    assert.equal(metrics.posts, 1);
    assert.equal(metrics.saves, confirmed ? 1 : 0);
    if (!timed) {
      const { posts, reads, saves } = metrics;
      assert.equal(reads, { lostFinal: 1, timeoutBeforeSave: 2, missingSave: 4 }[mode]);
      return { posts, reads, saves, confirmed };
    }
    assert.equal(metrics.reads, 0);
    assert.deepEqual(
      metrics.order,
      mode === 'json'
        ? ['saved', 'json', 'confirmed']
        : ['status', 'heartbeat', 'saved', 'message', 'confirmed'],
    );
    return metrics;
  }

  function close() {
    abort.abort();
    waiting.resolve();
    heartbeat.resolve();
    firstRead.resolve();
  }
  return { run, close };
}

export async function measureChatTiming() {
  const { run, close } = fixture();
  async function measure() {
    const [sse, json] = await Promise.all([run('sse'), run('json')]);
    const recovery = {};
    for (const mode of ['lostFinal', 'timeoutBeforeSave', 'missingSave']) {
      recovery[mode] = await run(mode);
    }
    return { mode: 'synthetic-in-memory', sse, json, recovery };
  }
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Measurement deadline exceeded.')), 30_000);
  });
  try {
    return await Promise.race([measure(), deadline]);
  } finally {
    clearTimeout(timer);
    close();
  }
}

if (import.meta.main) {
  if (process.argv.length !== 2) {
    console.error('Usage: node scripts/chat-stream-timing.mjs');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await measureChatTiming()));
    } catch {
      console.error('Synthetic chat timing check failed.');
      process.exitCode = 1;
    }
  }
}
