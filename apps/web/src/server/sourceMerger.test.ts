import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import { mergeAndRerankSources } from './sourceMerger';

function passage(id: string, score: number, section: string, excerpt = id): SourceProvenance {
  return {
    id,
    score,
    excerpt,
    title: 'New starter handbook',
    sourceType: 'knowledge_base',
    metadata: { rootSourceId: 'intranet', documentKey: 'handbook', sectionKey: section, section },
  };
}

void test('a relevant heading or document title can break a near tie without changing raw scores', () => {
  const wrong = passage('other', 0.8, 'Licenses');
  const right = passage('vpn', 0.79, 'VPN access');
  const distant = passage('older', 0.48, 'VPN access');
  const sorted = mergeAndRerankSources([wrong, right, distant], [], 3, 'How do I get VPN access?');
  assert.deepEqual(
    sorted.map(({ id }) => id),
    ['vpn', 'other', 'older'],
  );
  assert.equal(sorted[0]?.score, 0.79);
  assert.equal(
    mergeAndRerankSources(
      [wrong, { ...right, title: 'Parking permits' }],
      [],
      1,
      'Parking permits',
    )[0]?.id,
    'vpn',
  );
  assert.equal(mergeAndRerankSources([wrong, right], [], 1, 'Vacation')[0]?.id, 'other');
});

void test('a heading alone cannot overtake a stronger passage that names the requested subject', () => {
  const correct = passage('guide', 0.81, 'Work from home', 'Connect with the VPN client.');
  for (const excerpt of [
    'Collect a parking pass at reception.',
    'New starter handbook > VPN access\n\nCollect a pass for car park access.',
  ]) {
    const misleading = passage('parking', 0.8, 'VPN access', excerpt);
    for (const query of [
      'How do I get VPN access?',
      'Where can I get virtual private network access?',
    ]) {
      const ranked = mergeAndRerankSources([misleading, correct], [], 2, query);
      assert.deepEqual(ranked, [correct, misleading], query);
    }
  }
});

void test('a heading can still break a tie when only the heading names the topic', () => {
  const documents = [
    passage('mail', 0.8, 'Mail', 'Open your inbox.'),
    passage('remote', 0.79, 'VPN', 'Install the remote connection client.'),
  ];
  assert.equal(mergeAndRerankSources(documents, [], 1, 'VPN setup')[0]?.id, 'remote');
});

void test('repeated passages keep the best match and preserve different instructions or sources', () => {
  const rows = [
    passage('old', 0.76, 'Accounts', 'Open the portal.'),
    passage('better', 0.91, 'Accounts', ' Open   the portal. '),
    passage('next', 0.83, 'Accounts', 'Do not share your password.'),
    passage('elsewhere', 0.82, 'Equipment', 'Open the portal.'),
    {
      ...passage('external', 0.78, 'Accounts', 'Open the portal.'),
      metadata: { documentKey: 'laptop', sectionKey: 'Accounts' },
    },
    passage('next', 0.68, 'Accounts', 'Do not share your password.'),
  ];
  assert.deepEqual(
    mergeAndRerankSources(rows, []).map((s) => s.id),
    ['better', 'next', 'elsewhere', 'external'],
  );
});

void test('the second question still gets a supporting passage inside the provider budget', () => {
  const first = Array.from({ length: 6 }, (_, i) =>
    passage('account-' + i, 0.88 - i * 0.01, 'Account access'),
  );
  const second = passage('parking', 0.8, 'Parking permit');
  const ranked = mergeAndRerankSources(
    [...first, second],
    [],
    6,
    'How do I get account access and where can I get a parking permit?',
  );
  assert.equal(ranked[0]?.id, 'account-0');
  assert.ok(ranked.slice(0, 5).includes(second));
  assert.equal(ranked.length, 6);
});

void test('matching snippets with conflicting content hashes or scopes remain distinct', () => {
  const rows = ['a', 'b', 'c'].map((id, i) => {
    const p = passage(id, 0.8, 'Equipment', 'Start here…');
    return {
      ...p,
      metadata: {
        ...p.metadata,
        contentHash: i === 1 ? 'hash-b' : 'hash-a',
        accessScope: i === 2 ? 'team' : 'all_users',
      },
    };
  });
  assert.deepEqual(
    mergeAndRerankSources(rows, []).map((s) => s.id),
    ['a', 'b', 'c'],
  );
});

void test('covers the first request when the second one dominates the ranking', () => {
  const rows = Array.from({ length: 6 }, (_, i) => passage('vpn-' + i, 0.88 - i * 0.01, 'VPN'));
  const benefits = passage('benefits', 0.77, 'Benefits');
  const ranked = mergeAndRerankSources(
    [...rows, benefits],
    [],
    5,
    'Where are benefits? How do I enable VPN?',
  );
  assert.ok(ranked.includes(benefits));
  assert.equal(ranked[0]?.id, 'vpn-0');
});

void test('never promotes zero-score noise above existing evidence for a compound request', () => {
  const rows = Array.from({ length: 5 }, (_, i) => passage('vpn-' + i, 0.8, 'VPN'));
  const unrelated = passage('policy', 0, 'Policy');
  const ranked = mergeAndRerankSources(
    [...rows, unrelated],
    [],
    5,
    'How do I set up VPN? Where is the relocation policy?',
  );
  assert.deepEqual(ranked, rows);
});

void test('a second promotion keeps the first match at the cutoff and preserves remaining order', () => {
  const background = Array.from({ length: 4 }, (_, i) =>
    passage('misc-' + i, 0.98 - i * 0.01, 'Lunch'),
  );
  const benefits = passage('benefits', 0.62, 'Benefits');
  const parking = passage('parking', 0.45, 'Parking');
  const ranked = mergeAndRerankSources(
    [...background, benefits, parking],
    [],
    6,
    'Where are benefits? How do I get parking?',
  );
  assert.deepEqual(
    ranked.map(({ id }) => id),
    ['misc-0', 'misc-1', 'misc-2', 'benefits', 'parking', 'misc-3'],
  );
});

void test('invalid scores cannot shadow a valid result or take a provider slot', () => {
  const good = passage('vpn', 0.7, 'VPN');
  const malformed = [passage('vpn', NaN, 'Not relevant'), passage('broken', Infinity, 'VPN')];
  assert.deepEqual(mergeAndRerankSources([...malformed, good], []), [good]);
});

function local(id: string, section: string, excerpt: string, score = 0.8) {
  const row = passage(id, score, section, excerpt);
  return {
    ...row,
    title: 'People records',
    metadata: { ...row.metadata, embeddingProfile: 'local:test' },
  };
}

void test('repeated headings and an incidental name do not take the second request’s slot', () => {
  const shifts = Array.from({ length: 7 }, (_, i) =>
    local(
      'shift-' + i,
      'Shift roster',
      'Mia records shift swaps for location ' + i + '.',
      0.94 - i * 0.01,
    ),
  );
  const office = local(
    'office',
    'Human resources',
    'Submit the bursary renewal to the payroll office.',
    0.6,
  );
  const query = 'Which people handle shift swaps? Where does Mia renew a bursary with HR?';
  for (const wording of [query, query.replace('HR', 'human resources')]) {
    const ranked = mergeAndRerankSources([...shifts, office], [], 6, wording);
    assert.ok(ranked.slice(0, 5).includes(office));
    assert.equal(ranked[0], shifts[0]);
    assert.equal(ranked.length, 6);
  }
});

void test('unrelated local passages do not qualify through one short word, department or name', () => {
  const rows = [
    local('shift', 'Shift roster', 'Mia records shift swaps and Jordan verifies it.'),
    local('award', 'Human resources', 'Submit the bursary renewal to the payroll office.'),
    {
      ...passage('seed', 0.3, 'Staff', 'Contact HR for benefits.'),
      metadata: { retrievalTool: 'seed_knowledge' },
    },
  ];
  for (const query of [
    'Can Mia certify a passport?',
    'Can Jordan certify a passport?',
    'Can jordan certify a passport?',
    'Who handles passport renewals in HR?',
    'Which people handle embassy appointments?',
    'Where is IT?',
  ]) {
    assert.deepEqual(mergeAndRerankSources(rows, [], 5, query), [], query);
  }
  assert.equal(mergeAndRerankSources(rows, [], 5, 'How can I contact HR?')[0]?.id, 'award');
  const semantic = passage('semantic', 0.88, 'Travel', 'A consulate verifies your identification.');
  assert.deepEqual(
    mergeAndRerankSources([...rows, semantic], [], 5, 'Can Mia certify a passport?'),
    [semantic],
  );
});

void test('ordinary subject capitalization leaves a descriptive heading eligible', () => {
  const row = local('fleet', 'Fleet insurance', 'Return the vehicle to the garage.');
  for (const query of ['Fleet coverage', 'fleet coverage']) {
    assert.deepEqual(mergeAndRerankSources([row], [], 5, query), [row]);
  }
});

void test('generic setup or contact wording cannot displace the named subject', () => {
  const rows = [
    local('misc', 'Equipment setup', 'Confirm account access and team contact details.', 0.99),
    local('remote', 'Virtual private network', 'Start the secured desktop client.'),
    local('secure', 'Multi factor authentication', 'Pair the authenticator application.'),
    local('technical', 'Information technology', 'Report equipment incidents.'),
    local('staff', 'Human resources', 'Submit employee forms.'),
  ];
  for (const [query, expected] of [
    ['VPN setup', 'remote'],
    ['Virtual private network setup', 'remote'],
    ['How do I configure VPN?', 'remote'],
    ['How can I access MFA?', 'secure'],
    ['IT department', 'technical'],
    ['What is the IT contact information?', 'technical'],
    ['HR contact details', 'staff'],
    ['Human resources office', 'staff'],
  ] as const) {
    assert.deepEqual(
      mergeAndRerankSources(rows, [], 5, query).map((row) => row.id),
      [expected],
      query,
    );
  }
  assert.deepEqual(mergeAndRerankSources(rows, [], 5, 'Can HR verify a driving licence?'), []);
});

void test('full names and abbreviations help matching headings without treating pronouns as IT', () => {
  const pronoun = local('pronoun', 'Return it', 'Return it after collection.', 0.81);
  const tech = local('tech', 'IT support', 'Submit a workstation ticket.', 0.8);
  const security = local(
    'security',
    'Information technology',
    'Request a workstation account.',
    0.78,
  );
  for (const query of ['Where is IT?', 'Where is information technology?']) {
    assert.deepEqual(mergeAndRerankSources([pronoun, tech, security], [], 5, query), [
      tech,
      security,
    ]);
  }
  assert.deepEqual(mergeAndRerankSources([tech, security], [], 5, 'How is it delivered?'), []);
});
