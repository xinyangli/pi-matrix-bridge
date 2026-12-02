import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Single-instance connection guard.
 *
 * Two layers:
 *  1. global flag  — catches same-process re-entrant calls (e.g. sub-agents
 *                    spawned inside the same Node.js process, same PID).
 *  2. PID lock file — catches separate-process duplicates (e.g. sub-agents
 *                    launched as child processes with different PIDs).
 */

const LOCK_PATH = path.join(os.homedir(), ".pi", "matrix-bridge.lock");

/**
 * One lock per pi session id, so separate omp processes can bridge different
 * sessions at the same time. No id keeps the historical global lock
 * (single-instance deployments and tests).
 */
function lockPathFor(sessionId?: string): string {
  const name = sessionId?.trim();
  if (!name) return LOCK_PATH;
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return path.join(os.homedir(), ".pi", `matrix-bridge-${safe}.lock`);
}

const g = global as any;
if (!g.__matrixBridgeInstanceId) {
  g.__matrixBridgeInstanceId = Math.random().toString(36).slice(2);
}
const instanceId: string = g.__matrixBridgeInstanceId;

export function acquireLock(sessionId?: string): boolean {
  // Layer 1: same-process guard via a global flag
  if (g.__matrixBridgeConnected && g.__matrixBridgeOwner !== instanceId) {
    return false;
  }

  const lockPath = lockPathFor(sessionId);

  // Layer 2: cross-process guard via PID lock file
  try {
    if (fs.existsSync(lockPath)) {
      const raw = fs.readFileSync(lockPath, "utf-8").trim().split(":");
      const pid = parseInt(raw[0], 10);
      const owner = raw[1] ?? "";
      if (!Number.isNaN(pid) && pid === process.pid && owner !== instanceId) {
        return false;
      }
      if (!Number.isNaN(pid) && pid !== process.pid) {
        try {
          process.kill(pid, 0); // throws if process does not exist
          return false; // another live process holds the lock
        } catch {
          // stale lock from a dead process — overwrite below
        }
      }
    }
    const configDir = path.join(os.homedir(), ".pi");
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(lockPath, `${process.pid}:${instanceId}`, { mode: 0o600 });
  } catch {
    // lock file mechanics failed — fall through, global flag is still set below
  }

  g.__matrixBridgeConnected = true;
  g.__matrixBridgeOwner = instanceId;
  return true;
}

/** Whether another live process holds this session's connection lock. */
export function isSessionLocked(sessionId?: string): boolean {
  const lockPath = lockPathFor(sessionId);
  try {
    if (!fs.existsSync(lockPath)) return false;
    const raw = fs.readFileSync(lockPath, "utf-8").trim().split(":");
    const pid = parseInt(raw[0], 10);
    if (Number.isNaN(pid)) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(sessionId?: string): void {
  if (g.__matrixBridgeOwner !== instanceId) return;
  g.__matrixBridgeConnected = false;
  g.__matrixBridgeOwner = undefined;
  const lockPath = lockPathFor(sessionId);
  try {
    if (fs.existsSync(lockPath)) {
      const raw = fs.readFileSync(lockPath, "utf-8").trim().split(":");
      const pid = parseInt(raw[0], 10);
      const owner = raw[1] ?? "";
      if (pid === process.pid && owner === instanceId) {
        fs.unlinkSync(lockPath);
      }
    }
  } catch {
    // ignore
  }
}
