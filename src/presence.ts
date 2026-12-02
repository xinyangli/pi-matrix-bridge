import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Bridge session presence.
 *
 * Every loaded bridge extension registers its pi session id in a shared
 * directory, whether or not Matrix is connected and whether or not the session
 * owns a thread binding. `/list` reads this directory so it can show sessions
 * that are running but unbound.
 *
 * One file per session avoids cross-process read-modify-write races. Liveness is
 * the owning PID; entries from dead processes are removed lazily when the
 * directory is read, so a SIGKILL leaves at most one stale file behind.
 */

export interface BridgeSessionPresence {
  sessionId: string;
  pid: number;
  startedAt: string;
  lastSeen: string;
}

export function presenceDir(): string {
  return (
    process.env.PI_MATRIX_BRIDGE_SESSIONS_DIR ??
    path.join(os.homedir(), ".pi", "matrix-bridge-sessions")
  );
}

function fileFor(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return `${safe}-${hash}.json`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parsePresence(raw: string): BridgeSessionPresence | null {
  try {
    const value = JSON.parse(raw) as Partial<BridgeSessionPresence>;
    if (
      typeof value.sessionId !== "string" ||
      !value.sessionId ||
      typeof value.pid !== "number" ||
      !Number.isInteger(value.pid) ||
      typeof value.startedAt !== "string" ||
      typeof value.lastSeen !== "string"
    ) {
      return null;
    }
    return {
      sessionId: value.sessionId,
      pid: value.pid,
      startedAt: value.startedAt,
      lastSeen: value.lastSeen,
    };
  } catch {
    return null;
  }
}

function readPresence(file: string): BridgeSessionPresence | null {
  try {
    return parsePresence(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/** Record this session as running. Best-effort: never breaks session startup. */
export function registerSession(
  sessionId: string,
  dir = presenceDir(),
  pid = process.pid,
  now = new Date()
): void {
  if (!sessionId.trim()) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, fileFor(sessionId));
    const previous = readPresence(target);
    const startedAt =
      previous?.sessionId === sessionId && previous.pid === pid
        ? previous.startedAt
        : now.toISOString();
    const record: BridgeSessionPresence = {
      sessionId,
      pid,
      startedAt,
      lastSeen: now.toISOString(),
    };
    const tmp = path.join(
      dir,
      `${fileFor(sessionId)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    );
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Presence is informative; routing still works without it.
  }
}

/** Remove this process's presence for a session. Best-effort. */
export function unregisterSession(
  sessionId: string,
  dir = presenceDir(),
  pid = process.pid
): void {
  try {
    const file = path.join(dir, fileFor(sessionId));
    const record = readPresence(file);
    if (record?.sessionId === sessionId && record.pid === pid) {
      fs.unlinkSync(file);
    }
  } catch {
    // already gone
  }
}

/**
 * Every live bridge session, one row per session id. Dead entries are unlinked
 * as a side effect, so the directory does not accumulate crash debris.
 */
export function listSessions(
  dir = presenceDir(),
  isAlive: (pid: number) => boolean = isProcessAlive
): BridgeSessionPresence[] {
  const bySession = new Map<string, BridgeSessionPresence>();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    const record = readPresence(file);
    if (!record || !isAlive(record.pid)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // ignore
      }
      continue;
    }
    bySession.set(record.sessionId, record);
  }
  return [...bySession.values()].sort((a, b) =>
    a.sessionId.localeCompare(b.sessionId)
  );
}
