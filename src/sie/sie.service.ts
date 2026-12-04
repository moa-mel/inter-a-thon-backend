import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type Candidate = {
  id: string;
  name: string;
  aliases: string[];
  description: string | null;
  score: number;
};

@Injectable()
export class SieService {
  private readonly logger = new Logger(SieService.name);
  private readonly mode: string;

  constructor(private readonly config: ConfigService) {
    this.mode = config.get('SIE_MODE', 'local');
  }

  async rerank(query: string, docs: Array<Omit<Candidate, 'score'>>): Promise<Candidate[]> {
    if (this.mode === 'serverless') {
      // Implement this adapter against the exact current Superlinked SIE Serverless
      // endpoint/schema provisioned for your workspace. Do not guess the API contract.
      // Send query + candidate document texts to SIE's reranking/scoring capability,
      // then map the returned candidate indices/scores back to these docs.
      if (!this.config.get('SIE_API_KEY') || !this.config.get('SIE_BASE_URL')) {
        throw new Error('SIE_API_KEY and SIE_BASE_URL are required in serverless mode');
      }
      this.logger.warn('SIE serverless adapter is not wired yet; configure it using your workspace docs.');
      throw new Error('Complete backend/src/sie/sie.service.ts serverless adapter before using SIE_MODE=serverless');
    }

    // Local development fallback. This is NOT SIE and is not the hackathon SIE integration.
    const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return docs.map((doc) => {
      const haystack = [doc.name, ...doc.aliases, doc.description ?? ''].join(' ').toLowerCase();
      const hits = terms.filter((term) => haystack.includes(term)).length;
      return { ...doc, score: terms.length ? hits / terms.length : 0 };
    }).sort((a, b) => b.score - a.score);
  }
}
