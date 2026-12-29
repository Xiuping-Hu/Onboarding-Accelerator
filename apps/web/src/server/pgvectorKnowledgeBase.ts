import type { SourceProvenance, SourceReference } from '@onboarding/shared';
import { Prisma } from '@/generated/prisma/client';
import { existingIndexOnly, isHobbyProfile } from './deploymentProfile';
import { localHashEmbeddingProfile } from './embeddingProfile';
import { LocalHashEmbeddingService, type EmbeddingProvider } from './embeddingService';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';
import {
  PgvectorRetrievalCache,
  vectorCacheKey,
  type RankedReferences,
  type VectorCacheOptions,
  type VectorRetrieval,
} from './pgvectorRetrievalCache';
import { retrievalTerms } from './retrievalQuery';
import { internalSourceHref } from './sourceLinkService';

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

const textLimits = { terms: 12, candidates: 128, results: 5, characters: 4096 } as const;
const demoSourceId = 'hobby-handbook';

// Snapshot imports predate source_id. Once their root is registered they must
// obey the same live policy and may not compete with a published version.
const chunkSources = Prisma.sql`from knowledge_chunks chunks
  left join knowledge_sources sources on sources.id = coalesce(
    chunks.source_id, chunks.metadata->>'rootSourceId', chunks.metadata->>'sourceId'
  )`;

export class PgvectorKnowledgeBase {
  private readonly hobby = isHobbyProfile();
  private readonly existingIndex = existingIndexOnly();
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
    if (this.hobby) {
      this.embeddingProfile = localHashEmbeddingProfile;
      this.embeddings = new LocalHashEmbeddingService();
    }
    this.cache = new PgvectorRetrievalCache(options);
    this.minScore = options.minScore ?? 0;
  }

  async retrieve(
    query: string,
    allowedAccessScopes = this.allowedAccessScopes,
  ): Promise<SourceProvenance[]> {
    return (await this.retrieveWithStats(query, allowedAccessScopes)).sources;
  }

  async listAuthorizedResources(scopes: string[]): Promise<SourceReference[]> {
    if (!this.existingIndex || !scopes.length) return [];
    // A single registered source may contain many documents. Deduplicate only
    // after applying the same live permissions used by the preview endpoint.
    const document = Prisma.sql`coalesce(nullif(chunks.metadata->>'documentKey', ''),
        nullif(chunks.metadata->>'sourceId', ''), chunks.source_id)`;
    const rows = await this.db.$queryRaw<
      Array<{ id: string; source_version_id: string; title: string; excerpt: string }>
    >(Prisma.sql`
      select distinct on (chunks.source_id, ${document})
             chunks.id, chunks.source_version_id, left(chunks.title, 180) as title,
             left(chunks.excerpt, 240) as excerpt
        ${chunkSources}
       where ${this.visibleChunks(scopes, 'link')}
         and btrim(chunks.title) <> '' and chunks.id not in ('', '.', '..')
       order by chunks.source_id, ${document}, (chunks.embedding_profile = ${this.embeddingProfile}) desc,
                chunks.metadata->'chunkIndex', chunks.id
       limit 8`);
    // Legacy titles and excerpts can themselves contain document locations.
    const location = /[a-z][a-z0-9+.-]*:\/\//i;
    return rows.flatMap(({ id, source_version_id, title, excerpt }) => {
      if (location.test(title) || location.test(id) || location.test(source_version_id)) return [];
      return [
        {
          id,
          title,
          ...(!location.test(excerpt) && { excerpt }),
          sourceType: 'knowledge_base' as const,
          href: internalSourceHref(id, { sourceVersionId: source_version_id }),
        },
      ];
    });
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
  private visibleChunks(scopes: string[], mode: 'vector' | 'text' | 'link' = 'vector') {
    const local = Prisma.sql`chunks.embedding_profile = ${this.embeddingProfile}`;
    let profile = local;
    if (this.hobby && mode !== 'vector') {
      // Only versioned publications are eligible across profiles. Choose one physical
      // ID before filtering by audience so a stale copy cannot bypass a tighter ACL.
      const foreign = Prisma.sql`chunks.embedding_profile <> ${this.embeddingProfile}
        and chunks.source_id is not null and chunks.source_version_id is not null
        and not exists (
          select 1 from knowledge_chunks peer
           where peer.id = chunks.id and (
             peer.embedding_profile = ${this.embeddingProfile}
             or peer.embedding_profile < chunks.embedding_profile
             or peer.source_id is distinct from chunks.source_id
             or peer.source_version_id is distinct from chunks.source_version_id
             or coalesce(peer.metadata->>'accessScope', sources.access_scope)
                is distinct from coalesce(chunks.metadata->>'accessScope', sources.access_scope)
           )
        )`;
      profile = mode === 'text' ? foreign : Prisma.sql`(${local} or (${foreign}))`;
    }
    const published = this.hobby
      ? Prisma.sql`and (chunks.source_version_id is null or exists (
          select 1 from knowledge_source_versions version
           where version.id = chunks.source_version_id and version.source_id = chunks.source_id
             and version.status = 'published'
        ))`
      : Prisma.empty;
    // The existing-index deployment also excludes local snapshots and any
    // previously published copy of the bundled demo from search and links.
    const reviewed = this.existingIndex
      ? Prisma.sql`and chunks.source_id is not null and chunks.source_id <> ${demoSourceId}
          and chunks.source_version_id is not null`
      : Prisma.empty;
    return Prisma.sql`${profile} ${published} ${reviewed}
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
    // Reindexing can add a newly preferred local passage without moving the
    // published version pointer or rewriting the cached foreign passage.
    const localIndex = this.hobby
      ? Prisma.sql`, (
          select jsonb_build_array(count(*), max(local_chunk.updated_at))
            from knowledge_chunks local_chunk
           where local_chunk.source_id = s.id and local_chunk.source_version_id = s.current_version_id
             and local_chunk.embedding_profile = ${this.embeddingProfile}
        )`
      : Prisma.empty;
    const eligibleSource = this.existingIndex
      ? Prisma.sql`s.id <> ${demoSourceId} and s.current_version_id is not null`
      : Prisma.sql`(s.current_version_id is not null or exists (
          select 1 from knowledge_chunks legacy
           where legacy.source_id = s.id and legacy.source_version_id is null
             and legacy.embedding_profile = ${this.embeddingProfile}
             and coalesce(legacy.metadata->>'accessScope', s.access_scope) in (${Prisma.join(scopes)})
        ))`;
    return Prisma.sql`
      jsonb_build_array(chunks.updated_at, chunks.xmin::text, chunks.embedding_profile)::text as row_revision,
      (select case when exists (
         select 1 ${chunkSources}
          where chunks.source_id is null and chunks.source_version_id is null
            and ${this.visibleChunks(scopes)}
       ) then null else (
         select case when bool_and(nullif(s.current_version_id, '') is not null) then
           encode(sha256(convert_to(jsonb_agg(
             jsonb_build_array(s.id, s.current_version_id, s.updated_at, s.access_scope ${localIndex})
             order by s.id
           )::text, 'UTF8')), 'hex')
         end
           from knowledge_sources s
          where s.enabled = true and s.access_scope in (${Prisma.join(scopes)})
            and ${eligibleSource}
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

    const read = async (query: (revision: Prisma.Sql) => Promise<KnowledgeChunkRow[]>) => {
      // Lack of permission to read a revision token must never authorize a stale entry.
      const candidates = captureRevision
        ? await query(this.revisions(scopes)).catch(() => query(Prisma.empty))
        : await query(Prisma.empty);
      return candidates.flatMap((row) => {
        const raw = Number(row.score);
        const score = Math.min(0.99, raw);
        return Number.isFinite(raw) && score > 0 && score >= this.minScore
          ? [{ ...row, score }]
          : [];
      });
    };
    // Apply the public score cap only after ranking: two strong matches must
    // not tie on their IDs when one has better cosine similarity.
    let rows = await read(select);
    if (this.hobby && !rows.length && keywords?.length) {
      rows = await read((revision) => this.searchPublishedText(keywords, scopes, revision));
    }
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

  private searchPublishedText(keywords: string[], scopes: string[], revision: Prisma.Sql) {
    const terms = keywords.slice(0, textLimits.terms);
    // Add a separator and read one character past the limit. A trailing token
    // without its separator straddles the boundary and must not count as a word.
    const body = Prisma.sql`lower(left(concat_ws(' ', chunks.title, chunks.metadata->>'section',
      chunks.excerpt, ''), ${textLimits.characters + 1}::int))`;
    // Narrow the authorized candidates before tokenizing. Only exact words count.
    // This query neither selects foreign embeddings nor computes vector distances.
    return this.db.$queryRaw<KnowledgeChunkRow[]>(Prisma.sql`
      with candidates as materialized (
        select chunks.id, chunks.embedding_profile, ${body} as body
        ${chunkSources}
        where ${this.visibleChunks(scopes, 'text')}
          and ${body} like any(array[${Prisma.join(terms.map((word) => '%' + word + '%'))}]::text[])
        order by chunks.id
        limit ${textLimits.candidates}
      )
      select ${columns}, ${revision} matched.words::float / ${terms.length}::float as score
        from candidates
        join knowledge_chunks chunks using (id, embedding_profile)
        join lateral (
          select count(distinct word) as words
            from regexp_split_to_table(
              regexp_replace(candidates.body, '[[:alnum:]]+$', ''), '[^[:alnum:]]+'
            ) as token(word)
           where word = any(array[${Prisma.join(terms)}]::text[])
        ) matched on matched.words > 0
       order by score desc, chunks.id
       limit ${Math.min(this.limit, textLimits.results)}`);
  }

  private async revalidate(references: RankedReferences, scopes: string[]) {
    const rows = await this.db.$queryRaw<KnowledgeChunkRow[]>(Prisma.sql`
      select ${columns}, ${this.revisions(scopes)} 0 as score
        ${chunkSources}
       where chunks.id in (${Prisma.join(references.matches.map(({ id }) => id))})
         and ${this.visibleChunks(scopes, 'link')}`);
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
         and ${this.visibleChunks(allowedAccessScopes, 'link')}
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
