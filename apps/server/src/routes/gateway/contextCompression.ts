/**
 * Automatic in-place context compression.
 *
 * Whenever a target model has a configured context window and the estimated
 * input reaches the system-configured fill ratio (default 80%), older turns
 * (or earlier atomic tool-call exchanges in long single-turn agent loops) are
 * summarized and the request stays on the same model — for both strategy and
 * classic routes, and for multimodal requests containing images.
 *
 * The system prompt stays, the last two turns stay word for word (images
 * included), and a tool call and its result are never split. Older images are
 * not sent to the text compressor: the newest of them that fit are described by
 * the layer's vision model (or the current model on classic routes) and folded
 * into the summary.
 */
import { db } from "../../db";
import { providerApiKeys, providerModels, providers } from "../../db/schema";
import { and, eq } from "drizzle-orm";
import { decryptText } from "../../utils/crypto";
import { cloneJsonSharingStrings } from "../../utils/shareClone";
import { isImageNode } from "../../utils/multimodal";
import { getStrategyRuleForLayer } from "../../services/strategyRouting";
import { isClassicRoutingMode } from "../../services/opcAgentRouting";
import { DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT } from "../../services/contextCompressionConfig";
import { findLongContextTarget } from "./longContextChain";
import { estimateInputTokensRough, estimateMultimodalInputUsage, ROUTING_IMAGE_TOKEN_BUDGET } from "./inputTokenLimit";
import { fitsContextBudget, resolveModelContextWindow } from "./gatewayExecutorUtils";
import { fetchContextStorage } from "./upstream";

export const COMPRESS_FILL_RATIO = DEFAULT_CONTEXT_COMPRESS_FILL_PERCENT / 100;
export const KEPT_TAIL_TURNS = 2;
const KEPT_TAIL_EXCHANGES = 2;
const MIN_EXCHANGES_FOR_SPLIT = 4;
export const SUMMARY_MARKER = "[yutrix-context-summary]";
/** Most recent older images sent to the vision model. The rest are noted as omitted. */
export const MAX_OLDER_IMAGE_CAPTIONS = 4;
const SUMMARY_MAX_TOKENS = 1500;
const CAPTION_MAX_TOKENS = 800;
const CAPTION_PROMPT_TOKENS = 400;
const COMPRESSOR_TIMEOUT_MS = 45_000;
const TRANSCRIPT_TRUNCATION_MARKER = "\n\n[... earlier transcript truncated to fit compressor window ...]\n\n";

export type OverflowAction = "long_context" | "compress";

/**
 * Route-level overflow choice has been retired in favor of global automatic
 * compression at the system-configured ratio. Legacy stored fields are ignored.
 */
export function readLayerOverflowAction(_route: any, _layerIndex: number): OverflowAction {
  return "compress";
}

export function reachesCompressFill(
  estimatedTokens: number,
  contextLimit: number,
  fillRatio: number = COMPRESS_FILL_RATIO,
): boolean {
  return contextLimit > 0 && estimatedTokens >= Math.floor(contextLimit * fillRatio);
}

type ChatMessage = { role?: string; content?: any; tool_calls?: any[] };

function isSystemLike(message: ChatMessage): boolean {
  return message?.role === "system" || message?.role === "developer";
}

function hasToolResult(value: any): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(hasToolResult);
  if (typeof value !== "object") return false;
  if (value.type === "tool_result") return true;
  return hasToolResult(value.content);
}

function isNaturalUserMessage(message: ChatMessage): boolean {
  return message?.role === "user" && !hasToolResult(message.content);
}

function splitTurns(messages: ChatMessage[]): ChatMessage[][] {
  const turns: ChatMessage[][] = [];
  let current: ChatMessage[] = [];
  for (const message of messages) {
    if (isNaturalUserMessage(message) && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) turns.push(current);
  return turns;
}

export type CompressionPlan = {
  systemMessages: ChatMessage[];
  older: ChatMessage[];
  kept: ChatMessage[];
  olderTurns: number;
};

/** null when there is no older turn to summarize (the tail is the whole conversation). */
export function planContextCompression(body: any): CompressionPlan | null {
  const messages: ChatMessage[] = Array.isArray(body?.messages) ? body.messages : [];
  if (messages.length === 0) return null;
  const systemMessages = messages.filter(isSystemLike);
  const conversation = messages.filter((message) => !isSystemLike(message));
  const turns = splitTurns(conversation);
  if (turns.length <= KEPT_TAIL_TURNS) return null;
  const olderTurns = turns.slice(0, turns.length - KEPT_TAIL_TURNS);
  const keptTurns = turns.slice(turns.length - KEPT_TAIL_TURNS);
  return {
    systemMessages,
    older: olderTurns.flat(),
    kept: keptTurns.flat(),
    olderTurns: olderTurns.length,
  };
}

function isToolResponseMessage(message: ChatMessage): boolean {
  return message?.role === "tool" || (message?.role === "user" && hasToolResult(message.content));
}

/**
 * Group messages into atomic exchanges where each assistant message stays
 * attached to its immediately following tool/tool_result responses.
 */
function splitAtomicExchanges(messages: ChatMessage[]): ChatMessage[][] {
  const exchanges: ChatMessage[][] = [];
  let current: ChatMessage[] = [];
  for (const message of messages) {
    if (!isToolResponseMessage(message) && current.length > 0) {
      exchanges.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) exchanges.push(current);
  return exchanges;
}

/**
 * Fallback split for long agent tool loops where the whole conversation has at
 * most two natural user turns but many assistant+tool exchanges.
 */
export function planToolExchangeCompression(body: any): CompressionPlan | null {
  const messages: ChatMessage[] = Array.isArray(body?.messages) ? body.messages : [];
  if (messages.length === 0) return null;
  const systemMessages = messages.filter(isSystemLike);
  const conversation = messages.filter((message) => !isSystemLike(message));
  const exchanges = splitAtomicExchanges(conversation);
  if (exchanges.length < MIN_EXCHANGES_FOR_SPLIT) return null;
  const olderExchanges = exchanges.slice(0, exchanges.length - KEPT_TAIL_EXCHANGES);
  const keptExchanges = exchanges.slice(exchanges.length - KEPT_TAIL_EXCHANGES);
  const kept = keptExchanges.flat();
  if (kept.length === 0 || isToolResponseMessage(kept[0])) return null;
  return {
    systemMessages,
    older: olderExchanges.flat(),
    kept,
    olderTurns: olderExchanges.length,
  };
}

function isImagePart(value: any): boolean {
  if (!value || typeof value !== "object") return false;
  return isImageNode(value) || value.source?.type === "base64";
}

export type OlderImage = { index: number; part: any };

/** Images in walk order. Index 1 is the oldest image in the summarized turns. */
export function listImageParts(messages: ChatMessage[]): OlderImage[] {
  const found: OlderImage[] = [];
  const walk = (value: any) => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value !== "object") return;
    if (isImagePart(value)) {
      found.push({ index: found.length + 1, part: value });
      return;
    }
    if (value.content) walk(value.content);
  };
  for (const message of messages) walk(message.content);
  return found;
}

/**
 * Caption the newest older images that fit the vision model's window.
 * Recent screenshots matter more than ones from the start of the session.
 */
export function selectImagesForCaption(images: OlderImage[], maxCount: number): OlderImage[] {
  if (maxCount <= 0) return [];
  return images.slice(Math.max(0, images.length - maxCount));
}

function collectNestedImageMarkers(value: any, images: { next: number; captioned: Set<number> }): string[] {
  const markers: string[] = [];
  const walk = (node: any) => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== "object") return;
    if (isImagePart(node)) {
      const index = images.next++;
      markers.push(images.captioned.has(index) ? `[image ${index} described below]` : "[image omitted]");
      return;
    }
    if (node.content) walk(node.content);
  };
  walk(value);
  return markers;
}

function textOf(content: any, images: { next: number; captioned: Set<number> }): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (isImagePart(part)) {
        const index = images.next++;
        return images.captioned.has(index) ? `[image ${index} described below]` : "[image omitted]";
      }
      if (typeof part?.text === "string") return part.text;
      if (part?.type === "tool_use" || part?.type === "tool_result") {
        const name = part.name || part.tool_use_id || "tool";
        const nestedImages = part?.content ? collectNestedImageMarkers(part.content, images) : [];
        return nestedImages.length > 0
          ? `[${part.type} ${name}] ${nestedImages.join(" ")}`
          : `[${part.type} ${name}]`;
      }
      return "";
    }).filter(Boolean).join("\n");
  }
  if (content && typeof content === "object") {
    if (isImagePart(content)) {
      const index = images.next++;
      return images.captioned.has(index) ? `[image ${index} described below]` : "[image omitted]";
    }
    if (typeof content.text === "string") return content.text;
  }
  return "";
}

const SUMMARY_INSTRUCTIONS = [
  "You are compacting the earlier part of a conversation so the same task can continue without those messages.",
  "Summarize only what is in the transcript. Do not invent details.",
  "Write in the same language as the conversation.",
  "Use these sections, and omit a section when it has nothing to say:",
  "## Goal",
  "The user's original request, close to their wording.",
  "## Constraints and corrections",
  "Requirements and any correction the user made. Quote corrections verbatim.",
  "## Decisions",
  "Technical choices already made.",
  "## Identifiers",
  "File paths, symbols, APIs, commands, IDs, and config values, copied exactly.",
  "## Errors",
  "Failures and how they were resolved. Quote error text.",
  "## Done",
  "Work already finished.",
  "## Active",
  "What was in progress at the end of this transcript, and the immediate next step.",
  "## Pending",
  "Tasks not finished.",
  "Drop greetings and filler. Prefer exact names over paraphrase. Keep it under 800 words.",
].join("\n");

export function buildCompressorTranscript(
  older: ChatMessage[],
  imageNote?: { captioned: Set<number>; text: string },
): string {
  const images = { next: 1, captioned: imageNote?.captioned ?? new Set<number>() };
  const lines = older.map((message) => {
    const tools = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      ? ` tool_calls=${message.tool_calls.map((call) => call?.function?.name || call?.name || "tool").join(",")}`
      : "";
    return `${message.role || "unknown"}${tools}: ${textOf(message.content, images)}`;
  });
  const note = imageNote?.text?.trim()
    ? `\n\n## Earlier images\nA vision model described the most recent images from the turns above. Quote any errors and paths it reported.\n${imageNote.text.trim()}`
    : "";
  return `${SUMMARY_INSTRUCTIONS}\n\nTranscript:\n${lines.join("\n\n")}${note}`;
}

const CAPTION_INSTRUCTIONS = [
  "Describe each attached image so a later text-only turn can continue the task.",
  "The images are in order, starting at the number you are given.",
  "For each image write:",
  "[image N]",
  "What is visible (editor, terminal, browser, diagram, or UI).",
  "Quote visible errors, file paths, and labels exactly. Do not invent.",
].join("\n");

function imageUrlFromPart(part: any): string | null {
  const imageUrl = typeof part?.image_url === "string" ? part.image_url : part?.image_url?.url;
  const url = imageUrl || part?.url || (part?.source?.type === "url" ? part.source.url : undefined);
  if (typeof url === "string" && url) return url;
  if (part?.source?.type === "base64" && typeof part.source.data === "string" && part.source.data) {
    const media = part.source.media_type || "image/png";
    return `data:${media};base64,${part.source.data}`;
  }
  if (
    part?.type === "file"
    && typeof part.data === "string"
    && part.data
    && typeof part.mimeType === "string"
    && part.mimeType.startsWith("image/")
  ) {
    return part.data.startsWith("data:") ? part.data : `data:${part.mimeType};base64,${part.data}`;
  }
  return null;
}

/** Normalize one stored image part into the vision provider's content format. */
export function toCaptionPart(part: any, anthropic: boolean): any | null {
  const url = imageUrlFromPart(part);
  if (!url) return null;
  if (!anthropic) return { type: "image_url", image_url: { url } };
  const dataUrl = /^data:([^;]+);base64,([\s\S]+)$/.exec(url);
  if (dataUrl) {
    return { type: "image", source: { type: "base64", media_type: dataUrl[1], data: dataUrl[2] } };
  }
  if (url.startsWith("http://") || url.startsWith("https://")) {
    return { type: "image", source: { type: "url", url } };
  }
  return null;
}

export function applyContextSummary(body: any, summary: string, plan: CompressionPlan): any {
  const next = cloneJsonSharingStrings(body);
  const summaryMessage = { role: "user", content: `${SUMMARY_MARKER}\n${summary.trim()}` };
  const ack = { role: "assistant", content: "Understood. Continuing from the summary and the recent turns that follow." };
  const bridge = plan.kept[0]?.role === "assistant" ? [summaryMessage] : [summaryMessage, ack];
  next.messages = [...plan.systemMessages, ...bridge, ...plan.kept];
  return next;
}

function stripThink(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function readSummaryText(data: any): string {
  const openai = data?.choices?.[0]?.message?.content;
  if (typeof openai === "string" && openai.trim()) return stripThink(openai);
  if (Array.isArray(openai)) {
    const joined = openai.map((part) => (typeof part?.text === "string" ? part.text : "")).join("").trim();
    if (joined) return stripThink(joined);
  }
  if (Array.isArray(data?.content)) {
    const joined = data.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("").trim();
    if (joined) return stripThink(joined);
  }
  return "";
}

function isOpenRouterBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "openrouter.ai";
  } catch {
    return false;
  }
}

async function callModel(options: {
  baseUrl: string;
  anthropic: boolean;
  apiKey: string;
  modelId: string;
  content: string | any[];
  maxTokens: number;
  upstreamProxyUrl?: string;
}): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMPRESSOR_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let url: string;
    let payload: any;
    const content = options.anthropic && typeof options.content === "string"
      ? [{ type: "text", text: options.content }]
      : options.content;
    if (options.anthropic) {
      if (isOpenRouterBaseUrl(options.baseUrl)) {
        headers.Authorization = `Bearer ${options.apiKey}`;
      } else {
        headers["x-api-key"] = options.apiKey;
      }
      headers["anthropic-version"] = "2023-06-01";
      url = /\/v1\/messages$/i.test(options.baseUrl)
        ? options.baseUrl
        : /\/v1$/i.test(options.baseUrl)
          ? `${options.baseUrl}/messages`
          : `${options.baseUrl}/v1/messages`;
      payload = {
        model: options.modelId,
        max_tokens: options.maxTokens,
        messages: [{ role: "user", content }],
      };
    } else {
      headers.Authorization = `Bearer ${options.apiKey}`;
      url = /\/chat\/completions$/i.test(options.baseUrl)
        ? options.baseUrl
        : `${options.baseUrl}/chat/completions`;
      payload = {
        model: options.modelId,
        max_tokens: options.maxTokens,
        temperature: 0,
        stream: false,
        messages: [{ role: "user", content }],
      };
    }
    const runFetch = () =>
      fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    const response = options.upstreamProxyUrl
      ? await fetchContextStorage.run({ upstreamProxyUrl: options.upstreamProxyUrl }, runFetch)
      : await runFetch();
    if (!response.ok) return "";
    const data = await response.json();
    return readSummaryText(data);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

type UpstreamCall = {
  baseUrl: string;
  anthropic: boolean;
  apiKey: string;
  modelId: string;
  upstreamProxyUrl?: string;
};

async function loadUpstream(providerId: string, modelId: string, protocol: string): Promise<UpstreamCall | null> {
  const providerRows = await db.select().from(providers).where(eq(providers.id, providerId)).limit(1);
  const provider = providerRows[0];
  if (!provider) return null;
  const anthropic = protocol === "anthropic";
  const rawBase = anthropic ? provider.anthropicBaseUrl : (provider.openaiBaseUrl || provider.anthropicBaseUrl);
  const baseUrl = (rawBase || "").replace(/\/+$/, "");
  if (!baseUrl) return null;
  const keys = await db
    .select()
    .from(providerApiKeys)
    .where(and(eq(providerApiKeys.providerId, providerId), eq(providerApiKeys.status, "active")))
    .limit(1);
  if (keys.length === 0) return null;
  const apiKey = decryptText(keys[0].keyEncrypted);
  if (!apiKey) return null;
  return {
    baseUrl,
    anthropic,
    apiKey,
    modelId,
    ...(provider.upstreamProxyUrl ? { upstreamProxyUrl: provider.upstreamProxyUrl } : {}),
  };
}

function findLayerVisionTarget(
  route: any,
  layerIndex: number,
  fallbackCurrent?: { providerId: string; modelId: string; protocol: string },
): { providerId: string; modelId: string; protocol: string } | null {
  if (isClassicRoutingMode(route)) {
    return fallbackCurrent?.providerId && fallbackCurrent?.modelId ? fallbackCurrent : null;
  }
  let targets: any[] = [];
  try {
    const parsed = typeof route?.targets === "string" ? JSON.parse(route.targets) : route?.targets;
    targets = Array.isArray(parsed) ? parsed : [];
  } catch {
    targets = [];
  }
  const layerCount = Math.max(targets.length, 1);
  for (let i = Math.max(0, layerIndex); i < layerCount; i++) {
    const rule = getStrategyRuleForLayer(route, i, "vision");
    if (!rule?.providerId || !rule?.modelId) continue;
    return {
      providerId: rule.providerId,
      modelId: rule.modelId,
      protocol: rule.providerProtocol || "openai",
    };
  }
  return fallbackCurrent?.providerId && fallbackCurrent?.modelId ? fallbackCurrent : null;
}

async function captionSlotCount(providerId: string, modelId: string): Promise<number> {
  const rows = await db
    .select()
    .from(providerModels)
    .where(and(eq(providerModels.providerId, providerId), eq(providerModels.modelId, modelId)))
    .limit(1);
  const budget = resolveModelContextWindow(rows[0] ?? null);
  if (budget.limit <= 0) return MAX_OLDER_IMAGE_CAPTIONS;
  const room = budget.limit - CAPTION_PROMPT_TOKENS - CAPTION_MAX_TOKENS - 50;
  return Math.max(0, Math.min(MAX_OLDER_IMAGE_CAPTIONS, Math.floor(room / ROUTING_IMAGE_TOKEN_BUDGET)));
}

async function describeOlderImages(options: {
  route: any;
  layerIndex: number;
  older: ChatMessage[];
  fallbackCurrent?: { providerId: string; modelId: string; protocol: string };
}): Promise<{ captioned: Set<number>; text: string } | undefined> {
  const images = listImageParts(options.older);
  if (images.length === 0) return undefined;
  const vision = findLayerVisionTarget(options.route, options.layerIndex, options.fallbackCurrent);
  if (!vision) return undefined;
  const slots = await captionSlotCount(vision.providerId, vision.modelId);
  const chosen = selectImagesForCaption(images, Math.min(slots, MAX_OLDER_IMAGE_CAPTIONS));
  if (chosen.length === 0) return undefined;
  const upstream = await loadUpstream(vision.providerId, vision.modelId, vision.protocol);
  if (!upstream) return undefined;
  const parts = chosen
    .map((image) => toCaptionPart(image.part, upstream.anthropic))
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const first = chosen[0].index;
  const prompt = `${CAPTION_INSTRUCTIONS}\nThe first attached image is image ${first}.`;
  const content = [{ type: "text", text: prompt }, ...parts];
  const text = await callModel({ ...upstream, content, maxTokens: CAPTION_MAX_TOKENS });
  if (!text) return undefined;
  return { captioned: new Set(chosen.map((image) => image.index)), text };
}

function shrinkTranscriptToTokenBudget(transcript: string, maxInputTokens: number): string | null {
  if (maxInputTokens < 500) return null;
  const currentTokens = estimateInputTokensRough({ messages: [{ role: "user", content: transcript }] });
  if (currentTokens <= maxInputTokens) return transcript;

  const prefix = `${SUMMARY_INSTRUCTIONS}\n\nTranscript:\n`;
  const hasPrefix = transcript.startsWith(prefix);
  const header = hasPrefix ? prefix : "";
  const body = hasPrefix ? transcript.slice(prefix.length) : transcript;
  const charsPerToken = Math.max(0.5, body.length / Math.max(1, currentTokens));
  const headerTokens = header ? estimateInputTokensRough(header) : 0;
  const markerTokens = estimateInputTokensRough(TRANSCRIPT_TRUNCATION_MARKER);
  const bodyTokenBudget = maxInputTokens - headerTokens - markerTokens - 64;
  if (bodyTokenBudget < 200) return null;

  let keepChars = Math.min(body.length, Math.max(200, Math.floor(bodyTokenBudget * charsPerToken * 0.92)));
  for (let i = 0; i < 8; i++) {
    const headLen = Math.floor(keepChars * 0.25);
    const tailLen = Math.max(1, keepChars - headLen);
    const candidate = `${header}${body.slice(0, headLen)}${TRANSCRIPT_TRUNCATION_MARKER}${body.slice(body.length - tailLen)}`;
    const tokens = estimateInputTokensRough({ messages: [{ role: "user", content: candidate }] });
    if (tokens <= maxInputTokens) return candidate;
    keepChars = Math.max(200, Math.floor(keepChars * (maxInputTokens / Math.max(1, tokens)) * 0.9));
  }
  const headLen = Math.floor(keepChars * 0.25);
  const tailLen = Math.max(1, keepChars - headLen);
  return `${header}${body.slice(0, headLen)}${TRANSCRIPT_TRUNCATION_MARKER}${body.slice(body.length - tailLen)}`;
}

export type CompressResult =
  | { ok: true; body: any; olderTurns: number; compressorModelId: string }
  | { ok: false; reason: "nothing_to_summarize" | "no_compressor" | "empty_summary" | "compressor_failed" };

export async function compressGatewayContext(options: {
  route: any;
  body: any;
  incomingProtocol: string;
  layerIndex: number;
  currentProviderId: string;
  currentModelId: string;
  currentProtocol: string;
  currentContextLimit: number;
  fillRatio?: number;
}): Promise<CompressResult> {
  const fillRatio = options.fillRatio ?? COMPRESS_FILL_RATIO;
  let plan = planContextCompression(options.body);
  if (!plan) {
    plan = planToolExchangeCompression(options.body);
  } else if (options.currentContextLimit > 0) {
    const keptUsage = await estimateMultimodalInputUsage({ body: { messages: plan.kept } });
    if (reachesCompressFill(keptUsage.totalTokens, options.currentContextLimit, fillRatio)) {
      const finer = planToolExchangeCompression(options.body);
      if (finer && finer.older.length > plan.older.length) {
        plan = finer;
      }
    }
  }
  if (!plan) return { ok: false, reason: "nothing_to_summarize" };

  const fallbackCurrentVision =
    options.currentProviderId && options.currentModelId
      ? {
          providerId: options.currentProviderId,
          modelId: options.currentModelId,
          protocol: options.currentProtocol || "openai",
        }
      : undefined;

  const imageNote = await describeOlderImages({
    route: options.route,
    layerIndex: options.layerIndex,
    older: plan.older,
    fallbackCurrent: fallbackCurrentVision,
  });
  const transcript = buildCompressorTranscript(plan.older, imageNote);
  const usage = await estimateMultimodalInputUsage({
    body: { messages: [{ role: "user", content: transcript }] },
  });

  type CompressorCandidate = {
    providerId: string;
    modelId: string;
    protocol: string;
    contextLimit: number;
  };
  const candidates: CompressorCandidate[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: CompressorCandidate) => {
    if (!candidate.providerId || !candidate.modelId) return;
    const key = `${candidate.providerId}::${candidate.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  if (!isClassicRoutingMode(options.route)) {
    const longTarget = await findLongContextTarget({
      route: options.route,
      startIndex: options.layerIndex,
      incomingProtocol: options.incomingProtocol,
      estimatedTokens: usage.totalTokens,
      exclude: new Set(),
    });
    if (longTarget) {
      pushCandidate({
        providerId: longTarget.providerId,
        modelId: longTarget.modelId,
        protocol: longTarget.providerProtocol || "openai",
        contextLimit: longTarget.contextLimit,
      });
    }
  }

  pushCandidate({
    providerId: options.currentProviderId,
    modelId: options.currentModelId,
    protocol: options.currentProtocol || "openai",
    contextLimit: options.currentContextLimit,
  });

  if (candidates.length === 0) {
    return { ok: false, reason: "no_compressor" };
  }

  let attempted = false;
  for (const candidate of candidates) {
    let promptText = transcript;
    if (
      candidate.contextLimit > 0
      && !fitsContextBudget({
        inputTokens: usage.totalTokens,
        requestedOutputTokens: SUMMARY_MAX_TOKENS,
        safetyMargin: 50,
        budget: { limit: candidate.contextLimit, kind: "total_context", source: "contextWindowTokens" },
      })
    ) {
      const shrunk = shrinkTranscriptToTokenBudget(transcript, candidate.contextLimit - SUMMARY_MAX_TOKENS - 50);
      if (!shrunk) continue;
      promptText = shrunk;
    }

    const upstream = await loadUpstream(candidate.providerId, candidate.modelId, candidate.protocol);
    if (!upstream) continue;
    attempted = true;

    const summary = await callModel({ ...upstream, content: promptText, maxTokens: SUMMARY_MAX_TOKENS });
    if (summary) {
      return {
        ok: true,
        body: applyContextSummary(options.body, summary, plan),
        olderTurns: plan.olderTurns,
        compressorModelId: candidate.modelId,
      };
    }
  }

  return { ok: false, reason: attempted ? "empty_summary" : "no_compressor" };
}
