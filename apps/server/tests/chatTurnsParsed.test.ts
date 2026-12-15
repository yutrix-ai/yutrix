import { describe, expect, it } from "vitest";
import { normalizeChatLogTurn, normalizeChatLogTurnFromParsed } from "../src/utils/chatTurns";

describe("normalizeChatLogTurnFromParsed parity", () => {
  const cases: Array<{ name: string; input: any; output: string | null }> = [
    {
      name: "multi-turn conversation with historical image and current text",
      input: {
        model: "gpt-4o",
        messages: [
          { role: "system", content: "You are helpful." },
          {
            role: "user",
            content: [
              { type: "text", text: "old screenshot" },
              { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(2000) } },
            ],
          },
          { role: "assistant", content: "I see the error." },
          { role: "user", content: "how do I fix it?" },
        ],
      },
      output: "Check the path.",
    },
    {
      name: "single-turn user string",
      input: { messages: [{ role: "user", content: "hello world" }] },
      output: "hi",
    },
    {
      name: "single-turn system string",
      input: { messages: [{ role: "system", content: "ping" }] },
      output: null,
    },
    {
      name: "single-turn multimodal array",
      input: {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe" },
              { type: "image_url", image_url: { url: "https://example.com/a.png" } },
            ],
          },
        ],
      },
      output: "A chart.",
    },
    {
      name: "single-turn primitive numeric and boolean content",
      input: { messages: [{ role: "user", content: 42 }] },
      output: "answer",
    },
    {
      name: "single-turn boolean content",
      input: { messages: [{ role: "user", content: true }] },
      output: "yes",
    },
    {
      name: "tool_calls continuation",
      input: {
        messages: [
          { role: "user", content: "read foo.ts" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"foo.ts\"}" } }],
          },
          { role: "tool", tool_call_id: "c1", content: "export const x = 1;" },
        ],
      },
      output: "Done.",
    },
    {
      name: "prompt string",
      input: { prompt: "complete this" },
      output: "sentence",
    },
    {
      name: "prompt object",
      input: { prompt: { parts: ["a", "b"] } },
      output: "c",
    },
    {
      name: "prompt null",
      input: { prompt: null },
      output: null,
    },
    {
      name: "responses input string",
      input: { input: "hello responses api" },
      output: "world",
    },
    {
      name: "responses input array",
      input: { input: [{ role: "user", content: [{ type: "input_text", text: "check" }] }] },
      output: "ok",
    },
    {
      name: "arbitrary object fallback",
      input: { foo: "bar", count: 3 },
      output: null,
    },
    {
      name: "empty object",
      input: {},
      output: null,
    },
    {
      name: "null parsed input",
      input: null,
      output: null,
    },
  ];

  for (const tc of cases) {
    it(`matches normalizeChatLogTurn for ${tc.name}`, () => {
      const serialized = tc.input === null ? null : JSON.stringify(tc.input);
      expect(normalizeChatLogTurnFromParsed(tc.input, tc.output)).toEqual(
        normalizeChatLogTurn(serialized, tc.output),
      );
    });
  }

  it("preserves rawInputText fallback when parsedInput is null", () => {
    const raw = "plain non-json text";
    expect(normalizeChatLogTurnFromParsed(null, "ok", raw)).toEqual(
      normalizeChatLogTurn(raw, "ok"),
    );
  });
});
