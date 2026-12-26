/**
 * Latency and (optional) cost tracking for an `EmailIntelligenceProvider`.
 *
 * - Wraps a provider without changing its behaviour or return values.
 * - Records only: operation, provider name, outcome, duration, and error class. Never prompts, bodies, or keys.
 * - Token counts are reported only when the wrapped provider exposes a usage snapshot (Gemini does).
 * - Cost is computed ONLY from pricing passed to the constructor; otherwise it is `null`. The dashboard does not pass any
 *   (there is deliberately no pricing setting yet), so in the product the cost is always `null`.
 *   No default price table is shipped, because prices change and an invented figure would be misleading.
 */
import type {
  EmailIntelligenceProvider,
  EmailIntelligenceRequest,
  ProviderInvokeOptions,
} from './types';
import type { DraftGenerationRequest } from '../drafts/types';

export interface TokenPricing {
  /** Currency units per 1,000,000 prompt tokens, as configured by the operator. */
  readonly promptPerMillion: number;
  /** Currency units per 1,000,000 output tokens, as configured by the operator. */
  readonly outputPerMillion: number;
  readonly currency: string;
}

export interface AiCallMetric {
  readonly operation: 'analyze' | 'generate_draft';
  readonly provider: string;
  readonly ok: boolean;
  readonly durationMs: number;
  /** Error constructor name only — never the message, which could echo content. */
  readonly errorClass: string | null;
  readonly at: string;
}

export interface AiMetricsSummary {
  readonly calls: number;
  readonly failures: number;
  readonly latencyMs: { readonly p50: number | null; readonly p95: number | null; readonly max: number | null };
  readonly byOperation: Record<string, { calls: number; failures: number }>;
  readonly tokens: { readonly prompt: number; readonly output: number } | null;
  readonly estimatedCost: { readonly amount: number; readonly currency: string } | null;
  readonly note: string;
}

type UsageSource = { getUsageSnapshot?: () => { promptTokens: number; candidatesTokens: number } };

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export class MeteredEmailIntelligenceProvider implements EmailIntelligenceProvider {
  readonly name: string;
  readonly mode: EmailIntelligenceProvider['mode'];
  generateDraft?: (request: DraftGenerationRequest, options?: ProviderInvokeOptions) => Promise<unknown>;
  private readonly metrics: AiCallMetric[] = [];

  constructor(
    private readonly inner: EmailIntelligenceProvider,
    private readonly options: { pricing?: TokenPricing; maxRecords?: number; now?: () => number } = {},
  ) {
    this.name = inner.name;
    this.mode = inner.mode;
    if (typeof inner.generateDraft === 'function') {
      this.generateDraft = (request, opts) =>
        this.measure('generate_draft', () => inner.generateDraft!(request, opts));
    }
  }

  analyzeEmail(request: EmailIntelligenceRequest, options?: ProviderInvokeOptions): Promise<unknown> {
    return this.measure('analyze', () => this.inner.analyzeEmail(request, options));
  }

  private async measure<T>(operation: AiCallMetric['operation'], run: () => Promise<T>): Promise<T> {
    const clock = this.options.now ?? (() => performance.now());
    const start = clock();
    let errorClass: string | null = null;
    try {
      return await run();
    } catch (e) {
      errorClass = e instanceof Error ? e.constructor.name : 'NonError';
      throw e;
    } finally {
      this.metrics.push({
        operation,
        provider: this.name,
        ok: errorClass === null,
        durationMs: Math.max(0, Math.round(clock() - start)),
        errorClass,
        at: new Date().toISOString(),
      });
      const max = this.options.maxRecords ?? 1000;
      if (this.metrics.length > max) this.metrics.splice(0, this.metrics.length - max);
    }
  }

  listMetrics(): readonly AiCallMetric[] {
    return this.metrics;
  }

  summarize(): AiMetricsSummary {
    const durations = this.metrics.map((m) => m.durationMs).sort((a, b) => a - b);
    const byOperation: Record<string, { calls: number; failures: number }> = {};
    for (const m of this.metrics) {
      const bucket = (byOperation[m.operation] ??= { calls: 0, failures: 0 });
      bucket.calls += 1;
      if (!m.ok) bucket.failures += 1;
    }
    const usage = (this.inner as UsageSource).getUsageSnapshot?.();
    const tokens = usage ? { prompt: usage.promptTokens, output: usage.candidatesTokens } : null;
    const pricing = this.options.pricing;
    const estimatedCost =
      tokens && pricing
        ? {
            amount:
              (tokens.prompt / 1_000_000) * pricing.promptPerMillion +
              (tokens.output / 1_000_000) * pricing.outputPerMillion,
            currency: pricing.currency,
          }
        : null;
    return {
      calls: this.metrics.length,
      failures: this.metrics.filter((m) => !m.ok).length,
      latencyMs: {
        p50: percentile(durations, 0.5),
        p95: percentile(durations, 0.95),
        max: durations.length ? durations[durations.length - 1] : null,
      },
      byOperation,
      tokens,
      estimatedCost,
      note: estimatedCost
        ? 'Cost is an estimate from the pricing supplied to this wrapper, not a billing statement.'
        : 'No cost shown: this build has no pricing setting, and the mock provider is free and local. Token counts appear only for providers that report usage.',
    };
  }
}
