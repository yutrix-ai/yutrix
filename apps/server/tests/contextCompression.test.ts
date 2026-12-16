import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import {
  applyContextSummary,
  buildCompressorTranscript,
  clearContextCompressionStateForTests,
  listImageParts,
  planContextCompression,
  planToolExchangeCompression,
  reachesCompressFill,
  readLayerOverflowAction,
  selectImagesForCaption,
  SUMMARY_MARKER,
  toCaptionPart,
} from "../src/routes/gateway/contextCompression";
import {
  applyContextCompressConfig,
  CONTEXT_COMPRESS_SETTING_KEYS,
  resetContextCompressConfigForTests,
  resolveContextCompressConfig,
} from "../src/services/contextCompressionConfig";

describe("context compression plan", () => {
  const history = {
    messages: [
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "fix the login bug" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "read_file" } }],
      },
      { role: "tool", content: "Error: ENOENT src/login.ts" },
      { role: "user", content: "it is src/auth/login.ts, not src/login.ts" },
      { role: "assistant", content: "Updated the path." },
      { role: "user", content: "now add a test" },
      { role: "assistant", content: "Adding the test." },
    ],
  };

  it("summarizes older turns and keeps the last two turns intact, including tool pairs", () => {
    const plan = planContextCompression(history);
    expect(plan).not.toBeNull();
    expect(plan!.systemMessages.map((message) => message.role)).toEqual(["system"]);
    expect(plan!.olderTurns).toBe(1);
    expect(plan!.older.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(plan!.kept.map((message) => message.content)).toEqual([
      "it is src/auth/login.ts, not src/login.ts",
      "Updated the path.",
      "now add a test",
      "Adding the test.",
    ]);
  });

  it("does not summarize when the whole conversation is the recent tail", () => {
    expect(planContextCompression({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    })).toBeNull();
  });

  it("notes images in the transcript and puts the summary in front of the kept turns", () => {
    const body = {
      messages: [
        { role: "user", content: [{ type: "text", text: "see this" }, { type: "image_url", image_url: { url: "data:image/png;base64,abc" } }] },
        { role: "assistant", content: "noted" },
        { role: "user", content: "continue" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "latest" },
        { role: "assistant", content: "done" },
      ],
    };
    const plan = planContextCompression(body)!;
    const transcript = buildCompressorTranscript(plan.older);
    expect(transcript).toContain("[image omitted]");
    expect(transcript).not.toContain("base64,abc");
    expect(transcript).toContain("## Goal");
    expect(transcript).toContain("Quote corrections verbatim");

    const next = applyContextSummary(body, "Login bug is in src/auth/login.ts.", plan);
    expect(next.messages[0].content).toContain(SUMMARY_MARKER);
    expect(next.messages[0].content).toContain("src/auth/login.ts");
    expect(next.messages[next.messages.length - 1].content).toBe("done");
    expect(JSON.stringify(next.messages)).not.toContain("base64,abc");
    expect(body.messages[0].content[1].image_url.url).toContain("base64,abc");
  });

  it("captions only the newest older images and keeps their bytes out of the text transcript", () => {
    const image = (id: string) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${id}` } });
    const older = [1, 2, 3, 4, 5, 6].map((n) => ({
      role: n % 2 === 0 ? "assistant" : "user",
      content: [{ type: "text", text: `shot ${n}` }, image(`IMG${n}`)],
    }));
    const listed = listImageParts(older);
    expect(listed.map((item) => item.index)).toEqual([1, 2, 3, 4, 5, 6]);
    const chosen = selectImagesForCaption(listed, 4);
    expect(chosen.map((item) => item.index)).toEqual([3, 4, 5, 6]);

    const transcript = buildCompressorTranscript(older, {
      captioned: new Set(chosen.map((item) => item.index)),
      text: "[image 6]\nError: ENOENT src/auth/login.ts",
    });
    expect(transcript).toContain("[image omitted]");
    expect(transcript).toContain("[image 6 described below]");
    expect(transcript).toContain("ENOENT src/auth/login.ts");
    expect(transcript).not.toContain("IMG1");
    expect(transcript).not.toContain("IMG6");

    const openaiPart = toCaptionPart(image("IMG6"), false);
    expect(openaiPart.image_url.url).toContain("IMG6");
    const anthropicPart = toCaptionPart({ type: "image", source: { type: "base64", media_type: "image/png", data: "QQQ" } }, true);
    expect(anthropicPart.source.data).toBe("QQQ");
  });

  it("triggers at the configured fill ratio and always reports compress for legacy layers", () => {
    expect(reachesCompressFill(8000, 10000)).toBe(true);
    expect(reachesCompressFill(7999, 10000)).toBe(false);
    expect(reachesCompressFill(5000, 10000, 0.5)).toBe(true);
    expect(reachesCompressFill(4999, 10000, 0.5)).toBe(false);
    expect(reachesCompressFill(5000, 0)).toBe(false);
    expect(readLayerOverflowAction({ targets: [{ overflowAction: "compress" }] }, 0)).toBe("compress");
    expect(readLayerOverflowAction({ targets: [{ overflowAction: "long_context" }] }, 0)).toBe("compress");
    expect(readLayerOverflowAction({ targets: [{}] }, 0)).toBe("compress");
    expect(readLayerOverflowAction({ targets: "[]" }, 0)).toBe("compress");
  });

  it("resolves contextCompressFillPercent defaults, clamping, and invalid values", () => {
    const key = CONTEXT_COMPRESS_SETTING_KEYS.fillPercent;
    expect(resolveContextCompressConfig()).toEqual({ fillPercent: 80, fillRatio: 0.8 });
    expect(resolveContextCompressConfig({})).toEqual({ fillPercent: 80, fillRatio: 0.8 });
    expect(resolveContextCompressConfig({ [key]: "65" })).toEqual({ fillPercent: 65, fillRatio: 0.65 });
    expect(resolveContextCompressConfig({ [key]: "5" })).toEqual({ fillPercent: 10, fillRatio: 0.1 });
    expect(resolveContextCompressConfig({ [key]: "120" })).toEqual({ fillPercent: 100, fillRatio: 1 });
    for (const invalid of ["", "0", "-10", "80.5", "abc"]) {
      expect(resolveContextCompressConfig({ [key]: invalid })).toEqual({ fillPercent: 80, fillRatio: 0.8 });
    }
  });

  it("splits long single-turn tool loops into atomic exchanges and avoids double assistant/user", () => {
    const toolLoop = {
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "investigate" },
        { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "ls" } }] },
        { role: "tool", tool_call_id: "1", content: "a.ts" },
        { role: "assistant", content: "", tool_calls: [{ id: "2", function: { name: "read" } }] },
        { role: "tool", tool_call_id: "2", content: "const a = 1;" },
        { role: "assistant", content: "", tool_calls: [{ id: "3", function: { name: "grep" } }] },
        { role: "tool", tool_call_id: "3", content: "match" },
        { role: "assistant", content: "", tool_calls: [{ id: "4", function: { name: "test" } }] },
        { role: "tool", tool_call_id: "4", content: "ok" },
      ],
    };
    expect(planContextCompression(toolLoop)).toBeNull();
    const plan = planToolExchangeCompression(toolLoop);
    expect(plan).not.toBeNull();
    expect(plan!.kept.map((m) => m.role)).toEqual(["assistant", "tool", "assistant", "tool"]);
    expect((plan!.kept[0] as any).tool_calls[0].id).toBe("3");

    const applied = applyContextSummary(toolLoop, "Checked a.ts.", plan!);
    expect(applied.messages.map((m: any) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(applied.messages[1].content).toContain(SUMMARY_MARKER);
  });

  it("keeps image numbering aligned when images are nested inside tool_result blocks", () => {
    const older = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "NESTED1" } }],
          },
          { type: "image_url", image_url: { url: "data:image/png;base64,TOP2" } },
        ],
      },
    ];
    expect(listImageParts(older).map((i) => i.index)).toEqual([1, 2]);
    const transcript = buildCompressorTranscript(older, {
      captioned: new Set([2]),
      text: "[image 2]\nTop-level screenshot",
    });
    expect(transcript).toContain("[tool_result t1] [image omitted]");
    expect(transcript).toContain("[image 2 described below]");
    expect(transcript).not.toContain("NESTED1");
  });
});

const testDbPath = "data/promptgate_test_context_compress.sqlite";
process.env.DB_FILE = testDbPath;

describe("context compression gateway", () => {
  let db: any;
  let schema: any;
  let apiKey: string;
  const fastify = Fastify();
  const provId = "compress-prov";

  const resolvedDbPath = () =>
    process.cwd().endsWith("server") ? path.join(process.cwd(), "../../", testDbPath) : path.join(process.cwd(), testDbPath);

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try { fs.unlinkSync(resolvedDbPath() + suffix); } catch {}
    }
    const dbModule = await import("../src/db");
    await dbModule.initDb();
    db = dbModule.db;
    schema = await import("../src/db/schema");
    const { bootstrap } = await import("../src/bootstrap");
    const gatewayRoutes = (await import("../src/routes/gateway")).default;
    const { encryptText } = await import("../src/utils/crypto");

    await migrate(db, {
      migrationsFolder: path.resolve(process.cwd(), process.cwd().endsWith("server") ? "./drizzle" : "apps/server/drizzle"),
    });
    await bootstrap();
    fastify.register(gatewayRoutes);
    await fastify.ready();

    const userId = crypto.randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      username: `compress_${crypto.randomUUID()}`,
      passwordHash: "dummy",
      role: "user",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    apiKey = "pg_key_compress_" + crypto.randomUUID();
    await db.insert(schema.apiKeys).values({
      id: crypto.randomUUID(),
      userId,
      name: "compress key",
      keyHash: crypto.createHash("sha256").update(apiKey).digest("hex"),
      keyPrefix: "pg_key_compress",
      concurrencyLimit: 5,
      status: "active",
      createdAt: new Date(),
    });
    await db.insert(schema.providers).values({
      id: provId,
      name: "Compress Provider",
      openaiBaseUrl: "https://compress.example.com/v1",
      enabled: true,
      concurrencyLimit: 10,
      timeoutMs: 60000,
      streamTimeoutMs: 180000,
      hourlyTokenLimit: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.providerApiKeys).values({
      id: "compress-key-1",
      providerId: provId,
      keyEncrypted: encryptText("sk-compress-dummy"),
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    for (const modelId of ["vis-1", "lc-a"]) {
      await db.insert(schema.providerModels).values({
        id: crypto.randomUUID(),
        providerId: provId,
        modelId,
        displayName: modelId,
        enabled: true,
        active: true,
        rawJson: modelId === "vis-1" ? JSON.stringify({ contextWindowTokens: 10000 }) : null,
        createdAt: new Date(),
      });
    }
    await db.insert(schema.endpoints).values({
      id: "compress-ep",
      userId,
      path: "/v1/chat/completions",
      incomingProtocol: "openai",
      enabled: true,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const routeId = "compress-route";
    await db.insert(schema.endpointRoutes).values({
      id: routeId,
      name: "Compress Route",
      endpointId: "compress-ep",
      priority: 1,
      providerId: provId,
      providerProtocol: "openai",
      modelId: "vis-1",
      targetType: "multi",
      fallbackEnabled: 3,
      targets: JSON.stringify([{
        providerId: provId,
        providerProtocol: "openai",
        modelId: "vis-1",
        weight: 100,
        retryCount: 0,
        strategyRoutingEnabled: true,
        strategyRoutingRules: JSON.stringify([
          { providerId: provId, providerProtocol: "openai", modelId: "vis-1", taskType: "vision", enabled: true },
          { providerId: provId, providerProtocol: "openai", modelId: "lc-a", taskType: "long_context", enabled: true },
          { providerId: provId, providerProtocol: "openai", modelId: "vis-1", taskType: "general", enabled: true },
        ]),
      }]),
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.routeAuthorizations).values({
      id: crypto.randomUUID(),
      routeId,
      userId,
      createdAt: new Date(),
    });
  });

  afterEach(() => {
    resetContextCompressConfigForTests();
    clearContextCompressionStateForTests();
  });

  afterAll(async () => {
    resetContextCompressConfigForTests();
    clearContextCompressionStateForTests();
    await fastify.close();
    vi.unstubAllGlobals();
  });

  it("at 80% of the window, summarizes older turns with the long-context model and sends the image to the original model", async () => {
    const requests: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      if (reqBody.model === "lc-a") {
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "## Goal\nFix the login bug in src/auth/login.ts." } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-c",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const response = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: {
        model: "vis-1",
        stream: false,
        messages: [
          ...Array.from({ length: 8 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "assistant",
            content: `turn ${i} ` + "x".repeat(2000),
          })),
          {
            role: "user",
            content: [
              { type: "text", text: "describe" },
              { type: "image_url", image_url: { url: "data:image/png;base64,mock" } },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(requests.map((req) => req.model)).toEqual(["lc-a", "vis-1"]);
    const forwarded = requests[1];
    expect(JSON.stringify(forwarded.messages[0])).toContain(SUMMARY_MARKER);
    expect(JSON.stringify(forwarded.messages[0])).toContain("src/auth/login.ts");
    expect(JSON.stringify(forwarded.messages)).toContain("image_url");
    expect(forwarded.messages.length).toBeLessThan(9);
    expect(requests[0].messages[0].content).not.toContain("base64,mock");
  });

  it("describes an older image with the vision model, then summarizes without the image bytes", async () => {
    const requests: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      const firstContent = reqBody.messages?.[0]?.content;
      const isCaption = Array.isArray(firstContent)
        && JSON.stringify(firstContent).includes("Describe each attached image");
      if (isCaption) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "[image 1]\nTerminal shows Error: ENOENT src/auth/login.ts" } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (reqBody.model === "lc-a") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "## Errors\nENOENT src/auth/login.ts" } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-c",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const response = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: {
        model: "vis-1",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "first screenshot" },
              { type: "image_url", image_url: { url: "data:image/png;base64,OLDIMG" } },
            ],
          },
          ...Array.from({ length: 7 }, (_, i) => ({
            role: i % 2 === 0 ? "assistant" : "user",
            content: `turn ${i} ` + "x".repeat(2000),
          })),
          {
            role: "user",
            content: [
              { type: "text", text: "current screen" },
              { type: "image_url", image_url: { url: "data:image/png;base64,NEWIMG" } },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[0])).toContain("OLDIMG");
    expect(JSON.stringify(requests[0])).not.toContain("NEWIMG");
    expect(requests[1].model).toBe("lc-a");
    expect(JSON.stringify(requests[1])).toContain("ENOENT src/auth/login.ts");
    expect(JSON.stringify(requests[1])).not.toContain("OLDIMG");
    expect(JSON.stringify(requests[1])).not.toContain("NEWIMG");
    expect(requests[2].model).toBe("vis-1");
    expect(JSON.stringify(requests[2])).toContain(SUMMARY_MARKER);
    expect(JSON.stringify(requests[2])).toContain("NEWIMG");
    expect(JSON.stringify(requests[2])).not.toContain("OLDIMG");
  });

  it("honors the system-configured compression ratio", async () => {
    const requests: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      if (reqBody.model === "lc-a") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "## Goal\nCompact at 50%." } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-ratio",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    // ~5.5K-6K tokens: below default 80% of 10000, above 50% of 10000.
    const makePayload = () => ({
      model: "vis-1",
      stream: false,
      messages: [
        ...Array.from({ length: 6 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: `ratio turn ${i} ` + "x".repeat(700),
        })),
        {
          role: "user",
          content: [
            { type: "text", text: "check" },
            { type: "image_url", image_url: { url: "data:image/png;base64,RATIOIMG" } },
          ],
        },
      ],
    });

    const atDefault = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: makePayload(),
    });
    expect(atDefault.statusCode).toBe(200);
    expect(requests.map((r) => r.model)).toEqual(["vis-1"]);

    requests.length = 0;
    applyContextCompressConfig({ fillPercent: 50, fillRatio: 0.5 });
    const atFifty = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: makePayload(),
    });
    expect(atFifty.statusCode).toBe(200);
    expect(requests.map((r) => r.model)).toEqual(["lc-a", "vis-1"]);
    expect(JSON.stringify(requests[1])).toContain(SUMMARY_MARKER);
    expect(JSON.stringify(requests[1])).toContain("RATIOIMG");
  });

  it("auto-compresses multimodal history on classic routes using the current model", async () => {
    const originalRows = await db
      .select()
      .from(schema.endpointRoutes)
      .where(eq(schema.endpointRoutes.id, "compress-route"));
    const original = originalRows[0];
    await db
      .update(schema.endpointRoutes)
      .set({
        routingMode: "classic",
        targets: JSON.stringify([{
          providerId: provId,
          providerProtocol: "openai",
          modelId: "vis-1",
          weight: 100,
          strategyRoutingEnabled: false,
          strategyRoutingRules: [],
        }]),
      })
      .where(eq(schema.endpointRoutes.id, "compress-route"));

    try {
      const requests: any[] = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        const reqBody = JSON.parse(String(init?.body || "{}"));
        requests.push(reqBody);
        const firstText = JSON.stringify(reqBody.messages?.[0]?.content ?? "");
        if (firstText.includes("Describe each attached image")) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: "[image 1]\nClassic error screenshot" } }],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (firstText.includes("You are compacting the earlier part of a conversation")) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: "## Errors\nClassic error screenshot" } }],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
          id: "chatcmpl-classic",
          object: "chat.completion",
          created: Date.now(),
          model: reqBody.model,
          choices: [{ index: 0, message: { role: "assistant", content: "classic ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      });

      const response = await fastify.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        payload: {
          model: "vis-1",
          stream: false,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "old" },
                { type: "image_url", image_url: { url: "data:image/png;base64,CLASSIC_OLD" } },
              ],
            },
            ...Array.from({ length: 7 }, (_, i) => ({
              role: i % 2 === 0 ? "assistant" : "user",
              content: `classic ${i} ` + "x".repeat(2000),
            })),
            {
              role: "user",
              content: [
                { type: "text", text: "new" },
                { type: "image_url", image_url: { url: "data:image/png;base64,CLASSIC_NEW" } },
              ],
            },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(requests.map((r) => r.model)).toEqual(["vis-1", "vis-1", "vis-1"]);
      expect(JSON.stringify(requests[2])).toContain(SUMMARY_MARKER);
      expect(JSON.stringify(requests[2])).toContain("CLASSIC_NEW");
      expect(JSON.stringify(requests[2])).not.toContain("CLASSIC_OLD");
    } finally {
      await db
        .update(schema.endpointRoutes)
        .set({ routingMode: original.routingMode, targets: original.targets })
        .where(eq(schema.endpointRoutes.id, "compress-route"));
    }
  });

  it("compresses an oversized single-turn agent tool loop without splitting tool pairs", async () => {
    const requests: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      if (reqBody.model === "lc-a") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "## Done\nRan earlier tool calls." } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-tool",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "finished" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const messages: any[] = [{ role: "user", content: "debug the build" }];
    for (let i = 1; i <= 5; i++) {
      messages.push({
        role: "assistant",
        content: "",
        tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "run", arguments: "{}" } }],
      });
      messages.push({
        role: "tool",
        tool_call_id: `call_${i}`,
        content: `output ${i} ` + "y".repeat(6000),
      });
    }

    const response = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: { model: "vis-1", stream: false, messages },
    });

    expect(response.statusCode).toBe(200);
    expect(requests.map((r) => r.model)).toEqual(["lc-a", "vis-1"]);
    const forwarded = requests[1];
    expect(forwarded.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool"]);
    expect(forwarded.messages[0].content).toContain(SUMMARY_MARKER);
    expect(forwarded.messages[1].tool_calls[0].id).toBe("call_4");
  });

  it("reuses exact cached summaries and incrementally merges only newly aged turns", async () => {
    const requests: any[] = [];
    let summaryCalls = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      if (reqBody.model === "lc-a") {
        summaryCalls++;
        return new Response(JSON.stringify({
          choices: [{ message: { content: `## Done\nSummary version ${summaryCalls}` } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-cache",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const olderTurns = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `cached-turn-${i} ` + "z".repeat(4500),
    }));
    const send = (messages: any[]) =>
      fastify.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        payload: { model: "vis-1", stream: false, messages },
      });

    // 1) Initial turn: summarizes all 6 older messages.
    const r1 = await send([
      ...olderTurns,
      { role: "user", content: "tail-a" },
      { role: "assistant", content: "resp-a" },
      { role: "user", content: "tail-b" },
    ]);
    expect(r1.statusCode).toBe(200);
    expect(summaryCalls).toBe(1);
    expect(requests.map((r) => r.model)).toEqual(["lc-a", "vis-1"]);

    // 2) Same older prefix, continuation in tail: exact cache hit (0 summary calls).
    requests.length = 0;
    const r2 = await send([
      ...olderTurns,
      { role: "user", content: "tail-a" },
      { role: "assistant", content: "resp-a" },
      { role: "user", content: "tail-b-edited" },
    ]);
    expect(r2.statusCode).toBe(200);
    expect(summaryCalls).toBe(1);
    expect(requests.map((r) => r.model)).toEqual(["vis-1"]);
    expect(requests[0].messages[0].content).toContain("Summary version 1");

    // 3) One more small turn ages out: sticky anchor reuses Summary version 1 without calling the LLM,
    //    keeping tail-a-aged verbatim until summary + un-summarized tail climbs back to 80%.
    requests.length = 0;
    const r3 = await send([
      ...olderTurns,
      { role: "user", content: "tail-a-aged" },
      { role: "assistant", content: "resp-a-aged" },
      { role: "user", content: "tail-b" },
      { role: "assistant", content: "resp-b" },
      { role: "user", content: "tail-c" },
    ]);
    expect(r3.statusCode).toBe(200);
    expect(summaryCalls).toBe(1);
    expect(requests.map((r) => r.model)).toEqual(["vis-1"]);
    expect(requests[0].messages[0].content).toContain("Summary version 1");
    expect(JSON.stringify(requests[0].messages)).toContain("tail-a-aged");

    // 4) Once the un-summarized tail grows back past 80% of the window (8000), run an incremental merge
    //    of ONLY the new turns into Summary version 1 (not cached-turn-0).
    requests.length = 0;
    const r4 = await send([
      ...olderTurns,
      { role: "user", content: "tail-a-aged " + "m".repeat(26000) },
      { role: "assistant", content: "resp-a-aged" },
      { role: "user", content: "tail-b" },
      { role: "assistant", content: "resp-b" },
      { role: "user", content: "tail-c" },
    ]);
    expect(r4.statusCode).toBe(200);
    expect(summaryCalls).toBe(2);
    expect(requests.map((r) => r.model)).toEqual(["lc-a", "vis-1"]);
    const incPrompt = requests[0].messages[0].content as string;
    expect(incPrompt).toContain("Existing summary:\n## Done\nSummary version 1");
    expect(incPrompt).toContain("tail-a-aged");
    expect(incPrompt).not.toContain("cached-turn-0");
    expect(requests[1].messages[0].content).toContain("Summary version 2");
  });

  it("disables thinking on DashScope/OpenRouter, retries without the hint on 400, and does not repeat failed compression on fallback", async () => {
    const origProv = (await db.select().from(schema.providers).where(eq(schema.providers.id, provId)))[0];
    const origRoute = (await db.select().from(schema.endpointRoutes).where(eq(schema.endpointRoutes.id, "compress-route")))[0];

    await db
      .update(schema.providers)
      .set({ openaiBaseUrl: "https://coding.dashscope.aliyuncs.com/v1" })
      .where(eq(schema.providers.id, provId));
    await db
      .update(schema.endpointRoutes)
      .set({
        targets: JSON.stringify([
          {
            providerId: provId,
            providerProtocol: "openai",
            modelId: "vis-1",
            weight: 100,
            retryCount: 0,
            strategyRoutingEnabled: true,
            strategyRoutingRules: JSON.stringify([
              { providerId: provId, providerProtocol: "openai", modelId: "vis-1", taskType: "general", enabled: true },
              { providerId: provId, providerProtocol: "openai", modelId: "vis-1", taskType: "long_context", enabled: true },
            ]),
          },
          {
            providerId: provId,
            providerProtocol: "openai",
            modelId: "lc-a",
            weight: 100,
            retryCount: 0,
            strategyRoutingEnabled: true,
            strategyRoutingRules: JSON.stringify([
              { providerId: provId, providerProtocol: "openai", modelId: "lc-a", taskType: "general", enabled: true },
              { providerId: provId, providerProtocol: "openai", modelId: "lc-a", taskType: "long_context", enabled: true },
            ]),
          },
        ]),
      })
      .where(eq(schema.endpointRoutes.id, "compress-route"));
    await db
      .update(schema.providerModels)
      .set({ rawJson: JSON.stringify({ contextWindowTokens: 10000 }) })
      .where(eq(schema.providerModels.modelId, "lc-a"));

    try {
      const seen: any[] = [];
      let firstVis = true;
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        const reqBody = JSON.parse(String(init?.body || "{}"));
        seen.push(reqBody);
        const isCompress = JSON.stringify(reqBody.messages?.[0]?.content ?? "").includes("You are compacting");
        if (isCompress) {
          if (reqBody.enable_thinking === false) {
            return new Response(JSON.stringify({ error: { message: "unsupported param" } }), { status: 400 });
          }
          if (reqBody.model === "vis-1") {
            return new Response(JSON.stringify({ error: { message: "bad gateway" } }), { status: 502 });
          }
          return new Response(JSON.stringify({ error: { message: "still down" } }), { status: 503 });
        }
        if (reqBody.model === "vis-1" && firstVis) {
          firstVis = false;
          return new Response(JSON.stringify({ error: { message: "upstream 503" } }), { status: 503 });
        }
        return new Response(JSON.stringify({
          id: "chatcmpl-fb",
          object: "chat.completion",
          created: Date.now(),
          model: reqBody.model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      });

      const messages = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `dash-${i} ` + "q".repeat(4000),
      }));
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        payload: { model: "vis-1", stream: false, messages },
      });
      expect(res.statusCode).toBe(200);
      const compressCalls = seen.filter((r) => JSON.stringify(r.messages?.[0]?.content ?? "").includes("You are compacting"));
      // Both vis-1 and lc-a tried once (each with enable_thinking: false, then retried once without it on 400).
      expect(compressCalls.some((r) => r.enable_thinking === false)).toBe(true);
      expect(compressCalls.some((r) => r.enable_thinking === undefined)).toBe(true);
      // Crucially, after vis-1 fallback to lc-a, compression is NOT attempted again.
      const firstForwardIdx = seen.findIndex((r) => !JSON.stringify(r.messages?.[0]?.content ?? "").includes("You are compacting"));
      const compressAfterForward = seen.slice(firstForwardIdx).filter((r) => JSON.stringify(r.messages?.[0]?.content ?? "").includes("You are compacting"));
      expect(compressAfterForward).toHaveLength(0);
    } finally {
      await db.update(schema.providers).set({ openaiBaseUrl: origProv.openaiBaseUrl }).where(eq(schema.providers.id, provId));
      await db.update(schema.endpointRoutes).set({ targets: origRoute.targets }).where(eq(schema.endpointRoutes.id, "compress-route"));
      await db.update(schema.providerModels).set({ rawJson: null }).where(eq(schema.providerModels.modelId, "lc-a"));
    }
  });

  it("compresses an oversized 2-turn conversation by summarizing turn 1 and keeping turn 2 verbatim", async () => {
    const requests: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      if (reqBody.model === "lc-a") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: "## Goal\nReview the 30KB report." } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-2t",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const res = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: {
        model: "vis-1",
        stream: false,
        messages: [
          { role: "user", content: "huge first turn " + "a".repeat(30000) },
          { role: "assistant", content: "acknowledged" },
          { role: "user", content: "now list the top 3 risks" },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(requests.map((r) => r.model)).toEqual(["lc-a", "vis-1"]);
    const forwarded = requests[1];
    expect(forwarded.messages[0].content).toContain(SUMMARY_MARKER);
    expect(forwarded.messages[forwarded.messages.length - 1].content).toBe("now list the top 3 risks");
  });

  it("compresses the middle of a single oversized user message (preserving head, tail, and images) and caches identical retries", async () => {
    const requests: any[] = [];
    let chunkCalls = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      requests.push(reqBody);
      if (reqBody.model === "lc-a") {
        chunkCalls++;
        return new Response(JSON.stringify({
          choices: [{ message: { content: `Key facts from middle #${chunkCalls}` } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-1m",
        object: "chat.completion",
        created: Date.now(),
        model: reqBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: "analyzed" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const hugeText = `OPENING_INSTRUCTION: analyze contract.\n${"clause detail line.\n".repeat(2000)}CLOSING_FORMAT: return JSON.`;
    const payload = {
      model: "vis-1",
      stream: false,
      messages: [
        { role: "system", content: "You are an analyst." },
        {
          role: "user",
          content: [
            { type: "text", text: hugeText },
            { type: "image_url", image_url: { url: "data:image/png;base64,ATTACHED_IMG" } },
          ],
        },
      ],
    };

    const r1 = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload,
    });
    expect(r1.statusCode).toBe(200);
    expect(chunkCalls).toBeGreaterThanOrEqual(1);
    const forwarded1 = requests[requests.length - 1];
    const textPart1 = forwarded1.messages[1].content[0].text;
    expect(textPart1).toContain("OPENING_INSTRUCTION: analyze contract.");
    expect(textPart1).toContain("CLOSING_FORMAT: return JSON.");
    expect(textPart1).toContain(SUMMARY_MARKER);
    expect(textPart1).toContain("Key facts from middle #1");
    expect(textPart1.length).toBeLessThan(hugeText.length);
    expect(forwarded1.messages[1].content[1].image_url.url).toContain("ATTACHED_IMG");

    // Second identical request hits exact middle cache (0 extra chunk calls).
    requests.length = 0;
    const prevCalls = chunkCalls;
    const r2 = await fastify.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload,
    });
    expect(r2.statusCode).toBe(200);
    expect(chunkCalls).toBe(prevCalls);
    expect(requests.map((r) => r.model)).toEqual(["vis-1"]);
  });
});
