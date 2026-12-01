import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ExternalMessage, PendingRemoteChat } from "./types.js";

/**
 * Thread-scoped routing for the Matrix bridge.
 *
 * This module is deliberately free of Matrix SDK and pi-host imports so the
 * whole decision surface can be unit-tested offline. Two ideas carry the
 * design:
 *
 *   1. Default deny. A room message is forwarded only when it is inside a
 *      thread whose root event is bound to *this* bridge instance.
 *   2. A binding is a one-to-one map from a pi session id to a (room, thread
 *      root) pair. A binding is served only by the process running that
 *      session id; anything else is ignored, not guessed. Binding a session to
 *      a new thread moves its existing binding.
 */

/** A Matrix thread, identified by its room and root event id. */
export interface ThreadRef {
  roomId: string;
  rootEventId: string;
}

/** One persisted thread binding. */
export interface BridgeBinding {
  roomId: string;
  rootEventId: string;
  /** pi/omp session id (`ctx.sessionManager.getSessionId()`) of the owner. */
  sessionId: string;
  /** Matrix user id that created the binding. */
  boundBy: string;
  /** ISO timestamp. */
  boundAt: string;
  /** ISO timestamp of the last forwarded message. */
  lastActivity: string;
  /** Thread root was redacted; the thread itself is still addressable. */
  rootRedacted?: boolean;
}

export interface BindingFile {
  version: 1;
  bindings: BridgeBinding[];
}

export type BindFailure = "already-bound" | "other-session";
export type BindResult =
  | {
      ok: true;
      binding: BridgeBinding;
      created: boolean;
      /** Previous thread for this session, when `/bind` redirected it. */
      redirectedFrom?: BridgeBinding;
    }
  | { ok: false; reason: BindFailure; binding: BridgeBinding };

export type UnbindFailure = "not-found" | "other-session";
export type UnbindResult =
  | { ok: true; binding: BridgeBinding }
  | { ok: false; reason: UnbindFailure; binding?: BridgeBinding };

const DEFAULT_BINDINGS_PATH = path.join(
  os.homedir(),
  ".pi",
  "matrix-bridge-bindings.json"
);

/** Env override, then config override, then the historical ~/.pi location. */
export function resolveBindingsPath(configPath?: string): string {
  const envPath = process.env.PI_MATRIX_BRIDGE_BINDINGS?.trim();
  return envPath || configPath || DEFAULT_BINDINGS_PATH;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function sanitizeBinding(value: unknown): BridgeBinding | null {
  if (!value || typeof value !== "object") return null;
  const b = value as Record<string, unknown>;
  if (
    !isNonEmptyString(b.roomId) ||
    !isNonEmptyString(b.rootEventId) ||
    !isNonEmptyString(b.sessionId)
  ) {
    return null;
  }
  return {
    roomId: b.roomId,
    rootEventId: b.rootEventId,
    sessionId: b.sessionId,
    boundBy: isNonEmptyString(b.boundBy) ? b.boundBy : "unknown",
    boundAt: isNonEmptyString(b.boundAt) ? b.boundAt : new Date(0).toISOString(),
    lastActivity: isNonEmptyString(b.lastActivity)
      ? b.lastActivity
      : isNonEmptyString(b.boundAt)
        ? b.boundAt
        : new Date(0).toISOString(),
    rootRedacted: b.rootRedacted === true,
  };
}

/** Parse a persisted binding file defensively; malformed entries are dropped. */
export function parseBindingFile(raw: string): BridgeBinding[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return [];
    const bindings = "bindings" in parsed ? parsed.bindings : undefined;
    if (!Array.isArray(bindings)) return [];
    return bindings
      .map(sanitizeBinding)
      .filter((b): b is BridgeBinding => b !== null);
  } catch {
    return [];
  }
}

export function serializeBindingFile(bindings: BridgeBinding[]): string {
  const file: BindingFile = { version: 1, bindings };
  return JSON.stringify(file, null, 2);
}

export function readBindingsFile(file = resolveBindingsPath()): BridgeBinding[] {
  try {
    return parseBindingFile(fs.readFileSync(file, "utf-8"));
  } catch {
    return [];
  }
}

/**
 * Entries safe to write without clobbering another live instance: only this
 * session's in-memory rows are authoritative, every other session is taken from
 * disk as-is. Deletions of this session's rows are therefore real deletions.
 */
export function bindingsForWrite(
  bindings: BridgeBinding[],
  ownSessionId: string,
  disk: BridgeBinding[]
): BridgeBinding[] {
  return [
    ...disk.filter((b) => b.sessionId !== ownSessionId),
    ...bindings.filter((b) => b.sessionId === ownSessionId),
  ];
}

/**
 * Merge-and-write. The shared file is read immediately before the atomic
 * rename, which keeps concurrent instances from erasing each other's rows in
 * the common case; last-writer-wins remains possible if two instances write
 * within the same read/rename window.
 */
export function writeSessionBindings(
  bindings: BridgeBinding[],
  ownSessionId: string,
  file = resolveBindingsPath()
): void {
  writeBindingsFile(
    bindingsForWrite(bindings, ownSessionId, readBindingsFile(file)),
    file
  );
}

/** Atomic write: a crash must not leave a half-written binding file. */
export function writeBindingsFile(
  bindings: BridgeBinding[],
  file = resolveBindingsPath()
): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, serializeBindingFile(bindings), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * In-memory binding table: one binding per session id (one-to-one).
 * Pure: no I/O, no clock. Callers pass timestamps.
 */
export class BindingRegistry {
  private bySession = new Map<string, BridgeBinding>();

  constructor(entries: BridgeBinding[] = []) {
    this.replace(entries);
  }

  private replace(entries: BridgeBinding[]): void {
    this.bySession.clear();
    for (const entry of entries) {
      const clean = sanitizeBinding(entry);
      if (clean) this.bySession.set(clean.sessionId, clean);
    }
  }

  get(roomId: string, rootEventId: string): BridgeBinding | undefined {
    for (const binding of this.bySession.values()) {
      if (binding.roomId === roomId && binding.rootEventId === rootEventId) {
        return binding;
      }
    }
    return undefined;
  }

  getBySession(sessionId: string): BridgeBinding | undefined {
    return this.bySession.get(sessionId);
  }

  bind(input: {
    roomId: string;
    rootEventId: string;
    sessionId: string;
    boundBy: string;
    now: Date;
  }): BindResult {
    const existing = this.get(input.roomId, input.rootEventId);
    if (existing && existing.sessionId !== input.sessionId) {
      return { ok: false, reason: "other-session", binding: existing };
    }
    if (existing) {
      return { ok: false, reason: "already-bound", binding: existing };
    }

    const previous = this.bySession.get(input.sessionId);
    const now = input.now.toISOString();
    const binding: BridgeBinding = {
      roomId: input.roomId,
      rootEventId: input.rootEventId,
      sessionId: input.sessionId,
      boundBy: input.boundBy,
      boundAt: now,
      lastActivity: now,
    };
    this.bySession.set(input.sessionId, binding);
    return { ok: true, binding, created: true, redirectedFrom: previous };
  }

  /**
   * Replace another session's binding. Only the router calls this after
   * establishing that the owning session is no longer running.
   */
  takeOver(input: {
    roomId: string;
    rootEventId: string;
    sessionId: string;
    boundBy: string;
    now: Date;
  }): BindResult {
    const existing = this.get(input.roomId, input.rootEventId);
    if (!existing) return this.bind(input);
    const previous = this.bySession.get(input.sessionId);
    const now = input.now.toISOString();
    const binding: BridgeBinding = {
      ...existing,
      sessionId: input.sessionId,
      boundBy: input.boundBy,
      boundAt: now,
      lastActivity: now,
    };
    this.bySession.delete(existing.sessionId);
    this.bySession.set(input.sessionId, binding);
    return { ok: true, binding, created: false, redirectedFrom: previous };
  }

  unbind(
    roomId: string,
    rootEventId: string,
    ownSessionId: string
  ): UnbindResult {
    const existing = this.get(roomId, rootEventId);
    if (!existing) return { ok: false, reason: "not-found" };
    if (existing.sessionId !== ownSessionId) {
      return { ok: false, reason: "other-session", binding: existing };
    }
    this.bySession.delete(existing.sessionId);
    return { ok: true, binding: existing };
  }

  /** Remove a binding regardless of owner (used after a dead-owner takeover). */
  remove(roomId: string, rootEventId: string): BridgeBinding | undefined {
    const existing = this.get(roomId, rootEventId);
    if (existing) this.bySession.delete(existing.sessionId);
    return existing;
  }

  touch(roomId: string, rootEventId: string, now: Date): BridgeBinding | undefined {
    const existing = this.get(roomId, rootEventId);
    if (!existing) return undefined;
    existing.lastActivity = now.toISOString();
    return existing;
  }

  /** A redacted root keeps its event id; the thread and its binding survive. */
  markRootRedacted(roomId: string, rootEventId: string): boolean {
    const existing = this.get(roomId, rootEventId);
    if (!existing || existing.rootRedacted) return false;
    existing.rootRedacted = true;
    return true;
  }

  all(): BridgeBinding[] {
    return Array.from(this.bySession.values())
      .slice()
      .sort(
        (a, b) =>
          a.roomId.localeCompare(b.roomId) ||
          a.rootEventId.localeCompare(b.rootEventId)
      );
  }

  forSession(sessionId: string): BridgeBinding[] {
    const binding = this.bySession.get(sessionId);
    return binding ? [binding] : [];
  }

  /** Replace other sessions' rows from disk, keeping this session authoritative. */
  mergeForeign(entries: BridgeBinding[], ownSessionId: string): void {
    this.replace([
      ...entries.filter((b) => b.sessionId !== ownSessionId),
      ...this.forSession(ownSessionId),
    ]);
  }
}

/** The Matrix thread relation attached to outbound workflow messages. */
export function threadRelation(rootEventId: string): {
  rel_type: "m.thread";
  event_id: string;
  is_falling_back: true;
} {
  return {
    rel_type: "m.thread",
    event_id: rootEventId,
    is_falling_back: true,
  };
}

/** Extract the thread root from an event's content, if it is a thread reply. */
export function threadRootOf(content: unknown): string | undefined {
  if (!content || typeof content !== "object") return undefined;
  if (!("m.relates_to" in content)) return undefined;
  const rel = content["m.relates_to"];
  if (!rel || typeof rel !== "object") return undefined;
  if (!("rel_type" in rel) || rel.rel_type !== "m.thread") return undefined;
  if (!("event_id" in rel) || !isNonEmptyString(rel.event_id)) return undefined;
  return rel.event_id;
}

export function isEditContent(content: unknown): boolean {
  if (!content || typeof content !== "object") return false;
  if ("m.new_content" in content && content["m.new_content"]) return true;
  if (!("m.relates_to" in content)) return false;
  const rel = content["m.relates_to"];
  return (
    !!rel &&
    typeof rel === "object" &&
    "rel_type" in rel &&
    rel.rel_type === "m.replace"
  );
}

export type BridgeCommandName = "bind" | "unbind" | "list" | "help" | "stop";

export interface BridgeCommand {
  name: BridgeCommandName;
  args: string[];
}

/**
 * Parse a bridge command. Commands are reserved words and are never forwarded
 * to the agent. `stop` keeps its historical bare form; everything else needs a
 * `/` or `!` prefix (matching the existing admin commands).
 */
export function parseBridgeCommand(text: string): BridgeCommand | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "stop") return { name: "stop", args: [] };
  if (trimmed[0] !== "/" && trimmed[0] !== "!") return null;

  const parts = trimmed.slice(1).trim().split(/\s+/).filter(Boolean);
  const name = parts.shift()?.toLowerCase();
  switch (name) {
    case "bind":
    case "unbind":
    case "list":
    case "help":
    case "stop":
      return { name, args: parts };
    default:
      return null;
  }
}

export type IgnoreReason =
  | "unauthorized"
  | "main-timeline"
  | "unbound-thread"
  | "other-session"
  | "edit";

export type RouteDecision =
  | {
      kind: "command";
      command: BridgeCommand;
      thread?: ThreadRef;
      binding?: BridgeBinding;
    }
  | { kind: "forward"; thread: ThreadRef; binding: BridgeBinding }
  | { kind: "ignore"; reason: IgnoreReason; thread?: ThreadRef };

export interface InboundRoutingInput {
  roomId: string;
  content: string;
  threadRootId?: string;
  authorized: boolean;
  ownSessionId: string;
  binding?: BridgeBinding;
  isEdit?: boolean;
}

/**
 * Pure routing decision. Order matters:
 *   edits -> authorization -> commands -> thread shape -> binding -> owner.
 */
export function routeInbound(input: InboundRoutingInput): RouteDecision {
  const thread = input.threadRootId
    ? { roomId: input.roomId, rootEventId: input.threadRootId }
    : undefined;

  if (input.isEdit) return { kind: "ignore", reason: "edit", thread };
  if (!input.authorized) return { kind: "ignore", reason: "unauthorized", thread };

  const command = parseBridgeCommand(input.content);
  if (command) {
    return { kind: "command", command, thread, binding: input.binding };
  }

  if (!thread) return { kind: "ignore", reason: "main-timeline" };
  if (!input.binding) return { kind: "ignore", reason: "unbound-thread", thread };
  if (input.binding.sessionId !== input.ownSessionId) {
    return { kind: "ignore", reason: "other-session", thread };
  }
  return { kind: "forward", thread, binding: input.binding };
}

/** Reasons that earn a single quiet hint per room and process. */
const HINT_REASONS: ReadonlySet<IgnoreReason> = new Set([
  "main-timeline",
  "unbound-thread",
]);

export class HintLimiter {
  private seen = new Set<string>();

  /** True exactly once per room for the lifetime of this instance. */
  claim(roomId: string): boolean {
    if (this.seen.has(roomId)) return false;
    this.seen.add(roomId);
    return true;
  }
}

export function hintText(ownSessionId: string): string {
  return (
    `ℹ️ This bridge forwards only messages inside threads bound to session \`${ownSessionId}\`. ` +
    "Create a thread, then send `/bind` there. `/list` shows current bindings. " +
    "This hint is sent once per room."
  );
}

function displayTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 19) + "Z";
}

/**
 * Markdown table consumed by the existing Matrix renderer. Every live bridge
 * session is listed, bound or not, plus any binding whose owner is gone so a
 * stale row is visible rather than silently hidden.
 */
export function formatBindingList(
  bindings: BridgeBinding[],
  opts: {
    ownSessionId: string;
    /** Live bridge sessions from the presence registry. */
    sessions?: Array<{ sessionId: string }>;
    isSessionLive?: (sessionId: string) => boolean;
  }
): string {
  const bound = new Map(bindings.map((b) => [b.sessionId, b]));
  const sessionIds = new Set<string>([
    ...bound.keys(),
    ...(opts.sessions ?? []).map((s) => s.sessionId),
  ]);
  if (sessionIds.size === 0) {
    return "No bridge sessions are registered yet.";
  }

  const lines = [
    "**Bridge sessions**",
    "",
    "| Session id | Bound thread | Room | Last activity | Status |",
    "|---|---|---|---|---|",
  ];
  for (const id of [...sessionIds].sort()) {
    const b = bound.get(id);
    const root = b
      ? `\`${b.rootEventId}\`${b.rootRedacted ? " (root redacted)" : ""}`
      : "—";
    const room = b ? `\`${b.roomId}\`` : "—";
    const activity = b ? displayTime(b.lastActivity) : "—";
    const inPresence = opts.sessions?.some((s) => s.sessionId === id) ?? false;
    const live =
      id === opts.ownSessionId || inPresence || opts.isSessionLive?.(id) === true;
    const status =
      id === opts.ownSessionId ? "✅ this instance" : live ? "running" : "not running";
    lines.push(`| \`${id}\` | ${root} | ${room} | ${activity} | ${status} |`);
  }
  return lines.join("\n");
}

export function formatThreadHelp(ownSessionId: string): string {
  return [
    "**Thread commands**",
    "",
    `This bridge instance serves session \`${ownSessionId}\`. Only messages inside threads bound to it are forwarded.`,
    "",
    "• `/bind [session-id]` — Bind this thread to a session (default: this one)",
    "• `/unbind` — Unbind this thread",
    "• `/list` — List every running bridge session and its thread binding",
    "• `/stop` — Interrupt this thread's turn",
    "• `/help` — Show this help",
    "",
    "Commands are never forwarded to the agent.",
  ].join("\n");
}

/** Chat context for a turn; the thread root decides where replies land. */
export interface RoutedRemoteChat extends PendingRemoteChat {
  threadRootId?: string;
}

export interface ThreadRouterDeps {
  ownSessionId: string;
  registry: BindingRegistry;
  /** Persist the current registry; called after every mutation. */
  persist: () => void;
  /** Re-read other sessions' rows before a command reply. */
  refreshBindings?: () => void;
  /** Whether another session id still owns a running bridge process. */
  isSessionLive?: (sessionId: string) => boolean;
  /** Live bridge sessions for `/list`, including sessions without a binding. */
  listSessions?: () => Array<{ sessionId: string }>;
  /**
   * Cross-process election for commands with no owning thread (e.g. /list in
   * the main timeline). Returns true for exactly one instance per event id.
   */
  claimCommand?: (eventId: string) => boolean;
  /** Send text, threaded when threadRootId is set. */
  send: (
    transport: string,
    roomId: string,
    text: string,
    threadRootId?: string
  ) => Promise<void>;
  stopTyping: (transport: string, roomId: string) => void;
  notify: (level: "info" | "warning" | "error", message: string) => void;
  isIdle: () => boolean;
  abort: () => void;
  getPendingChat: () => RoutedRemoteChat | null;
  setPendingChat: (chat: RoutedRemoteChat | null) => void;
  /** Hand a message to the agent. Only called for forwarded messages. */
  forward: (message: ExternalMessage) => void | Promise<void>;
  now?: () => Date;
}

/**
 * Stateful shell around `routeInbound`. Kept small on purpose: every decision
 * it makes is either a pure function above or a callback supplied by index.ts.
 */
export class ThreadRouter {
  private hints = new HintLimiter();

  constructor(private deps: ThreadRouterDeps) {}

  async handle(message: ExternalMessage): Promise<void> {
    const { registry } = this.deps;
    const thread = message.threadRootId
      ? { roomId: message.chatId, rootEventId: message.threadRootId }
      : undefined;
    const binding = thread ? registry.get(thread.roomId, thread.rootEventId) : undefined;

    const decision = routeInbound({
      roomId: message.chatId,
      content: message.content,
      threadRootId: message.threadRootId,
      authorized: true,
      ownSessionId: this.deps.ownSessionId,
      binding,
    });

    if (decision.kind === "ignore") {
      if (HINT_REASONS.has(decision.reason) && this.hints.claim(message.chatId)) {
        await this.deps
          .send(
            message.transport,
            message.chatId,
            hintText(this.deps.ownSessionId),
            message.threadRootId
          )
          .catch((err) =>
            this.deps.notify("warning", `Failed to send hint: ${(err as Error).message}`)
          );
      }
      return;
    }

    if (decision.kind === "command") {
      await this.handleCommand(decision.command, message, decision.thread, decision.binding);
      return;
    }

    const now = this.deps.now ? this.deps.now() : new Date();
    registry.touch(decision.thread.roomId, decision.thread.rootEventId, now);
    this.deps.persist();
    this.deps.setPendingChat({
      chatId: message.chatId,
      transport: message.transport,
      username: message.username,
      messageId: message.messageId,
      threadRootId: decision.thread.rootEventId,
    });
    await this.deps.forward(message);
  }

  private reply(
    message: ExternalMessage,
    thread: ThreadRef | undefined,
    text: string
  ): Promise<void> {
    return this.deps.send(message.transport, message.chatId, text, thread?.rootEventId);
  }

  private async handleCommand(
    command: BridgeCommand,
    message: ExternalMessage,
    thread: ThreadRef | undefined,
    binding: BridgeBinding | undefined
  ): Promise<void> {
    this.deps.refreshBindings?.();

    // Commands with no owning thread have no session to answer them. Elect one
    // process per event so several instances do not reply in unison. `/bind`
    // handles its own election below: an explicit session id selects the target
    // instance, while the no-argument form and errors need one elected answerer.
    if (
      !binding &&
      command.name !== "bind" &&
      this.deps.claimCommand?.(message.messageId) === false
    ) {
      return;
    }

    switch (command.name) {
      case "bind": {
        const [targetId, ...extra] = command.args;
        const targetLive =
          !targetId ||
          (this.deps.listSessions?.().some((s) => s.sessionId === targetId) ??
            false);
        const elect = () =>
          this.deps.claimCommand?.(message.messageId) !== false;

        if (extra.length > 0) {
          // Answer a malformed command once: from the named session when it is
          // this instance, otherwise from one elected instance.
          if (targetId === this.deps.ownSessionId || (!targetLive && elect())) {
            await this.reply(
              message,
              thread,
              "`/bind` takes an optional session id: `/bind` or `/bind <session-id>`."
            );
          }
          return;
        }
        if (targetId && targetId !== this.deps.ownSessionId) {
          // Another instance owns that id and will answer. If no live bridge
          // session has it, one elected instance explains the miss.
          if (!targetLive && this.deps.listSessions && elect()) {
            await this.reply(
              message,
              thread,
              `No running bridge session has id \`${targetId}\`. Run \`/list\` to see session ids.`
            );
          }
          return;
        }
        if (!targetId) {
          // No explicit target: the owner of an existing binding answers; a
          // dead owner's thread, or an unbound thread, is claimed by one
          // instance so several processes do not all bind themselves.
          const existing = thread
            ? this.deps.registry.get(thread.roomId, thread.rootEventId)
            : undefined;
          if (existing) {
            if (
              existing.sessionId !== this.deps.ownSessionId &&
              this.deps.isSessionLive?.(existing.sessionId)
            ) {
              return;
            }
            if (
              existing.sessionId !== this.deps.ownSessionId &&
              !elect()
            ) {
              return;
            }
          } else if (!elect()) {
            return;
          }
        }
        if (!thread) {
          await this.reply(
            message,
            undefined,
            "`/bind` must be sent inside a Matrix thread. Create a thread first, then run `/bind` there."
          );
          return;
        }
        const current = this.deps.registry.get(thread.roomId, thread.rootEventId);
        if (current?.sessionId === this.deps.ownSessionId) {
          await this.reply(
            message,
            thread,
            `Already bound to \`${this.deps.ownSessionId}\`. Send messages in this thread; \`/unbind\` here to detach.`
          );
          return;
        }
        if (current && this.deps.isSessionLive?.(current.sessionId)) {
          await this.reply(
            message,
            thread,
            `This thread is already bound to running session \`${current.sessionId}\`. Send \`/unbind\` there first.`
          );
          return;
        }
        const input = {
          roomId: thread.roomId,
          rootEventId: thread.rootEventId,
          sessionId: this.deps.ownSessionId,
          boundBy: message.userId,
          now: this.deps.now ? this.deps.now() : new Date(),
        };
        const result = current
          ? this.deps.registry.takeOver(input)
          : this.deps.registry.bind(input);
        if (!result.ok) {
          // The liveness checks above should make this unreachable; if another
          // instance won the race, its binding stands.
          await this.reply(
            message,
            thread,
            "This thread was bound by another session while this command ran."
          );
          return;
        }
        this.deps.persist();
        const prefix = result.redirectedFrom
          ? `↪️ Moved this session's binding from thread \`${result.redirectedFrom.rootEventId}\` to this thread. `
          : current
            ? `⚠️ Rebound this thread from inactive session \`${current.sessionId}\` to \`${this.deps.ownSessionId}\`. `
            : `✅ Bound this thread to session \`${this.deps.ownSessionId}\`. `;
        await this.reply(
          message,
          thread,
          prefix +
            "Messages here now reach the agent; `/unbind` detaches it. This instance will not forward anything outside bound threads."
        );
        return;
      }

      case "unbind": {
        if (!thread) {
          await this.reply(
            message,
            undefined,
            "`/unbind` must be sent inside the thread you want to detach."
          );
          return;
        }
        const current = this.deps.registry.get(thread.roomId, thread.rootEventId);
        if (!current) {
          await this.reply(message, thread, "This thread is not bound.");
          return;
        }
        if (
          current.sessionId !== this.deps.ownSessionId &&
          this.deps.isSessionLive?.(current.sessionId)
        ) {
          // The live owning instance answers.
          return;
        }
        const removed =
          current.sessionId === this.deps.ownSessionId
            ? this.deps.registry.unbind(
                thread.roomId,
                thread.rootEventId,
                this.deps.ownSessionId
              )
            : {
                ok: true as const,
                binding: this.deps.registry.remove(
                  thread.roomId,
                  thread.rootEventId
                )!,
              };
        if (!removed.ok) return;
        this.deps.persist();

        let aborted = false;
        const pending = this.deps.getPendingChat();
        if (
          pending &&
          pending.chatId === thread.roomId &&
          pending.threadRootId === thread.rootEventId
        ) {
          if (!this.deps.isIdle()) {
            this.deps.abort();
            aborted = true;
          }
          this.deps.setPendingChat(null);
        }
        await this.reply(
          message,
          thread,
          `🔓 Unbound this thread. Messages here are ignored.` +
            (aborted ? " The active turn was interrupted." : "")
        );
        return;
      }

      case "list": {
        if (binding && binding.sessionId !== this.deps.ownSessionId) {
          // The owning instance answers; avoids duplicate replies.
          return;
        }
        await this.reply(
          message,
          thread,
          formatBindingList(this.deps.registry.all(), {
            ownSessionId: this.deps.ownSessionId,
            sessions: this.deps.listSessions?.(),
            isSessionLive: this.deps.isSessionLive,
          })
        );
        return;
      }

      case "help": {
        if (binding && binding.sessionId !== this.deps.ownSessionId) return;
        await this.reply(message, thread, formatThreadHelp(this.deps.ownSessionId));
        return;
      }

      case "stop": {
        if (!thread) {
          await this.reply(
            message,
            undefined,
            "`/stop` works inside a thread bound to this instance."
          );
          return;
        }
        if (!binding) {
          await this.reply(message, thread, "This thread is not bound; nothing is running here.");
          return;
        }
        if (binding.sessionId !== this.deps.ownSessionId) {
          if (this.deps.isSessionLive?.(binding.sessionId)) return;
          await this.reply(
            message,
            thread,
            `This thread is owned by inactive session \`${binding.sessionId}\`. Send \`/bind\` to take it over.`
          );
          return;
        }
        if (!this.deps.isIdle()) this.deps.abort();
        this.deps.stopTyping(message.transport, message.chatId);
        await this.reply(message, thread, "⏹️ Stopped the current turn.");
        return;
      }
    }
  }
}
