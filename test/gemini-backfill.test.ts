import assert from "node:assert/strict";
import { test } from "node:test";
import { describeGeminiRun, geminiQueue, listPageChanged, mergeGeminiConversation, robotPauseMs } from "../src/gemini-backfill.ts";
import type { NormalizedMessage, StoredConversation } from "../src/types.ts";

const message = (sourceId: string, createdAt: number, role: NormalizedMessage["role"] = "user"): NormalizedMessage => ({
  sourceId,
  parentSourceId: null,
  role,
  content: sourceId,
  createdAt,
  model: null,
});

test("queues new and changed chats, newest first", () => {
  const index = {
    c_old: { title: "Old", updatedAt: 100 },
    c_same: { title: "Same", updatedAt: 200 },
    c_changed: { title: "Changed", updatedAt: 400 },
    c_new: { title: "New", updatedAt: 300 },
  };
  const known = new Map<string, number | null>([
    ["c_same", 200],
    ["c_changed", 250],
    ["c_old", null],
  ]);
  assert.deepEqual(geminiQueue(index, known), ["c_changed", "c_new", "c_old"]);
});

test("queues chats that failed before last, and leaves out ones that keep failing until they change", () => {
  const index = {
    c_failedOnce: { title: "", updatedAt: 500 },
    c_new: { title: "", updatedAt: 300 },
    c_givenUp: { title: "", updatedAt: 400 },
    c_givenUpChanged: { title: "", updatedAt: 450 },
  };
  const failed = {
    c_failedOnce: { updatedAt: 500, count: 1 },
    c_givenUp: { updatedAt: 400, count: 3 },
    c_givenUpChanged: { updatedAt: 420, count: 3 },
  };
  assert.deepEqual(geminiQueue(index, new Map(), failed), ["c_givenUpChanged", "c_new", "c_failedOnce"]);
});

test("merges a partial page load into what was stored, in time order", () => {
  const existing: StoredConversation = {
    source: "gemini",
    sourceId: "c_1",
    title: "Taxes",
    createdAt: 1000,
    updatedAt: 2000,
    url: "https://gemini.google.com/app/1",
    activeLeafSourceId: null,
    messages: [message("t1:prompt", 1000), message("rc1", 1000, "assistant"), message("t2:prompt", 2000)],
    key: "gemini:c_1",
    listedUpdatedAt: 2000,
    syncedAt: 0,
  };
  const incoming = {
    ...existing,
    title: "Untitled",
    createdAt: 2000,
    updatedAt: 3000,
    messages: [message("t2:prompt", 2000), message("rc2", 2000, "assistant"), message("t3:prompt", 3000)],
  };
  const merged = mergeGeminiConversation(existing, incoming, undefined);
  assert.deepEqual(
    merged.messages.map((m) => [m.sourceId, m.parentSourceId]),
    [
      ["t1:prompt", null],
      ["rc1", "t1:prompt"],
      ["t2:prompt", "rc1"],
      ["rc2", "t2:prompt"],
      ["t3:prompt", "rc2"],
    ],
  );
  assert.equal(merged.title, "Taxes", "keeps a known title over Untitled");
  assert.equal(merged.createdAt, 1000);
  assert.equal(merged.updatedAt, 3000);
  assert.equal(mergeGeminiConversation(existing, incoming, "Renamed").title, "Renamed", "the list's title wins");
  assert.equal(mergeGeminiConversation(undefined, incoming, undefined).messages.length, 3);
});

test("pauses automatic syncs longer after each robot check in a row, up to 6 hours", () => {
  const minutes = (strikes: number) => robotPauseMs(strikes) / 60_000;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map(minutes), [30, 60, 120, 240, 360, 360, 360]);
});

test("a list page has changes when a chat on it is new or updated since its last read", () => {
  const known = new Map<string, number | null>([
    ["c_read", 200],
    ["c_failed", null],
  ]);
  const chat = (id: string, updatedAt: number | null) => ({ id, title: id, updatedAt });
  assert.equal(listPageChanged([chat("c_read", 200)], known), false);
  assert.equal(listPageChanged([chat("c_read", 200), chat("c_new", 300)], known), true);
  assert.equal(listPageChanged([chat("c_read", 250)], known), true);
  assert.equal(listPageChanged([chat("c_failed", 100)], known), true, "a chat never read whole");
  assert.equal(listPageChanged([], known), false);
});

test("describes a Gemini run by what it read and the page loads it took", () => {
  const run = { startedAt: 0, finishedAt: 200_000, read: 40, failed: 1, pageLoads: 6, listLoads: 2, inPage: 36, switched: 30 };
  assert.equal(
    describeGeminiRun(run),
    "Last run: read 40 chats in 3 min 20 s, 6 page loads (2 for the list), 36 opened in the page (30 without a sidebar link), 1 failed.",
  );
  assert.equal(
    describeGeminiRun({ ...run, read: 1, failed: 0, finishedAt: 9_000, pageLoads: 1, listLoads: 0, inPage: 0, switched: 0 }),
    "Last run: read 1 chat in 9 s, 1 page load.",
  );
});
