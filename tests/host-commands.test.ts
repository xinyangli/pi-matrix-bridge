import { describe, expect, it } from "vitest";

import {
  SUPPORTED_COMMANDS,
  handleHostCommand,
  isHostCommand,
  parseHostCommand,
  runHostCommand,
} from "../src/host-commands";

function fakeHost(overrides: Partial<Parameters<typeof runHostCommand>[1]> = {}) {
  const calls: unknown[][] = [];
  const host = {
    compact: async (instructions?: string) => {
      calls.push(["compact", instructions]);
    },
    resolveModel: (spec: string) => {
      calls.push(["resolveModel", spec]);
      return { provider: "anthropic", id: "claude-test" };
    },
    getModel: () => ({ provider: "anthropic", id: "claude-test" }),
    setModel: async (model: { provider: string; id: string }) => {
      calls.push(["setModel", model]);
      return true;
    },
    getThinkingLevel: () => "high",
    setThinkingLevel: (level: string) => {
      calls.push(["setThinkingLevel", level]);
    },
    ...overrides,
  };
  return { host, calls };
}

async function dispatch(text: string, host = fakeHost().host) {
  const replies: string[] = [];
  const handled = await handleHostCommand(text, host, (message) => {
    replies.push(message);
  });
  return { handled, replies };
}

describe("parseHostCommand", () => {
  it("parses a bare command, arguments, and the colon form", () => {
    expect(parseHostCommand("!clear")).toEqual({ name: "clear", args: "" });
    expect(parseHostCommand("  !compact tighten the API notes  ")).toEqual({
      name: "compact",
      args: "tighten the API notes",
    });
    expect(parseHostCommand("!model:opus")).toEqual({ name: "model", args: "opus" });
    expect(parseHostCommand("!compact a  b")).toEqual({ name: "compact", args: "a  b" });
  });

  it("slash text and other non-commands are not host commands", () => {
    for (const text of [
      "hello",
      "/clear",
      "/compact tighten the API notes",
      "please !clear it",
      "!",
      "/",
      "   ",
      "",
      "stop",
    ]) {
      expect(parseHostCommand(text), `expected null for ${JSON.stringify(text)}`).toBeNull();
      expect(isHostCommand(text)).toBe(false);
    }
  });

  it("only known names count as host commands", () => {
    expect(isHostCommand("!compact")).toBe(true);
    expect(isHostCommand("!compact tighten notes")).toBe(true);
    expect(isHostCommand("!model:opus")).toBe(true);
    // Names without a host action are ordinary text.
    expect(isHostCommand("!clear")).toBe(false);
    expect(isHostCommand("!new")).toBe(false);
    expect(isHostCommand("!stop")).toBe(false);
  });
});

describe("handleHostCommand", () => {
  it("leaves names without a host action to the chat path", async () => {
    for (const text of ["!clear", "!new", "!reload", "!skill:humanizer", "/clear"]) {
      const { host, calls } = fakeHost();
      const { handled, replies } = await dispatch(text, host);
      expect(handled, `${text} should not be handled`).toBe(false);
      expect(calls).toHaveLength(0);
      expect(replies).toHaveLength(0);
    }
    expect([...SUPPORTED_COMMANDS]).toEqual(["compact", "model", "thinking"]);
  });

  it("forwards nothing for a handled command", async () => {
    // Mirrors the onMessage decision: a handled command returns true, so the
    // caller must not also send the text as a user message.
    for (const text of ["!compact", "!model opus", "!thinking low"]) {
      expect(await handleHostCommand(text, fakeHost().host, () => {})).toBe(true);
    }
  });

  it("!compact passes the focus through and reports completion", async () => {
    const focused = fakeHost();
    const withFocus = await dispatch("!compact tighten the API notes", focused.host);
    expect(focused.calls).toEqual([["compact", "tighten the API notes"]]);
    expect(withFocus.replies[0]).toMatch(/Context compacted/);

    const bare = fakeHost();
    await dispatch("!compact", bare.host);
    expect(bare.calls).toEqual([["compact", undefined]]);
  });

  it("reports a rejected host call instead of claiming success", async () => {
    const { host } = fakeHost({
      compact: async () => {
        throw new Error("Nothing to compact (session too small)");
      },
    });
    const { handled, replies } = await dispatch("!compact", host);
    expect(handled).toBe(true);
    expect(replies[0]).toMatch(/^❌ !compact failed: Nothing to compact/);
  });

  it("reports the live model, resolves specs, and reports missing auth", async () => {
    const bare = await dispatch("!model");
    expect(bare.replies[0]).toMatch(/Current model: anthropic\/claude-test/);
    expect(bare.replies[0]).toMatch(/Usage: !model/);

    const set = fakeHost();
    const result = await dispatch("!model opus", set.host);
    expect(set.calls).toEqual([
      ["resolveModel", "opus"],
      ["setModel", { provider: "anthropic", id: "claude-test" }],
    ]);
    expect(result.replies[0]).toMatch(/Model set to anthropic\/claude-test/);

    const unknown = await dispatch("!model nope", fakeHost({ resolveModel: () => undefined }).host);
    expect(unknown.replies[0]).toMatch(/No model matches "nope"/);

    const noAuth = await dispatch("!model opus", fakeHost({ setModel: async () => false }).host);
    expect(noAuth.replies[0]).toMatch(/no usable credentials/);
  });

  it("reports the thinking level and reads back the clamped value", async () => {
    const bare = await dispatch("!thinking");
    expect(bare.replies[0]).toMatch(/Thinking level: high/);

    let level = "high";
    const host = fakeHost({
      getThinkingLevel: () => level,
      setThinkingLevel: (next: string) => {
        level = next === "ludicrous" ? "high" : next;
      },
    }).host;
    const set = await dispatch("!thinking low", host);
    expect(level).toBe("low");
    expect(set.replies[0]).toMatch(/Thinking level set to low/);

    const clamped = await dispatch("!thinking ludicrous", host);
    expect(clamped.replies[0]).toMatch(/Thinking level set to high/);
  });

  it("survives a transport that rejects the reply", async () => {
    const handled = await handleHostCommand("!compact", fakeHost().host, () => {
      throw new Error("room gone");
    });
    expect(handled).toBe(true);
  });
});
