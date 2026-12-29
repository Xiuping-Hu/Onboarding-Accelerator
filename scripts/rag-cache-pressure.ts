import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { AiUsageStats, SourceProvenance } from '@onboarding/shared';
import { z } from 'zod';
import { ASSISTANT_FAILURE_RESPONSE } from '@/lib/assistantResponsePolicy';
import type { AnswerProvider } from '@/server/core/ports/answerProvider';
import { NoopLogService, type AiFailureLogInput, type AiUsageLogInput } from '@/server/logService';
import { AskService } from '@/server/modules/ask/ask.service';
import { GroundedAnswerCache } from '@/server/modules/assistant/answerCache';
import type { RagRetriever } from '@/server/modules/rag/rag.service';
import { estimateTokenCount } from '@/server/ragIngestion/chunker';

const concurrency = 64;
const ttlMs = 10_000;

function fixture(file: string, id: string): unknown {
  const matches = readFileSync(new URL('./fixtures/' + file, import.meta.url), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
    .filter((row) => row.id === id);
  if (matches.length !== 1) throw new Error('Missing or repeated fixture.');
  return matches[0];
}

function counters() {
  return {
    retrievals: 0,
    providerCalls: 0,
    failures: 0,
    valid: true,
    byStatus: { hit: 0, miss: 0, coalesced: 0, bypass: 0 },
    generated: [] as AiUsageStats[],
    logged: [] as AiUsageLogInput[],
  };
}

async function pressure() {
  const text = z.string().trim().min(1);
  const example = z
    .object({ input: z.object({ question: text }), expectedOutput: text })
    .parse(fixture('onboarding-vector.jsonl', 'vpn-short'));
  const document = z
    .object({ id: text, title: text, text })
    .parse(fixture('onboarding-vector-documents.jsonl', 'network-setup'));
  const { question } = example.input;
  let version = 'first';
  let now = 0;
  let fail = false;
  let stats = counters();

  // Hold the prompt, source, scopes and passage constant across all identities and revisions.
  const rag: RagRetriever = {
    async retrieve(query, options) {
      stats.retrievals++;
      stats.valid &&=
        query === question && isDeepStrictEqual(options.allowedAccessScopes, ['all_users']);
      const source: SourceProvenance = {
        id: document.id,
        title: document.title,
        excerpt: document.text,
        sourceType: 'knowledge_base',
        metadata: { sourceVersionId: version },
      };
      return { query, sources: [source], knowledgeBaseSources: [source], webSources: [] };
    },
  };
  const provider: AnswerProvider = {
    async answer({ prompt, sources }) {
      stats.providerCalls++;
      // Let all callers enter the real pending map before finishing this generation.
      await setImmediate();
      if (fail) throw new Error('Synthetic provider failure.');
      const source = sources[0]!;
      const content = source.excerpt.split('\n\n').at(-1)!.trim();
      const inputTokens = estimateTokenCount(prompt + '\n\n' + source.excerpt);
      const outputTokens = estimateTokenCount(content);
      const usage = {
        model: 'local-estimate',
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
      stats.generated.push({ ...usage });
      return {
        kind: 'answered',
        content,
        citationSegments: [{ markdown: content, sourceIds: [source.id] }],
        usage,
      };
    },
  };
  const logs = new (class extends NoopLogService {
    override async recordAiUsage(input: AiUsageLogInput) {
      stats.logged.push(input);
    }
    override async recordAiFailure(input: AiFailureLogInput) {
      stats.failures++;
      stats.valid &&= input.stage === 'provider_request' && input.operation === 'ask';
    }
  })();
  const cache = new GroundedAnswerCache(
    { maxEntries: 16, ttlMs },
    async ({ operation, cacheStatus }) => {
      stats.valid &&= operation === 'ask';
      stats.byStatus[cacheStatus]++;
    },
    () => now,
  );
  const service = new AskService(rag, provider, logs, undefined, undefined, cache);

  async function wave(expectedCalls: number, identities = ['primary']) {
    stats = counters();
    const replies = await Promise.all(
      Array.from({ length: concurrency }, async (_, i) => {
        const identity = identities[i % identities.length]!;
        const start = performance.now();
        const reply = await service.ask({ question, userId: 'untrusted' }, identity);
        return { identity, reply, ms: performance.now() - start };
      }),
    );

    const { retrievals, providerCalls, failures, byStatus, generated, logged } = stats;
    const billed = replies.filter(({ reply }) => reply.usage);
    const expectedUsage = fail ? 0 : expectedCalls;
    const estimatedTokens = logged.reduce((sum, event) => sum + event.usage.totalTokens, 0);
    const correctUsage =
      generated.length === expectedUsage &&
      generated.every((usage) => usage.totalTokens > 0) &&
      isDeepStrictEqual(
        logged.map((event) => event.usage),
        generated,
      ) &&
      isDeepStrictEqual(
        billed.map(({ reply }) => reply.usage),
        generated,
      ) &&
      identities.every((id) => {
        const expected = expectedUsage ? 1 : 0;
        return (
          logged.filter((event) => event.operation === 'ask' && event.userId === id).length ===
            expected && billed.filter(({ identity }) => identity === id).length === expected
        );
      });
    const correctReplies = replies.every(({ reply }) =>
      fail
        ? reply.answer === ASSISTANT_FAILURE_RESPONSE &&
          !reply.sources.length &&
          !reply.citationSegments?.length
        : reply.answer === example.expectedOutput &&
          reply.sources.length === 1 &&
          reply.sources[0]?.id === document.id &&
          reply.sources[0]?.metadata?.sourceVersionId === version &&
          isDeepStrictEqual(reply.citationSegments, [
            { markdown: example.expectedOutput, sourceIds: [document.id] },
          ]),
    );
    const durations = replies.map(({ ms }) => ms).sort((a, b) => a - b);
    const rank = (p: number) =>
      Number(durations[Math.ceil((durations.length * p) / 100) - 1]!.toFixed(3));
    const passed =
      stats.valid &&
      correctReplies &&
      correctUsage &&
      retrievals === concurrency &&
      providerCalls === expectedCalls &&
      failures === (fail ? concurrency : 0) &&
      byStatus.miss === expectedCalls &&
      byStatus.bypass === 0 &&
      byStatus.hit === (expectedCalls ? 0 : concurrency) &&
      byStatus.coalesced === (expectedCalls ? concurrency - expectedCalls : 0);
    return {
      passed,
      requests: replies.length,
      retrievals,
      providerCalls,
      usageResponses: billed.length,
      usageRecords: logged.length,
      estimatedTokens,
      failures,
      byStatus,
      durationMs: { p50: rank(50), p95: rank(95) },
    };
  }

  const cold = await wave(1);
  const warm = await wave(0);
  const isolated = await wave(2, ['second', 'third']);
  now += ttlMs;
  const expired = await wave(1);
  version = 'second';
  const updated = await wave(1);
  version = 'third';
  fail = true;
  const failed = await wave(1);
  fail = false;
  const recovered = await wave(1);
  const warmAfterRecovery = await wave(0);
  const waves = { cold, warm, isolated, expired, updated, failed, recovered, warmAfterRecovery };
  const results = Object.values(waves);
  const sum = (key: 'requests' | 'providerCalls' | 'usageRecords' | 'estimatedTokens') =>
    results.reduce((count, row) => count + row[key], 0);
  return {
    passed: results.every((row) => row.passed),
    concurrency,
    requests: sum('requests'),
    providerCalls: sum('providerCalls'),
    usageRecords: sum('usageRecords'),
    estimatedTokens: sum('estimatedTokens'),
    waves,
  };
}

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== '--check') {
  console.error('Usage: rag-cache-pressure.ts --check');
  process.exitCode = 2;
} else {
  try {
    const report = await pressure();
    process.stdout.write(JSON.stringify(report) + '\n');
    if (!report.passed) process.exitCode = 1;
  } catch {
    console.error('Offline answer cache pressure check failed.');
    process.exitCode = 2;
  }
}
