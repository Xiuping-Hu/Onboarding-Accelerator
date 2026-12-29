import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { listSeedKnowledgeIds } from '../apps/web/src/server/knowledgeBase';
import { RagService } from '../apps/web/src/server/modules/rag/rag.service';
import { DisabledWebSearchProvider } from '../apps/web/src/server/webSearchProvider';

// Keep the fixture compatible with the evaluation platform's flat JSONL metadata.
const required = z.string().trim().min(1);
const example = z.object({
  id: required,
  input: z.object({ question: required }),
  expectedOutput: required,
  metadata: z.object({ expectedIds: z.string() }),
});

async function replay(jsonl: string) {
  const rag = new RagService(new DisabledWebSearchProvider());
  const indexedIds = listSeedKnowledgeIds();
  const seen = new Set<string>();
  const rows = [];
  const lines = jsonl
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    let record;
    try {
      record = example.parse(JSON.parse(line));
    } catch {
      throw new Error(`Invalid retrieval example on line ${index + 1}.`);
    }
    const { id, input, metadata } = record;
    const expectedIds =
      metadata.expectedIds === '' ? [] : metadata.expectedIds.split(',').map((s) => s.trim());
    if (seen.has(id) || expectedIds.includes('')) {
      throw new Error(`Invalid or repeated ID on line ${index + 1}.`);
    }
    seen.add(id);
    const result = await rag.retrieve(input.question, { webSearchEnabled: false });
    if (result.agent?.steps.some((step) => step.status === 'failed')) {
      throw new Error(`Retrieval failed on line ${index + 1}.`);
    }
    rows.push({
      id,
      expectedIds,
      rankedIds: result.sources.map((source) => source.id),
      indexedIds,
    });
  }
  return rows;
}

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--stdin')) {
    throw new Error('Usage: npm run rag:evaluate -- [--stdin]');
  }
  const file = new URL('./fixtures/onboarding-retrieval.jsonl', import.meta.url);
  const rows = await replay(readFileSync(args.length ? 0 : file, 'utf8'));
  process.stdout.write(JSON.stringify(rows) + '\n');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Retrieval evaluation failed.');
  process.exitCode = 1;
}
