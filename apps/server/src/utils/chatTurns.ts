import { tryParseJson, computeContentHash, serializeContentForLog, simplifyMessageForStorage, normalizeValueForFingerprint, normalizeLargeString } from "./chatTurnsUtils";
import {
  getMessagesFromParsedRequest,
  selectCurrentInputMessages,
  extractPreviousAssistantText,
  normalizeAssistantResponseToComparableText,
  extractConversationRoot
} from "./chatTurnsFormatter";
import { NormalizedTurnPayload } from "./chatTurnsTypes";

export * from "./chatTurnsTypes";
export * from "./chatTurnsUtils";
export * from "./chatTurnsFormatter";
export * from "./chatTurnsPrompts";
export * from "./chatTurnsDetector";

function fingerprintParsedValue(parsed: any): string | null {
  const comparable = normalizeValueForFingerprint(parsed);
  const fingerprintSource = typeof comparable === "string" ? comparable : JSON.stringify(comparable);
  if (!fingerprintSource.trim()) return null;
  return computeContentHash(fingerprintSource);
}

export function fingerprintLogInput(inputText: string | null | undefined): string | null {
  if (!inputText) return null;
  const parsed = tryParseJson(inputText);
  if (parsed === null) {
    const comparable = normalizeLargeString(inputText);
    if (!comparable.trim()) return null;
    return computeContentHash(comparable);
  }
  return fingerprintParsedValue(parsed);
}

/**
 * Normalize an already-parsed request object without round-tripping the entire
 * multi-turn payload (including historical base64 images) through JSON.stringify
 * and JSON.parse.
 */
export function normalizeChatLogTurnFromParsed(
  parsedInput: any,
  outputText: string | null | undefined,
  rawInputText?: string | null,
): NormalizedTurnPayload {
  const messages = getMessagesFromParsedRequest(parsedInput);
  const currentInput = selectCurrentInputMessages(messages);

  let finalInputText: string | null = null;
  let fingerprintParsed: { value: any } | null = null;

  if (currentInput.messages.length > 0) {
    const only = currentInput.messages.length === 1 ? currentInput.messages[0] : null;
    if (
      only &&
      (only.role === "user" || only.role === "system") &&
      only.content !== null &&
      only.content !== undefined
    ) {
      if (typeof only.content === "string") {
        finalInputText = only.content;
      } else {
        finalInputText = JSON.stringify(only.content);
        if (typeof only.content === "object") {
          fingerprintParsed = { value: only.content };
        }
      }
    } else {
      const simplified = currentInput.messages.map(simplifyMessageForStorage);
      finalInputText = JSON.stringify(simplified);
      fingerprintParsed = { value: simplified };
    }
  } else if (parsedInput?.prompt !== undefined) {
    finalInputText = serializeContentForLog(parsedInput.prompt);
    if (parsedInput.prompt !== null && typeof parsedInput.prompt === "object") {
      fingerprintParsed = { value: parsedInput.prompt };
    }
  } else if (parsedInput?.input !== undefined) {
    finalInputText = serializeContentForLog(parsedInput.input);
    if (parsedInput.input !== null && typeof parsedInput.input === "object") {
      fingerprintParsed = { value: parsedInput.input };
    }
  } else if (parsedInput !== null && parsedInput !== undefined) {
    finalInputText = JSON.stringify(parsedInput);
    if (typeof parsedInput === "object") {
      fingerprintParsed = { value: parsedInput };
    }
  } else {
    finalInputText = rawInputText || null;
  }

  const previousAssistantText = messages.length > 0
    ? extractPreviousAssistantText(messages, currentInput.startIndex)
    : null;

  const responseComparableText = normalizeAssistantResponseToComparableText(outputText);

  const conversationRootHash = extractConversationRoot(messages);

  return {
    inputText: finalInputText,
    inputFingerprint: fingerprintParsed
      ? fingerprintParsedValue(fingerprintParsed.value)
      : fingerprintLogInput(finalInputText),
    previousAssistantText,
    previousAssistantHash: previousAssistantText ? computeContentHash(previousAssistantText) : null,
    responseComparableText,
    responseHash: responseComparableText ? computeContentHash(responseComparableText) : null,
    conversationRootHash,
    hasConversationContext: messages.length > currentInput.messages.length,
    messageCount: messages.length,
  };
}

export function normalizeChatLogTurn(inputText: string | null | undefined, outputText: string | null | undefined): NormalizedTurnPayload {
  return normalizeChatLogTurnFromParsed(tryParseJson(inputText), outputText, inputText);
}
