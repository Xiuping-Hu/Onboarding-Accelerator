import { createInterface } from 'node:readline';

/** @template {object} T @param {T} groups @param {unknown} key @returns {key is keyof T} */
function isGroup(groups, key) {
  return typeof key === 'string' && Object.hasOwn(groups, key);
}

/** @template T,U @param {Record<string, T>} groups @param {(value: T) => U} summarize */
function summarizeGroups(groups, summarize) {
  return Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, summarize(value)]));
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is number} */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {number} total @param {number} count */
function ratio(total, count) {
  return count ? total / count : null;
}

/** @param {number} hit @param {number} miss @param {number} coalesced */
function cacheRates(hit, miss, coalesced) {
  const lookups = hit + miss;
  const eligible = lookups + coalesced;
  return { eligible, hitRate: ratio(hit, lookups), reuseRate: ratio(hit + coalesced, eligible) };
}

function answerCounts() {
  return { hit: 0, miss: 0, coalesced: 0, bypass: 0 };
}

/** @param {ReturnType<typeof answerCounts>} byStatus */
function summarizeAnswers(byStatus) {
  const { hit, miss, coalesced, bypass } = byStatus;
  const rates = cacheRates(hit, miss, coalesced);
  return { events: rates.eligible + bypass, byStatus, ...rates };
}

function answerTiming() {
  return {
    untimed: 0,
    completed: 0,
    failed: 0,
    durations: samples(),
    pairedDurations: samples(),
    retrievalDurations: samples(),
    byVectorStatus: { ...answerCounts(), failed: 0, mixed: 0, none: 0, unknown: 0 },
  };
}

/** @param {ReturnType<typeof answerTiming>} timing */
function summarizeTiming({ durations, pairedDurations, retrievalDurations, ...counts }) {
  return {
    ...counts,
    paired: pairedDurations.length,
    unpaired: counts.untimed + durations.length - pairedDurations.length,
    durationMs: percentiles(durations),
    pairedDurationMs: percentiles(pairedDurations),
    retrievalDurationMs: percentiles(retrievalDurations),
  };
}

/** @returns {number[]} */
function samples() {
  return [];
}

/** @param {number[]} values */
function percentiles(values) {
  values.sort((a, b) => a - b);
  const count = values.length;
  /** @param {number} p */
  const rank = (p) => values[Math.ceil((p * count) / 100) - 1] ?? null;
  return { count, p50: rank(50), p95: rank(95), p99: rank(99) };
}

function stepStats() {
  return {
    completed: 0,
    failed: 0,
    skipped: 0,
    durations: samples(),
    sourceCount: 0,
    emptyResults: 0,
    scoreCount: 0,
    scoreSums: samples(),
  };
}

/** @param {ReturnType<typeof stepStats>} stats */
function summarizeSteps({ durations, scoreSums, ...stats }) {
  // Sum in a fixed order so replaying out-of-order JSONL gives the same mean.
  const sum = scoreSums.sort((a, b) => a - b).reduce((total, score) => total + score, 0);
  const mean = ratio(sum, stats.scoreCount);
  return {
    ...stats,
    failureRate: ratio(stats.failed, durations.length),
    durationMs: percentiles(durations),
    meanScore: mean === null ? null : Number(mean.toFixed(15)),
  };
}

function tokenStats() {
  return { events: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

/** @param {ReturnType<typeof tokenStats>} stats */
function summarizeUsage({ events, inputTokens, outputTokens, totalTokens }) {
  return {
    events,
    inputTokens: events ? inputTokens : null,
    outputTokens: events ? outputTokens : null,
    totalTokens: events ? totalTokens : null,
    meanTotalTokens: ratio(totalTokens, events),
  };
}

/** @param {ReturnType<typeof comparisonData>} [comparison] */
function createReport(comparison) {
  const lines = { total: 0, accepted: 0, ignored: 0, unknown: 0, malformed: 0 };
  // These fixed groups also validate the log enums. Never create keys from input.
  const retrieval = stepStats();
  let scoreMagnitude = 0;
  const byTool = {
    seed_knowledge: stepStats(),
    vector_knowledge: stepStats(),
    input_adapter: stepStats(),
    web_search: stepStats(),
  };
  const cache = { hit: samples(), miss: samples(), coalesced: samples(), bypass: samples() };
  const answers = answerCounts();
  const answersByOperation = { ask: answerCounts(), chat: answerCounts() };
  const timing = answerTiming();
  const timingByStatus = {
    hit: answerTiming(),
    miss: answerTiming(),
    coalesced: answerTiming(),
    bypass: answerTiming(),
  };
  const timingByOperation = { ask: answerTiming(), chat: answerTiming() };
  const tokens = tokenStats();
  const byOperation = { ask: tokenStats(), chat: tokenStats() };
  const aiFailures = {
    events: 0,
    byOperation: { ask: 0, chat: 0 },
    byStage: {
      retrieval: 0,
      provider_configuration: 0,
      provider_request: 0,
      provider_timeout: 0,
      output_parse: 0,
      output_validation: 0,
      citation_validation: 0,
      source_resolution: 0,
    },
  };

  /** @param {Record<string, unknown>} event */
  function recordStep(event) {
    const { tool, status, cacheStatus, cacheHit, durationMs, sourceCount, similarityScores } =
      event;
    if (
      !isGroup(byTool, tool) ||
      (status !== 'completed' && status !== 'failed' && status !== 'skipped') ||
      !isGroup(cache, cacheStatus) ||
      cacheHit !== (cacheStatus === 'hit') ||
      !isCount(durationMs) ||
      !isCount(sourceCount) ||
      !Number.isSafeInteger(retrieval.sourceCount + sourceCount) ||
      !Array.isArray(similarityScores) ||
      similarityScores.length > sourceCount
    ) {
      return false;
    }

    let scoreSum = 0;
    for (const score of similarityScores) {
      if (!Number.isFinite(score)) return false;
      scoreSum += score;
    }
    // Bound every tool's subtotal before changing any counters, even after sorting.
    const nextMagnitude = scoreMagnitude + Math.abs(scoreSum);
    if (!Number.isFinite(nextMagnitude)) return false;
    if (status === 'completed') scoreMagnitude = nextMagnitude;

    // Keep the same overflow guards in both modes without storing a second
    // distribution of every duration and score in comparison mode.
    if (comparison) {
      if (status === 'completed') retrieval.sourceCount += sourceCount;
      observe(
        comparison.steps,
        { tool, status, cacheStatus },
        status === 'skipped' ? undefined : durationMs,
      );
      return true;
    }
    for (const stats of [retrieval, byTool[tool]]) {
      stats[status]++;
      if (status === 'skipped') continue;
      stats.durations.push(durationMs);
      if (status === 'failed') continue;
      stats.sourceCount += sourceCount;
      if (!sourceCount) stats.emptyResults++;
      stats.scoreCount += similarityScores.length;
      if (similarityScores.length) stats.scoreSums.push(scoreSum);
    }
    if (tool === 'vector_knowledge' && status === 'completed') {
      cache[cacheStatus].push(durationMs);
    }
    return true;
  }

  /** @param {Record<string, unknown>} event */
  function recordUsage({ operation, usage }) {
    if (!isGroup(byOperation, operation) || !isRecord(usage)) return false;
    const { inputTokens, outputTokens, totalTokens } = usage;
    if (
      !isCount(inputTokens) ||
      !isCount(outputTokens) ||
      !isCount(totalTokens) ||
      !Number.isSafeInteger(tokens.inputTokens + inputTokens) ||
      !Number.isSafeInteger(tokens.outputTokens + outputTokens) ||
      !Number.isSafeInteger(tokens.totalTokens + totalTokens)
    ) {
      return false;
    }
    for (const stats of [tokens, byOperation[operation]]) {
      stats.events++;
      stats.inputTokens += inputTokens;
      stats.outputTokens += outputTokens;
      stats.totalTokens += totalTokens;
    }
    if (comparison) {
      const seen = comparison.models[operation];
      const name = usage.model;
      if (typeof name !== 'string' || !name.trim() || name.trim() !== name || name.length > 256)
        seen.missing = true;
      else {
        if (seen.first && name !== seen.first) seen.mixed = true;
        seen.first ||= name;
        if (name === 'local-estimate') seen.localEstimate = true;
      }
    }
    return true;
  }

  /** @param {Record<string, unknown>} event */
  function recordAnswer({ operation, cacheStatus, status, durationMs, retrieval: pair }) {
    if (!isGroup(answersByOperation, operation) || !isGroup(answers, cacheStatus)) return false;
    const groups = comparison
      ? []
      : [timing, timingByStatus[cacheStatus], timingByOperation[operation]];
    // A loose duration field was ignored by the legacy decision-only format.
    if (status === undefined && pair === undefined) {
      for (const group of groups) group.untimed++;
      if (comparison)
        observe(comparison.answers, {
          operation,
          cacheStatus,
          status: 'untimed',
          vectorCacheStatus: 'unpaired',
        });
    } else {
      if ((status !== 'completed' && status !== 'failed') || !isCount(durationMs)) return false;
      let vectorCacheStatus = 'unpaired';
      let retrievalMs;
      // Only measurements embedded by the caller belong together. IDs, timestamps
      // and neighboring retrieval lines carry no correlation information here.
      if (pair !== undefined) {
        if (
          !isRecord(pair) ||
          !isCount(pair.durationMs) ||
          !isGroup(timing.byVectorStatus, pair.vectorCacheStatus)
        )
          return false;
        for (const group of groups) {
          group.pairedDurations.push(durationMs);
          group.retrievalDurations.push(pair.durationMs);
          group.byVectorStatus[pair.vectorCacheStatus]++;
        }
        vectorCacheStatus = pair.vectorCacheStatus;
        retrievalMs = pair.durationMs;
      }
      for (const group of groups) {
        group[status]++;
        group.durations.push(durationMs);
      }
      if (comparison)
        observe(
          comparison.answers,
          { operation, cacheStatus, status, vectorCacheStatus },
          durationMs,
          retrievalMs,
        );
    }
    answers[cacheStatus]++;
    answersByOperation[operation][cacheStatus]++;
    return true;
  }

  /** @param {unknown} event */
  function record(event) {
    if (!isRecord(event) || typeof event.type !== 'string' || !event.type.trim()) {
      return 'malformed';
    }
    switch (event.type) {
      case 'retrieval':
        return recordStep(event) ? 'accepted' : 'malformed';
      case 'answer_cache':
        return recordAnswer(event) ? 'accepted' : 'malformed';
      case 'ai_usage':
        return recordUsage(event) ? 'accepted' : 'malformed';
      case 'ai_failure': {
        const { operation, stage } = event;
        if (!isGroup(aiFailures.byOperation, operation) || !isGroup(aiFailures.byStage, stage)) {
          return 'malformed';
        }
        aiFailures.events++;
        aiFailures.byOperation[operation]++;
        aiFailures.byStage[stage]++;
        return 'accepted';
      }
      case 'request':
        return typeof event.method === 'string' &&
          typeof event.path === 'string' &&
          isCount(event.statusCode) &&
          isCount(event.durationMs)
          ? 'ignored'
          : 'malformed';
      case 'error':
        return typeof event.message === 'string' ? 'ignored' : 'malformed';
      default:
        return 'unknown';
    }
  }

  /** @param {unknown} event */
  function accept(event) {
    lines.total++;
    lines[record(event)]++;
  }

  function summarize() {
    return {
      lines,
      retrieval: {
        ...summarizeSteps(retrieval),
        byTool: summarizeGroups(byTool, summarizeSteps),
      },
      vectorCache: {
        ...cacheRates(cache.hit.length, cache.miss.length, cache.coalesced.length),
        byStatus: summarizeGroups(cache, percentiles),
      },
      answerCache: {
        ...summarizeAnswers(answers),
        byOperation: summarizeGroups(answersByOperation, summarizeAnswers),
        timing: {
          ...summarizeTiming(timing),
          byStatus: summarizeGroups(timingByStatus, summarizeTiming),
          byOperation: summarizeGroups(timingByOperation, summarizeTiming),
        },
      },
      aiFailures,
      aiUsage: {
        ...summarizeUsage(tokens),
        byOperation: summarizeGroups(byOperation, summarizeUsage),
      },
    };
  }
  return { accept, summarize, lines, aiFailures, usage: byOperation };
}

function comparisonData() {
  const model = () => ({ first: '', mixed: false, missing: false, localEstimate: false });
  /** @returns {Map<string,{group:Record<string,string>, events:number, durations:number[], retrieval:number[]}>} */
  const measurements = () => new Map();
  return {
    answers: measurements(),
    steps: measurements(),
    models: { ask: model(), chat: model() },
  };
}

/**
 * Group only the fixed enums validated above. A legacy decision has no timing,
 * even if its input contained an unrelated extra duration field.
 * @param {ReturnType<typeof comparisonData>['answers']} groups
 * @param {Record<string,string>} group
 * @param {number} [duration]
 * @param {number} [retrieval]
 */
function observe(groups, group, duration, retrieval) {
  const key = JSON.stringify(group);
  const entry = groups.get(key) ?? { group, events: 0, durations: samples(), retrieval: samples() };
  entry.events++;
  if (duration !== undefined) entry.durations.push(duration);
  if (retrieval !== undefined) entry.retrieval.push(retrieval);
  groups.set(key, entry);
}

/** @param {Record<string,unknown>} marker */
function createWindow(marker) {
  const { window, cohort, configuration, usageBasis = 'unknown' } = marker;
  if (
    (window !== 'baseline' && window !== 'current') ||
    (usageBasis !== 'reported' && usageBasis !== 'estimated' && usageBasis !== 'unknown') ||
    Object.keys(marker).some(
      (key) => !['type', 'window', 'cohort', 'configuration', 'usageBasis'].includes(key),
    )
  )
    throw new Error();
  for (const tag of [configuration, cohort])
    if (tag !== undefined && (typeof tag !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tag)))
      throw new Error();
  const data = comparisonData();
  return { window, cohort, configuration, usageBasis, data, report: createReport(data) };
}

/**
 * @param {ReturnType<typeof percentiles>} a
 * @param {ReturnType<typeof percentiles>} b
 * @param {boolean} allowed
 */
function change(a, b, allowed) {
  if (
    !allowed ||
    a.p50 === null ||
    b.p50 === null ||
    a.p95 === null ||
    b.p95 === null ||
    a.p99 === null ||
    b.p99 === null
  )
    return null;
  return { p50: b.p50 - a.p50, p95: b.p95 - a.p95, p99: b.p99 - a.p99 };
}

/**
 * @param {ReturnType<typeof createWindow>} before
 * @param {ReturnType<typeof createWindow>} after
 */
function compareWindows(before, after) {
  const first = before.report;
  const second = after.report;
  if (!first.lines.accepted || !second.lines.accepted) throw new Error();
  /** @type {string[]} */
  const blockedBy = [];
  for (const field of /** @type {const} */ (['cohort', 'configuration'])) {
    if (!before[field] || !after[field]) blockedBy.push(field + '_unknown');
    else if (before[field] !== after[field]) blockedBy.push(field + '_changed');
  }
  if ([first, second].some((s) => s.lines.malformed || s.lines.unknown))
    blockedBy.push('invalid_lines');

  /** @param {'ask'|'chat'} operation */
  function tokenComparison(operation) {
    const a = before.data.models[operation];
    const b = after.data.models[operation];
    const baseline = summarizeUsage(first.usage[operation]);
    const current = summarizeUsage(second.usage[operation]);
    const modelEvidence =
      a.mixed || b.mixed
        ? 'mixed'
        : a.first && b.first && a.first !== b.first
          ? 'changed'
          : a.missing || b.missing || !a.first || !b.first
            ? 'unknown'
            : 'same';
    const modelDrift = modelEvidence === 'changed' || modelEvidence === 'mixed';
    const reasons = [...blockedBy];
    if (modelEvidence !== 'same') reasons.push('model_' + modelEvidence);
    if (before.usageBasis === 'unknown' || after.usageBasis === 'unknown')
      reasons.push('usage_basis_unknown');
    else if (before.usageBasis !== after.usageBasis) reasons.push('usage_basis_changed');
    if (
      (a.localEstimate && before.usageBasis === 'reported') ||
      (b.localEstimate && after.usageBasis === 'reported')
    )
      reasons.push('estimate_conflict');
    const delta =
      !reasons.length && baseline.meanTotalTokens !== null && current.meanTotalTokens !== null
        ? { meanTotalTokens: current.meanTotalTokens - baseline.meanTotalTokens }
        : null;
    return { modelEvidence, modelDrift, blockedBy: reasons, baseline, current, delta };
  }
  const usage = { ask: tokenComparison('ask'), chat: tokenComparison('chat') };

  /** @param {'steps'|'answers'} kind */
  function groups(kind) {
    const left = before.data[kind],
      right = after.data[kind];
    return [...new Set([...left.keys(), ...right.keys()])].sort().map((key) => {
      const a = left.get(key),
        b = right.get(key);
      const entry = a ?? b;
      if (!entry) throw new Error();
      const { group } = entry;
      const allowed = !blockedBy.length;
      const x = percentiles(a?.durations ?? []),
        y = percentiles(b?.durations ?? []);
      const eventsA = a?.events ?? 0,
        eventsB = b?.events ?? 0;
      if (kind === 'steps')
        return {
          ...group,
          baseline: { events: eventsA, durationMs: x },
          current: { events: eventsB, durationMs: y },
          delta: { durationMs: change(x, y, allowed) },
        };
      const modelDrift = isGroup(usage, group.operation) && usage[group.operation].modelDrift;
      const firstRetrieval = percentiles(a?.retrieval ?? []),
        secondRetrieval = percentiles(b?.retrieval ?? []);
      const generationPath =
        group.status === 'untimed'
          ? 'unknown'
          : group.cacheStatus === 'hit'
            ? 'reused'
            : group.cacheStatus === 'coalesced'
              ? 'waited'
              : 'requested';
      return {
        ...group,
        generationPath,
        modelDrift,
        baseline: { events: eventsA, compositionMs: x, retrievalMs: firstRetrieval },
        current: { events: eventsB, compositionMs: y, retrievalMs: secondRetrieval },
        delta: {
          compositionMs: change(x, y, allowed && !modelDrift),
          retrievalMs: change(firstRetrieval, secondRetrieval, allowed && !modelDrift),
        },
      };
    });
  }

  return {
    mode: 'comparison',
    blockedBy,
    baseline: { lines: first.lines, aiFailures: first.aiFailures, usageBasis: before.usageBasis },
    current: { lines: second.lines, aiFailures: second.aiFailures, usageBasis: after.usageBasis },
    answers: groups('answers'),
    steps: groups('steps'),
    usage,
  };
}

/** @param {boolean} compare */
async function report(compare) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  /** @type {Map<string,ReturnType<typeof createWindow>>} */
  const windows = new Map();
  let active = compare ? undefined : createReport();
  for await (const raw of input) {
    const line = raw.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      event = undefined;
    }
    if (compare && isRecord(event) && event.type === 'comparison_window') {
      const window = createWindow(event);
      if (windows.has(window.window)) throw new Error();
      windows.set(window.window, window);
      active = window.report;
      continue;
    }
    if (!active) throw new Error();
    active.accept(event);
  }
  if (!compare && active) return active.summarize();
  const baseline = windows.get('baseline'),
    current = windows.get('current');
  if (!baseline || !current) throw new Error();
  return compareWindows(baseline, current);
}

const args = process.argv.slice(2);
if (
  new Set(args).size !== args.length ||
  args.some((arg) => arg !== '--stdin' && arg !== '--compare')
) {
  console.error('Expected JSONL on standard input. Use --stdin and optionally --compare.');
  process.exitCode = 1;
} else {
  try {
    process.stdout.write(JSON.stringify(await report(args.includes('--compare'))) + '\n');
  } catch {
    console.error('Unable to process the input stream. Check the JSONL and comparison headers.');
    process.exitCode = 1;
  }
}
