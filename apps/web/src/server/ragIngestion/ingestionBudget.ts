import { isHobbyProfile } from '../deploymentProfile';
import type { IngestionChunk } from './types';

export const hobbyIngestionLimits = {
  requests: 40,
  files: 20,
  bytes: 5 * 1024 * 1024,
  textBytes: 256 * 1024,
  chunks: 128,
  embeddings: 64,
  seconds: 60,
} as const;

export class HobbyIngestionLimit extends Error {
  constructor(limit: string) {
    super(`Hobby ingestion limit exceeded (${limit}). Reduce the source size and rerun ingestion.`);
  }
}

export function createIngestionBudget() {
  return isHobbyProfile() ? new IngestionBudget() : undefined;
}

// A single budget covers every redirect, Graph page, conditional refetch and index write.
export class IngestionBudget {
  private readonly deadline = Date.now() + hobbyIngestionLimits.seconds * 1000;
  private readonly signal = AbortSignal.timeout(hobbyIngestionLimits.seconds * 1000);
  private requests = 0;
  private bytes = 0;
  private textBytes = 0;

  checkTime() {
    if (this.signal.aborted || Date.now() >= this.deadline) {
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.seconds} seconds`);
    }
  }

  checkFiles(count: number) {
    if (count > hobbyIngestionLimits.files) {
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.files} files or pages`);
    }
  }

  checkDownload(bytes: number) {
    if (this.bytes + bytes > hobbyIngestionLimits.bytes) {
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.bytes} downloaded bytes`);
    }
  }

  addText(bytes: number) {
    this.checkTime();
    this.textBytes += bytes;
    if (this.textBytes > hobbyIngestionLimits.textBytes) {
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.textBytes} extracted text bytes`);
    }
  }

  checkChunks(count: number) {
    this.checkTime();
    if (count > hobbyIngestionLimits.chunks) {
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.chunks} chunks`);
    }
  }

  checkEmbeddings(chunks: IngestionChunk[], reused?: Map<string, number[]>) {
    this.checkChunks(chunks.length);
    const missing = chunks.filter(
      ({ metadata }) => !metadata.contentHash || !reused?.has(String(metadata.contentHash)),
    );
    if (missing.length > hobbyIngestionLimits.embeddings) {
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.embeddings} new embeddings`);
    }
  }

  boundedFetch(fetchImpl: typeof fetch): typeof fetch {
    return async (input, init) => {
      this.checkTime();
      if (++this.requests > hobbyIngestionLimits.requests) {
        throw new HobbyIngestionLimit(`${hobbyIngestionLimits.requests} requests`);
      }
      const signal = init?.signal ? AbortSignal.any([init.signal, this.signal]) : this.signal;
      try {
        const response = await fetchImpl(input, { ...init, signal });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          this.checkTime();
          return response;
        }
        const reader = response.body.getReader();
        const parts: Uint8Array[] = [];
        try {
          this.checkDownload(Number(response.headers.get('content-length')));
          while (true) {
            this.checkTime();
            const { done, value } = await reader.read();
            if (done) break;
            this.checkDownload(value.byteLength);
            this.bytes += value.byteLength;
            parts.push(value);
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw error;
        } finally {
          reader.releaseLock();
        }
        this.checkTime();
        return new Response(Buffer.concat(parts), response);
      } catch (error) {
        this.checkTime();
        throw error;
      }
    };
  }
}
