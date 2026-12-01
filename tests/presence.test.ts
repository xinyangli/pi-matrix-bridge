import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import {
  listSessions,
  registerSession,
  unregisterSession,
} from "../src/presence";

it("registers live sessions, drops dead ones, and ignores a foreign pid on unregister", () => {
  const dir = mkdtempSync(join(tmpdir(), "matrix-bridge-presence-"));
  try {
    registerSession("s1", dir, 1001, new Date("2026-01-01T00:00:00Z"));
    registerSession("s2", dir, 1002, new Date("2026-01-01T00:00:00Z"));

    const live = listSessions(dir, (pid) => pid === 1001);
    assert.deepEqual(live.map((s) => s.sessionId), ["s1"]);
    assert.equal(readdirSync(dir).length, 1, "dead session file is removed");

    // A different process must not remove the live session's presence.
    unregisterSession("s1", dir, 999);
    assert.equal(listSessions(dir, () => true).length, 1);

    unregisterSession("s1", dir, 1001);
    assert.equal(listSessions(dir, () => true).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("re-registering the same session keeps its start time", () => {
  const dir = mkdtempSync(join(tmpdir(), "matrix-bridge-presence-"));
  try {
    registerSession("s1", dir, 1001, new Date("2026-01-01T00:00:00Z"));
    registerSession("s1", dir, 1001, new Date("2026-01-01T01:00:00Z"));
    const [session] = listSessions(dir, () => true);
    assert.equal(session.startedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(session.lastSeen, "2026-01-01T01:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
