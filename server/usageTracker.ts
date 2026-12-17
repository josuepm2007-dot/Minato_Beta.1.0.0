import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyDetailedAiError } from './resilience/keyEngine.ts';
import { resolveStudioDataRoot } from './studioStore.ts';
import type {
  AgentRole,
  AiErrorCategory,
  ChatMessageInput,
  OperationalStatEntry,
  ProviderQuotaInfo,
  PublicProviderConfig,
  TokenUsageBreakdown,
  UsageMetricRecord,
  UsageSummarySnapshot,
} from './types.ts';

function atomicWriteJson(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, targetPath);
}

function readJsonFile<T>(targetPath: string, fallback: T): T {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    return JSON.parse(fs.readFileSync(targetPath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

export function estimateTokensFromText(text: string): number {
  const clean = String(text || '');
  if (!clean) return 0;
  return Math.max(1, Math.ceil(clean.length / 4));
}

export function estimateInputTokens(messages: ChatMessageInput[]): number {
  let chars = 0;
  let imageCount = 0;
  for (const m of messages) {
    chars += (m.content || '').length + 16;
    if (Array.isArray(m.images)) {
      imageCount += m.images.length;
    }
  }
  return Math.max(1, Math.ceil(chars / 4)) + imageCount * 258;
}

export function estimateModelCostUsd(
  providerName: string,
  modelId: string,
  inputTokens: number,
  outputTokens: number
): { usd: number; costBasis: 'free_tier' | 'estimated_usd' } {
  const provLower = String(providerName || '').toLowerCase();
  const modLower = String(modelId || '').toLowerCase();
  if (
    provLower === 'pollinations' ||
    provLower === 'ollama' ||
    provLower === 'lm studio' ||
    provLower === 'groq' ||
    provLower === 'nvidia nim' ||
    provLower === 'cohere' ||
    modLower.endsWith(':free') ||
    modLower === 'openrouter/free' ||
    modLower.includes('flash-lite') ||
    modLower.includes('hydrogen')
  ) {
    return { usd: 0, costBasis: 'free_tier' };
  }
  let inRatePer1M = 0.5;
  let outRatePer1M = 1.5;
  if (modLower.includes('opus') || modLower.includes('pro') || modLower.includes('gpt-6')) {
    inRatePer1M = 3.0;
    outRatePer1M = 12.0;
  } else if (modLower.includes('sonnet') || modLower.includes('claude')) {
    inRatePer1M = 3.0;
    outRatePer1M = 15.0;
  } else if (modLower.includes('deepseek')) {
    inRatePer1M = 0.27;
    outRatePer1M = 1.1;
  } else if (modLower.includes('mistral')) {
    inRatePer1M = 0.2;
    outRatePer1M = 0.6;
  }
  const usd = Number(
    ((inputTokens * inRatePer1M + outputTokens * outRatePer1M) / 1_000_000).toFixed(6)
  );
  return { usd, costBasis: 'estimated_usd' };
}

export function classifyAiError(
  errOrMsg: unknown,
  httpStatus?: number
): AiErrorCategory {
  return classifyDetailedAiError(errOrMsg, httpStatus).category;
}

interface CooldownEntry {
  until: number;
  category: AiErrorCategory;
  reason: string;
}

export class UsageTracker {
  private metricsPath: string;
  private quotasPath: string;
  private opsPath: string;
  private records: UsageMetricRecord[];
  private quotas: Record<string, ProviderQuotaInfo>;
  private operationalStats: Record<string, OperationalStatEntry>;
  private cooldowns = new Map<string, CooldownEntry>();
  private invalidKeyProviders = new Set<string>();
  private healthyKeyChecker: ((providerName: string) => boolean) | null = null;
  public readonly dataRoot: string;

  constructor(dataRoot = resolveStudioDataRoot()) {
    this.dataRoot = dataRoot;
    this.metricsPath = path.join(dataRoot, 'usage-metrics.json');
    this.quotasPath = path.join(dataRoot, 'provider-quotas.json');
    this.opsPath = path.join(dataRoot, 'operational-stats.json');
    this.records = readJsonFile<UsageMetricRecord[]>(this.metricsPath, []);
    this.quotas = readJsonFile<Record<string, ProviderQuotaInfo>>(this.quotasPath, {});
    this.operationalStats = readJsonFile<Record<string, OperationalStatEntry>>(
      this.opsPath,
      {}
    );
  }

  setHealthyKeyChecker(fn: (providerName: string) => boolean): void {
    this.healthyKeyChecker = fn;
  }

  clearInvalidKey(providerName: string): void {
    this.invalidKeyProviders.delete(providerName);
    this.cooldowns.delete(`provider:${providerName}`);
  }

  isProviderKeyInvalid(providerName: string): boolean {
    if (this.healthyKeyChecker && this.healthyKeyChecker(providerName)) {
      return false;
    }
    return this.invalidKeyProviders.has(providerName);
  }

  markCooldown(
    providerName: string,
    modelId: string,
    category: AiErrorCategory,
    reason: string
  ): void {
    if (category === 'user_cancelled') return;
    if (this.healthyKeyChecker && category !== 'model_unavailable' && this.healthyKeyChecker(providerName)) {
      // Other healthy keys remain in the pool for this provider; do not block the whole provider
      return;
    }
    const now = Date.now();
    if (category === 'invalid_key') {
      this.invalidKeyProviders.add(providerName);
      this.cooldowns.set(`provider:${providerName}`, {
        until: now + 300_000,
        category,
        reason,
      });
      return;
    }

    const retrySecMatch = String(reason || '').match(/retry after\s+(\d+)\s*s/i);
    const rateLimitTtl = retrySecMatch
      ? Math.min(60_000, Math.max(15_000, Number(retrySecMatch[1]) * 1000))
      : 30_000;

    const ttlMs =
      category === 'quota_exhausted'
        ? 120_000
        : category === 'rate_limit'
          ? rateLimitTtl
          : category === 'model_unavailable'
            ? 180_000
            : category === 'connection_error'
              ? 45_000
              : 15_000;

    if (category === 'model_unavailable') {
      this.cooldowns.set(`model:${providerName}::${modelId}`, {
        until: now + ttlMs,
        category,
        reason,
      });
    } else {
      this.cooldowns.set(`provider:${providerName}`, {
        until: now + ttlMs,
        category,
        reason,
      });
    }
  }

  getCooldown(providerName: string, modelId?: string): CooldownEntry | null {
    const now = Date.now();
    const provEntry = this.cooldowns.get(`provider:${providerName}`);
    if (provEntry) {
      if (provEntry.until > now) return provEntry;
      this.cooldowns.delete(`provider:${providerName}`);
    }
    if (modelId) {
      const modEntry = this.cooldowns.get(`model:${providerName}::${modelId}`);
      if (modEntry) {
        if (modEntry.until > now) return modEntry;
        this.cooldowns.delete(`model:${providerName}::${modelId}`);
      }
    }
    return null;
  }

  recordRateLimitHeaders(providerName: string, headers: Headers): void {
    const pickNum = (...names: string[]): number | null => {
      for (const n of names) {
        const val = headers.get(n);
        if (val !== null && val.trim() !== '') {
          const parsed = Number(val);
          if (Number.isFinite(parsed) && parsed >= 0) return parsed;
        }
      }
      return null;
    };
    const pickStr = (...names: string[]): string | null => {
      for (const n of names) {
        const val = headers.get(n);
        if (val && val.trim()) return val.trim();
      }
      return null;
    };

    const limitRequests = pickNum(
      'x-ratelimit-limit-requests',
      'anthropic-ratelimit-requests-limit'
    );
    const remainingRequests = pickNum(
      'x-ratelimit-remaining-requests',
      'anthropic-ratelimit-requests-remaining'
    );
    const limitTokens = pickNum(
      'x-ratelimit-limit-tokens',
      'anthropic-ratelimit-tokens-limit'
    );
    const remainingTokens = pickNum(
      'x-ratelimit-remaining-tokens',
      'anthropic-ratelimit-tokens-remaining'
    );
    const resetRequests = pickStr(
      'x-ratelimit-reset-requests',
      'anthropic-ratelimit-requests-reset'
    );
    const resetTokens = pickStr(
      'x-ratelimit-reset-tokens',
      'anthropic-ratelimit-tokens-reset'
    );

    const hasTokens = limitTokens !== null || remainingTokens !== null;
    const hasRequests = limitRequests !== null || remainingRequests !== null;

    if (!hasTokens && !hasRequests) {
      // Do not overwrite confirmed headers if provider skipped headers on one response,
      // otherwise record explicitly that provider does not expose quota headers.
      if (!this.quotas[providerName]) {
        this.quotas[providerName] = {
          providerName,
          limitRequests: null,
          remainingRequests: null,
          limitTokens: null,
          remainingTokens: null,
          quotaStatus: 'unavailable',
          note: 'El proveedor no expone encabezados ni API de cuota restante.',
          updatedAt: new Date().toISOString(),
        };
        atomicWriteJson(this.quotasPath, this.quotas);
      }
      return;
    }

    const quotaStatus: ProviderQuotaInfo['quotaStatus'] =
      remainingTokens !== null && limitTokens !== null
        ? 'confirmed'
        : 'partial';

    this.quotas[providerName] = {
      providerName,
      limitRequests,
      remainingRequests,
      limitTokens,
      remainingTokens,
      resetRequests,
      resetTokens,
      quotaStatus,
      note:
        quotaStatus === 'confirmed'
          ? 'Datos de límite y tokens restantes reportados por encabezados HTTP del proveedor.'
          : 'Datos parciales reportados por encabezados HTTP del proveedor.',
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(this.quotasPath, this.quotas);
  }

  recordUsage(entry: {
    runId?: string;
    agentId?: string;
    agentName?: string;
    taskType: string;
    providerName: string;
    modelId: string;
    reportedUsage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    estimatedInputTokens: number;
    estimatedOutputTokens: number;
    latencyMs: number;
    ok: boolean;
    errorCategory?: AiErrorCategory;
    errorMessage?: string;
  }): UsageMetricRecord {
    const hasReported = Boolean(
      entry.reportedUsage &&
        ((entry.reportedUsage.inputTokens ?? 0) > 0 ||
          (entry.reportedUsage.outputTokens ?? 0) > 0 ||
          (entry.reportedUsage.totalTokens ?? 0) > 0)
    );

    const inputTokens = hasReported
      ? Number(entry.reportedUsage?.inputTokens ?? entry.estimatedInputTokens)
      : entry.estimatedInputTokens;
    const outputTokens = hasReported
      ? Number(entry.reportedUsage?.outputTokens ?? entry.estimatedOutputTokens)
      : entry.estimatedOutputTokens;
    const totalTokens = hasReported
      ? Number(entry.reportedUsage?.totalTokens ?? inputTokens + outputTokens)
      : inputTokens + outputTokens;

    if (entry.ok) {
      this.invalidKeyProviders.delete(entry.providerName);
    }

    const record: UsageMetricRecord = {
      id: `usg-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: new Date().toISOString(),
      runId: entry.runId,
      agentId: entry.agentId,
      agentName: entry.agentName,
      taskType: entry.taskType,
      providerName: entry.providerName,
      modelId: entry.modelId,
      inputTokens,
      outputTokens,
      totalTokens,
      source: hasReported ? 'provider_reported' : 'minato_estimated',
      latencyMs: Math.max(0, Math.round(entry.latencyMs)),
      ok: entry.ok,
      errorCategory: entry.errorCategory,
      errorMessage: entry.errorMessage?.slice(0, 300),
    };

    this.records.unshift(record);
    if (this.records.length > 600) {
      this.records.length = 600;
    }
    atomicWriteJson(this.metricsPath, this.records);
    return record;
  }

  recordOperationalOutcome(
    role: AgentRole,
    providerName: string,
    modelId: string,
    ok: boolean,
    latencyMs: number,
    errorCategory?: AiErrorCategory
  ): void {
    const key = `${role}::${providerName}::${modelId}`;
    const prev = this.operationalStats[key];
    const totalPrev = prev ? prev.successes + prev.failures : 0;
    const nextAvg =
      totalPrev > 0
        ? Math.round(((prev?.avgLatencyMs || latencyMs) * totalPrev + latencyMs) / (totalPrev + 1))
        : Math.round(latencyMs);

    this.operationalStats[key] = {
      key,
      role,
      providerName,
      modelId,
      successes: (prev?.successes || 0) + (ok ? 1 : 0),
      failures: (prev?.failures || 0) + (ok ? 0 : 1),
      avgLatencyMs: nextAvg,
      lastErrorCategory: ok ? prev?.lastErrorCategory : errorCategory,
      lastUpdatedAt: new Date().toISOString(),
    };
    atomicWriteJson(this.opsPath, this.operationalStats);
  }

  getOperationalStat(
    role: AgentRole,
    providerName: string,
    modelId: string
  ): OperationalStatEntry | undefined {
    return this.operationalStats[`${role}::${providerName}::${modelId}`];
  }

  getOperationalStats(): OperationalStatEntry[] {
    return Object.values(this.operationalStats).sort((a, b) =>
      b.lastUpdatedAt.localeCompare(a.lastUpdatedAt)
    );
  }

  static mergeBreakdowns(items: TokenUsageBreakdown[]): TokenUsageBreakdown {
    let inputTokens = 0;
    let outputTokens = 0;
    let allReported = items.length > 0;
    for (const item of items) {
      inputTokens += item.inputTokens;
      outputTokens += item.outputTokens;
      if (item.source !== 'provider_reported') {
        allReported = false;
      }
    }
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      source: allReported ? 'provider_reported' : 'minato_estimated',
    };
  }

  getSummarySnapshot(publicProviders: PublicProviderConfig[]): UsageSummarySnapshot {
    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      providerReportedTokens: 0,
      estimatedTokens: 0,
      estimatedCostUsd: 0,
      avgLatencyMs: 0,
      requests: 0,
      successfulRequests: 0,
      failedRequests: 0,
    };

    const byAgentMap = new Map<
      string,
      UsageSummarySnapshot['byAgent'][number]
    >();
    const byModelMap = new Map<
      string,
      UsageSummarySnapshot['byModel'][number] & { _latencySum: number }
    >();
    const byProviderMap = new Map<
      string,
      UsageSummarySnapshot['byProvider'][number] & { _latencySum: number }
    >();

    for (const p of publicProviders) {
      const hasBackup = (p.backupKeys || []).some(
        (b) =>
          b.enabled !== false &&
          !b.exhausted &&
          b.status !== 'invalid_key' &&
          b.status !== 'insufficient_permissions' &&
          b.status !== 'disabled'
      );
      const primaryHealthy =
        p.hasKey &&
        p.primaryKeyStatus !== 'invalid_key' &&
        p.primaryKeyStatus !== 'insufficient_permissions' &&
        p.primaryKeyStatus !== 'quota_exhausted';
      const allBackupsExhausted =
        (p.backupKeys || []).length > 0 &&
        (p.backupKeys || []).every((b) => b.exhausted || b.status === 'quota_exhausted');
      const isKeyless = p.accessTier === 'free_keyless' || p.type === 'ollama';

      let keyStatus: UsageSummarySnapshot['byProvider'][number]['keyStatus'] = 'ok';
      if (this.isProviderKeyInvalid(p.name) && !hasBackup) {
        keyStatus = 'invalid';
      } else if (!p.hasKey && isKeyless) {
        keyStatus = 'keyless';
      } else if (!p.hasKey && !hasBackup) {
        keyStatus = allBackupsExhausted ? 'exhausted' : 'missing';
      } else if (
        !primaryHealthy &&
        !hasBackup &&
        (p.primaryKeyStatus === 'quota_exhausted' ||
          this.getCooldown(p.name)?.category === 'quota_exhausted')
      ) {
        keyStatus = 'exhausted';
      } else if (!primaryHealthy && !hasBackup && (p.primaryKeyStatus === 'invalid_key' || p.primaryKeyStatus === 'insufficient_permissions')) {
        keyStatus = 'invalid';
      }

      byProviderMap.set(p.name, {
        providerName: p.name,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requests: 0,
        errors: 0,
        avgLatencyMs: 0,
        availabilityPct: 100,
        estimatedCostUsd: 0,
        keyStatus,
        quota: this.quotas[p.name] || {
          providerName: p.name,
          limitRequests: null,
          remainingRequests: null,
          limitTokens: null,
          remainingTokens: null,
          quotaStatus: 'unavailable',
          note:
            p.accessTier === 'free_keyless'
              ? 'Proveedor sin cuota fija por API; métrica medida localmente.'
              : 'Este proveedor aún no reportó encabezados de cuota restante.',
          updatedAt: new Date().toISOString(),
        },
        recentErrors: [],
        providerReportedTokens: 0,
        estimatedTokens: 0,
        _latencySum: 0,
      });
    }

    let totalLatencySum = 0;

    for (const r of this.records) {
      const costEst = estimateModelCostUsd(
        r.providerName,
        r.modelId,
        r.inputTokens,
        r.outputTokens
      );
      totals.inputTokens += r.inputTokens;
      totals.outputTokens += r.outputTokens;
      totals.totalTokens += r.totalTokens;
      totals.estimatedCostUsd = Number((totals.estimatedCostUsd + costEst.usd).toFixed(6));
      totalLatencySum += r.latencyMs;
      totals.requests += 1;
      if (r.ok) totals.successfulRequests += 1;
      else totals.failedRequests += 1;
      if (r.source === 'provider_reported') {
        totals.providerReportedTokens += r.totalTokens;
      } else {
        totals.estimatedTokens += r.totalTokens;
      }

      if (r.agentId) {
        const aEntry = byAgentMap.get(r.agentId) || {
          agentId: r.agentId,
          agentName: r.agentName || r.agentId,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          requests: 0,
          errors: 0,
          providerReportedTokens: 0,
          estimatedTokens: 0,
        };
        aEntry.inputTokens += r.inputTokens;
        aEntry.outputTokens += r.outputTokens;
        aEntry.totalTokens += r.totalTokens;
        aEntry.requests += 1;
        if (!r.ok) aEntry.errors += 1;
        if (r.source === 'provider_reported') {
          aEntry.providerReportedTokens += r.totalTokens;
        } else {
          aEntry.estimatedTokens += r.totalTokens;
        }
        byAgentMap.set(r.agentId, aEntry);
      }

      const modelKey = `${r.providerName}::${r.modelId}`;
      const mEntry = byModelMap.get(modelKey) || {
        providerName: r.providerName,
        modelId: r.modelId,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requests: 0,
        errors: 0,
        avgLatencyMs: 0,
        estimatedCostUsd: 0,
        costBasis: costEst.costBasis,
        providerReportedTokens: 0,
        estimatedTokens: 0,
        _latencySum: 0,
      };
      mEntry.inputTokens += r.inputTokens;
      mEntry.outputTokens += r.outputTokens;
      mEntry.totalTokens += r.totalTokens;
      mEntry.requests += 1;
      if (!r.ok) mEntry.errors += 1;
      mEntry._latencySum += r.latencyMs;
      mEntry.avgLatencyMs = Math.round(mEntry._latencySum / mEntry.requests);
      mEntry.estimatedCostUsd = Number(((mEntry.estimatedCostUsd || 0) + costEst.usd).toFixed(6));
      if (r.source === 'provider_reported') {
        mEntry.providerReportedTokens += r.totalTokens;
      } else {
        mEntry.estimatedTokens += r.totalTokens;
      }
      byModelMap.set(modelKey, mEntry);

      const pEntry = byProviderMap.get(r.providerName) || {
        providerName: r.providerName,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requests: 0,
        errors: 0,
        avgLatencyMs: 0,
        availabilityPct: 100,
        estimatedCostUsd: 0,
        keyStatus: 'ok' as const,
        quota: this.quotas[r.providerName] || null,
        recentErrors: [],
        providerReportedTokens: 0,
        estimatedTokens: 0,
        _latencySum: 0,
      };
      pEntry.inputTokens += r.inputTokens;
      pEntry.outputTokens += r.outputTokens;
      pEntry.totalTokens += r.totalTokens;
      pEntry.requests += 1;
      pEntry._latencySum += r.latencyMs;
      pEntry.avgLatencyMs = Math.round(pEntry._latencySum / pEntry.requests);
      pEntry.estimatedCostUsd = Number(((pEntry.estimatedCostUsd || 0) + costEst.usd).toFixed(6));
      if (!r.ok) {
        pEntry.errors += 1;
        if (pEntry.recentErrors.length < 5) {
          pEntry.recentErrors.push({
            timestamp: r.timestamp,
            category: r.errorCategory || 'unknown',
            message: r.errorMessage || 'Error de ejecución',
            modelId: r.modelId,
          });
        }
      }
      pEntry.availabilityPct =
        pEntry.requests > 0
          ? Number((((pEntry.requests - pEntry.errors) / pEntry.requests) * 100).toFixed(1))
          : 100;
      if (r.source === 'provider_reported') {
        pEntry.providerReportedTokens += r.totalTokens;
      } else {
        pEntry.estimatedTokens += r.totalTokens;
      }
      byProviderMap.set(r.providerName, pEntry);
    }

    if (totals.requests > 0) {
      totals.avgLatencyMs = Math.round(totalLatencySum / totals.requests);
    }

    const roleAgg = new Map<
      AgentRole,
      { successes: number; failures: number; latencyWeighted: number }
    >();
    for (const op of Object.values(this.operationalStats)) {
      const total = op.successes + op.failures;
      const cur = roleAgg.get(op.role) || { successes: 0, failures: 0, latencyWeighted: 0 };
      cur.successes += op.successes;
      cur.failures += op.failures;
      cur.latencyWeighted += op.avgLatencyMs * total;
      roleAgg.set(op.role, cur);
    }
    const byRole: NonNullable<UsageSummarySnapshot['byRole']> = Array.from(roleAgg.entries())
      .map(([role, agg]) => {
        const total = agg.successes + agg.failures;
        return {
          role,
          successes: agg.successes,
          failures: agg.failures,
          availabilityPct: total > 0 ? Number(((agg.successes / total) * 100).toFixed(1)) : 100,
          avgLatencyMs: total > 0 ? Math.round(agg.latencyWeighted / total) : 0,
        };
      })
      .sort((a, b) => (b.successes + b.failures) - (a.successes + a.failures));

    return {
      totals,
      byAgent: Array.from(byAgentMap.values()).sort(
        (a, b) => b.totalTokens - a.totalTokens
      ),
      byModel: Array.from(byModelMap.values())
        .map(({ _latencySum: _unused, ...rest }) => rest)
        .sort((a, b) => b.totalTokens - a.totalTokens),
      byProvider: Array.from(byProviderMap.values())
        .map(({ _latencySum: _unused, ...rest }) => rest)
        .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens),
      byRole,
      recentHistory: this.records.slice(0, 60),
    };
  }
}
