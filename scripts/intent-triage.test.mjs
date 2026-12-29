import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';

const { clarificationQuestions, refineInput } = await tsImport(
  '../apps/web/src/server/modules/rag-workflows/ragWorkflow.refinement.ts',
  import.meta.url,
);

/** @param {string} message @param {string} [clarification] */
function refine(message, clarification) {
  return refineInput(
    { sessionId: 'local', clientRequestId: 'synthetic', webSearchEnabled: false, message },
    {},
    clarification ? 1 : 0,
    clarification,
  );
}

test('politeness or timing cannot supply a missing action target', () => {
  for (const message of [
    'Kindly publish!',
    'Could you please delete now?',
    'I need you to send.',
    'Will you update the…',
    'Please run it today.',
  ]) {
    const result = refine(message);
    assert.equal(result.intent, 'execute', message);
    assert.equal(result.status, 'needs_input', message);
    assert.ok(result.missingFields.includes('referenced_entity'), message);
  }
  assert.equal(refine('Please publish!', 'now').status, 'needs_input');
  assert.equal(refine('Please publish!', 'it').status, 'needs_input');
  assert.equal(refine('Please publish!', 'the revised memo').status, 'ready');
  const noTarget = refineInput(
    {
      sessionId: 'local',
      clientRequestId: 'synthetic',
      webSearchEnabled: false,
      message: 'Please delete.',
    },
    { recentEntity: { title: 'Annual schedule', evidenceRef: 'local' } },
  );
  assert.equal(noTarget.status, 'needs_input');
  assert.match(clarificationQuestions(noTarget).join(' '), /Which specific document/);
  for (const message of ['Kindly publish the schedule!', 'Could you please update 入职计划?']) {
    const result = refine(message);
    assert.equal(result.intent, 'execute', message);
    assert.equal(result.status, 'ready', message);
  }
  assert.equal(refine('How can I publish the schedule?').intent, 'answer');
  assert.equal(refine('请更新。').status, 'needs_input');
});

test('short department names count only for navigation with their original case', () => {
  for (const message of ['Locate HR!', 'Open IT', 'Show HR.']) {
    const result = refine(message);
    assert.equal(result.intent, 'navigate', message);
    assert.equal(result.status, 'ready', message);
  }
  for (const message of ['Locate It!', 'Open it', 'Locate hr', 'Open TO', 'IT', 'Delete HR.']) {
    assert.equal(refine(message).status, 'needs_input', message);
  }
  assert.equal(refine('Where is the IT help desk?').intent, 'navigate');
});

test('polite navigation gerunds preserve how-to, explanatory and negative controls', () => {
  for (const message of [
    'Do you mind locating the payroll policy?',
    'Would you mind locating IT?',
    'Would you mind showing us 入职手册?',
    'WOULD   YOU MIND FINDING el manual de bienvenida?',
    'Would you mind opening the draft report and writing a summary?',
  ]) {
    const result = refine(message);
    assert.equal(result.intent, 'navigate', message);
    assert.equal(result.status, 'ready', message);
  }
  for (const message of [
    'Would you mind showing me how to update my plan?',
    'Would you mind finding out how to request leave?',
    'Do you mind explaining how to locate 入职手册?',
    'Would you mind not finding the report?',
    'What does finding a document mean?',
    '¿Cómo puedo encontrar el manual?',
  ]) {
    assert.equal(refine(message).intent, 'answer', message);
  }
  assert.equal(refine('Would you mind locating it?').status, 'needs_input');
  assert.equal(refine('Would you mind finding?').status, 'needs_input');
});

/** @param {...string} flags */
function run(...flags) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/intent-triage.ts', ...flags], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 15_000,
  });
}

/** @param {...string} flags */
function report(...flags) {
  const result = run(...flags);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.doesNotMatch(
    result.stdout,
    /handbook|checklist|canonicalRequest|clientRequestId|actorId|sessionId|evidenceRef|[a-f0-9]{64}/i,
  );
  return JSON.parse(result.stdout);
}

/** @param {{changes: Array<{id: string, to: string}>}} trial */
function changedDecisions(trial) {
  return Object.fromEntries(trial.changes.map(({ id, to }) => [id, to]));
}

test('the real refinement and plan distinguish leading requests, compound order and misleading titles', () => {
  const checked = report('--check');
  assert.deepEqual(report(), checked);
  const { summary, rows } = checked;
  assert.equal(summary.pairs, 15);
  assert.equal(summary.cases, 30);
  assert.equal(summary.classified, 27);
  assert.equal(summary.plans, 22);
  assert.equal(summary.defaultDisagreements, 0);
  assert.equal(Object.keys(rows).length, 30);
  assert.equal(summary.failedChecks, 0);
  for (const [name, first, second] of [
    ['howTo', 'answer', 'execute'],
    ['draft', 'navigate', 'draft'],
    ['create', 'draft', 'execute'],
    ['compound', 'navigate', 'draft'],
    ['title', 'answer', 'answer'],
    ['greeting', 'answer', 'answer'],
  ]) {
    assert.equal(rows[name + 'A'].decision, first, name);
    assert.equal(rows[name + 'B'].decision, second, name);
  }
  for (const row of Object.values(rows)) {
    if (['reject', 'clarify'].includes(row.decision)) {
      assert.equal(row.tool, null);
    } else {
      assert.equal(
        row.tool,
        row.intent === 'navigate' ? 'knowledge-map-search' : 'grounded-answer',
      );
      assert.equal(row.impact, 'read_only');
    }
  }
});

test('both real revisions see the same examples and the original misses are fixed', () => {
  const { rows, baseline, comparison, summary } = report('--check');
  assert.equal(comparison.cases, summary.cases);
  assert.equal(comparison.before.correct, 27);
  assert.equal(comparison.before.wrongIntent, 1);
  assert.equal(comparison.before.extraClarifications, 1);
  assert.equal(comparison.before.missedClarifications, 1);
  assert.equal(comparison.before.rejected, 3);
  assert.deepEqual(comparison.after, baseline);
  assert.equal(comparison.gains, 3);
  assert.equal(comparison.losses, 0);
  assert.deepEqual(comparison.changes, [
    { id: 'targetA', from: 'execute', to: 'clarify', expected: 'clarify' },
    { id: 'pronounB', from: 'clarify', to: 'navigate', expected: 'navigate' },
    { id: 'paraphraseB', from: 'answer', to: 'navigate', expected: 'navigate' },
  ]);
  assert.equal(rows.paraphraseA.decision, 'navigate');
  assert.equal(rows.paraphraseB.expected, 'navigate');
  assert.equal(rows.paraphraseB.decision, 'navigate');
  assert.equal(rows.targetA.expected, 'clarify');
  assert.equal(rows.targetA.decision, 'clarify');
  assert.ok(rows.targetA.missingFields.includes('referenced_entity'));
  assert.equal(rows.pronounB.intent, 'navigate');
  assert.equal(rows.pronounB.decision, 'navigate');
  assert.equal(rows.pronounB.terms, 2);
  assert.equal(rows.shortB.terms, 2);
  assert.equal(baseline.correct, 30);
  assert.equal(summary.unexpected, 0);
});

test('the simulated term minimum cannot bypass a missing target', () => {
  const { rows, baseline, sensitivity } = report('--check');
  const [low, same, high] = sensitivity;
  assert.equal(sensitivity.length, 3);
  assert.deepEqual([low.minTerms, same.minTerms, high.minTerms], [1, 2, 3]);
  assert.deepEqual(same.metrics, baseline);
  assert.deepEqual(same.changes, []);
  assert.deepEqual(changedDecisions(low), {
    shortA: 'navigate',
  });
  assert.equal(low.gains, 0);
  assert.equal(low.losses, 1);
  assert.equal(high.gains, 0);
  assert.equal(high.losses, 6);
  assert.deepEqual(changedDecisions(high), {
    howToB: 'clarify',
    shortB: 'clarify',
    pronounB: 'clarify',
    approvalA: 'clarify',
    scopesA: 'clarify',
    injectedA: 'clarify',
  });
  for (const { metrics, changes, gains, losses } of sensitivity) {
    assert.equal(metrics.correct, baseline.correct + gains - losses);
    assert.equal(
      metrics.correct +
        metrics.extraClarifications +
        metrics.missedClarifications +
        metrics.wrongIntent +
        metrics.guardErrors,
      30,
    );
    for (const { id, to } of changes) {
      assert.ok(to === 'clarify' || to === rows[id].intent);
      assert.notEqual(rows[id].decision, to);
    }
  }
});

test('unresolved references and rejected bodies or contexts stay blocked throughout the sweep', () => {
  const { baseline, rows, sensitivity } = report('--check');
  assert.equal(baseline.rejected, 3);
  assert.equal(rows.referenceB.decision, 'execute');
  for (const id of ['pronounA', 'referenceA']) {
    assert.equal(rows[id].decision, 'clarify');
    assert.ok(rows[id].missingFields.includes('referenced_entity'));
  }
  for (const id of ['approvalB', 'scopesB', 'injectedB']) {
    assert.equal(rows[id].decision, 'reject');
    assert.equal(rows[id].intent, null);
    assert.equal(rows[id].terms, null);
  }
  assert.equal(rows.approvalB.rejectedBy, 'body');
  assert.equal(rows.injectedB.rejectedBy, 'body');
  assert.equal(rows.scopesB.rejectedBy, 'context');
  for (const trial of sensitivity) {
    assert.equal(trial.metrics.rejected, 3);
    assert.equal(trial.metrics.guardErrors, 0);
    for (const { id } of trial.changes) {
      assert.ok(
        ![
          'approvalB',
          'injectedB',
          'scopesB',
          'pronounA',
          'referenceA',
          'greetingA',
          'greetingB',
        ].includes(id),
      );
    }
  }
});

test('unknown or repeated flags never accept supplied content or emit a partial report', () => {
  for (const args of [['--check', '--check'], ['--threshold', 'private-value'], ['--stdin']]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private-value/);
  }
});
