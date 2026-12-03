import { afterEach, describe, expect, it, vi } from "vitest";
import { googleAdapter } from "../src/routes/gateway/providerAdapters/googleAdapter";
import {
  CLIENT_CLOSED_CODE,
  CLIENT_CLOSED_ERROR_TYPE,
  CLIENT_CLOSED_RETRY_CLASS,
  CLIENT_CLOSED_STATUS,
  DOWNSTREAM_CONNECTION_CLOSED_MESSAGE,
  FIRST_TOKEN_TIMEOUT_MESSAGE,
  STREAM_CHUNK_TIMEOUT_MESSAGE,
} from "../src/routes/gateway/clientClosed";
import {
  forwardSSEStreamAdapted,
  forwardSSEStreamTransparent,
  resolveStreamReadTimeoutMs,
} from "../src/routes/gateway/streamForwarder";

function createReply() {
  const writes: string[] = [];
  const reply = {
    raw: {
      destroyed: false,
      writableEnded: false,
      write: vi.fn((chunk: string) => {
        writes.push(String(chunk));
        return true;
      }),
    },
  };

  return { reply: reply as any, writes };
}

function createControlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();

  return {
    stream,
    enqueueRaw(raw: string) {
      try {
        controller.enqueue(encoder.encode(raw));
      } catch (err: any) {
        if (err?.code !== "ERR_INVALID_STATE") throw err;
      }
    },
    enqueueSse(data: any) {
      try {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      } catch (err: any) {
        if (err?.code !== "ERR_INVALID_STATE") throw err;
      }
    },
    close() {
      try {
        controller.close();
      } catch (err: any) {
        if (err?.code !== "ERR_INVALID_STATE") throw err;
      }
    },
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("streamForwarder keep-alive", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends an early Anthropic ping while waiting for the first upstream chunk", async () => {
    vi.useFakeTimers();
    const { reply, writes } = createReply();
    const upstream = createControlledStream();

    const result = forwardSSEStreamAdapted(
      reply,
      upstream.stream,
      {
        targetProtocol: "anthropic",
        messageId: "msg_test",
        modelId: "gemma-4-31b-it",
        promptTokens: 12,
      },
    );

    expect(writes.join("")).toContain("event: message_start");

    await vi.advanceTimersByTimeAsync(3000);
    expect(writes.join("")).toContain("event: ping");

    upstream.close();
    await result;
  });

  it("does not duplicate Anthropic message_start after an early prelude message", async () => {
    const { reply, writes } = createReply();
    const upstream = createControlledStream();
    (reply.raw as any).__promptgateAnthropicMessageStarted = true;

    const result = forwardSSEStreamAdapted(
      reply,
      upstream.stream,
      {
        targetProtocol: "anthropic",
        messageId: "msg_test",
        modelId: "gemma-4-31b-it",
        promptTokens: 12,
      },
    );

    upstream.enqueueSse({
      choices: [{ delta: { content: "hello" }, finish_reason: null }],
    });
    await flushMicrotasks();
    upstream.close();
    await result;

    const output = writes.join("");
    expect(output.match(/event: message_start/g) || []).toHaveLength(0);
    expect(output).toContain("event: content_block_delta");
    expect(output).toContain("hello");
    expect(output).toContain("event: message_stop");
  });

  it("does not duplicate Anthropic message_start on transparent stream after early prelude", async () => {
    const encoder = new TextEncoder();
    const rawEvents = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", content: [] } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ];
    let idx = 0;
    const customStream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (idx < rawEvents.length) {
          c.enqueue(encoder.encode(rawEvents[idx++]));
        } else {
          c.close();
        }
      },
    });

    const { reply, writes } = createReply();
    (reply.raw as any).__promptgateAnthropicMessageStarted = true;
    await forwardSSEStreamTransparent(
      reply,
      customStream,
      undefined,
      undefined,
      undefined,
      "anthropic",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "anthropic",
    );

    const output = writes.join("");
    expect(output.match(/event: message_start/g) || []).toHaveLength(0);
    expect(output).toContain("event: content_block_delta");
    expect(output).toContain("hi");
    expect(output).toContain("event: message_stop");
  });

  it("pings during hidden reasoning chunks that produce no Anthropic content block", async () => {
    vi.useFakeTimers();
    const { reply, writes } = createReply();
    const upstream = createControlledStream();

    const result = forwardSSEStreamAdapted(
      reply,
      upstream.stream,
      {
        targetProtocol: "anthropic",
        messageId: "msg_test",
        modelId: "deepseek-r1",
        promptTokens: 12,
      },
    );

    await vi.advanceTimersByTimeAsync(2600);
    upstream.enqueueSse({
      choices: [{ delta: { reasoning_content: "thinking privately" } }],
    });
    await flushMicrotasks();

    const output = writes.join("");
    expect(output).toContain("event: ping");
    expect(output).not.toContain("content_block_delta");

    upstream.close();
    await result;
  });

  it("uses SSE comments for early OpenAI-compatible transparent streams", async () => {
    vi.useFakeTimers();
    const { reply, writes } = createReply();
    const upstream = createControlledStream();

    const result = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      undefined,
      "openai",
    );

    await vi.advanceTimersByTimeAsync(3000);
    expect(writes).not.toContain(":\n\n");

    upstream.close();
    await result;
  });

  it("normalizes Google thought chunks on OpenAI-compatible transparent streams", async () => {
    const { reply, writes } = createReply();
    const upstream = createControlledStream();
    const observedChunks: any[] = [];
    const googleThoughtChunk = {
      id: "chatcmpl-google",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            content: "<thought>thinking",
            extra_content: { google: { thought: true } },
          },
          finish_reason: null,
        },
      ],
    };

    const result = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      {
        onParsedChunk(data) {
          observedChunks.push(data);
        },
      },
      undefined,
      undefined,
      "openai",
      { modelId: "gemma-4-31b-it", providerProtocol: "openai" },
      googleAdapter,
      { isInsideGoogleThoughtTag: false, isGoogleGemmaStream: false },
      { modelId: "gemma-4-31b-it", providerProtocol: "openai" } as any,
    );

    upstream.enqueueSse(googleThoughtChunk);
    await flushMicrotasks();
    upstream.close();
    const forwardResult = await result;

    const output = writes.join("");
    expect(forwardResult.gotFirstChunk).toBe(true);
    expect(output).toContain("\"reasoning_content\":\"thinking\"");
    expect(output).not.toContain("\"content\":\"<thought>thinking\"");
    expect(output).not.toContain("extra_content");
    expect(observedChunks[0].choices[0].delta.reasoning_content).toBe("thinking");
    expect(observedChunks[0].choices[0].delta.content).toBeUndefined();
  });

  it("splits Google thought tags from visible content in the same transparent chunk", async () => {
    const { reply, writes } = createReply();
    const upstream = createControlledStream();
    const observedChunks: any[] = [];

    const result = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      {
        onParsedChunk(data) {
          observedChunks.push(data);
        },
      },
      undefined,
      undefined,
      "openai",
      { modelId: "gemini-2.5-pro", providerProtocol: "openai" },
      googleAdapter,
      { isInsideGoogleThoughtTag: false, isGoogleGemmaStream: false },
      { modelId: "gemini-2.5-pro", providerProtocol: "openai" } as any,
    );

    upstream.enqueueSse({
      id: "chatcmpl-google",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            content: "<thought>private reasoning</thought>visible answer",
          },
          finish_reason: null,
        },
      ],
    });
    await flushMicrotasks();
    upstream.close();
    await result;

    const output = writes.join("");
    expect(output).toContain("\"reasoning_content\":\"private reasoning\"");
    expect(output).toContain("\"content\":\"visible answer\"");
    expect(output).not.toContain("<thought>");
    expect(observedChunks[0].choices[0].delta.reasoning_content).toBe("private reasoning");
    expect(observedChunks[0].choices[0].delta.content).toBe("visible answer");
  });
});

describe("stripNullOpenAIDeltaContent (OpenCode + GLM-5)", () => {
  it("drops content:null so OpenCode does not treat the turn as empty", async () => {
    const { reply, writes } = createReply();
    const upstream = createControlledStream();
    const result = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      undefined,
      "openai",
    );

    upstream.enqueueSse({
      id: "chatcmpl-glm",
      object: "chat.completion.chunk",
      model: "glm-5",
      choices: [{
        index: 0,
        delta: { content: null, reasoning_content: "让我思考", role: "assistant" },
        finish_reason: null,
      }],
    });
    upstream.enqueueSse({
      id: "chatcmpl-glm",
      object: "chat.completion.chunk",
      model: "glm-5",
      choices: [{
        index: 0,
        delta: { content: "我是GLM。", reasoning_content: null },
        finish_reason: null,
      }],
    });
    upstream.enqueueSse({
      id: "chatcmpl-glm",
      object: "chat.completion.chunk",
      model: "glm-5",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    });
    await flushMicrotasks();
    upstream.close();
    await result;

    const output = writes.join("");
    expect(output).not.toContain('"content":null');
    expect(output).toContain("我是GLM。");
    expect(output).toContain("reasoning_content");
  });
});

function createMutableReply(initial?: { destroyed?: boolean; writableEnded?: boolean }) {
  const writes: string[] = [];
  const raw = {
    destroyed: initial?.destroyed ?? false,
    writableEnded: initial?.writableEnded ?? false,
    write: vi.fn((chunk: string) => {
      if (raw.destroyed || raw.writableEnded) {
        throw new Error("write after end");
      }
      writes.push(String(chunk));
      return true;
    }),
  };
  return { reply: { raw } as any, writes, raw };
}

function contentChunk(text: string) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  };
}

function expectClientClosedTerminal(terminal: any) {
  expect(terminal).toBeDefined();
  expect(terminal.statusCode).toBe(CLIENT_CLOSED_STATUS);
  expect(terminal.code).toBe(CLIENT_CLOSED_CODE);
  expect(terminal.errorType).toBe(CLIENT_CLOSED_ERROR_TYPE);
  expect(terminal.retryClass).toBe(CLIENT_CLOSED_RETRY_CLASS);
  expect(terminal.retryable).toBe(false);
  expect(terminal.statusCode).not.toBe(502);
  expect(terminal.errorType).not.toBe("upstream_error");
  expect(String(terminal.message || "")).toBeTruthy();
  expect(String(terminal.message)).not.toBe("undefined");
}

describe("stream forwarder client disconnect", () => {
  it("classifies a destroyed reply before the first transparent chunk as client-closed and does not write", async () => {
    const { reply, writes, raw } = createMutableReply({ destroyed: true });
    const upstream = createControlledStream();
    upstream.enqueueSse(contentChunk("hello"));
    upstream.close();

    const result = await forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      undefined,
      "openai",
    );

    expectClientClosedTerminal(result.terminalError);
    expect(result.terminalEventSent).toBeFalsy();
    expect(writes).toEqual([]);
    expect(raw.write).not.toHaveBeenCalled();
  });

  it("classifies a writableEnded reply before the first adapted chunk as client-closed and does not write", async () => {
    const { reply, writes, raw } = createMutableReply({ writableEnded: true });
    const upstream = createControlledStream();
    upstream.enqueueSse(contentChunk("hello"));
    upstream.close();

    const result = await forwardSSEStreamAdapted(
      reply,
      upstream.stream,
      {
        targetProtocol: "anthropic",
        messageId: "msg_closed",
        modelId: "gemini-3.7-flash-high",
        promptTokens: 8,
      },
    );

    expectClientClosedTerminal(result.terminalError);
    expect(result.terminalEventSent).toBeFalsy();
    expect(writes).toEqual([]);
    expect(raw.write).not.toHaveBeenCalled();
  });

  it("stops writing after the transparent socket is destroyed mid-stream", async () => {
    const { reply, writes, raw } = createMutableReply();
    const upstream = createControlledStream();

    const resultPromise = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      undefined,
      "openai",
    );

    upstream.enqueueSse(contentChunk("first"));
    await flushMicrotasks();
    expect(writes.join("")).toContain("first");
    const writesAfterFirst = writes.length;

    raw.destroyed = true;
    upstream.enqueueSse(contentChunk("second"));
    await flushMicrotasks();
    const result = await resultPromise;

    expectClientClosedTerminal(result.terminalError);
    expect(writes.length).toBe(writesAfterFirst);
    expect(writes.join("")).not.toContain("second");
    expect(writes.join("")).not.toContain("Downstream connection closed");
    expect(result.terminalError.message).toBe(DOWNSTREAM_CONNECTION_CLOSED_MESSAGE);
  });

  it("stops writing after the adapted socket is destroyed mid-stream", async () => {
    const { reply, writes, raw } = createMutableReply();
    const upstream = createControlledStream();

    const resultPromise = forwardSSEStreamAdapted(
      reply,
      upstream.stream,
      {
        targetProtocol: "anthropic",
        messageId: "msg_mid",
        modelId: "gemini-3.7-flash-high",
        promptTokens: 8,
      },
    );

    upstream.enqueueSse(contentChunk("first"));
    await flushMicrotasks();
    expect(writes.join("")).toContain("first");
    const writesAfterFirst = writes.length;

    raw.destroyed = true;
    upstream.enqueueSse(contentChunk("second"));
    await flushMicrotasks();
    const result = await resultPromise;

    expectClientClosedTerminal(result.terminalError);
    expect(writes.length).toBe(writesAfterFirst);
    expect(writes.join("")).not.toContain("second");
  });
});

describe("first-token / stream read timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses first-chunk timeout before the first answer, then stream idle after it", () => {
    expect(resolveStreamReadTimeoutMs(false, 180000, 10000)).toEqual({
      timeoutMs: 10000,
      message: FIRST_TOKEN_TIMEOUT_MESSAGE,
    });
    expect(resolveStreamReadTimeoutMs(true, 180000, 10000)).toEqual({
      timeoutMs: 180000,
      message: STREAM_CHUNK_TIMEOUT_MESSAGE,
    });
    expect(resolveStreamReadTimeoutMs(false, 180000, undefined)).toEqual({
      timeoutMs: 180000,
      message: STREAM_CHUNK_TIMEOUT_MESSAGE,
    });
    expect(resolveStreamReadTimeoutMs(false, 0, 0)).toBeUndefined();
    const now = 1_000_000;
    expect(resolveStreamReadTimeoutMs(false, 180000, 10000, {
      firstAnswerDeadlineMs: now + 2500,
      nowMs: now,
    })).toEqual({
      timeoutMs: 2500,
      message: FIRST_TOKEN_TIMEOUT_MESSAGE,
    });
    expect(resolveStreamReadTimeoutMs(false, 180000, 10000, {
      firstAnswerDeadlineMs: now - 1,
      nowMs: now,
    })).toEqual({
      timeoutMs: 1,
      message: FIRST_TOKEN_TIMEOUT_MESSAGE,
    });
  });

  it("times out with First token timeout when no upstream chunk arrives", async () => {
    vi.useFakeTimers();
    const { reply } = createReply();
    const upstream = createControlledStream();

    const resultPromise = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      180000,
      "openai",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "openai",
      40,
    );

    await vi.advanceTimersByTimeAsync(40);
    const result = await resultPromise;

    expect(result.gotFirstChunk).toBe(false);
    expect(result.terminalError?.statusCode).toBe(504);
    expect(result.terminalError?.message).toBe(FIRST_TOKEN_TIMEOUT_MESSAGE);
    expect(result.meaningfulClientOutputSent).toBeFalsy();
  });

  it("role-only deltas do not satisfy first-token SLA; hang still times out as First token timeout", async () => {
    vi.useFakeTimers();
    const { reply, writes } = createReply();
    const upstream = createControlledStream();

    const resultPromise = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      180000,
      "openai",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "openai",
      50,
    );

    upstream.enqueueSse({
      id: "chatcmpl-role",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
    await flushMicrotasks();
    expect(writes.join("")).toContain('"role":"assistant"');

    // Absolute first-token deadline is 50ms from start; role-only must not extend it.
    await vi.advanceTimersByTimeAsync(50);
    const result = await resultPromise;

    expect(result.gotFirstChunk).toBe(false);
    expect(result.visibleClientOutputSent).toBeFalsy();
    expect(result.terminalError?.statusCode).toBe(504);
    expect(result.terminalError?.message).toBe(FIRST_TOKEN_TIMEOUT_MESSAGE);
  });

  it("keeps generating after the first answer byte and only idle-timeouts later chunks", async () => {
    vi.useFakeTimers();
    const { reply, writes } = createReply();
    const upstream = createControlledStream();

    const resultPromise = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      80,
      "openai",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "openai",
      40,
    );

    upstream.enqueueSse(contentChunk("hello"));
    await flushMicrotasks();
    expect(writes.join("")).toContain("hello");

    await vi.advanceTimersByTimeAsync(40);
    expect(resultPromise).toBeInstanceOf(Promise);

    await vi.advanceTimersByTimeAsync(80);
    const result = await resultPromise;

    expect(result.gotFirstChunk).toBe(true);
    expect(result.terminalError?.statusCode).toBe(504);
    expect(result.terminalError?.message).toBe(STREAM_CHUNK_TIMEOUT_MESSAGE);
  });

  it("treats Anthropic thinking_delta as satisfying first-token SLA without marking visible answer", async () => {
    vi.useFakeTimers();
    const { reply, writes } = createReply();
    const upstream = createControlledStream();

    const resultPromise = forwardSSEStreamTransparent(
      reply,
      upstream.stream,
      undefined,
      undefined,
      120,
      "anthropic",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "anthropic",
      40,
    );

    upstream.enqueueRaw(
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "deep thought" } })}\n\n`,
    );
    await flushMicrotasks();

    // Advance past firstChunkTimeoutMs (40ms) but below streamTimeoutMs (120ms):
    // thinking_delta must have satisfied the first-token SLA.
    await vi.advanceTimersByTimeAsync(60);

    upstream.enqueueRaw(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "final answer" } })}\n\n` +
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    );
    upstream.close();

    const result = await resultPromise;
    expect(result.gotFirstChunk).toBe(true);
    expect(result.terminalError).toBeUndefined();
    expect(result.visibleClientOutputSent).toBe(true);
    expect(writes.join("")).toContain("deep thought");
    expect(writes.join("")).toContain("final answer");
  });
});

