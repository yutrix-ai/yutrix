/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║                                                                        ║
 * ║   CORE STREAM FORWARDING MODULE — PROTOCOL-COMPATIBLE PROXY           ║
 * ║                                                                        ║
 * ║   This module is the heart of PromptGate's proxy functionality.        ║
 * ║   It forwards upstream provider responses to downstream clients        ║
 * ║   with minimal protocol compatibility normalization when required.      ║
 * ║                                                                        ║
 * ║   ┌──────────────────────────────────────────────────────────────────┐  ║
 * ║   │  SACRED RULE: DO NOT MODIFY MESSAGE SEMANTICS                   │  ║
 * ║   │                                                                  │  ║
 * ║   │  Regardless of provider, protocol, or model, visible answer     │  ║
 * ║   │  content and tool calls MUST reach the client unchanged.        │  ║
 * ║   │                                                                  │  ║
 * ║   │  All processing (audit logging, reasoning extraction, think     │  ║
 * ║   │  tag parsing, token counting, cost calculation, etc.) is        │  ║
 * ║   │  EXTERNAL and operates on COPIES of the data through the       │  ║
 * ║   │  observer interface.                                            │  ║
 * ║   │                                                                  │  ║
 * ║   │  DO NOT add transformations unless fixing a genuine protocol    │  ║
 * ║   │  compatibility bug, such as provider thought metadata leaking   │  ║
 * ║   │  into visible content. If in doubt, DO NOT TOUCH.              │  ║
 * ║   └──────────────────────────────────────────────────────────────────┘  ║
 * ║                                                                        ║
 * ║   Legitimate transformations in this module are limited to protocol   ║
 * ║   envelope conversion (OpenAI SSE ↔ Anthropic SSE) and narrowly       ║
 * ║   scoped provider reasoning metadata normalization. Even then,        ║
 * ║   visible message CONTENT and tool calls must be preserved.           ║
 * ║                                                                        ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 */

import { FastifyReply } from "fastify";
import { activeTranslators } from "./translators";
import type { TranslatorState, TranslatorContext } from "./translators/types";
import crypto from "crypto";
import { parseSseDataLine } from "../../utils/gatewayContent";
import {
  shouldWithholdEmptyTerminal,
  shouldBufferNativeAnthropicPrelude,
} from "../../services/continuity/emptyCompletionDecision";
import {
  formatStreamErrorEvent,
  formatStreamKeepAlive,
} from "./streamProtocol";

const KEEP_ALIVE_CHECK_MS = 1000;
const STREAM_IDLE_KEEP_ALIVE_MS = 5000;
const EARLY_IDLE_KEEP_ALIVE_MS = 2500;
const HIDDEN_PROGRESS_KEEP_ALIVE_MS = 2500;

import { mapErrorTypeToAnthropic } from "../../utils/gatewayError";
import {
  buildClientClosedTerminalError,
  classifyStreamTransportError,
  FIRST_TOKEN_TIMEOUT_MESSAGE,
  isClientClosedClassifierInput,
  STREAM_CHUNK_TIMEOUT_MESSAGE,
} from "./clientClosed";

/**
 * First-answer SLA vs post-answer idle SLA.
 *
 * `gotFirstAnswerChunk` must mean visible/semantic answer material — not a
 * role-only delta, usage-only frame, or SSE comment. Those early bytes used to
 * flip gotFirstChunk and disable the first-token timer; the model could then
 * hang on a huge tool-loop context until the client aborted, which logged as
 * successful 0/0/0 with no EmptyOutput retry/hop.
 */
export function resolveStreamReadTimeoutMs(
  gotFirstAnswerChunk: boolean,
  streamTimeoutMs?: number,
  firstChunkTimeoutMs?: number,
  options?: { firstAnswerDeadlineMs?: number; nowMs?: number },
): { timeoutMs: number; message: string } | undefined {
  if (!gotFirstAnswerChunk && firstChunkTimeoutMs && firstChunkTimeoutMs > 0) {
    const now = options?.nowMs ?? Date.now();
    const deadline = options?.firstAnswerDeadlineMs;
    const remaining = deadline != null ? deadline - now : firstChunkTimeoutMs;
    return {
      timeoutMs: remaining <= 0 ? 1 : remaining,
      message: FIRST_TOKEN_TIMEOUT_MESSAGE,
    };
  }
  if (streamTimeoutMs && streamTimeoutMs > 0) {
    return { timeoutMs: streamTimeoutMs, message: STREAM_CHUNK_TIMEOUT_MESSAGE };
  }
  return undefined;
}

export function classifyUpstreamErrorWithAdapter(
  adapter: any,
  input: { rawError: any; statusCode?: number; phase: "http" | "nonstream" | "fake_stream" | "stream" },
  context: any
): any {
  if (isClientClosedClassifierInput(input)) {
    const raw = input.rawError;
    const nestedMessage =
      raw?.error?.message
      || raw?.message
      || (raw instanceof Error ? raw.message : undefined);
    return buildClientClosedTerminalError({
      adapterId: adapter?.id,
      phase: input.phase,
      message: nestedMessage,
    });
  }

  if (adapter && typeof adapter.classifyUpstreamError === "function") {
    try {
      const res = adapter.classifyUpstreamError(input, context);
      if (res) return res;
    } catch (e) {
      console.error("[PromptGate] Adapter classifyUpstreamError failed:", e);
    }
  }

  let err = input.rawError || {};
  if (err.error) {
    err = err.error;
  }
  
  if (err.raw && typeof err.raw === "string") {
    let parsedRaw = null;
    const cleanRaw = err.raw.trim();
    if (cleanRaw.startsWith("data: ")) {
      try { parsedRaw = JSON.parse(cleanRaw.slice(6)); } catch (e) {}
    } else {
      try { parsedRaw = JSON.parse(cleanRaw); } catch (e) {}
    }
    if (parsedRaw && (parsedRaw.error || parsedRaw.message)) {
      err = parsedRaw.error || parsedRaw;
    }
  }

  let message = err?.message || (typeof err === "string" ? err : "Unknown gateway error");
  const errorType = err?.type || err?.errorType || err?.error_type || "upstream_error";
  const statusCode = input.statusCode || err?.status || err?.statusCode || 502;
  const rawCode = err?.code || "upstream_error";

  const fingerprintStr = `default|${statusCode}|${rawCode}|${errorType}|${message}`;
  const fingerprint = crypto.createHash("sha256").update(fingerprintStr).digest("hex").slice(0, 16);

  return {
    statusCode,
    code: String(rawCode),
    errorType,
    message,
    retryable: statusCode === 429 || statusCode === 503 || statusCode === 529,
    retryClass: statusCode === 429 ? "rate_limit" : (statusCode === 503 || statusCode === 529 ? "server_error" : "unknown"),
    adapterId: adapter?.id || "transparent",
    upstreamProvider: "Unknown",
    upstreamCode: String(rawCode),
    upstreamErrorType: errorType,
    safeMetadata: {},
    fingerprint,
    phase: input.phase,
  };
}

export function hasMeaningfulOutputEvent(chunk: string, protocol: string | undefined): boolean {
  if (!chunk) return false;

  const lines = chunk.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;

    const dataContent = trimmed.substring(5).trim();
    if (dataContent === "[DONE]") continue;

    try {
      const parsed = JSON.parse(dataContent);
      if (!parsed) continue;

      if (protocol === "anthropic") {
        if (parsed.type === "content_block_delta" && parsed.delta) {
          const delta = parsed.delta;
          if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
            return true;
          }
          if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking.length > 0) {
            return true;
          }
          if (delta.type === "input_json_delta" && delta.partial_json) {
            return true;
          }
        }
        if (parsed.type === "content_block_start" && parsed.content_block) {
          const block = parsed.content_block;
          if (block.type === "text" && block.text && block.text.length > 0) {
            return true;
          }
          if (block.type === "thinking" && block.thinking && block.thinking.length > 0) {
            return true;
          }
          if (block.type === "tool_use") {
            return true;
          }
        }
      } else {
        if (parsed.choices && Array.isArray(parsed.choices)) {
          for (const choice of parsed.choices) {
            const delta = choice.delta;
            if (!delta) continue;

            if (typeof delta.content === "string" && delta.content.length > 0) {
              return true;
            }
            if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
              return true;
            }
            if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) {
              return true;
            }
            if (delta.tool_calls && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
              return true;
            }
          }
        }
      }
    } catch {
      // Opaque bytes already go downstream in transparent mode. Treat them as
      // client-visible so we do not withhold [DONE]/stop for EmptyOutput retry.
      if (dataContent.length > 0) return true;
    }
  }

  return false;
}

/** Visible answer/tool payload only — reasoning/thought does not count (OpenCode ignores it). */
export function hasVisibleAnswerEvent(chunk: string, protocol: string | undefined): boolean {
  if (!chunk) return false;

  const lines = chunk.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;

    const dataContent = trimmed.substring(5).trim();
    if (dataContent === "[DONE]") continue;

    try {
      const parsed = JSON.parse(dataContent);
      if (!parsed) continue;

      if (protocol === "anthropic") {
        if (parsed.type === "content_block_delta" && parsed.delta) {
          const delta = parsed.delta;
          if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
            return true;
          }
          if (delta.type === "input_json_delta" && delta.partial_json) {
            return true;
          }
        }
        if (parsed.type === "content_block_start" && parsed.content_block) {
          const block = parsed.content_block;
          if (block.type === "text" && block.text && block.text.length > 0) {
            return true;
          }
          if (block.type === "tool_use") {
            return true;
          }
        }
      } else if (parsed.choices && Array.isArray(parsed.choices)) {
        for (const choice of parsed.choices) {
          const delta = choice.delta;
          if (!delta) continue;
          if (typeof delta.content === "string" && delta.content.length > 0) {
            return true;
          }
          if (delta.tool_calls && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
            return true;
          }
        }
      }
    } catch {
      // Opaque bytes already go downstream. Withholding [DONE] after that
      // leaves the client hanging and blocks EmptyOutput hops.
      if (dataContent.length > 0) return true;
    }
  }

  return false;
}

/** GLM-5/DashScope emit `"content":null` on reasoning deltas. OpenCode treats that as an empty turn. */
export function stripNullOpenAIDeltaContent(data: any): boolean {
  if (!data?.choices || !Array.isArray(data.choices)) return false;
  let changed = false;
  for (const ch of data.choices) {
    const delta = ch?.delta;
    if (!delta || typeof delta !== "object") continue;
    if (Object.prototype.hasOwnProperty.call(delta, "content") && (delta.content === null || delta.content === undefined)) {
      delete delta.content;
      changed = true;
    }
  }
  return changed;
}

function createDownstreamWriter(
  reply: FastifyReply,
  protocol: string | undefined,
  getIdleKeepAliveMs: () => number,
  disableKeepAlive: boolean = false
) {
  let lastWriteTime = Date.now();
  let writeError: Error | undefined;
  let pingInterval: NodeJS.Timeout | undefined;

  const isWritable = () => !reply.raw.destroyed && !reply.raw.writableEnded;
  const rememberError = (err: unknown) => {
    writeError = err instanceof Error ? err : new Error(String(err));
  };

  const write = (payload: string): boolean => {
    if (writeError) throw writeError;
    if (!isWritable()) {
      throw new Error("Downstream connection closed");
    }
    try {
      reply.raw.write(payload);
      lastWriteTime = Date.now();
      return true;
    } catch (err) {
      rememberError(err);
      throw writeError;
    }
  };

  const pingIfIdle = (minIdleMs = getIdleKeepAliveMs()): boolean => {
    if (writeError || !isWritable()) return false;
    if (Date.now() - lastWriteTime < minIdleMs) return false;
    try {
      reply.raw.write(formatStreamKeepAlive(protocol));
      lastWriteTime = Date.now();
      return true;
    } catch (err) {
      rememberError(err);
      if (pingInterval) clearInterval(pingInterval);
      return false;
    }
  };

  if (!disableKeepAlive) {
    pingInterval = setInterval(() => {
      pingIfIdle(getIdleKeepAliveMs());
    }, KEEP_ALIVE_CHECK_MS);
  }

  return {
    write,
    pingIfIdle,
    isWritable,
    stop: () => {
      if (pingInterval) clearInterval(pingInterval);
    },
    throwIfFailed: () => {
      if (writeError) throw writeError;
    },
  };
}

function classifyStreamCatchError(
  err: unknown,
  reply: FastifyReply,
  adapter: any,
  adapterContext: any,
): { transport: ReturnType<typeof classifyStreamTransportError>; classified: any } {
  const transport = classifyStreamTransportError(err, {
    replyDestroyed: !!reply.raw.destroyed,
    replyWritableEnded: !!reply.raw.writableEnded,
  });
  const classified = classifyUpstreamErrorWithAdapter(
    adapter,
    {
      rawError: err,
      statusCode: transport.statusCode,
      phase: "stream",
    },
    adapterContext,
  );
  const terminal = transport.kind === "client_closed"
    ? buildClientClosedTerminalError({
        adapterId: adapter?.id || classified?.adapterId,
        phase: "stream",
        message: classified?.message,
      })
    : classified;
  return { transport, classified: terminal };
}

function logStreamCatchError(
  logAction: any,
  baseActionLog: any,
  adapter: any,
  classified: any,
  transportKind: ReturnType<typeof classifyStreamTransportError>["kind"],
) {
  if (!logAction || !baseActionLog) return;
  if (transportKind === "client_closed") {
    return;
  }
  logAction({
    ...baseActionLog,
    level: "ERROR",
    code: "request.provider_adapter.stream_error",
    adapterId: adapter?.id || "transparent",
    errorCode: classified.code,
    errorType: classified.errorType,
    message: `Stream exception: ${classified.message}`,
  });
}

function emitStreamCatchErrorIfNeeded(
  downstream: ReturnType<typeof createDownstreamWriter>,
  incomingProtocol: string | undefined,
  classified: any,
  transportKind: ReturnType<typeof classifyStreamTransportError>["kind"],
  meaningfulClientOutputSent: boolean,
): boolean {
  if (transportKind === "client_closed") return false;
  if (!meaningfulClientOutputSent) return false;
  if (!downstream.isWritable()) return false;
  try {
    downstream.write(formatStreamErrorEvent(incomingProtocol, classified.statusCode, classified.message));
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Observer Interface — for EXTERNAL processing on data COPIES
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Observer receives deep copies of parsed SSE data for external processing.
 *
 * Observers MUST NOT affect the forwarding pipeline in any way.
 * They exist solely for audit logging, token counting, progress tracking, etc.
 */
export interface StreamForwardObserver {
  /** Called with a deep copy of each parsed SSE data object. */
  onParsedChunk(dataCopy: any): void;
  /** Called when the first chunk arrives from upstream. */
  onFirstChunk?(): void;
  /** Called when the upstream stream reading is complete. */
  onStreamEnd?(): void;
  /** Optionally retrieve the accumulated completion tokens. */
  getCompletionTokens?(): number;
  /** Mutable accumulated reasoning text, set directly by forwarder for adapter-extracted reasoning. */
  accumulatedReasoningText?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Protocol Adaptation Config
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Configuration for cross-protocol stream adaptation.
 *
 * When the client protocol differs from the upstream protocol,
 * the SSE envelope format must be converted. This is the ONLY
 * legitimate transformation — all message CONTENT is preserved verbatim.
 */
export interface ProtocolAdaptationConfig {
  /** The protocol the client expects. */
  targetProtocol: "anthropic";
  /** A unique message ID for the Anthropic response envelope. */
  messageId: string;
  /** The model ID to report in the Anthropic message envelope. */
  modelId: string;
  /** The prompt token count for the Anthropic message envelope. */
  promptTokens: number;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Transparent SSE Forwarding (Same Protocol)
// ─────────────────────────────────────────────────────────────────────────────

export interface TransparentForwardResult {
  /** Whether any chunks were received from upstream. */
  gotFirstChunk: boolean;
  /** Optional sentinel for graceful cutoff closing. */
  closingSentinel?: string;
  /** True when the forwarder already wrote an error or terminal SSE event. */
  terminalEventSent?: boolean;
  /** The terminal error if the stream ended with one. */
  terminalError?: any;
  /** True if actual content, reasoning, or tool calls have been sent downstream */
  meaningfulClientOutputSent: boolean;
  /** True if visible answer text or tool calls were sent (excludes reasoning-only). */
  visibleClientOutputSent?: boolean;
  /** Empty stop/[DONE] held because the client has not seen visible tokens yet. */
  withheldEmptyTerminal?: boolean;
}

/**
 * Forward an upstream SSE stream to the client transparently, except for
 * narrow provider compatibility fixes such as Google thought metadata.
 *
 * Raw SSE lines are forwarded byte-for-byte unless a narrowly scoped
 * compatibility translator normalizes provider-specific reasoning metadata.
 * The observer receives parsed data after that normalization for external
 * processing.
 *
 * ═══════════════════════════════════════════════════════════════════════
 *  SACRED: This function must not modify visible answer semantics.
 *  Only provider-specific reasoning/thought metadata may be normalized
 *  into protocol-standard fields.
 * ═══════════════════════════════════════════════════════════════════════
 */
export interface StreamTerminalReplayState {
  usageForwarded: boolean;
  usageSuppressed: boolean;
  doneForwarded: boolean;
  terminalChoiceForwarded: boolean;
  suppressedUsageChunkBytes?: string;
}

export interface StitchState {
  isStitching: boolean;
  insideToolCall: boolean;
  toolCallIndex: number;
  toolCallId: string;
  toolCallName: string;
  isLastCycle?: boolean;
  terminalReplayState?: StreamTerminalReplayState;
}

export async function forwardSSEStreamTransparent(
  reply: FastifyReply,
  upstream: ReadableStream | any,
  observer?: StreamForwardObserver,
  stitchState?: StitchState,
  streamTimeoutMs?: number,
  incomingProtocol?: string,
  context?: TranslatorContext,
  adapter?: any,
  adapterState?: any,
  adapterContext?: any,
  logAction?: any,
  baseActionLog?: any,
  sourceProtocol?: string,
  firstChunkTimeoutMs?: number,
): Promise<TransparentForwardResult & { isLengthTruncated?: boolean, lastToolCallState?: StitchState }> {
  if (!stitchState) {
    stitchState = {
      isStitching: false,
      insideToolCall: false,
      toolCallIndex: 0,
      toolCallId: "",
      toolCallName: "",
      terminalReplayState: { usageForwarded: false, usageSuppressed: false, doneForwarded: false, terminalChoiceForwarded: false }
    };
  } else if (!stitchState.terminalReplayState) {
    stitchState.terminalReplayState = { usageForwarded: false, usageSuppressed: false, doneForwarded: false, terminalChoiceForwarded: false };
  }
  const reader = (upstream as any).getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let gotFirstChunk = false;
  let streamTimeoutId: NodeJS.Timeout | undefined;
  const translatorState: TranslatorState = {};
  let hadLengthCutoff = false;
  let meaningfulClientOutputSent = false;
  let visibleClientOutputSent = false;
  let streamHadDoneEvent = false;
  let pendingUsageEvents: string[] = [];
  let withheldEmptyTerminal = false;
  let nativePreludeBuffer: string[] = [];
  const isNativeAnthropicPassthrough = incomingProtocol === "anthropic"
    && (sourceProtocol === "anthropic" || !sourceProtocol);
  let reasoningForOpenAIClient = "";
  let lastOpenAIChunkMeta: { id: string; created: number; model: string } = {
    id: `chatcmpl_${crypto.randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: "",
  };
  const firstAnswerDeadlineMs =
    firstChunkTimeoutMs && firstChunkTimeoutMs > 0
      ? Date.now() + firstChunkTimeoutMs
      : undefined;

  const markFirstAnswerChunk = () => {
    if (gotFirstChunk) return;
    gotFirstChunk = true;
    observer?.onFirstChunk?.();
  };

  const isTransparentNoStitch = (!stitchState?.isStitching && incomingProtocol === (sourceProtocol || "openai") && (!adapter || adapter.id === "transparent"));

  const downstream = createDownstreamWriter(
    reply,
    incomingProtocol,
    () => gotFirstChunk ? STREAM_IDLE_KEEP_ALIVE_MS : EARLY_IDLE_KEEP_ALIVE_MS,
    isTransparentNoStitch
  );

  const originalWrite = downstream.write.bind(downstream);
  downstream.write = (chunk: string) => {
    const success = originalWrite(chunk);
    if (success && chunk) {
      if (
        incomingProtocol === "anthropic" &&
        (/(?:^|\n)event:\s*message_start\b/.test(chunk) || /"type"\s*:\s*"message_start"/.test(chunk))
      ) {
        (reply.raw as any).__promptgateAnthropicMessageStarted = true;
      }
      if (hasMeaningfulOutputEvent(chunk, incomingProtocol)) {
        meaningfulClientOutputSent = true;
      }
      if (hasVisibleAnswerEvent(chunk, incomingProtocol)) {
        visibleClientOutputSent = true;
      }
    }
    return success;
  };

  try {
  while (true) {
    let racePromise: any = reader.read();
    const readTimeout = resolveStreamReadTimeoutMs(
      gotFirstChunk,
      streamTimeoutMs,
      firstChunkTimeoutMs,
      { firstAnswerDeadlineMs },
    );
    if (readTimeout) {
      const timeoutPromise = new Promise((_, reject) => {
        streamTimeoutId = setTimeout(() => reject(new Error(readTimeout.message)), readTimeout.timeoutMs);
      });
      racePromise = Promise.race([racePromise, timeoutPromise]);
    }
    const { done, value } = await racePromise;
    if (streamTimeoutId) { clearTimeout(streamTimeoutId); streamTimeoutId = undefined; }
    downstream.throwIfFailed();

    if (value) {
      const chunkStr = decoder.decode(value, { stream: true });
      buffer += chunkStr;
      
    }

    if (done) {
      // Decode any remaining bytes
      buffer += decoder.decode(new Uint8Array(0));
    }

    while (true) {
      const match = buffer.match(/\r?\n\r?\n/);
      let eventStr = "";

      if (match) {
        const matchedLength = match.index! + match[0].length;
        eventStr = buffer.slice(0, matchedLength);
        buffer = buffer.slice(matchedLength);
      } else if (done && buffer.length > 0) {
        eventStr = buffer;
        buffer = "";
      } else {
        break; // Need more data for a complete event
      }

      let modifiedEventStr = "";
      let hasTerminalError = false;
      let isLengthCutoff = false;
      let shouldSkipWrite = false;
      let eventHasUsage = false;
      let eventHasChoices = false;
      let eventHasSemanticContent = false;
      let eventIsDone = false;
      let eventChunkFinishReason: string | null = null;
      let originalEventStr = "";
      let skippedDoneLine = false;
      let eventSanitized = false;
      let eventParsedPayload: any = null;
      let eventAnthropicType: string | null = null;

      const lineRegex = /([^\r\n]*)(\r?\n)?/g;
      let lineMatch;
      while ((lineMatch = lineRegex.exec(eventStr)) !== null) {
        if (lineMatch[0] === "") break;
        const rawLine = lineMatch[1];
        const ending = lineMatch[2] || "";
        const trimmedLine = rawLine.trim();
        let outputLine = rawLine;
        originalEventStr += rawLine + ending;

        if (trimmedLine === "") {
          modifiedEventStr += ending;
          continue;
        }
        if (/^event:\s*/i.test(trimmedLine)) {
          eventAnthropicType = trimmedLine.replace(/^event:\s*/i, "").trim() || eventAnthropicType;
        }

        const dataText = parseSseDataLine(trimmedLine);
        const isTransparentNoStitch = (!stitchState?.isStitching && incomingProtocol === sourceProtocol && (!adapter || adapter.id === "transparent"));

        let skipThisLine = false;

        if (dataText === "[DONE]") {
          eventIsDone = true;
          if (!isTransparentNoStitch || hadLengthCutoff) {
            skipThisLine = true;
            skippedDoneLine = true;
          }
        }
        if (dataText && dataText !== "[DONE]") {
          let dataCopy: any;
          try {
            dataCopy = JSON.parse(dataText);
          } catch {
            // Unparseable data is still forwarded as-is. Count it so a later
            // [DONE]/stop is not withheld as an "empty" terminal.
            eventHasSemanticContent = true;
          }

             if (dataCopy) {
             eventParsedPayload = dataCopy;
             if (incomingProtocol !== "anthropic" && stripNullOpenAIDeltaContent(dataCopy)) {
               outputLine = `data: ${JSON.stringify(dataCopy)}`;
               eventSanitized = true;
             }
             let chunkHasUsage = false;
             if (dataCopy.usage && dataCopy.type !== "message_delta") {
               eventHasUsage = true;
             }
            if (dataCopy.id) lastOpenAIChunkMeta.id = dataCopy.id;
            if (typeof dataCopy.created === "number") lastOpenAIChunkMeta.created = dataCopy.created;
            if (typeof dataCopy.model === "string") lastOpenAIChunkMeta.model = dataCopy.model;
            if (dataCopy.type === "content_block_delta") {
              const deltaText = dataCopy.delta?.text;
              if (typeof deltaText === "string" && deltaText.length > 0) {
                eventHasSemanticContent = true;
                if (dataCopy.delta?.type !== "thinking_delta") {
                  visibleClientOutputSent = true;
                }
              }
              const deltaThinking = dataCopy.delta?.thinking;
              if (typeof deltaThinking === "string" && deltaThinking.length > 0) {
                eventHasSemanticContent = true;
              }
              if (dataCopy.delta?.type === "input_json_delta") {
                eventHasSemanticContent = true;
                visibleClientOutputSent = true;
              }
            }
            if (dataCopy.type === "content_block_start") {
              const block = dataCopy.content_block;
              if (block?.type === "tool_use" || block?.type === "server_tool_use") {
                eventHasSemanticContent = true;
                visibleClientOutputSent = true;
              }
              if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
                eventHasSemanticContent = true;
                visibleClientOutputSent = true;
              }
              if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
                eventHasSemanticContent = true;
              }
            }
            if (dataCopy.choices && dataCopy.choices.length > 0) {
              eventHasChoices = true;
              const delta = dataCopy.choices[0].delta;
              if (delta) {
                if (delta.content && delta.content.length > 0) {
                  eventHasSemanticContent = true;
                  visibleClientOutputSent = true;
                }
                if (delta.reasoning_content && delta.reasoning_content.length > 0) {
                  eventHasSemanticContent = true;
                  reasoningForOpenAIClient += delta.reasoning_content;
                } else if (delta.reasoning && delta.reasoning.length > 0) {
                  eventHasSemanticContent = true;
                  reasoningForOpenAIClient += delta.reasoning;
                }
                if (delta.tool_calls && delta.tool_calls.length > 0) {
                  for (const tc of delta.tool_calls) {
                    if (tc.function && (tc.function.name || tc.function.arguments)) {
                      eventHasSemanticContent = true;
                      visibleClientOutputSent = true;
                    }
                  }
                }
              }
            }
            if (dataCopy?.choices?.[0]?.finish_reason) {
              eventChunkFinishReason = dataCopy.choices[0].finish_reason;
            }
            if (dataCopy?.choices?.[0]?.finish_reason === "length") {
              isLengthCutoff = true;
            }
            if (dataCopy?.type === "message_delta" && dataCopy?.delta?.stop_reason === "max_tokens" && sourceProtocol === "anthropic") {
              logAction?.({
                ...(baseActionLog || {}),
                level: "INFO",
                code: "request.continuity.native_anthropic_not_retried",
                message: "Native Anthropic max_tokens encountered but not retried",
              });
            }
            // Track tool calls for state
            const tcs = dataCopy?.choices?.[0]?.delta?.tool_calls;
            if (tcs && tcs.length > 0) {
              stitchState.insideToolCall = true;
              stitchState.toolCallIndex = tcs[0].index !== undefined ? tcs[0].index : stitchState.toolCallIndex;
              if (tcs[0].id) stitchState.toolCallId = tcs[0].id;
              if (tcs[0].function?.name) stitchState.toolCallName = tcs[0].function.name;
            }

            if (stitchState.isStitching && stitchState.insideToolCall) {
              const contentDelta = dataCopy?.choices?.[0]?.delta?.content;
              if (contentDelta) {
                 dataCopy.choices[0].delta = {
                   tool_calls: [{
                     index: stitchState.toolCallIndex,
                     function: { arguments: contentDelta }
                   }]
                 };
                 outputLine = `data: ${JSON.stringify(dataCopy)}`;
              }
            }

            if (!stitchState.isStitching) {
              let translated = false;
              if (adapter && adapter.transformStreamChunk) {
                translated = adapter.transformStreamChunk(dataCopy, adapterState || {}, adapterContext || context) || translated;
              }
              if (translated) {
                outputLine = `data: ${JSON.stringify(dataCopy)}`;
              }
            }

            // Make a deep copy for observation
            const chunkCopyForObs = JSON.parse(JSON.stringify(dataCopy));
            if (adapter && adapter.observeStreamChunk) {
              try {
                const observation = adapter.observeStreamChunk(chunkCopyForObs, adapterState || {}, adapterContext || context);

                if (observation?.reasoningText && observer && !isLengthCutoff) {
                  const delta = dataCopy.choices?.[0]?.delta || dataCopy.choices?.[0]?.message;
                  const hasReasoningContent = delta?.reasoning_content !== undefined;
                  const hasAnthropicThinking =
                    (dataCopy.type === "content_block_delta" && typeof dataCopy.delta?.thinking === "string")
                    || (dataCopy.type === "content_block_start" && dataCopy.content_block?.type === "thinking" && typeof dataCopy.content_block?.thinking === "string");
                  if (hasReasoningContent) {
                    const rcText = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
                    const extra = observation.reasoningText.replace(rcText, "");
                    if (extra) observer.accumulatedReasoningText += extra;
                  } else if (hasAnthropicThinking) {
                    const thinkingText = dataCopy.type === "content_block_delta"
                      ? dataCopy.delta.thinking
                      : dataCopy.content_block.thinking;
                    const extra = observation.reasoningText.replace(thinkingText, "");
                    if (extra) observer.accumulatedReasoningText += extra;
                  } else {
                    observer.accumulatedReasoningText += observation.reasoningText;
                  }
                }

                if (adapterState?.terminalError) {
                  hasTerminalError = true;
                  if (logAction) {
                    const isTransient = !meaningfulClientOutputSent;
                    logAction({
                      ...(baseActionLog || {}),
                      level: isTransient ? "WARN" : "ERROR",
                      code: isTransient ? "request.transient_terminal_error" : "request.provider_adapter.stream_error",
                      providerName: baseActionLog?.providerName,
                      modelId: baseActionLog?.model,
                      adapterId: adapter.id,
                      statusCode: adapterState.terminalError.statusCode,
                      errorCode: adapterState.terminalError.code,
                      errorType: adapterState.terminalError.errorType,
                      retryClass: adapterState.terminalError.retryClass,
                      upstreamProvider: adapterState.terminalError.upstreamProvider,
                      upstreamCode: adapterState.terminalError.upstreamCode,
                      upstreamErrorType: adapterState.terminalError.upstreamErrorType,
                      fingerprint: adapterState.terminalError.fingerprint,
                      safeMetadata: adapterState.terminalError.safeMetadata ? JSON.stringify(adapterState.terminalError.safeMetadata) : undefined,
                      phase: "stream",
                      message: `Stream error: ${adapterState.terminalError.message}`,
                    });
                  }
                }
              } catch (obsErr: any) {
                if (logAction) {
                  logAction({
                    ...(baseActionLog || {}),
                    level: "WARN",
                    code: "request.provider_adapter.observer_error",
                    adapterId: adapter.id,
                    message: `Observer error: ${obsErr.message || String(obsErr)}`,
                  });
                }
              }
            }

             if (observer) {
               observer.onParsedChunk(dataCopy);
             }

             if (isLengthCutoff && eventHasSemanticContent) {
               delete dataCopy.usage;
               if (dataCopy.choices?.[0]) dataCopy.choices[0].finish_reason = null;
               outputLine = `data: ${JSON.stringify(dataCopy)}`;
               // In this case we ARE stitching because we stripped length.
             }
          }
        }

        if (!shouldSkipWrite && !skipThisLine) {
          modifiedEventStr += outputLine + ending;
        }
      }

      if (hasTerminalError) {
        // Delay sending terminal event if we might retry
        const err = adapterState?.terminalError;
        let sentEvent = false;

        // If we haven't sent content yet, we don't emit the error downstream, we just cancel.
        // It'll be handled/retried by the Orchestrator.
        if (!meaningfulClientOutputSent) {
          // Do not write anything yet.
        } else {
          downstream.write(eventStr);
          sentEvent = true;
        }

        await reader.cancel().catch(() => {});
        observer?.onStreamEnd?.();
        return { gotFirstChunk, isLengthTruncated: false, lastToolCallState: stitchState, terminalEventSent: sentEvent, terminalError: adapterState?.terminalError, meaningfulClientOutputSent, visibleClientOutputSent };
      }

      // Role-only / usage-only / comments must NOT satisfy first-token SLA.
      if (eventHasSemanticContent || visibleClientOutputSent) {
        markFirstAnswerChunk();
      }

      // already determined before while loop
      // const isTransparentNoStitch = (!stitchState?.isStitching && incomingProtocol === sourceProtocol && (!adapter || adapter.id === "transparent"));

      if (isLengthCutoff) {
         hadLengthCutoff = true;
         pendingUsageEvents = []; // drop any usage we were holding
         if (!eventHasSemanticContent) {
           // Skip write completely if it has no content
           shouldSkipWrite = true;
         }
      }

      const resolvedAnthropicEventType = eventAnthropicType || eventParsedPayload?.type || null;
      const isDuplicateAnthropicMessageStart =
        incomingProtocol === "anthropic"
        && resolvedAnthropicEventType === "message_start"
        && (reply.raw as any).__promptgateAnthropicMessageStarted === true;

      // OpenRouter: before any visible tokens, do not commit stop/[DONE] so a
      // zero-completion retry can reuse the same SSE response.
      const holdEmptyTerminal =
        !hadLengthCutoff
        && shouldWithholdEmptyTerminal({
          visibleClientOutputSent,
          eventHasSemanticContent: false,
          isDone: eventIsDone,
          finishReason: eventChunkFinishReason,
          anthropicEventType: resolvedAnthropicEventType,
          anthropicStopReason: eventParsedPayload?.delta?.stop_reason || eventParsedPayload?.stop_reason || null,
        });
      if (isDuplicateAnthropicMessageStart) {
        shouldSkipWrite = true;
      } else if (holdEmptyTerminal) {
        shouldSkipWrite = true;
        withheldEmptyTerminal = true;
        nativePreludeBuffer = [];
        if (eventHasUsage) {
          pendingUsageEvents.push(originalEventStr);
        }
      } else if (
        isNativeAnthropicPassthrough
        && shouldBufferNativeAnthropicPrelude({
          visibleClientOutputSent,
          eventHasSemanticContent,
          anthropicEventType: resolvedAnthropicEventType,
        })
      ) {
        shouldSkipWrite = true;
        nativePreludeBuffer.push(originalEventStr);
      }

      if (hadLengthCutoff) {
         // Drop everything if it's DONE or usage only
         if (eventIsDone || (eventHasUsage && !eventHasSemanticContent && !eventChunkFinishReason)) {
           shouldSkipWrite = true;
         }
      } else if (eventHasUsage && !eventHasSemanticContent && !eventChunkFinishReason) {
         // Hold usage-only events until we know if it's a length cutoff
         pendingUsageEvents.push(originalEventStr);
         shouldSkipWrite = true;
      } else {
         // We are writing a regular event (content or stop or DONE)
         if (!shouldSkipWrite && !hadLengthCutoff) {
           // First flush any pending usage events
           if (isTransparentNoStitch) {
             for (const ev of pendingUsageEvents) {
               downstream.write(ev);
             }
           } else {
             // Not completely transparent, so write the modified versions? 
             // Actually, the original modified ones for usage are lost. 
             // But usage is stripped if stitching anyway.
             for (const ev of pendingUsageEvents) {
               downstream.write(ev);
             }
           }
           if (pendingUsageEvents.length > 0) {
             stitchState!.terminalReplayState!.usageForwarded = true;
           }
           pendingUsageEvents = [];

           if (eventIsDone && !skippedDoneLine) {
             stitchState!.terminalReplayState!.doneForwarded = true;
           }
         }
      }

      if (!shouldSkipWrite && modifiedEventStr) {
         if (nativePreludeBuffer.length > 0) {
           for (const ev of nativePreludeBuffer) {
             downstream.write(ev);
           }
           nativePreludeBuffer = [];
         }
         // Strict byte equality for completely transparent mode without cutoff
         if (isTransparentNoStitch && !hadLengthCutoff && !eventSanitized) {
           downstream.write(originalEventStr);
           if (eventHasUsage) stitchState!.terminalReplayState!.usageForwarded = true;
         } else {
           downstream.write(modifiedEventStr);
           if (eventHasUsage) stitchState!.terminalReplayState!.usageForwarded = true;
         }
      }
    }

        if (done) {
      if (withheldEmptyTerminal || !visibleClientOutputSent) {
        nativePreludeBuffer = [];
      } else if (nativePreludeBuffer.length > 0) {
        for (const ev of nativePreludeBuffer) {
          downstream.write(ev);
        }
        nativePreludeBuffer = [];
      }
      // Flush any pending usage events that were held waiting for a potential length cutoff
      if (!hadLengthCutoff && pendingUsageEvents.length > 0) {
        if (withheldEmptyTerminal && !visibleClientOutputSent) {
          if (stitchState?.terminalReplayState) {
            stitchState.terminalReplayState.usageSuppressed = true;
            stitchState.terminalReplayState.suppressedUsageChunkBytes = pendingUsageEvents.join("");
          }
        } else {
          for (const ev of pendingUsageEvents) {
            downstream.write(ev);
          }
          if (stitchState?.terminalReplayState) {
            stitchState.terminalReplayState.usageForwarded = true;
          }
        }
        pendingUsageEvents = [];
      }
      break;
    }
  }
  } catch (err: any) {
    if (streamTimeoutId) clearTimeout(streamTimeoutId);

    const { transport, classified } = classifyStreamCatchError(err, reply, adapter, adapterContext);

    if (adapterState) {
      adapterState.terminalError = classified;
    }

    await reader.cancel().catch(() => {});

    logStreamCatchError(logAction, baseActionLog, adapter, classified, transport.kind);

    const sentEvent = emitStreamCatchErrorIfNeeded(
      downstream,
      incomingProtocol,
      classified,
      transport.kind,
      meaningfulClientOutputSent,
    );

    observer?.onStreamEnd?.();
    return { gotFirstChunk, isLengthTruncated: false, lastToolCallState: stitchState, terminalEventSent: sentEvent, terminalError: classified, meaningfulClientOutputSent, visibleClientOutputSent };
  } finally {
    downstream.stop();
  }

  observer?.onStreamEnd?.();

  return { gotFirstChunk, isLengthTruncated: hadLengthCutoff, lastToolCallState: stitchState, meaningfulClientOutputSent, visibleClientOutputSent, withheldEmptyTerminal };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Adapted SSE Forwarding (Cross-Protocol: OpenAI upstream → Anthropic client)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Forward an upstream OpenAI-format SSE stream to an Anthropic-format client.
 *
 * This function converts the SSE ENVELOPE format from OpenAI to Anthropic.
 * Visible message content and tool calls are preserved while the transport
 * format changes. Provider-specific reasoning markers may be normalized into
 * reasoning_content before Anthropic envelope conversion.
 *
 * ═══════════════════════════════════════════════════════════════════════
 *  CONTENT INTEGRITY: Visible content fields from upstream are preserved.
 *  - delta.content       → Anthropic text_delta
 *  - delta.tool_calls    → Anthropic tool_use blocks (verbatim)
 *  - reasoning_content   → Silently accumulated (no Anthropic equivalent
 *                          without extended thinking mode; the observer
 *                          captures it for audit purposes)
 * ═══════════════════════════════════════════════════════════════════════
 */
export async function forwardSSEStreamAdapted(
  reply: FastifyReply,
  upstream: ReadableStream | any,
  adaptation: ProtocolAdaptationConfig,
  observer?: StreamForwardObserver,
  stitchState?: StitchState,
  streamTimeoutMs?: number,
  context?: TranslatorContext,
  adapter?: any,
  adapterState?: any,
  adapterContext?: any,
  logAction?: any,
  baseActionLog?: any,
  anthropicState?: any,
  firstChunkTimeoutMs?: number,
): Promise<TransparentForwardResult & { isLengthTruncated?: boolean, terminalEventSent?: boolean, anthropicState?: any }> {
  const reader = (upstream as any).getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let gotFirstChunk = false;
  let streamTimeoutId: NodeJS.Timeout | undefined;
  let shouldSkipWrite = false;
  let meaningfulClientOutputSent = false;
  let visibleClientOutputSent = false;
  let withheldEmptyTerminal = false;
  const firstAnswerDeadlineMs =
    firstChunkTimeoutMs && firstChunkTimeoutMs > 0
      ? Date.now() + firstChunkTimeoutMs
      : undefined;
  const markFirstAnswerChunk = () => {
    if (gotFirstChunk) return;
    gotFirstChunk = true;
    observer?.onFirstChunk?.();
  };
  const downstream = createDownstreamWriter(
    reply,
    "anthropic",
    () => gotFirstChunk ? STREAM_IDLE_KEEP_ALIVE_MS : EARLY_IDLE_KEEP_ALIVE_MS,
  );
  const originalWrite = downstream.write.bind(downstream);
  downstream.write = (payload: string): boolean => {
    if (shouldSkipWrite) return true;
    const success = originalWrite(payload);
    if (success && payload) {
      if (hasMeaningfulOutputEvent(payload, "anthropic")) {
        meaningfulClientOutputSent = true;
        markFirstAnswerChunk();
      }
      if (hasVisibleAnswerEvent(payload, "anthropic")) {
        visibleClientOutputSent = true;
        markFirstAnswerChunk();
      }
    }
    return success;
  };

  const translatorState: TranslatorState = {};

  // Anthropic envelope state
  let anthropicBlockIndex = anthropicState ? anthropicState.activeBlockIndex : 0;
  let isInsideTextBlock = anthropicState ? anthropicState.isInsideTextBlock : false;
  let activeToolCalls = anthropicState ? anthropicState.activeToolCalls : {} as Record<number, {
    id: string;
    name: string;
    emittedStart: boolean;
    closed: boolean;
    blockIndex?: number;
  }>;

  let hadLengthCutoff = false;
  let closingSentinel = "";
  let closingSentinelEmitted = false;
  const hasPreludeMessageStart = (reply.raw as any).__promptgateAnthropicMessageStarted === true;

  try {
  // Emit Anthropic message_start envelope only if not stitching and the early
  // stream prelude did not already open the Anthropic message.
  if (!stitchState?.isStitching && !hasPreludeMessageStart) {
    downstream.write(`event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: adaptation.messageId,
        type: "message",
        role: "assistant",
        content: [],
        model: adaptation.modelId,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: adaptation.promptTokens,
          output_tokens: 0,
        },
      },
    })}\n\n`);
    (reply.raw as any).__promptgateAnthropicMessageStarted = true;
  } else {
    // If we are stitching, we are already inside a message.
    // We just start pushing content blocks, but we shouldn't emit a new message_start.
    // NOTE: For simplicity, the adapted format continues forwarding content_block_delta
    // directly. We must also suppress the next content_block_start if it's purely text continuation.
    // Let's set anthropicBlockIndex to a non-zero value or just assume it's text continuation.
  }

  while (true) {
    let racePromise: any = reader.read();
    const readTimeout = resolveStreamReadTimeoutMs(
      gotFirstChunk,
      streamTimeoutMs,
      firstChunkTimeoutMs,
      { firstAnswerDeadlineMs },
    );
    if (readTimeout) {
      const timeoutPromise = new Promise((_, reject) => {
        streamTimeoutId = setTimeout(() => reject(new Error(readTimeout.message)), readTimeout.timeoutMs);
      });
      racePromise = Promise.race([racePromise, timeoutPromise]);
    }
    const { done, value } = await racePromise;
    if (streamTimeoutId) { clearTimeout(streamTimeoutId); streamTimeoutId = undefined; }
    downstream.throwIfFailed();
    if (done) break;

    const chunkStr = decoder.decode(value, { stream: true });
    buffer += chunkStr;

    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const rawLine = buffer.slice(0, newlineIndex);
      const line = rawLine.trim();
      buffer = buffer.slice(newlineIndex + 1);

      const dataText = parseSseDataLine(line);
      if (dataText && dataText !== "[DONE]") {
        try {
          const data = JSON.parse(dataText);
          let isLengthCutoff = false;
          let shouldSkipWriteInside = hadLengthCutoff;
          let wroteDownstream = false;

          if (data.choices?.[0]?.finish_reason === "length") {
            isLengthCutoff = true;
            hadLengthCutoff = true;
            shouldSkipWriteInside = true;
          }

          // Run active translators
          if (adapter) {
            if (adapter.transformStreamChunk) {
              adapter.transformStreamChunk(data, adapterState || {}, adapterContext || context);
            }
          }

          // Make a deep copy for observation
          const chunkCopyForObs = JSON.parse(JSON.stringify(data));
          if (adapter && adapter.observeStreamChunk) {
            try {
              const observation = adapter.observeStreamChunk(chunkCopyForObs, adapterState || {}, adapterContext || context);

              // Feed adapter-extracted reasoning to observer (same dedup as transparent path)
              if (observation?.reasoningText && observer && !isLengthCutoff) {
                const delta = data.choices?.[0]?.delta || data.choices?.[0]?.message;
                const hasReasoningContent = delta?.reasoning_content !== undefined;
                if (hasReasoningContent) {
                  const rcText = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
                  const extra = observation.reasoningText.replace(rcText, "");
                  if (extra) {
                    observer.accumulatedReasoningText += extra;
                  }
                } else {
                  observer.accumulatedReasoningText += observation.reasoningText;
                }
              }

              if (adapterState?.terminalError) {
                if (logAction) {
                  const isTransient = !meaningfulClientOutputSent;
                  logAction({
                    ...(baseActionLog || {}),
                    level: isTransient ? "WARN" : "ERROR",
                    code: isTransient ? "request.transient_terminal_error" : "request.provider_adapter.stream_error",
                    providerName: baseActionLog?.providerName,
                    modelId: baseActionLog?.model,
                    adapterId: adapter.id,
                    statusCode: adapterState.terminalError.statusCode,
                    errorCode: adapterState.terminalError.code,
                    errorType: adapterState.terminalError.errorType,
                    retryClass: adapterState.terminalError.retryClass,
                    upstreamProvider: adapterState.terminalError.upstreamProvider,
                    upstreamCode: adapterState.terminalError.upstreamCode,
                    upstreamErrorType: adapterState.terminalError.upstreamErrorType,
                    fingerprint: adapterState.terminalError.fingerprint,
                    safeMetadata: adapterState.terminalError.safeMetadata ? JSON.stringify(adapterState.terminalError.safeMetadata) : undefined,
                    phase: "stream",
                    message: `Stream error: ${adapterState.terminalError.message}`,
                  });
                }
              }
            } catch (obsErr: any) {
              if (logAction) {
                logAction({
                  ...(baseActionLog || {}),
                  level: "WARN",
                  code: "request.provider_adapter.observer_error",
                  adapterId: adapter.id,
                  message: `Observer error: ${obsErr.message || String(obsErr)}`,
                });
              }
            }
          }

          if (adapterState?.terminalError) {
            const err = adapterState.terminalError;

            let sentEvent = false;

            if (!meaningfulClientOutputSent) {
              // skip writing terminal event, delegate to orchestrator
            } else {
              // Map canonical errorType to Anthropic error.type
              const anthropicType = mapErrorTypeToAnthropic(err.errorType);
              downstream.write(formatStreamErrorEvent(
                "anthropic",
                err.statusCode,
                err.message || "Upstream terminal error",
                { type: anthropicType, canonicalErrorType: err.errorType }
              ));
              sentEvent = true;
            }

            await reader.cancel().catch(() => {});
            observer?.onStreamEnd?.();
            return { gotFirstChunk, isLengthTruncated: false, terminalEventSent: sentEvent, terminalError: err, meaningfulClientOutputSent };
          }

          // Notify observer with a deep COPY
          if (observer) {
            observer.onParsedChunk(JSON.parse(JSON.stringify(data)));
          }

          // ─── Content text deltas & Tool call deltas → Anthropic blocks ───
          // Visible content is forwarded after protocol compatibility
          // translators have moved hidden reasoning into reasoning_content.
          let deltaText = "";
          if (data.choices?.[0]?.delta?.content) {
            deltaText = data.choices[0].delta.content;
          } else if (data.choices?.[0]?.message?.content) {
            deltaText = data.choices[0].message.content;
          }
          const toolCallsDelta = data.choices?.[0]?.delta?.tool_calls;

          const closeOpenToolCalls = () => {
            for (const tcIndexStr in activeToolCalls) {
              const tcIndex = parseInt(tcIndexStr);
              const tool = activeToolCalls[tcIndex];
              if (tool && !tool.closed && tool.emittedStart) {
                const blockIdx = tool.blockIndex ?? (anthropicBlockIndex + tcIndex);
                wroteDownstream = downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
                  type: "content_block_stop",
                  index: blockIdx,
                })}\n\n`) || wroteDownstream;
                tool.closed = true;
              }
            }
          };

          const emitDeltaText = (text: string) => {
            if (!text) return;
            if (!isInsideTextBlock) {
              closeOpenToolCalls();
              wroteDownstream = downstream.write(`event: content_block_start\ndata: ${JSON.stringify({
                type: "content_block_start",
                index: anthropicBlockIndex,
                content_block: { type: "text", text: "" },
              })}\n\n`) || wroteDownstream;
              isInsideTextBlock = true;
            }
            wroteDownstream = downstream.write(`event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: anthropicBlockIndex,
              delta: { type: "text_delta", text },
            })}\n\n`) || wroteDownstream;
            meaningfulClientOutputSent = true;
          };

          const emitToolCallsDelta = (tcs: any[]) => {
            for (const tc of tcs) {
              const tcIndex = typeof tc.index === "number" ? tc.index : 0;
              const existingTool = activeToolCalls[tcIndex];
              const isNewToolAtSameIndex = existingTool && (
                existingTool.closed ||
                (tc.id && existingTool.id && tc.id !== existingTool.id)
              );

              if (!existingTool || isNewToolAtSameIndex) {
                // Close text block if open
                if (isInsideTextBlock) {
                  wroteDownstream = downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
                    type: "content_block_stop",
                    index: anthropicBlockIndex,
                  })}\n\n`) || wroteDownstream;
                  isInsideTextBlock = false;
                  anthropicBlockIndex++;
                }

                // Close replaced tool call at same index if still open
                if (existingTool && !existingTool.closed && existingTool.emittedStart) {
                  const prevBlockIdx = existingTool.blockIndex ?? (anthropicBlockIndex + tcIndex);
                  wroteDownstream = downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
                    type: "content_block_stop",
                    index: prevBlockIdx,
                  })}\n\n`) || wroteDownstream;
                  existingTool.closed = true;
                }

                // Close previous tool calls
                for (const prevIndexStr in activeToolCalls) {
                  const prevIndex = parseInt(prevIndexStr);
                  if (prevIndex < tcIndex) {
                    const prevTool = activeToolCalls[prevIndex];
                    if (prevTool && !prevTool.closed && prevTool.emittedStart) {
                      const prevBlockIdx = prevTool.blockIndex ?? (anthropicBlockIndex + prevIndex);
                      wroteDownstream = downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
                        type: "content_block_stop",
                        index: prevBlockIdx,
                      })}\n\n`) || wroteDownstream;
                      prevTool.closed = true;
                    }
                  }
                }

                activeToolCalls[tcIndex] = {
                  id: tc.id || `call_${crypto.randomUUID()}`,
                  name: tc.function?.name || "",
                  emittedStart: false,
                  closed: false,
                };
              }

              const tool = activeToolCalls[tcIndex];
              if (tc.id && !tool.id) tool.id = tc.id;
              if (tc.function?.name && !tool.name) tool.name = tc.function.name;

              if (!tool.emittedStart && tool.name) {
                if (isInsideTextBlock) {
                  wroteDownstream = downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
                    type: "content_block_stop",
                    index: anthropicBlockIndex,
                  })}\n\n`) || wroteDownstream;
                  isInsideTextBlock = false;
                  anthropicBlockIndex++;
                }
                tool.blockIndex = anthropicBlockIndex++;
                wroteDownstream = downstream.write(`event: content_block_start\ndata: ${JSON.stringify({
                  type: "content_block_start",
                  index: tool.blockIndex,
                  content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
                })}\n\n`) || wroteDownstream;
                tool.emittedStart = true;
              }

              if (tc.function?.arguments && tool.emittedStart) {
                const blockIdx = tool.blockIndex ?? (anthropicBlockIndex + tcIndex);
                wroteDownstream = downstream.write(`event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: blockIdx,
                  delta: { type: "input_json_delta", partial_json: tc.function.arguments },
                })}\n\n`) || wroteDownstream;
                meaningfulClientOutputSent = true;
              }
            }
          };

          const hasOpenToolCall = !isInsideTextBlock && Object.values(activeToolCalls).some(
            (t: any) => t && t.emittedStart && !t.closed
          );
          if (hasOpenToolCall && toolCallsDelta && Array.isArray(toolCallsDelta)) {
            emitToolCallsDelta(toolCallsDelta);
            if (deltaText) emitDeltaText(deltaText);
          } else {
            if (deltaText) emitDeltaText(deltaText);
            if (toolCallsDelta && Array.isArray(toolCallsDelta)) {
              emitToolCallsDelta(toolCallsDelta);
            }
          }

          if (isLengthCutoff) {
            shouldSkipWrite = true;
          }

          if (!wroteDownstream) {
            downstream.pingIfIdle(HIDDEN_PROGRESS_KEEP_ALIVE_MS);
          }
        } catch (err) {
          if (!(err instanceof SyntaxError)) {
            throw err;
          }
          // Unparseable upstream data — skip in adapted mode
        }
      }
    }
  }
  } catch (err: any) {
    if (streamTimeoutId) clearTimeout(streamTimeoutId);

    const { transport, classified } = classifyStreamCatchError(err, reply, adapter, adapterContext);

    if (adapterState) {
      adapterState.terminalError = classified;
    }

    await reader.cancel().catch(() => {});

    logStreamCatchError(logAction, baseActionLog, adapter, classified, transport.kind);

    const sentEvent = emitStreamCatchErrorIfNeeded(
      downstream,
      "anthropic",
      classified,
      transport.kind,
      meaningfulClientOutputSent,
    );

    observer?.onStreamEnd?.();
    return { gotFirstChunk, isLengthTruncated: false, terminalEventSent: sentEvent, terminalError: classified, meaningfulClientOutputSent };
  } finally {
    downstream.stop();
  }

  // ─── Anthropic stream finalization ───
  const holdAdaptedEmptyClose =
    !hadLengthCutoff
    && Object.keys(activeToolCalls).length === 0
    && shouldWithholdEmptyTerminal({
      visibleClientOutputSent,
      anthropicEventType: "message_stop",
    });

  if (holdAdaptedEmptyClose) {
    withheldEmptyTerminal = true;
  } else if (!hadLengthCutoff && (!stitchState?.isStitching || stitchState?.isLastCycle || visibleClientOutputSent)) {
    if (isInsideTextBlock) {
      downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: anthropicBlockIndex,
      })}\n\n`);
    }
    for (const tcIndexStr in activeToolCalls) {
      const tcIndex = parseInt(tcIndexStr);
      const tool = activeToolCalls[tcIndex];
      if (!tool.closed && tool.emittedStart) {
        downstream.write(`event: content_block_stop\ndata: ${JSON.stringify({
          type: "content_block_stop",
          index: tool.blockIndex ?? (anthropicBlockIndex + tcIndex),
        })}\n\n`);
        tool.closed = true;
      }
    }

    let stopReason = "end_turn";
    if (hadLengthCutoff) {
      stopReason = "max_tokens";
    } else if (Object.keys(activeToolCalls).length > 0) {
      stopReason = "tool_use";
    }

    const totalOutputTokens = (context as any)?.continuity?.completionTokens || observer?.getCompletionTokens?.() || 0;

    downstream.write(`event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: {
        stop_reason: stopReason,
        stop_sequence: null,
      },
      usage: {
        output_tokens: totalOutputTokens,
      },
    })}\n\n`);

    downstream.write(`event: message_stop\ndata: ${JSON.stringify({
      type: "message_stop",
    })}\n\n`);
  }

  let finalClosingSentinel: string | undefined;
  if (hadLengthCutoff) {
    let sentinel = "";
    if (isInsideTextBlock) {
      sentinel += `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicBlockIndex })}\n\n`;
    }
    for (const tcIndexStr in activeToolCalls) {
      const tcIndex = parseInt(tcIndexStr);
      const tool = activeToolCalls[tcIndex];
      if (!tool.closed && tool.emittedStart) {
        sentinel += `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: tool.blockIndex ?? (anthropicBlockIndex + tcIndex) })}\n\n`;
      }
    }
    finalClosingSentinel = sentinel;
  }

  observer?.onStreamEnd?.();

  const newAnthropicState = {
    activeBlockIndex: anthropicBlockIndex,
    isInsideTextBlock: isInsideTextBlock,
    activeToolCalls: activeToolCalls,
  };

  return {
    gotFirstChunk,
    isLengthTruncated: hadLengthCutoff,
    closingSentinel: finalClosingSentinel,
    anthropicState: newAnthropicState,
    meaningfulClientOutputSent,
    visibleClientOutputSent,
    withheldEmptyTerminal,
  };
}
