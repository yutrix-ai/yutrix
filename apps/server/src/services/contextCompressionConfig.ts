import { inArray } from "drizzle-orm";

export const CONTEXT_COMPRESS_SETTING_KEYS = {
  fillPercent: "contextCompressFillPercent",
} as const;

export const DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT = 80;
export const MIN_CONTEXT_COMPRESS_FILL_PERCENT = 10;
export const MAX_CONTEXT_COMPRESS_FILL_PERCENT = 100;

export const CONTEXT_COMPRESS_SETTING_STRING_DEFAULTS: Record<string, string> = {
  [CONTEXT_COMPRESS_SETTING_KEYS.fillPercent]: String(DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT),
};

export interface ContextCompressConfig {
  /** Percentage of the model's configured context window (10–100). */
  fillPercent: number;
  /** Ratio in [0.1, 1.0]. */
  fillRatio: number;
}

const DEFAULT_CONFIG: ContextCompressConfig = {
  fillPercent: DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT,
  fillRatio: DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT / 100,
};

function parseFillPercent(raw: string | null | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT;
  const trimmed = String(raw).trim();
  if (!trimmed) return DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    return DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT;
  }
  return Math.max(
    MIN_CONTEXT_COMPRESS_FILL_PERCENT,
    Math.min(MAX_CONTEXT_COMPRESS_FILL_PERCENT, n),
  );
}

/**
 * Pure map -> config. Missing/empty/non-integer/non-positive values fall back
 * to 80%. Positive integers outside [10, 100] are clamped into range.
 */
export function resolveContextCompressConfig(
  map?: Record<string, string | null | undefined>,
): ContextCompressConfig {
  const fillPercent = parseFillPercent(map?.[CONTEXT_COMPRESS_SETTING_KEYS.fillPercent]);
  return {
    fillPercent,
    fillRatio: fillPercent / 100,
  };
}

let cached: ContextCompressConfig | null = null;

export function peekContextCompressConfig(): ContextCompressConfig {
  return cached ? { ...cached } : { ...DEFAULT_CONFIG };
}

export function applyContextCompressConfig(config: ContextCompressConfig): void {
  const fillPercent = parseFillPercent(String(config.fillPercent));
  cached = { fillPercent, fillRatio: fillPercent / 100 };
}

export function resetContextCompressConfigForTests(): void {
  cached = null;
}

export async function refreshContextCompressConfigCache(): Promise<ContextCompressConfig> {
  try {
    const { db } = await import("../db");
    const { systemSettings } = await import("../db/schema");
    const rows = await db
      .select()
      .from(systemSettings)
      .where(inArray(systemSettings.key, [CONTEXT_COMPRESS_SETTING_KEYS.fillPercent]));
    const map: Record<string, string> = {};
    for (const row of rows) {
      map[row.key] = row.value;
    }
    cached = resolveContextCompressConfig(map);
    return { ...cached };
  } catch {
    cached = { ...DEFAULT_CONFIG };
    return { ...cached };
  }
}
