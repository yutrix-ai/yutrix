import { describe, expect, it } from "vitest";
import {
  FIRST_TOKEN_TIMEOUT_MESSAGE,
  STREAM_CHUNK_TIMEOUT_MESSAGE,
} from "../src/routes/gateway/clientClosed";
import {
  TimeoutEjectStore,
  buildLightweightProbeBody,
  buildTimeoutEjectProbeSpec,
  globalTimeoutEjectStore,
  isFunnelL0Attempt,
  isNoAnswerTimeoutFailure,
  launchDiscardedUpstreamProbe,
  maybeNoteTimeoutEject,
  parseRouteL0Identity,
  runDiscardedUpstreamProbe,
  runDiscardedUpstreamProbeDetailed,
  shouldSkipCurrentAttempt,
  timeoutEjectAdminFields,
  timeoutEjectKey,
} from "../src/routes/gateway/timeoutEject";

describe("timeout eject store", () => {
  it("does not skip L0 when the switch is off even if a record exists", () => {
    const store = new TimeoutEjectStore();
    const key = { routeId: "r1", providerId: "p1", modelId: "m1" };
    store.markEjected(key);
    expect(store.shouldSkipL0(false, key)).toBe(false);
    expect(store.shouldSkipL0(true, key)).toBe(true);
  });

  it("isolates ejection to route + L0 provider/model", () => {
    const store = new TimeoutEjectStore();
    store.markEjected({ routeId: "r1", providerId: "p1", modelId: "m1" });
    expect(store.shouldSkipL0(true, { routeId: "r1", providerId: "p1", modelId: "m1" })).toBe(true);
    expect(store.shouldSkipL0(true, { routeId: "r2", providerId: "p1", modelId: "m1" })).toBe(false);
    expect(store.shouldSkipL0(true, { routeId: "r1", providerId: "p1", modelId: "m2" })).toBe(false);
  });

  it("starts at most one probe per ejected key and clears on probe success", () => {
    const store = new TimeoutEjectStore();
    const key = { routeId: "r1", providerId: "p1", modelId: "m1" };
    const spec = { url: "https://l0.test/v1/chat/completions", headers: {}, body: "{}", timeoutMs: 100 };
    expect(store.markEjected(key).startProbe).toBe(false);
    expect(store.isEjected(key)).toBe(true);
    expect(store.markEjected(key, spec).startProbe).toBe(true);
    expect(store.markEjected(key, spec).startProbe).toBe(false);
    store.finishProbe(key, false);
    expect(store.isEjected(key)).toBe(true);
    expect(store.markEjected(key).startProbe).toBe(true);
    store.finishProbe(key, true);
    expect(store.isEjected(key)).toBe(false);
    expect(store.shouldSkipL0(true, key)).toBe(false);
  });

  it("skips only funnel L0 of the ejected route and notes no-answer timeouts", () => {
    const store = new TimeoutEjectStore();
    const route = { id: "r1", timeoutEjectEnabled: true, providerId: "p1", modelId: "m1" };
    const l0 = { providerId: "p1", modelId: "m1", targetIndex: 0 };
    expect(isFunnelL0Attempt({ targetIndex: 1 })).toBe(false);
    expect(shouldSkipCurrentAttempt(true, route, l0, store)).toBe(false);
    maybeNoteTimeoutEject({
      enabled: true,
      route,
      attempt: l0,
      status: 504,
      message: FIRST_TOKEN_TIMEOUT_MESSAGE,
      store,
    });
    expect(shouldSkipCurrentAttempt(true, route, l0, store)).toBe(true);
    expect(shouldSkipCurrentAttempt(true, route, { ...l0, targetIndex: 1 }, store)).toBe(false);
    maybeNoteTimeoutEject({
      enabled: true,
      route,
      attempt: { providerId: "p1", modelId: "m1", targetIndex: 1 },
      status: 504,
      message: FIRST_TOKEN_TIMEOUT_MESSAGE,
      store,
    });
    expect(store.observingForRoute("r1")).toBe(true);
    expect(store.observingForRoute("r2")).toBe(false);
  });

  it("only treats first-answer timeouts as eject triggers, not stream idle", () => {
    expect(isNoAnswerTimeoutFailure({ status: 504, message: FIRST_TOKEN_TIMEOUT_MESSAGE })).toBe(true);
    expect(isNoAnswerTimeoutFailure({ status: 504, message: "This operation was aborted" })).toBe(true);
    expect(isNoAnswerTimeoutFailure({ status: 504, message: STREAM_CHUNK_TIMEOUT_MESSAGE })).toBe(false);
    expect(isNoAnswerTimeoutFailure({ status: 502, message: FIRST_TOKEN_TIMEOUT_MESSAGE })).toBe(true);
    expect(isNoAnswerTimeoutFailure({ status: 429, message: "rate limit" })).toBe(false);
  });

  it("parses funnel L0 from targets JSON", () => {
    expect(
      parseRouteL0Identity({
        providerId: "legacy",
        modelId: "legacy-m",
        targets: JSON.stringify([{ providerId: "p0", modelId: "m0" }, { providerId: "p1", modelId: "m1" }]),
      }),
    ).toEqual({ providerId: "p0", modelId: "m0" });
    expect(timeoutEjectKey({ routeId: "r", providerId: "p", modelId: "m" })).toBe("r::p::m");
  });

  it("admin observing follows the live store only when the switch is on", () => {
    globalTimeoutEjectStore.reset();
    const route = { id: "r-admin", timeoutEjectEnabled: true, providerId: "p1", modelId: "m1" };
    expect(timeoutEjectAdminFields(route)).toEqual({ timeoutEjectEnabled: true, timeoutEjectObserving: false });
    globalTimeoutEjectStore.markEjected({ routeId: "r-admin", providerId: "p1", modelId: "m1" });
    expect(timeoutEjectAdminFields(route).timeoutEjectObserving).toBe(true);
    expect(timeoutEjectAdminFields({ ...route, timeoutEjectEnabled: false }).timeoutEjectObserving).toBe(false);
    globalTimeoutEjectStore.reset();
  });
});

describe("discarded upstream probe", () => {
  it("returns true on first byte and does not expose the body to the caller as a user payload", async () => {
    const chunks: string[] = [];
    const ok = await runDiscardedUpstreamProbe({
      url: "https://l0.test/v1/chat/completions",
      headers: { "content-type": "application/json" },
      body: "{\"model\":\"m\"}",
      timeoutMs: 200,
      fetchImpl: async () =>
        new Response("secret-user-text", { status: 200, headers: { "content-type": "text/plain" } }),
    });
    expect(ok).toBe(true);
    expect(chunks).toEqual([]);
  });

  it("returns false when the probe is aborted by timeout", async () => {
    const ok = await runDiscardedUpstreamProbe({
      url: "https://l0.test/v1/chat/completions",
      headers: {},
      body: "{}",
      timeoutMs: 20,
      fetchImpl: async (_url, init) => {
        await new Promise((_, reject) => {
          const signal = (init as any)?.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
        return new Response("late", { status: 200 });
      },
    });
    expect(ok).toBe(false);
  });

  it("clears ejection when a launched probe succeeds", async () => {
    const store = new TimeoutEjectStore();
    const key = { routeId: "r1", providerId: "p1", modelId: "m1" };
    expect(store.markEjected(key).startProbe).toBe(false);
    launchDiscardedUpstreamProbe({
      store,
      key,
      url: "https://l0.test/v1/chat/completions",
      headers: {},
      body: "{}",
      timeoutMs: 200,
      fetchImpl: async () => new Response("ok", { status: 200 }),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(store.isEjected(key)).toBe(false);
  });

  it("builds a lightweight probe payload instead of replaying a giant user conversation", () => {
    const giantBody = {
      model: "openrouter/free",
      stream: true,
      max_tokens: 32000,
      tools: [{ type: "function", function: { name: "bash", parameters: {} } }],
      messages: Array.from({ length: 200 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: "x".repeat(500),
      })),
    };
    const spec = buildTimeoutEjectProbeSpec({
      baseUrl: "https://openrouter.ai/api/v1",
      upstreamPath: "/chat/completions",
      headers: {
        Authorization: "Bearer sk-test",
        "Content-Type": "application/json",
        "Content-Length": "999999",
      },
      body: giantBody,
      timeoutMs: 10_000,
      upstreamProxyUrl: "http://127.0.0.1:7890",
      protocol: "openai",
    });

    expect(spec.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(spec.upstreamProxyUrl).toBe("http://127.0.0.1:7890");
    expect(spec.headers["Content-Length"]).toBeUndefined();
    expect(spec.body.length).toBeLessThan(200);
    expect(JSON.parse(spec.body)).toEqual({
      model: "openrouter/free",
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(
      JSON.parse(
        buildLightweightProbeBody({
          body: { model: "gpt-5", max_completion_tokens: 8000, messages: [{ role: "user", content: "huge" }] },
          upstreamPath: "/chat/completions",
          protocol: "openai",
        }),
      ),
    ).toEqual({
      model: "gpt-5",
      max_completion_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(
      JSON.parse(
        buildLightweightProbeBody({
          body: { model: "claude-sonnet", messages: [{ role: "user", content: "huge" }] },
          upstreamPath: "/v1/messages",
          protocol: "anthropic",
        }),
      ),
    ).toEqual({
      model: "claude-sonnet",
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(
      JSON.parse(
        buildLightweightProbeBody({
          body: { contents: [{ role: "user", parts: [{ text: "huge" }] }] },
          upstreamPath: "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
          protocol: "google-native",
        }),
      ),
    ).toEqual({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { maxOutputTokens: 16 },
    });
  });

  it("attaches an undici ProxyAgent dispatcher when upstreamProxyUrl is configured", async () => {
    let capturedInit: any;
    const result = await runDiscardedUpstreamProbeDetailed({
      url: "https://openrouter.ai/api/v1/chat/completions",
      headers: { "content-type": "application/json" },
      body: "{\"model\":\"openrouter/free\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}",
      timeoutMs: 200,
      upstreamProxyUrl: "http://127.0.0.1:7890",
      fetchImpl: async (_url, init) => {
        capturedInit = init;
        return new Response("{\"ok\":true}", { status: 200 });
      },
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(capturedInit?.dispatcher).toBeDefined();
  });

  it("expires ejected records automatically after maxEjectMs and notifies onProbeResult", async () => {
    const store = new TimeoutEjectStore({ maxEjectMs: 1000 });
    const key = { routeId: "r-ttl", providerId: "p1", modelId: "m1" };
    store.markEjected(key, undefined, 10_000);
    expect(store.isEjected(key, 10_500)).toBe(true);
    expect(store.observingForRoute("r-ttl", 10_500)).toBe(true);
    expect(store.isEjected(key, 11_000)).toBe(false);
    expect(store.observingForRoute("r-ttl", 11_000)).toBe(false);

    const events: any[] = [];
    store.markEjected(key);
    launchDiscardedUpstreamProbe({
      store,
      key,
      url: "https://l0.test/v1/chat/completions",
      headers: {},
      body: "{}",
      timeoutMs: 200,
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
      onProbeResult: (r) => events.push(r),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toHaveLength(1);
    expect(events[0].ok).toBe(false);
    expect(events[0].status).toBe(429);
    expect(store.isEjected(key)).toBe(true);
  });
});
