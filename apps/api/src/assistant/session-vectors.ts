import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UUID_RE } from '@knowledge/contracts';
import { AiConfigService } from '../ai/ai-config.service.js';
import { FeaturesService } from '../auth/features.service.js';
import type { Env } from '../config/env.js';
import { EMBEDDING_PROVIDER, embeddingSignature, type EmbeddingProvider } from '../embedding/embedding.provider.js';
import { GraphService } from '../graph/graph.service.js';

@Injectable()
export class SessionVectors {
  readonly signature: string;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly features: FeaturesService,
    private readonly ai: AiConfigService,
    private readonly graph: GraphService,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
  ) {
    this.signature = embeddingSignature(config);
  }

  async enabled(workspaceId: string) {
    if (!this.config.get('ASSISTANT_HISTORY_EMBEDDINGS_ENABLED', { infer: true })) return false;
    if (this.config.get('EMBEDDINGS_PROVIDER', { infer: true }) === 'stub') return false;
    if ((await this.features.disabled(workspaceId)).includes('assistant')) return false;
    return (await this.ai.resolveFor(workspaceId, 'chat')).enabled;
  }

  async nearest(workspaceId: string, ownerId: string, query: string) {
    const search = async () => {
      if (!await this.enabled(workspaceId)) return [];
      const vector = await this.embeddings.embed(query);
      const hits = await this.graph.nearestSessionMessages(workspaceId, ownerId, this.signature, vector);
      const floor = Math.max(0.4, this.config.get('SEARCH_MIN_COSINE', { infer: true }));
      return hits.filter(hit => UUID_RE.test(hit.id) && hit.score >= floor && Number.isFinite(hit.score));
    };
    // The literal leg remains usable during a cold index, provider failure or slow graph.
    const timeout = new Promise<never[]>(resolve => setTimeout(() => resolve([]), 800).unref());
    return Promise.race([search(), timeout]).catch(() => []);
  }
}
