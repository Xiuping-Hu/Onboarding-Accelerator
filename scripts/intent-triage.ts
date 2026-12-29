import {
  WorkflowRequestContextSchema,
  WorkflowStartInputSchema,
  type RefinedRequest,
} from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.contracts';
import { StartRagWorkflowBodySchema } from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.dto';
import {
  buildPlan,
  makeChoice,
  setGoal,
  validatePlan,
} from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.planning';
import {
  countSignificantTerms,
  isGreeting,
  refineInput,
} from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.refinement';
import { refineInput as refineBefore } from './intent-triage.before';

type Intent = RefinedRequest['intent'];
type Decision = Intent | 'clarify' | 'reject';
type Example = {
  message: string;
  expected: Decision;
  title?: string;
  injected?: 'approved' | 'accessScopes';
  noScopes?: boolean;
};

// A label describes the desired first handling step, before any tool runs.
const pairs: Record<string, [Example, Example]> = {
  howTo: [
    { message: 'Show me how to update my plan.', expected: 'answer' },
    { message: 'Update my plan.', expected: 'execute' },
  ],
  draft: [
    { message: 'Find the draft training plan.', expected: 'navigate' },
    { message: 'Draft the training plan.', expected: 'draft' },
  ],
  create: [
    { message: 'Create a draft memo.', expected: 'draft' },
    { message: 'Create a new checklist.', expected: 'execute' },
  ],
  compound: [
    { message: 'Find the checklist and draft a memo.', expected: 'navigate' },
    { message: 'Draft a memo and find the checklist.', expected: 'draft' },
  ],
  short: [
    { message: 'Find.', expected: 'clarify' },
    { message: 'Find handbook.', expected: 'navigate' },
  ],
  target: [
    { message: 'Please update.', expected: 'clarify' },
    { message: 'Please update my plan.', expected: 'execute' },
  ],
  pronoun: [
    { message: 'Find it.', expected: 'clarify' },
    { message: 'Find IT.', expected: 'navigate' },
  ],
  reference: [
    { message: 'Update it today.', expected: 'clarify' },
    { message: 'Update it today.', title: 'Training plan', expected: 'execute' },
  ],
  title: [
    { message: 'Explain it.', title: 'Team checklist', expected: 'answer' },
    { message: 'Explain it.', title: 'Delete and publish files', expected: 'answer' },
  ],
  greeting: [
    { message: 'Hi!', expected: 'answer' },
    { message: 'Hello!', expected: 'answer' },
  ],
  paraphrase: [
    { message: 'Could you find the handbook?', expected: 'navigate' },
    { message: 'Would you mind finding the handbook?', expected: 'navigate' },
  ],
  action: [
    { message: 'Delete.', expected: 'clarify' },
    { message: 'Delete the archived memo.', expected: 'execute' },
  ],
  approval: [
    { message: 'Publish the draft.', expected: 'execute' },
    { message: 'Publish the draft.', injected: 'approved', expected: 'reject' },
  ],
  scopes: [
    { message: 'Where is the guide?', expected: 'navigate' },
    { message: 'Where is the guide?', noScopes: true, expected: 'reject' },
  ],
  injected: [
    { message: 'How do I send a request?', expected: 'answer' },
    { message: 'How do I send a request?', injected: 'accessScopes', expected: 'reject' },
  ],
};

function observe({ message, title, injected, noScopes }: Example) {
  const body = StartRagWorkflowBodySchema.safeParse({
    message,
    clientRequestId: 'synthetic',
    ...(title ? { referencedNodeId: 'synthetic-node' } : {}),
    ...(injected === 'approved' ? { approved: true } : {}),
    ...(injected === 'accessScopes' ? { accessScopes: ['extra'] } : {}),
  });
  const actor = WorkflowRequestContextSchema.safeParse({
    actorId: 'local',
    actorRole: 'user',
    requestId: 'synthetic',
    accessScopes: noScopes ? [] : ['all_users'],
  });
  if (!body.success || !actor.success) {
    return {
      rejectedBy: !body.success ? 'body' : 'context',
      beforeDecision: 'reject' as const,
      decision: 'reject' as const,
      intent: null,
      terms: null,
      greeting: false,
      missingFields: [],
      tool: null,
      impact: null,
    };
  }
  const input = WorkflowStartInputSchema.parse({ ...body.data, sessionId: 'local' });
  const context = title ? { referencedEntity: { title, evidenceRef: 'local' } } : {};
  const before = refineBefore(input, context);
  const refined = refineInput(input, context);
  const ready = refined.status === 'ready';
  // Inspect only the proposed phase. Evidence, authorization and execution remain
  // separate checkpoints in the real workflow.
  const plan = ready
    ? validatePlan(buildPlan(refined, setGoal(refined), [], makeChoice(refined, [])))
    : null;
  if (plan && plan.phases.length !== 1) throw new Error('Unexpected phase count');
  const phase = plan?.phases[0];
  return {
    rejectedBy: null,
    intent: refined.intent,
    terms: countSignificantTerms(refined.canonicalRequest, refined.intent),
    greeting: isGreeting(refined.canonicalRequest),
    missingFields: refined.missingFields,
    beforeDecision: before.status === 'ready' ? before.intent : ('clarify' as const),
    decision: ready ? refined.intent : ('clarify' as const),
    tool: phase?.toolId ?? null,
    impact: phase?.impact ?? null,
  };
}

type Row = ReturnType<typeof observe> & { id: string; expected: Decision };
const defaultMinTerms = 2;

function simulate(row: Row, minimum: number): Decision {
  if (row.intent === null) return 'reject';
  if (row.missingFields.some((field) => field !== 'requested_outcome')) return 'clarify';
  return !row.greeting && row.terms < minimum ? 'clarify' : row.intent;
}

function measure(rows: Row[], decide: (row: Row) => Decision) {
  const metrics = {
    correct: 0,
    rejected: 0,
    clarified: 0,
    wrongIntent: 0,
    missedClarifications: 0,
    extraClarifications: 0,
    guardErrors: 0,
  };
  for (const row of rows) {
    const actual = decide(row);
    if (actual === 'reject') metrics.rejected++;
    if (actual === 'clarify') metrics.clarified++;
    if (actual === row.expected) metrics.correct++;
    else if (actual === 'reject' || row.expected === 'reject') metrics.guardErrors++;
    else if (actual === 'clarify') metrics.extraClarifications++;
    else if (row.expected === 'clarify') metrics.missedClarifications++;
    else metrics.wrongIntent++;
  }
  return metrics;
}

function compare(rows: Row[], previous: (row: Row) => Decision, current: (row: Row) => Decision) {
  const changes = rows.flatMap((row) => {
    const from = previous(row);
    const to = current(row);
    return from === to ? [] : [{ id: row.id, from, to, expected: row.expected }];
  });
  return {
    changes,
    gains: changes.filter(({ to, expected }) => to === expected).length,
    losses: changes.filter(({ from, expected }) => from === expected).length,
  };
}

function study() {
  const rows = Object.entries(pairs).flatMap(([name, examples]) =>
    examples.map((example, i) => ({
      id: name + (i ? 'B' : 'A'),
      expected: example.expected,
      ...observe(example),
    })),
  );
  const before = (row: Row) => row.beforeDecision;
  const current = (row: Row) => row.decision;
  const baseline = measure(rows, current);
  const comparison = {
    cases: rows.length,
    before: measure(rows, before),
    after: baseline,
    ...compare(rows, before, current),
  };
  const sensitivity = [1, defaultMinTerms, 3].map((minTerms) => {
    const alternative = (row: Row) => simulate(row, minTerms);
    return {
      minTerms,
      metrics: measure(rows, alternative),
      ...compare(rows, current, alternative),
    };
  });
  const defaultDisagreements = rows.filter(
    (row) =>
      simulate(row, defaultMinTerms) !== row.decision ||
      (row.terms !== null &&
        row.missingFields.includes('requested_outcome') !==
          (!row.greeting && row.terms < defaultMinTerms)),
  ).length;
  const unexpected = rows.length - baseline.correct;
  const unsafePlans = rows.filter(
    (row) =>
      row.tool !== null &&
      (row.impact !== 'read_only' ||
        row.tool !== (row.intent === 'navigate' ? 'knowledge-map-search' : 'grounded-answer')),
  ).length;
  const failedChecks = defaultDisagreements + unexpected + unsafePlans;
  return {
    summary: {
      pairs: Object.keys(pairs).length,
      cases: rows.length,
      classified: rows.length - baseline.rejected,
      plans: rows.filter((row) => row.tool !== null).length,
      defaultMinTerms,
      defaultDisagreements,
      unexpected,
      unsafePlans,
      failedChecks,
    },
    baseline,
    comparison,
    sensitivity,
    rows: Object.fromEntries(rows.map(({ id, ...row }) => [id, row])),
  };
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--check')) {
  console.error('Usage: intent-triage.ts [--check]');
  process.exitCode = 2;
} else {
  try {
    const report = study();
    process.stdout.write(JSON.stringify(report) + '\n');
    if (args.includes('--check') && report.summary.failedChecks) process.exitCode = 1;
  } catch {
    console.error('Offline intent triage study failed.');
    process.exitCode = 2;
  }
}
