import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkDocument, estimateTokenCount } from './chunker';
import { buildCanonicalManifest } from './canonicalManifest';
import { validateCandidate } from './candidateValidator';
import type { IngestionDocument } from './types';

function manual(text: string, title = 'Guide'): IngestionDocument {
  return {
    source: {
      id: 'manual',
      kind: 'document',
      uri: 'kb://guide',
      owner: 'HR',
      accessScope: 'employees',
    },
    title,
    text,
    documentKey: 'doc',
    versionKey: 'v1',
    updatedAt: '2026-12-17T00:00:00.000Z',
  };
}

const small = { targetTokens: 18, maximumTokens: 25, minimumTokens: 8, overlapTokens: 0 };

void test('existing heading and paragraph locators retain their structure-v1 identity', () => {
  const chunks = chunkDocument(manual('# Access\n\nFirst step.\n\nSecond step.'));
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.text, 'Guide > Access\n\nFirst step.\n\nSecond step.');
  assert.equal(chunks[0]?.metadata.sectionKey, 'access-0--access-1');
  assert.equal(
    chunks[0]?.id,
    'rag:7de6a8e64dff2a53d53dc07d603d8a07e158b9c35adf3516ddeeef6583dac28a',
  );
});

void test('adjacent headings keep short, repeated sections separate even without blank lines', () => {
  const document = manual('# Parent\n## Access\nOpen.\n## Access\nOpen.\n# Exit\nClose.');
  const chunks = chunkDocument(document);
  assert.deepEqual(
    chunks.map(({ metadata, text }) => [metadata.section, metadata.sectionKey, text]),
    [
      ['Parent > Access', 'parent-access-0', 'Guide > Parent > Access\n\nOpen.'],
      ['Parent > Access', 'parent-access-1', 'Guide > Parent > Access\n\nOpen.'],
      ['Exit', 'exit-2', 'Guide > Exit\n\nClose.'],
    ],
  );
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, 3);
  assert.deepEqual(
    chunks.map((chunk) => chunk.id),
    chunkDocument(document).map((chunk) => chunk.id),
  );
});

void test('a long heading path keeps the nearest heading in context and all levels in metadata', () => {
  const parent = '入职指南'.repeat(70);
  const document = manual(
    '# ' + parent + '\n\n### Tools\n\n###### VPN\n\nConnect.',
    '📚'.repeat(90),
  );
  const [chunk] = chunkDocument(document, small);
  assert.equal(chunk?.metadata.section, parent + ' > Tools > VPN');
  assert.match(chunk?.text ?? '', /VPN\n\nConnect\.$/u);
  assert.ok(estimateTokenCount(chunk!.text) <= small.maximumTokens);
});

void test('oversized lists keep complete lines and punctuation in URLs, emails and decimals', () => {
  const lines = [
    '1. Visit example.test/v1.2 now.',
    '2. Email hr@example.test.',
    '3. Approve $2.50 now.',
    '- File the form.',
    '* Archive it.',
  ];
  const chunks = chunkDocument(manual(lines.join('\n'), ''), small);
  assert.ok(chunks.length > 1);
  assert.deepEqual(
    chunks.flatMap((chunk) => chunk.text.split('\n')),
    lines,
  );
  assert.ok(chunks.every((chunk) => chunk.metadata.sectionKey === 'section-0-0'));
});

void test('an oversized item keeps its marker attached to the first words or characters', () => {
  for (const text of ['1. ' + 'Check the manual '.repeat(14), '- ' + '领取电脑'.repeat(30)]) {
    const [first] = chunkDocument(manual(text, ''), small);
    assert.ok(first?.text.startsWith(text.slice(0, 8)));
  }
});

void test('a clipped title stops before a partial word when whole words fit', () => {
  const document = manual('Pause.', 'The employee policies handbook about office access');
  assert.equal(chunkDocument(document, small)[0]?.text, 'The employee policies handbook\n\nPause.');
});

void test('sentence splitting never drops internal punctuation or text before it', () => {
  const sentence = 'Read docs.example.test/v1.2 and pay $2.50. ';
  const document = manual(sentence.repeat(8), '');
  const chunks = chunkDocument(document, small);
  assert.equal(chunks.map((chunk) => chunk.text).join(' '), document.text.trim());
});

void test('Unicode hard splits preserve whole characters and stay under the final limit', () => {
  for (const unit of ['正文😀', '👩🏽‍💻', '。', '报销流程', 'e\u0301']) {
    const body = unit.repeat(101);
    const chunks = chunkDocument(manual(body), small);
    assert.equal(chunks.map((chunk) => chunk.text.replace(/^Guide\n\n/u, '')).join(''), body);
    for (const chunk of chunks) {
      assert.equal(chunk.metadata.tokenCount, estimateTokenCount(chunk.text));
      assert.ok(estimateTokenCount(chunk.text) <= small.maximumTokens);
      assert.doesNotMatch(chunk.text, /[\uD800-\uDFFF]/u);
      if (unit === '👩🏽‍💻' || unit === 'e\u0301') {
        assert.equal(chunk.text.replace(/^Guide\n\n/u, '').replaceAll(unit, ''), '');
      }
    }
  }
});

void test('small budgets leave room for content and invalid budgets fail before splitting', () => {
  const document = manual('🚀🚀', '📚'.repeat(20));
  const tiny = { targetTokens: 2, maximumTokens: 2, minimumTokens: 1, overlapTokens: 0 };
  assert.deepEqual(
    chunkDocument(document, tiny).map(({ text }) => text),
    ['🚀', '🚀'],
  );
  for (const options of [
    { ...tiny, maximumTokens: 1, targetTokens: 1 },
    { ...small, maximumTokens: Infinity },
    { ...small, overlapTokens: NaN },
    { ...small, targetTokens: 4.5, minimumTokens: 1 },
  ]) {
    assert.throws(() => chunkDocument(document, options), /Invalid chunking options/);
  }
});

void test('overlap is bounded within a section and never carries text across a heading', () => {
  const options = { targetTokens: 8, maximumTokens: 28, minimumTokens: 3, overlapTokens: 3 };
  const chunks = chunkDocument(
    manual(
      '# A\n\nFirst paragraph ends here\n\nNext paragraph stays here\n\n# B\n\nOther topic starts now',
    ),
    options,
  );
  assert.deepEqual(
    chunks.map((chunk) => chunk.text),
    [
      'Guide > A\n\nFirst paragraph ends here',
      'Guide > A\n\nends here\n\nNext paragraph stays here',
      'Guide > B\n\nOther topic starts now',
    ],
  );
});

void test('default ingestion validates long punctuation runs and retains source locators', () => {
  const doc = manual('# Tools\n\n' + '📄'.repeat(2100));
  doc.source.metadata = { rootSourceId: 'handbook' };
  doc.metadata = { sectionKey: 'wrong', accessScope: 'all_users', sourceId: 'wrong' };
  const manifest = buildCanonicalManifest([doc]);
  const chunks = chunkDocument(manifest.documents[0]!);
  const validation = validateCandidate(
    doc.source,
    manifest,
    chunks,
    { documentCount: 0, characterCount: 0, documents: [] },
    true,
  );
  assert.equal(validation.outcome, 'valid', validation.reasons.join(', '));
  assert.ok(chunks.length > 1);
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, chunks.length);
  for (const { metadata } of chunks) {
    assert.equal(metadata.rootSourceId, 'handbook');
    assert.equal(metadata.sourceId, 'manual');
    assert.equal(metadata.documentKey, 'doc');
    assert.equal(metadata.version, manifest.hash);
    assert.equal(metadata.sectionKey, 'tools-0');
    assert.equal(metadata.accessScope, 'employees');
  }
});

void test('overlap prefers complete Chinese sentences and never starts in a list item', () => {
  const options = { targetTokens: 5, maximumTokens: 25, minimumTokens: 2, overlapTokens: 4 };
  const chinese = chunkDocument(
    manual('第一步填写资料。第二步签收。\n\n然后把表格送到人事处。', ''),
    options,
  );
  assert.equal(chinese[1]?.text, '第二步签收。\n\n然后把表格送到人事处。');
  const list = chunkDocument(
    manual('- Confirm the delivery point\n- Report expenses now\n\nGet your order number', ''),
    options,
  );
  assert.equal(list[1]?.text, 'Get your order number');
});

void test('small paragraphs do not carry previously copied overlap into the next chunk', () => {
  const chunks = chunkDocument(manual('First step\n\nNext step\n\nLast step', ''), {
    targetTokens: 3,
    maximumTokens: 25,
    minimumTokens: 2,
    overlapTokens: 12,
  });
  assert.deepEqual(
    chunks.map(({ text }) => text),
    ['First step', 'First step\n\nNext step', 'Next step\n\nLast step'],
  );
});

void test('a short list introduction stays with its items when they fit under the hard limit', () => {
  const text = 'Complete these steps:\n\n- Check your account\n- Read the manual';
  const chunks = chunkDocument(manual(text, ''), { ...small, targetTokens: 10 });
  assert.deepEqual(
    chunks.map((chunk) => chunk.text),
    [text],
  );
});

void test('a comment in a fenced example is not a heading', () => {
  const example = '~~~sh\n# Keep this comment\necho done\n~~~';
  const chunks = chunkDocument(manual('# Tools\n' + example + '\n# End\nFinish.'));
  assert.deepEqual(
    chunks.map((chunk) => chunk.metadata.section),
    ['Tools', 'End'],
  );
  assert.equal(chunks[0]?.text, 'Guide > Tools\n\n' + example);
});

void test('chunkDocument produces stable IDs and source provenance metadata', () => {
  const document = {
    source: {
      id: 'wayfinder',
      kind: 'sharepoint_page' as const,
      uri: 'https://taxconsultingza.sharepoint.com/SitePages/Wayfinder.aspx',
      owner: 'Knowledge Owner',
      accessScope: 'all_users',
    },
    title: 'Wayfinder',
    text: 'Welcome to Wayfinder.\n\nFind your department policies here.',
    updatedAt: '2026-07-12T00:00:00.000Z',
  };

  const first = chunkDocument(document);
  const second = chunkDocument(document);

  assert.equal(first.length, 1);
  assert.equal(first[0]?.id, second[0]?.id);
  assert.equal(first[0]?.metadata.accessScope, 'all_users');
  assert.equal(first[0]?.metadata.sourceKind, 'sharepoint_page');
});

void test('chunkDocument enforces the hard token limit for oversized paragraphs', () => {
  const document = buildCanonicalManifest([
    {
      source: {
        id: 'large-document',
        kind: 'document' as const,
        uri: 'file:///large.md',
        owner: 'Knowledge Owner',
        accessScope: 'all_users',
      },
      title: 'Large document',
      text: `# Long section\n\n${Array.from({ length: 1800 }, (_, index) => `word${index}.`).join(' ')}`,
      updatedAt: '2026-08-05T00:00:00.000Z',
    },
  ]).documents[0];
  assert.ok(document);

  const chunks = chunkDocument(document, {
    targetTokens: 120,
    maximumTokens: 180,
    overlapTokens: 20,
    minimumTokens: 40,
  });

  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => estimateTokenCount(chunk.text) <= 180));
  assert.ok(chunks.every((chunk) => chunk.metadata.documentKey));
  assert.ok(chunks.every((chunk) => chunk.metadata.chunkerVersion === 'structure-v1'));
});

void test('canonical chunk identity ignores crawl timestamp changes', () => {
  const source = {
    id: 'website',
    kind: 'website' as const,
    uri: 'https://example.test/guide',
    owner: 'Knowledge Owner',
    accessScope: 'all_users',
  };
  const firstDocument = buildCanonicalManifest([
    {
      source,
      title: 'Guide',
      text: '# Start\n\nUse the approved process.',
      updatedAt: '2026-08-05T00:00:00.000Z',
    },
  ]).documents[0];
  const secondDocument = buildCanonicalManifest([
    {
      source,
      title: 'Guide',
      text: '# Start\n\nUse the approved process.',
      updatedAt: '2026-08-06T00:00:00.000Z',
    },
  ]).documents[0];
  assert.ok(firstDocument && secondDocument);

  assert.equal(chunkDocument(firstDocument)[0]?.id, chunkDocument(secondDocument)[0]?.id);
});
