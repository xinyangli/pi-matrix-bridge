import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { TransportManager } from "../src/transports/manager";

type AnyFn = (...args: any[]) => any;

/**
 * End-to-end-ish test of the extension's streaming state machine without a
 * Matrix connection: inbound messages are delivered through the transport's
 * handler, and outbound sends/edits are recorded by stubbing TransportManager.
 */
it("keeps one streamed message across repeated turn_start events", async () => {
  const home = mkdtempSync(join(tmpdir(), "matrix-bridge-stream-"));
  mkdirSync(join(home, ".pi"), { recursive: true });
  const envKeys = [
    "HOME",
    "PI_MATRIX_BRIDGE_BINDINGS",
    "PI_MATRIX_BRIDGE_SESSIONS_DIR",
    "PI_MATRIX_BRIDGE_AUTO_CONNECT",
    "PI_MATRIX_BRIDGE_HOMESERVER",
    "PI_MATRIX_BRIDGE_ACCESS_TOKEN",
  ];
  const savedEnv = new Map(
    envKeys.map((key) => [key, process.env[key]] as const)
  );
  process.env.HOME = home;
  process.env.PI_MATRIX_BRIDGE_BINDINGS = join(home, ".pi", "bindings.json");
  process.env.PI_MATRIX_BRIDGE_SESSIONS_DIR = join(home, ".pi", "sessions");
  delete process.env.PI_MATRIX_BRIDGE_AUTO_CONNECT;
  delete process.env.PI_MATRIX_BRIDGE_HOMESERVER;
  delete process.env.PI_MATRIX_BRIDGE_ACCESS_TOKEN;

  const original = {
    onMessage: TransportManager.prototype.onMessage,
    onError: TransportManager.prototype.onError,
    addTransport: TransportManager.prototype.addTransport,
    getAllTransports: TransportManager.prototype.getAllTransports,
    connectAll: TransportManager.prototype.connectAll,
    disconnectAll: TransportManager.prototype.disconnectAll,
    sendTyping: TransportManager.prototype.sendTyping,
    stopTyping: TransportManager.prototype.stopTyping,
    sendMessage: TransportManager.prototype.sendMessage,
    editMessage: TransportManager.prototype.editMessage,
  };
  const calls = {
    sent: [] as Array<{ id: string; chatId: string; text: string; root?: string }>,
    edits: [] as Array<{ id: string; text: string; root?: string }>,
    forwarded: [] as string[],
  };
  let inbound: AnyFn | undefined;

  try {
    // config.ts captures ~/.pi at module load, so HOME must be redirected
    // before importing the extension for this test to be hermetic.
    const { default: bridge } = await import("../src/index");
    TransportManager.prototype.onMessage = function (handler: AnyFn) {
      inbound = handler;
    };
    TransportManager.prototype.onError = function () {};
    TransportManager.prototype.addTransport = function () {};
    TransportManager.prototype.getAllTransports = function () {
      return [];
    };
    TransportManager.prototype.connectAll = async function () {};
    TransportManager.prototype.disconnectAll = async function () {};
    TransportManager.prototype.sendTyping = async function () {};
    TransportManager.prototype.stopTyping = async function () {};
    TransportManager.prototype.sendMessage = async function (
      chatId: string,
      _transport: string,
      text: string,
      root?: string
    ) {
      const id = `$out${calls.sent.length + 1}`;
      calls.sent.push({ id, chatId, text, root });
      return id;
    };
    TransportManager.prototype.editMessage = async function (
      _chatId: string,
      _transport: string,
      id: string,
      text: string,
      root?: string
    ) {
      calls.edits.push({ id, text, root });
    };

    const handlers = new Map<string, AnyFn[]>();
    const pi = {
      on(event: string, handler: AnyFn) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand() {},
      sendUserMessage(text: string) {
        calls.forwarded.push(text);
      },
      getThinkingLevel: () => "off",
      setThinkingLevel() {},
    };
    const ctx = {
      sessionManager: { getSessionId: () => "stream-session" },
      ui: { notify() {}, setWidget() {} },
      isIdle: () => true,
      abort() {},
      shutdown() {},
    };
    const emit = async (event: Record<string, unknown>) => {
      for (const handler of handlers.get(event.type as string) ?? []) {
        await handler(event, ctx);
      }
    };
    const inboundMessage = (content: string, threadRootId: string) => ({
      chatId: "!room:hs",
      transport: "matrix",
      content,
      username: "xin",
      userId: "@xin:hs",
      timestamp: new Date(),
      messageId: `$in-${content}`,
      isGroupChat: false,
      wasMentioned: true,
      threadRootId,
    });
    const assistant = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
    });

    bridge(pi as any);
    await emit({ type: "session_start" });
    assert.ok(inbound);

    await inbound!(inboundMessage("/bind stream-session", "$root:hs"));
    calls.sent.length = 0;
    await inbound!(inboundMessage("hi", "$root:hs"));
    assert.equal(calls.forwarded.length, 1);

    await emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await emit({
      type: "message_update",
      message: assistant("Hi. Bridge is"),
    });
    assert.equal(calls.sent.length, 1, "first partial is sent once");

    // omp can emit another turn_start for the same inbound message. The stream
    // must be reused, not reset, or the partial is orphaned and the final text
    // is sent as a duplicate.
    await emit({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });
    await emit({
      type: "message_update",
      message: assistant("Hi. Bridge is live."),
    });
    await emit({ type: "turn_end", message: assistant("Hi. Bridge is live.") });

    assert.equal(calls.sent.length, 1, "no duplicate response message");
    assert.ok(
      calls.edits.some((e) => e.id === "$out1" && e.text.includes("live")),
      "final text edits the streamed message"
    );

    // A thread change during a turn must finish the message that was already
    // streamed into the old thread, and must not send anything into the new one.
    await inbound!(inboundMessage("mid-turn", "$root:hs"));
    await emit({ type: "turn_start", turnIndex: 2, timestamp: Date.now() });
    await emit({ type: "message_update", message: assistant("Working") });
    const oldId = calls.sent.at(-1)!.id;

    await inbound!(inboundMessage("/bind stream-session", "$root2:hs"));
    calls.sent.length = 0;
    calls.edits.length = 0;
    await emit({ type: "turn_start", turnIndex: 3, timestamp: Date.now() });
    await emit({ type: "message_update", message: assistant("Working done") });
    await emit({ type: "turn_end", message: assistant("Working done") });

    assert.equal(calls.sent.length, 0, "no response sent into the old thread");
    assert.ok(
      calls.edits.some(
        (e) => e.id === oldId && e.root === "$root:hs" && e.text.includes("done")
      ),
      "old streamed message finalized in its original thread"
    );
  } finally {
    Object.assign(TransportManager.prototype, original);
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});
