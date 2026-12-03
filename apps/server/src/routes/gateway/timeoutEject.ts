import type { ProxyAgent } from "undici";
import {
  FIRST_TOKEN_TIMEOUT_MESSAGE,
  STREAM_CHUNK_TIMEOUT_MESSAGE,
} from "./clientClosed";

export const DEFAULT_TIMEOUT_EJECT_MAX_AGE_MS = 5 * 60_000;

export type TimeoutEjectKey = {
  routeId: string;
  providerId: string;
  modelId: string;
};

export function timeoutEjectKey(key: TimeoutEjectKey): string {
  return `${key.routeId}::${key.providerId}::${key.modelId}`;
}

export type TimeoutEjectProbeSpec = {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  upstreamProxyUrl?: string;
};

export type TimeoutEjectProbeResult = {
  ok: boolean;
  status?: number;
  error?: string;
  latencyMs: number;
};

type TimeoutEjectRecord = {
  ejectedAt: number;
  probeInFlight: boolean;
  probeSpec?: TimeoutEjectProbeSpec;
};

const probeProxyAgentCache = new Map<string, ProxyAgent>();
async function getProbeProxyAgent(proxyUrl: string): Promise<ProxyAgent> {
  let agent = probeProxyAgentCache.get(proxyUrl);
  if (!agent) {
    const { ProxyAgent: PA } = await import("undici");
    agent = new PA(proxyUrl);
    probeProxyAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

export function isNoAnswerTimeoutFailure(input: {
  status?: number;
  message?: string;
}): boolean {
  const message = String(input.message || "");
  if (message === STREAM_CHUNK_TIMEOUT_MESSAGE) return false;
  if (message === FIRST_TOKEN_TIMEOUT_MESSAGE) return true;
  if (input.status !== 504) return false;
  return /aborted|timeout|超时/i.test(message);
}

export function parseRouteL0Identity(route: {
  providerId?: string;
  modelId?: string;
  targets?: unknown;
} | null | undefined): { providerId: string; modelId: string } | null {
  if (!route) return null;
  try {
    const raw = typeof route.targets === "string" ? JSON.parse(route.targets) : route.targets;
    if (Array.isArray(raw) && raw[0]?.providerId && raw[0]?.modelId) {
      return { providerId: String(raw[0].providerId), modelId: String(raw[0].modelId) };
    }
  } catch {
    /* fall through to top-level fields */
  }
  if (route.providerId && route.modelId) {
    return { providerId: String(route.providerId), modelId: String(route.modelId) };
  }
  return null;
}

export class TimeoutEjectStore {
  private records = new Map<string, TimeoutEjectRecord>();
  private readonly maxEjectMs: number;

  constructor(options?: { maxEjectMs?: number }) {
    const raw = options?.maxEjectMs;
    this.maxEjectMs =
      typeof raw === "number" && Number.isFinite(raw) && raw >= 0
        ? Math.floor(raw)
        : DEFAULT_TIMEOUT_EJECT_MAX_AGE_MS;
  }

  private isExpired(record: TimeoutEjectRecord, now: number): boolean {
    return this.maxEjectMs > 0 && now - record.ejectedAt >= this.maxEjectMs;
  }

  reset(): void {
    this.records.clear();
  }

  isEjected(key: TimeoutEjectKey, now = Date.now()): boolean {
    const id = timeoutEjectKey(key);
    const existing = this.records.get(id);
    if (!existing) return false;
    if (this.isExpired(existing, now)) {
      this.records.delete(id);
      return false;
    }
    return true;
  }

  shouldSkipL0(enabled: boolean, key: TimeoutEjectKey, now = Date.now()): boolean {
    return !!enabled && this.isEjected(key, now);
  }

  /** Eject L0. Returns whether a new background probe should start. */
  markEjected(
    key: TimeoutEjectKey,
    probeSpec?: TimeoutEjectProbeSpec,
    now = Date.now(),
  ): { startProbe: boolean } {
    const id = timeoutEjectKey(key);
    const existing = this.records.get(id);
    if (existing && !this.isExpired(existing, now)) {
      if (probeSpec) existing.probeSpec = probeSpec;
      if (existing.probeInFlight) return { startProbe: false };
      if (!existing.probeSpec) return { startProbe: false };
      existing.probeInFlight = true;
      return { startProbe: true };
    }
    this.records.set(id, { ejectedAt: now, probeInFlight: !!probeSpec, probeSpec });
    return { startProbe: !!probeSpec };
  }

  probeSpec(key: TimeoutEjectKey): TimeoutEjectProbeSpec | undefined {
    return this.records.get(timeoutEjectKey(key))?.probeSpec;
  }

  finishProbe(key: TimeoutEjectKey, success: boolean): void {
    const id = timeoutEjectKey(key);
    const existing = this.records.get(id);
    if (!existing) return;
    if (success) {
      this.records.delete(id);
      return;
    }
    existing.probeInFlight = false;
  }

  observingForRoute(routeId: string, now = Date.now()): boolean {
    if (!routeId) return false;
    const prefix = `${routeId}::`;
    for (const [id, record] of this.records.entries()) {
      if (!id.startsWith(prefix)) continue;
      if (this.isExpired(record, now)) {
        this.records.delete(id);
        continue;
      }
      return true;
    }
    return false;
  }
}

export const globalTimeoutEjectStore = new TimeoutEjectStore();

export function timeoutEjectAdminFields(route: {
  id?: string;
  timeoutEjectEnabled?: boolean | number | null;
  providerId?: string;
  modelId?: string;
  targets?: unknown;
}): { timeoutEjectEnabled: boolean; timeoutEjectObserving: boolean } {
  const timeoutEjectEnabled = !!route?.timeoutEjectEnabled;
  return {
    timeoutEjectEnabled,
    timeoutEjectObserving: timeoutEjectEnabled && globalTimeoutEjectStore.observingForRoute(String(route?.id || "")),
  };
}

export function isFunnelL0Attempt(attempt: { targetIndex?: number } | null | undefined): boolean {
  return !!attempt && (Number(attempt.targetIndex) || 0) === 0;
}

export function timeoutEjectKeyFromAttempt(
  route: { id?: string } | null | undefined,
  attempt: { providerId?: string; modelId?: string } | null | undefined,
): TimeoutEjectKey | null {
  if (!route?.id || !attempt?.providerId || !attempt?.modelId) return null;
  return { routeId: String(route.id), providerId: String(attempt.providerId), modelId: String(attempt.modelId) };
}

export function shouldSkipCurrentAttempt(
  enabled: boolean,
  route: { id?: string } | null | undefined,
  attempt: { providerId?: string; modelId?: string; targetIndex?: number } | null | undefined,
  store: TimeoutEjectStore = globalTimeoutEjectStore,
): boolean {
  if (!enabled || !isFunnelL0Attempt(attempt)) return false;
  const key = timeoutEjectKeyFromAttempt(route, attempt);
  if (!key) return false;
  return store.shouldSkipL0(true, key);
}

export function noAnswerTimeoutMessageFrom(responseData: any, fallback?: string): string {
  return String(
    responseData?.terminalError?.message
    || responseData?.data?.error?.message
    || fallback
    || "",
  );
}

function sanitizeProbeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === "content-length") continue;
    out[key] = value;
  }
  return out;
}

/**
 * Build a minimal health-check payload so background recovery probes never
 * pin or replay multi-megabyte user conversations that caused the timeout.
 */
export function buildLightweightProbeBody(input: {
  body: unknown;
  upstreamPath?: string;
  protocol?: string;
  modelId?: string;
}): string {
  let parsed: any = input.body;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return parsed;
    }
  }

  const path = String(input.upstreamPath || "");
  const protocol = String(input.protocol || "").toLowerCase();
  const isGoogleNative = protocol === "google-native" || /generateContent/i.test(path);
  if (isGoogleNative) {
    return JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { maxOutputTokens: 16 },
    });
  }

  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  const model = (typeof obj?.model === "string" && obj.model) || input.modelId || "";

  const isAnthropic = protocol === "anthropic" || /\/messages\b/i.test(path);
  if (isAnthropic && model) {
    return JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });
  }

  if (model) {
    const usesMaxCompletionTokens =
      obj?.max_completion_tokens !== undefined && obj?.max_tokens === undefined;
    return JSON.stringify({
      model,
      ...(usesMaxCompletionTokens ? { max_completion_tokens: 16 } : { max_tokens: 16 }),
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });
  }

  return typeof input.body === "string" ? input.body : JSON.stringify(input.body ?? {});
}

export function buildTimeoutEjectProbeSpec(input: {
  baseUrl: string;
  upstreamPath: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  upstreamProxyUrl?: string;
  protocol?: string;
  modelId?: string;
}): TimeoutEjectProbeSpec {
  let url = `${input.baseUrl}${input.upstreamPath}`;
  if (input.baseUrl.endsWith(input.upstreamPath)) url = input.baseUrl;
  return {
    url,
    headers: sanitizeProbeHeaders(input.headers),
    body: buildLightweightProbeBody({
      body: input.body,
      upstreamPath: input.upstreamPath,
      protocol: input.protocol,
      modelId: input.modelId,
    }),
    timeoutMs: Math.max(1, Math.floor(input.timeoutMs || 0) || 1),
    ...(input.upstreamProxyUrl ? { upstreamProxyUrl: input.upstreamProxyUrl } : {}),
  };
}

export function maybeNoteTimeoutEject(input: {
  enabled: boolean;
  route?: { id?: string } | null;
  attempt?: { providerId?: string; modelId?: string; targetIndex?: number } | null;
  status?: number;
  message?: string;
  probeSpec?: TimeoutEjectProbeSpec;
  store?: TimeoutEjectStore;
  onProbeResult?: (result: TimeoutEjectProbeResult) => void;
}): void {
  if (!input.enabled || !isFunnelL0Attempt(input.attempt)) return;
  if (!isNoAnswerTimeoutFailure({ status: input.status, message: input.message })) return;
  const key = timeoutEjectKeyFromAttempt(input.route, input.attempt);
  if (!key) return;
  noteNoAnswerTimeoutEject({
    store: input.store,
    enabled: true,
    key,
    probeSpec: input.probeSpec,
    onProbeResult: input.onProbeResult,
  });
}

export async function runDiscardedUpstreamProbeDetailed(input: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  upstreamProxyUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<TimeoutEjectProbeResult> {
  const timeoutMs = Math.max(1, Math.floor(input.timeoutMs || 0) || 1);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let dispatcher: ProxyAgent | undefined;
    if (input.upstreamProxyUrl) {
      dispatcher = await getProbeProxyAgent(input.upstreamProxyUrl);
    }
    const doFetch: typeof fetch = input.fetchImpl
      || (dispatcher ? ((await import("undici")).fetch as unknown as typeof fetch) : fetch);

    const response = await doFetch(input.url, {
      method: "POST",
      headers: input.headers,
      body: input.body,
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    } as any);
    const latencyMs = Date.now() - startedAt;
    if (!response || (response as any).ok === false) {
      return {
        ok: false,
        status: (response as any)?.status,
        error: response ? `HTTP ${(response as any).status}` : "empty response",
        latencyMs,
      };
    }
    const body = (response as any).body;
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      try {
        await reader.read();
        return { ok: true, status: (response as any).status, latencyMs: Date.now() - startedAt };
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    return { ok: true, status: (response as any).status, latencyMs };
  } catch (err: any) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err || "probe failed"),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDiscardedUpstreamProbe(input: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  upstreamProxyUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const result = await runDiscardedUpstreamProbeDetailed(input);
  return result.ok;
}

export function timeoutEjectEnabled(route: { timeoutEjectEnabled?: boolean | number | null } | null | undefined): boolean {
  return !!route?.timeoutEjectEnabled;
}

export function noteNoAnswerTimeoutEject(input: {
  store?: TimeoutEjectStore;
  enabled: boolean;
  key: TimeoutEjectKey | null;
  probeSpec?: TimeoutEjectProbeSpec;
  onProbeResult?: (result: TimeoutEjectProbeResult) => void;
}): void {
  if (!input.enabled || !input.key) return;
  const store = input.store || globalTimeoutEjectStore;
  const { startProbe } = store.markEjected(input.key, input.probeSpec);
  const spec = input.probeSpec || store.probeSpec(input.key);
  if (startProbe && spec) {
    launchDiscardedUpstreamProbe({
      store,
      key: input.key,
      ...spec,
      onProbeResult: input.onProbeResult,
    });
  }
}

export function launchDiscardedUpstreamProbe(input: {
  store: TimeoutEjectStore;
  key: TimeoutEjectKey;
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  upstreamProxyUrl?: string;
  fetchImpl?: typeof fetch;
  onProbeResult?: (result: TimeoutEjectProbeResult) => void;
}): void {
  void runDiscardedUpstreamProbeDetailed(input)
    .then((result) => {
      input.store.finishProbe(input.key, result.ok);
      try {
        input.onProbeResult?.(result);
      } catch {
        /* never let probe telemetry throw */
      }
    })
    .catch((err) => {
      input.store.finishProbe(input.key, false);
      try {
        input.onProbeResult?.({
          ok: false,
          error: err instanceof Error ? err.message : String(err || "probe failed"),
          latencyMs: 0,
        });
      } catch {
        /* never let probe telemetry throw */
      }
    });
}
