import type { SourceProvenance } from '@onboarding/shared';
import { Prisma } from '@/generated/prisma/client';
import type { EmbeddingProvider } from './embeddingService';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';
import {
  PgvectorRetrievalCache,
  vectorCacheKey,
  type RankedReferences,
  type VectorCacheOptions,
  type VectorRetrieval,
} from './pgvectorRetrievalCache';
import { retrievalTerms } from './retrievalQuery';

export type { VectorCacheOptions } from './pgvectorRetrievalCache';

interface KnowledgeChunkRow {
  id: string;
  title: string;
  excerpt: string;
  uri: string | null;
  source_type: SourceProvenance['sourceType'] | null;
  source_version_id: string | null;
  metadata: SourceProvenance['metadata'] | string | null;
  score: number | string;
  revision?: string | null;
  row_revision?: string;
}

const columns = Prisma.sql`chunks.id, chunks.title, chunks.excerpt, chunks.uri,
    chunks.source_type, chunks.metadata, chunks.source_version_id`;

// Snapshot imports predate source_id. Once their root is registered they must
// obey the same live policy and may not compete with a published version.
const chunkSources = Prisma.sql`from knowledge_chunks chunks
  left join knowledge_sources sources on sources.id = coalesce(
    chunks.source_id, chunks.metadata->>'rootSourceId', chunks.metadata->>'sourceId'
  )`;

export class PgvectorKnowledgeBase {
  private readonly cache: PgvectorRetrievalCache;
  private readonly minScore: number;

  constructor(
    private readonly db: PrismaDatabase,
    private readonly embeddings: EmbeddingProvider,
    private readonly limit = 5,
    private readonly allowedAccessScopes: string[] = ['all_users'],
    private readonly embeddingProfile = 'openai:text-embedding-3-small',
    options: VectorCacheOptions = {},
  ) {
    this.cache = new PgvectorRetrievalCache(options);
    this.minScore = options.minScore ?? 0;
  }

  async retrieve(
    query: string,
    allowedAccessScopes = this.allowedAccessScopes,
  ): Promise<SourceProvenance[]> {
    return (await this.retrieveWithStats(query, allowedAccessScopes)).sources;
  }

  async retrieveWithStats(
    query: string,
    allowedAccessScopes = this.allowedAccessScopes,
  ): Promise<VectorRetrieval> {
    const scopes = [...new Set(allowedAccessScopes)].sort();
    const keywords = this.embeddingProfile.startsWith('local:') ? retrievalTerms(query) : undefined;
    const text = keywords ? keywords.join(' ') : query.trim();
    if (!scopes.length || !text) return { sources: [], cacheStatus: 'bypass' };
    return this.cache.retrieve(
      vectorCacheKey(text, scopes, this.embeddingProfile, this.limit, this.minScore),
      (references) => this.revalidate(references, scopes),
      (captureRevision) => this.search(text, scopes, captureRevision, keywords),
    );
  }

  // Every read needs both the live source policy and the chunk policy, even when an
  // older chunk still advertises the previous source scope in its metadata.
  // A former child with its own registration cannot inherit its old root's grants.
  private visibleChunks(scopes: string[]) {
    return Prisma.sql`chunks.embedding_profile = ${this.embeddingProfile}
         and coalesce(chunks.metadata->>'accessScope', sources.access_scope, 'all_users')
             in (${Prisma.join(scopes)})
         and (chunks.source_id is not null or not exists (
           select 1 from knowledge_sources child
            where child.id = chunks.metadata->>'sourceId' and child.id is distinct from sources.id
         ))
         and (
           (chunks.source_id is null and chunks.source_version_id is null and sources.id is null)
           or (
             sources.enabled = true
             and sources.access_scope in (${Prisma.join(scopes)})
             and (chunks.source_id is not null or chunks.source_version_id is null)
             and chunks.source_version_id is not distinct from sources.current_version_id
           )
         )`;
  }

  // Fingerprint published headers in the candidate snapshot. A pending source
  // cannot affect ranking unless it still exposes legacy rows. Both legacy probes
  // constrain (source_id, source_version_id), including the (null, null) key.
  private revisions(scopes: string[]) {
    return Prisma.sql`
      jsonb_build_array(chunks.updated_at, chunks.xmin::text)::text as row_revision,
      (select case when exists (
         select 1 ${chunkSources}
          where chunks.source_id is null and chunks.source_version_id is null
            and ${this.visibleChunks(scopes)}
       ) then null else (
         select case when bool_and(nullif(s.current_version_id, '') is not null) then
           encode(sha256(convert_to(jsonb_agg(
             jsonb_build_array(s.id, s.current_version_id, s.updated_at, s.access_scope)
             order by s.id
           )::text, 'UTF8')), 'hex')
         end
           from knowledge_sources s
          where s.enabled = true and s.access_scope in (${Prisma.join(scopes)})
            and (s.current_version_id is not null or exists (
              select 1 from knowledge_chunks legacy
               where legacy.source_id = s.id and legacy.source_version_id is null
                 and legacy.embedding_profile = ${this.embeddingProfile}
                 and coalesce(legacy.metadata->>'accessScope', s.access_scope) in (${Prisma.join(scopes)})
            ))
       ) end) as revision,`;
  }

  private async search(
    query: string,
    scopes: string[],
    captureRevision: boolean,
    keywords?: string[],
  ) {
    const embedding = await this.embeddings.embed(query);
    if (
      !embedding?.length ||
      !embedding.every(Number.isFinite) ||
      !embedding.some((value) => value !== 0)
    ) {
      return { sources: [] };
    }

    const vector = formatVector(embedding);
    // The local provider hashes individual words. Bucket collisions alone are
    // insufficient evidence. Semantic providers still support paraphrases.
    const localMatch = keywords
      ? Prisma.sql`join lateral (
          select count(distinct word)::float * 0.25 as boost
          from regexp_split_to_table(
            lower(concat_ws(' ', chunks.title, chunks.metadata->>'section', chunks.excerpt)),
            '[^[:alnum:]]+'
          ) as token(word)
          where word = any(array[${Prisma.join(keywords)}]::text[])
        ) local_match on local_match.boost > 0`
      : Prisma.empty;
    const boost = keywords ? Prisma.sql`+ local_match.boost` : Prisma.empty;
    const select = (revision: Prisma.Sql) =>
      this.db.$queryRaw<KnowledgeChunkRow[]>(Prisma.sql`
       select ${columns}, ${revision}
              coalesce(nullif(
                greatest(0, 1 - (embedding <=> ${vector}::vector)) ${boost},
                'NaN'::float
              ), 0) as score
       ${chunkSources}
       ${localMatch}
       where ${this.visibleChunks(scopes)}
       order by score desc, chunks.id
       limit ${this.limit}`);

    // Lack of permission to read a revision token must never authorize a stale entry.
    const candidates = captureRevision
      ? await select(this.revisions(scopes)).catch(() => select(Prisma.empty))
      : await select(Prisma.empty);
    // Apply the public score cap only after ranking: two strong matches must
    // not tie on their IDs when one has better cosine similarity.
    const rows = candidates.flatMap((row) => {
      const raw = Number(row.score);
      const score = Math.min(0.99, raw);
      return Number.isFinite(raw) && score > 0 && score >= this.minScore ? [{ ...row, score }] : [];
    });
    const sources = rows.map((row) => toSource(row, row.score));
    const revision = rows[0]?.revision;
    if (
      !revision ||
      rows.some((row) => !row.source_version_id || !row.row_revision || row.revision !== revision)
    ) {
      return { sources };
    }
    const matches = rows.map((row) => ({
      id: row.id,
      rowRevision: row.row_revision!,
      score: row.score,
    }));
    return { sources, references: { revision, matches } };
  }

  private async revalidate(references: RankedReferences, scopes: string[]) {
    const rows = await this.db.$queryRaw<KnowledgeChunkRow[]>(Prisma.sql`
      select ${columns}, ${this.revisions(scopes)} 0 as score
        ${chunkSources}
       where chunks.id in (${Prisma.join(references.matches.map(({ id }) => id))})
         and ${this.visibleChunks(scopes)}`);
    if (rows.length !== references.matches.length) return undefined;

    const byId = new Map(rows.map((row) => [row.id, row]));
    const sources: SourceProvenance[] = [];
    for (const { id, rowRevision, score } of references.matches) {
      const row = byId.get(id);
      if (
        !row?.source_version_id ||
        row.revision !== references.revision ||
        row.row_revision !== rowRevision
      ) {
        return undefined;
      }
      sources.push(toSource(row, score));
    }
    return sources;
  }

  async resolveSource(
    sourceId: string,
    allowedAccessScopes = this.allowedAccessScopes,
    sectionKey?: string,
  ): Promise<SourceProvenance | null> {
    if (!allowedAccessScopes.length || (sectionKey !== undefined && !sectionKey.trim()))
      return null;
    const identity = /(^|:)rag:/.test(sourceId)
      ? Prisma.sql`chunks.id = ${sourceId}`
      : Prisma.sql`(
           chunks.id = ${sourceId}
           or chunks.source_id = ${sourceId}
           or chunks.metadata->>'rootSourceId' = ${sourceId}
         )`;
    // Old links use the SQL label, newer bindings use the structural key.
    // One row can match both. A second visible row makes a root link ambiguous.
    const section =
      sectionKey === undefined
        ? Prisma.empty
        : Prisma.sql`and (chunks.section_key = ${sectionKey}
                        or chunks.metadata->'sectionKey' = to_jsonb(${sectionKey}::text))`;
    const result = await this.db.$queryRaw<KnowledgeChunkRow[]>(Prisma.sql`
       select ${columns}, 1 as score
       ${chunkSources}
       where ${identity}
         ${section}
         and ${this.visibleChunks(allowedAccessScopes)}
       order by case
                  when chunks.id = ${sourceId} then 0
                  when chunks.source_id = ${sourceId} then 1
                  else 2
                end,
                chunks.updated_at desc,
                chunks.id asc
       limit ${sectionKey === undefined ? 1 : 2}`);
    const [match, other] = result;
    if (!match || (other && match.id !== sourceId)) return null;
    const source = toSource(match);
    if (sectionKey !== undefined) {
      source.metadata = {
        ...source.metadata,
        ...(match.id !== sourceId && source.metadata?.rootSourceId === undefined
          ? { rootSourceId: sourceId }
          : {}),
        sectionKey,
      };
    }
    return source;
  }
}

function toSource(row: KnowledgeChunkRow, score?: number): SourceProvenance {
  const metadata = row.metadata ? parseMetadata(row.metadata) : undefined;
  return {
    id: row.id,
    title: row.title,
    excerpt: row.excerpt,
    uri: row.uri ?? undefined,
    sourceType: row.source_type ?? 'knowledge_base',
    ...(score === undefined ? {} : { score, confidence: score }),
    metadata: row.source_version_id
      ? { ...metadata, sourceVersionId: row.source_version_id }
      : metadata,
  };
}

export function formatVector(values: number[]): string {
  return `[${values.map((value) => Number(value).toString()).join(',')}]`;
}

function parseMetadata(
  metadata: SourceProvenance['metadata'] | string,
): SourceProvenance['metadata'] {
  return typeof metadata === 'string'
    ? (JSON.parse(metadata) as SourceProvenance['metadata'])
    : metadata;
}
