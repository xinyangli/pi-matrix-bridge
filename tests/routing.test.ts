import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import {
  BindingRegistry,
  HintLimiter,
  ThreadRouter,
  bindingsForWrite,
  formatBindingList,
  hintText,
  isEditContent,
  parseBindingFile,
  parseBridgeCommand,
  readBindingsFile,
  routeInbound,
  serializeBindingFile,
  threadRelation,
  threadRootOf,
  writeSessionBindings,
} from "../src/routing";

const ROOM = "!room:hs";
const ROOT = "$root:hs";
const ROOT2 = "$root2:hs";
const NOW = new Date("2026-01-02T03:04:05.000Z");

function msg(content, overrides = {}) {
  return {
    chatId: ROOM,
    transport: "matrix",
    content,
    username: "alice",
    userId: "@alice:hs",
    timestamp: new Date(0),
    messageId: "$msg:hs",
    isGroupChat: true,
    ...overrides,
  };
}

function makeRouter({
  registry = new BindingRegistry(),
  ownSessionId = "s1",
  idle = true,
  pending = null,
  claimCommand,
  isSessionLive,
  listSessions,
} = {}) {
  const calls = {
    sent: [],
    forwarded: [],
    aborts: 0,
    typing: [],
    notifications: [],
    persists: 0,
    idle,
    pending,
  };
  const deps = {
    ownSessionId,
    registry,
    persist: () => {
      calls.persists++;
    },
    send: async (transport, room, text, root) => {
      calls.sent.push({ transport, room, text, root });
    },
    stopTyping: (transport, room) => {
      calls.typing.push({ transport, room });
    },
    notify: (level, message) => {
      calls.notifications.push({ level, message });
    },
    isIdle: () => calls.idle,
    abort: () => {
      calls.aborts++;
      calls.idle = true;
    },
    getPendingChat: () => calls.pending,
    setPendingChat: (chat) => {
      calls.pending = chat;
    },
    forward: (message) => {
      calls.forwarded.push(message);
    },
    claimCommand,
    isSessionLive,
    listSessions,
    now: () => NOW,
  };
  return { router: new ThreadRouter(deps), registry, calls, deps };
}

function binding(overrides = {}) {
  return {
    roomId: ROOM,
    rootEventId: ROOT,
    sessionId: "s1",
    boundBy: "@alice:hs",
    boundAt: NOW.toISOString(),
    lastActivity: NOW.toISOString(),
    ...overrides,
  };
}

function bind(registry, overrides = {}) {
  return registry.bind({
    roomId: ROOM,
    rootEventId: ROOT,
    sessionId: "s1",
    boundBy: "@alice:hs",
    now: NOW,
    ...overrides,
  });
}

it("threadRootOf reads m.thread and ignores replies/edits", () => {
  assert.equal(
    threadRootOf({
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: ROOT,
        is_falling_back: true,
      },
    }),
    ROOT
  );
  assert.equal(
    threadRootOf({ "m.relates_to": { rel_type: "m.reply", event_id: "$x" } }),
    undefined
  );
  assert.equal(threadRootOf({}), undefined);
  assert.equal(threadRootOf(null), undefined);
});

it("isEditContent detects m.replace and m.new_content", () => {
  assert.equal(isEditContent({ "m.new_content": { body: "x" } }), true);
  assert.equal(
    isEditContent({ "m.relates_to": { rel_type: "m.replace", event_id: "$x" } }),
    true
  );
  assert.equal(isEditContent({ body: "x" }), false);
});

it("parseBridgeCommand accepts slash/bang and bare stop only", () => {
  assert.deepEqual(parseBridgeCommand("/bind"), { name: "bind", args: [] });
  assert.deepEqual(parseBridgeCommand("!unbind"), { name: "unbind", args: [] });
  assert.deepEqual(parseBridgeCommand("/list"), { name: "list", args: [] });
  assert.deepEqual(parseBridgeCommand("stop"), { name: "stop", args: [] });
  assert.deepEqual(parseBridgeCommand("/STOP"), { name: "stop", args: [] });
  assert.equal(parseBridgeCommand("hello /bind"), null);
  assert.equal(parseBridgeCommand("/unknown"), null);
});

it("routeInbound decision table: default deny and owner check", () => {
  const base = {
    roomId: ROOM,
    content: "hello",
    authorized: true,
    ownSessionId: "s1",
  };

  assert.equal(routeInbound(base).reason, "main-timeline");
  assert.equal(
    routeInbound({ ...base, threadRootId: ROOT }).reason,
    "unbound-thread"
  );
  assert.equal(
    routeInbound({
      ...base,
      threadRootId: ROOT,
      binding: binding({ sessionId: "s2" }),
    }).reason,
    "other-session"
  );
  assert.equal(
    routeInbound({
      ...base,
      threadRootId: ROOT,
      binding: binding(),
      authorized: false,
    }).reason,
    "unauthorized"
  );
  assert.equal(
    routeInbound({
      ...base,
      threadRootId: ROOT,
      binding: binding(),
      isEdit: true,
    }).reason,
    "edit"
  );

  const forward = routeInbound({
    ...base,
    threadRootId: ROOT,
    binding: binding(),
  });
  assert.equal(forward.kind, "forward");
  assert.equal(forward.thread.rootEventId, ROOT);
});

it("commands route even outside a bound thread and are never forwarded", () => {
  const decision = routeInbound({
    roomId: ROOM,
    content: "/list",
    authorized: true,
    ownSessionId: "s1",
    binding: binding(),
  });
  assert.equal(decision.kind, "command");
  assert.equal(decision.command.name, "list");
});

it("a main-timeline message is ignored even while a thread is bound", () => {
  const decision = routeInbound({
    roomId: ROOM,
    content: "hi",
    authorized: true,
    ownSessionId: "s1",
    binding: binding(),
  });
  assert.equal(decision.kind, "ignore");
  assert.equal(decision.reason, "main-timeline");
});

it("bindings are one-to-one: binding a new thread redirects the session", () => {
  const registry = new BindingRegistry();
  const first = bind(registry);
  assert.equal(first.ok, true);
  assert.equal(first.redirectedFrom, undefined);

  const second = bind(registry, { rootEventId: ROOT2 });
  assert.equal(second.ok, true);
  assert.equal(second.redirectedFrom.rootEventId, ROOT);
  assert.equal(registry.get(ROOM, ROOT), undefined);
  assert.equal(registry.getBySession("s1").rootEventId, ROOT2);
  assert.equal(registry.all().length, 1);
});

it("second bind of the same thread: idempotent for the same session, refused across sessions", () => {
  const registry = new BindingRegistry();
  assert.equal(bind(registry).ok, true);

  const again = bind(registry);
  assert.equal(again.ok, false);
  assert.equal(again.reason, "already-bound");

  const stolen = bind(registry, { sessionId: "s2" });
  assert.equal(stolen.ok, false);
  assert.equal(stolen.reason, "other-session");
});

it("takeOver replaces a dead session's thread binding", () => {
  const registry = new BindingRegistry([binding({ sessionId: "old-session" })]);
  const result = registry.takeOver({
    roomId: ROOM,
    rootEventId: ROOT,
    sessionId: "s1",
    boundBy: "@alice:hs",
    now: NOW,
  });
  assert.equal(result.ok, true);
  assert.equal(registry.get(ROOM, ROOT).sessionId, "s1");
  assert.equal(registry.getBySession("old-session"), undefined);
  assert.equal(registry.all().length, 1);
});

it("unbind refuses another session's binding, removes its own", () => {
  const registry = new BindingRegistry([binding({ sessionId: "s2" })]);
  const refused = registry.unbind(ROOM, ROOT, "s1");
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "other-session");

  const own = new BindingRegistry([binding()]);
  const removed = own.unbind(ROOM, ROOT, "s1");
  assert.equal(removed.ok, true);
  assert.equal(own.get(ROOM, ROOT), undefined);
  assert.equal(own.unbind(ROOM, ROOT, "s1").reason, "not-found");
});

it("a redacted root keeps the binding and is reported by /list", () => {
  const registry = new BindingRegistry([binding()]);
  assert.equal(registry.markRootRedacted(ROOM, ROOT), true);
  assert.equal(registry.markRootRedacted(ROOM, ROOT), false);
  assert.equal(registry.get(ROOM, ROOT).rootRedacted, true);

  const decision = routeInbound({
    roomId: ROOM,
    content: "still here",
    threadRootId: ROOT,
    authorized: true,
    ownSessionId: "s1",
    binding: registry.get(ROOM, ROOT),
  });
  assert.equal(decision.kind, "forward");

  const table = formatBindingList(registry.all(), { ownSessionId: "s1" });
  assert.match(table, /root redacted/);
});

it("thread root missing from local state is just an id; it still binds", () => {
  const registry = new BindingRegistry();
  assert.equal(bind(registry, { rootEventId: "$missing-root" }).ok, true);
  const decision = routeInbound({
    roomId: ROOM,
    content: "hi",
    threadRootId: "$missing-root",
    authorized: true,
    ownSessionId: "s1",
    binding: registry.get(ROOM, "$missing-root"),
  });
  assert.equal(decision.kind, "forward");
});

it("serialize/parse round-trips and drops malformed entries", () => {
  const serialized = serializeBindingFile([binding(), binding({ sessionId: "s2", rootEventId: ROOT2 })]);
  assert.equal(JSON.parse(serialized).version, 1);
  const parsed = parseBindingFile(serialized);
  assert.equal(parsed.length, 2);
  assert.equal(parseBindingFile("{").length, 0);
  assert.equal(
    parseBindingFile(JSON.stringify({ version: 1, bindings: [{ roomId: ROOM }] })).length,
    0
  );
});

it("formatBindingList renders every session, including unbound ones", () => {
  const table = formatBindingList(
    [
      binding(),
      binding({ rootEventId: ROOT2, sessionId: "s2" }),
    ],
    {
      ownSessionId: "s1",
      sessions: [{ sessionId: "s1" }, { sessionId: "s2" }, { sessionId: "s3" }],
    }
  );
  assert.match(table, /\| Session id \| Bound thread \| Room \| Last activity \| Status \|/);
  assert.match(table, /\$root:hs/);
  assert.match(table, /2026-01-02 03:04:05Z/);
  assert.match(table, /✅ this instance/);
  assert.match(table, /`s2` \| `\$root2:hs` \| `!room:hs` \| 2026-01-02 03:04:05Z \| running/);
  assert.match(table, /`s3` \| — \| — \| — \| running/);
});

it("formatBindingList keeps a bound session whose process is gone visible", () => {
  const table = formatBindingList([binding({ sessionId: "s2" })], {
    ownSessionId: "s1",
    sessions: [],
    isSessionLive: () => false,
  });
  assert.match(table, /`s2`/);
  assert.match(table, /not running/);
});

it("hint is sent at most once per room per process", async () => {
  const { router, calls } = makeRouter();
  await router.handle(msg("one"));
  await router.handle(msg("two"));
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].text, /only messages inside threads bound to session/);

  await router.handle(msg("other room", { chatId: "!other:hs" }));
  assert.equal(calls.sent.length, 2);
  assert.equal(calls.forwarded.length, 0);
});

it("other-session traffic never produces a hint (owner handles it)", async () => {
  const registry = new BindingRegistry([binding({ sessionId: "s2" })]);
  const { router, calls } = makeRouter({ registry });
  await router.handle(msg("hi", { threadRootId: ROOT }));
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.forwarded.length, 0);
});

it("a bound-thread message is forwarded and records activity", async () => {
  const registry = new BindingRegistry([binding()]);
  const { router, calls } = makeRouter({ registry });
  await router.handle(msg("do the thing", { threadRootId: ROOT }));

  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0].content, "do the thing");
  assert.equal(calls.pending.threadRootId, ROOT);
  assert.equal(calls.pending.chatId, ROOM);
  assert.equal(registry.get(ROOM, ROOT).lastActivity, NOW.toISOString());
  assert.equal(calls.persists, 1);
});

it("/bind inside an unbound thread binds it and replies in that thread", async () => {
  const { router, registry, calls } = makeRouter();
  await router.handle(msg("/bind", { threadRootId: ROOT }));

  assert.equal(calls.forwarded.length, 0);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0].root, ROOT);
  assert.match(calls.sent[0].text, /Bound this thread/);
  assert.equal(registry.getBySession("s1").rootEventId, ROOT);
});

it("/bind outside a thread is a usage error, not a forwarded message", async () => {
  const { router, registry, calls } = makeRouter();
  await router.handle(msg("/bind"));
  assert.equal(calls.forwarded.length, 0);
  assert.match(calls.sent[0].text, /must be sent inside a Matrix thread/);
  assert.equal(registry.all().length, 0);
});

it("/bind <session-id> is handled only by the named session", async () => {
  const sessions = () => [{ sessionId: "s1" }, { sessionId: "s2" }];
  const a = makeRouter({ ownSessionId: "s1", listSessions: sessions });
  const b = makeRouter({ ownSessionId: "s2", listSessions: sessions });
  await a.router.handle(msg("/bind s2", { threadRootId: ROOT }));
  await b.router.handle(msg("/bind s2", { threadRootId: ROOT }));

  assert.equal(a.calls.sent.length, 0);
  assert.equal(a.registry.all().length, 0);
  assert.equal(b.calls.sent.length, 1);
  assert.match(b.calls.sent[0].text, /Bound this thread to session `s2`/);
  assert.equal(b.registry.getBySession("s2").rootEventId, ROOT);
});

it("/bind with an unknown session id gets one elected error", async () => {
  const claimed = new Set();
  const claimCommand = (id) => {
    if (claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };
  const a = makeRouter({
    ownSessionId: "s1",
    listSessions: () => [{ sessionId: "s1" }],
    claimCommand,
  });
  const b = makeRouter({
    ownSessionId: "s2",
    listSessions: () => [{ sessionId: "s1" }],
    claimCommand,
  });
  await a.router.handle(msg("/bind missing", { threadRootId: ROOT }));
  await b.router.handle(msg("/bind missing", { threadRootId: ROOT }));
  assert.equal(a.calls.sent.length + b.calls.sent.length, 1);
  const sent = [...a.calls.sent, ...b.calls.sent][0];
  assert.match(sent.text, /No running bridge session has id `missing`/);
});

it("no-argument /bind in an unbound thread binds exactly one instance", async () => {
  const claimed = new Set();
  const claimCommand = (id) => {
    if (claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };
  const a = makeRouter({ ownSessionId: "s1", claimCommand });
  const b = makeRouter({ ownSessionId: "s2", claimCommand });
  await a.router.handle(msg("/bind", { threadRootId: ROOT }));
  await b.router.handle(msg("/bind", { threadRootId: ROOT }));
  const bound = [...a.registry.all(), ...b.registry.all()];
  assert.equal(bound.length, 1);
  assert.equal(a.calls.sent.length + b.calls.sent.length, 1);
});

it("/bind with extra arguments is a usage error", async () => {
  const { router, calls } = makeRouter({ listSessions: () => [{ sessionId: "s1" }] });
  await router.handle(msg("/bind s1 extra", { threadRootId: ROOT }));
  assert.match(calls.sent[0].text, /optional session id/);
  assert.equal(calls.forwarded.length, 0);
});

it("/bind refuses a thread bound to another live session", async () => {
  const registry = new BindingRegistry([binding({ sessionId: "s2" })]);
  const { router, calls } = makeRouter({
    registry,
    isSessionLive: (id) => id === "s2",
  });
  await router.handle(msg("/bind s1", { threadRootId: ROOT }));
  assert.match(calls.sent[0].text, /already bound to running session/);
  assert.equal(registry.get(ROOM, ROOT).sessionId, "s2");
});

it("no-argument /bind leaves a live owner's thread to that instance", async () => {
  const registry = new BindingRegistry([binding({ sessionId: "s2" })]);
  const { router, calls } = makeRouter({
    registry,
    isSessionLive: (id) => id === "s2",
  });
  await router.handle(msg("/bind", { threadRootId: ROOT }));
  assert.equal(calls.sent.length, 0);
  assert.equal(registry.get(ROOM, ROOT).sessionId, "s2");
});

it("/bind takes over a thread whose owning session is not running", async () => {
  const registry = new BindingRegistry([binding({ sessionId: "dead" })]);
  const { router, calls } = makeRouter({
    registry,
    isSessionLive: () => false,
  });
  await router.handle(msg("/bind", { threadRootId: ROOT }));
  assert.match(calls.sent[0].text, /Rebound this thread from inactive session/);
  assert.equal(registry.get(ROOM, ROOT).sessionId, "s1");
});

it("/bind in a new thread redirects the session's binding", async () => {
  const registry = new BindingRegistry([binding()]);
  const { router, calls } = makeRouter({ registry });
  await router.handle(msg("/bind", { threadRootId: ROOT2 }));

  assert.match(calls.sent[0].text, /Moved this session's binding from thread/);
  assert.equal(registry.get(ROOM, ROOT), undefined);
  assert.equal(registry.getBySession("s1").rootEventId, ROOT2);
});

it("a redirected thread no longer reaches the session; the new one does", async () => {
  const registry = new BindingRegistry([binding()]);
  const { router, calls } = makeRouter({ registry });
  await router.handle(msg("/bind", { threadRootId: ROOT2 }));
  await router.handle(msg("old thread", { threadRootId: ROOT }));
  await router.handle(msg("new thread", { threadRootId: ROOT2 }));

  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0].content, "new thread");
  assert.equal(calls.pending.threadRootId, ROOT2);
});

it("unbind during an active turn aborts and drops the pending reply", async () => {
  const registry = new BindingRegistry([binding()]);
  const pending = {
    chatId: ROOM,
    transport: "matrix",
    username: "alice",
    messageId: "$m",
    threadRootId: ROOT,
  };
  const { router, calls } = makeRouter({ registry, idle: false, pending });

  await router.handle(msg("/unbind", { threadRootId: ROOT }));

  assert.equal(calls.aborts, 1, "active turn is interrupted");
  assert.equal(calls.pending, null);
  assert.equal(registry.get(ROOM, ROOT), undefined);
  assert.equal(calls.forwarded.length, 0);
  assert.equal(calls.sent[0].root, ROOT);
  assert.match(calls.sent[0].text, /active turn was interrupted/);
});

it("unbind while idle clears the pending chat without aborting", async () => {
  const registry = new BindingRegistry([binding()]);
  const pending = {
    chatId: ROOM,
    transport: "matrix",
    username: "alice",
    messageId: "$m",
    threadRootId: ROOT,
  };
  const { router, calls } = makeRouter({ registry, idle: true, pending });
  await router.handle(msg("/unbind", { threadRootId: ROOT }));
  assert.equal(calls.aborts, 0);
  assert.equal(calls.pending, null);
});

it("unbind can release a binding whose owning session is not running", async () => {
  const registry = new BindingRegistry([binding({ sessionId: "dead" })]);
  const { router, calls } = makeRouter({ registry, isSessionLive: () => false });
  await router.handle(msg("/unbind", { threadRootId: ROOT }));
  assert.equal(registry.get(ROOM, ROOT), undefined);
  assert.match(calls.sent[0].text, /Unbound this thread/);
});

it("/stop inside a bound thread aborts, clears typing, replies threaded", async () => {
  const registry = new BindingRegistry([binding()]);
  const { router, calls } = makeRouter({ registry, idle: false });
  await router.handle(msg("/stop", { threadRootId: ROOT }));

  assert.equal(calls.aborts, 1);
  assert.deepEqual(calls.typing, [{ transport: "matrix", room: ROOM }]);
  assert.equal(calls.forwarded.length, 0);
  assert.equal(calls.sent[0].root, ROOT);
  assert.match(calls.sent[0].text, /Stopped the current turn/);
});

it("/stop outside the bound thread does not abort", async () => {
  const { router, calls } = makeRouter({ idle: false });
  await router.handle(msg("/stop", { threadRootId: ROOT }));
  assert.equal(calls.aborts, 0);
  assert.match(calls.sent[0].text, /not bound/);
});

it("/stop in the main timeline does not abort", async () => {
  const { router, calls } = makeRouter({ idle: false });
  await router.handle(msg("/stop"));
  assert.equal(calls.aborts, 0);
  assert.match(calls.sent[0].text, /inside a thread/);
});

it("/list in a bound thread returns the markdown table", async () => {
  const registry = new BindingRegistry([binding()]);
  const { router, calls } = makeRouter({ registry });
  await router.handle(msg("/list", { threadRootId: ROOT }));
  assert.equal(calls.forwarded.length, 0);
  assert.match(calls.sent[0].text, /\| Session id \| Bound thread \|/);
  assert.equal(calls.sent[0].root, ROOT);
});

it("/list in another session's thread is left to that instance", async () => {
  const registry = new BindingRegistry([binding({ sessionId: "s2" })]);
  const { router, calls } = makeRouter({ registry });
  await router.handle(msg("/list", { threadRootId: ROOT }));
  assert.equal(calls.sent.length, 0);
});

it("edit events are ignored even inside a bound thread", () => {
  const decision = routeInbound({
    roomId: ROOM,
    content: "edited",
    threadRootId: ROOT,
    authorized: true,
    ownSessionId: "s1",
    binding: binding(),
    isEdit: true,
  });
  assert.equal(decision.kind, "ignore");
  assert.equal(decision.reason, "edit");
});

it("threadRelation has the Matrix thread shape", () => {
  assert.deepEqual(threadRelation(ROOT), {
    rel_type: "m.thread",
    event_id: ROOT,
    is_falling_back: true,
  });
});

it("Bindings persist across a resumed session (same id) and not a new one", () => {
  const dir = mkdtempSync(join(tmpdir(), "matrix-bindings-"));
  const file = join(dir, "bindings.json");
  try {
    writeSessionBindings([binding()], "s1", file);
    const resumed = new BindingRegistry(readBindingsFile(file));
    const forward = routeInbound({
      roomId: ROOM,
      content: "after resume",
      threadRootId: ROOT,
      authorized: true,
      ownSessionId: "s1",
      binding: resumed.get(ROOM, ROOT),
    });
    assert.equal(forward.kind, "forward");

    const newSession = routeInbound({
      roomId: ROOM,
      content: "new session",
      threadRootId: ROOT,
      authorized: true,
      ownSessionId: "s-new",
      binding: resumed.get(ROOM, ROOT),
    });
    assert.equal(newSession.kind, "ignore");
    assert.equal(newSession.reason, "other-session");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("bindingsForWrite keeps own rows authoritative and other sessions from disk", () => {
  const own = binding({ rootEventId: ROOT2 });
  const other = binding({ rootEventId: "$other", sessionId: "s2" });
  const stale = binding({ rootEventId: "$deleted", sessionId: "s1" });
  const merged = bindingsForWrite([own], "s1", [other, stale]);
  assert.deepEqual(
    merged.map((b) => b.rootEventId),
    ["$other", ROOT2]
  );
  assert.equal(merged.find((b) => b.rootEventId === ROOT2).sessionId, "s1");
});

it("writeSessionBindings replaces the old thread for a redirected session", () => {
  const dir = mkdtempSync(join(tmpdir(), "matrix-bindings-"));
  const file = join(dir, "bindings.json");
  try {
    writeSessionBindings([binding()], "s1", file);
    writeSessionBindings([binding({ rootEventId: ROOT2 })], "s1", file);
    const disk = readBindingsFile(file);
    assert.equal(disk.length, 1);
    assert.equal(disk[0].rootEventId, ROOT2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("mergeForeign refreshes other sessions without dropping this one", () => {
  const registry = new BindingRegistry([
    binding(),
    binding({ rootEventId: "$other", sessionId: "s2" }),
  ]);
  registry.mergeForeign(
    [
      binding({ rootEventId: "$other", sessionId: "s2", boundBy: "@new:hs" }),
      binding({ rootEventId: "$third", sessionId: "s3" }),
    ],
    "s1"
  );
  assert.equal(registry.getBySession("s1").rootEventId, ROOT);
  assert.equal(registry.getBySession("s2").boundBy, "@new:hs");
  assert.equal(registry.getBySession("s3").rootEventId, "$third");
});

it("/list refreshes other sessions before rendering", async () => {
  const registry = new BindingRegistry();
  const { router, calls, deps } = makeRouter({ registry });
  const other = binding({ rootEventId: "$other", sessionId: "s2" });
  deps.refreshBindings = () => registry.mergeForeign([other], "s1");
  await router.handle(msg("/list"));
  assert.match(calls.sent[0].text, /\$other/);
  assert.match(calls.sent[0].text, /`s2`/);
});

it("/list includes live sessions that have no binding", async () => {
  const registry = new BindingRegistry([binding()]);
  const { router, calls } = makeRouter({
    registry,
    listSessions: () => [{ sessionId: "s1" }, { sessionId: "s3" }],
  });
  await router.handle(msg("/list", { threadRootId: ROOT }));
  assert.equal(calls.forwarded.length, 0);
  assert.match(calls.sent[0].text, /`s1`/);
  assert.match(calls.sent[0].text, /`s3` \| — \| — \| — \| running/);
});

it("only one instance answers a global /list outside a bound thread", async () => {
  const claimed = new Set();
  const claimCommand = (id) => {
    if (claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };
  const a = makeRouter({ claimCommand });
  const b = makeRouter({ claimCommand });
  await a.router.handle(msg("/list"));
  await b.router.handle(msg("/list"));
  assert.equal(a.calls.sent.length, 1);
  assert.equal(b.calls.sent.length, 0);
});

it("HintLimiter claims each room exactly once", () => {
  const limiter = new HintLimiter();
  assert.equal(limiter.claim(ROOM), true);
  assert.equal(limiter.claim(ROOM), false);
  assert.equal(limiter.claim("!other:hs"), true);
  assert.match(hintText("s1"), /session `s1`/);
});
