import assert from "node:assert/strict";
import { test } from "node:test";
import { getJson, NotLoggedInError } from "../src/providers/http.ts";
import { syncProvider, type ConversationSummary, type ProviderClient, type SyncTarget } from "../src/sync.ts";
import type { NormalizedConversation } from "../src/types.ts";
import { fakeSite } from "./helpers.ts";

function conversation(id: string): NormalizedConversation {
  return {
    source: "chatgpt",
    sourceId: id,
    title: id,
    createdAt: null,
    updatedAt: null,
    url: `https://chatgpt.com/c/${id}`,
    activeLeafSourceId: null,
    messages: [],
  };
}

function fakeClient(summaries: ConversationSummary[], failing: string[] = []) {
  const fetched: string[] = [];
  let listedCount = 0;
  const client: ProviderClient = {
    source: "chatgpt",
    async *listConversations() {
      for (const summary of summaries) {
        listedCount++;
        yield summary;
      }
    },
    async getConversation(id) {
      fetched.push(id);
      if (failing.includes(id)) throw new Error("boom");
      return conversation(id);
    },
  };
  return { client, fetched, listedCount: () => listedCount };
}

function memoryTarget(initial: [string, number | null][] = []) {
  const stored = new Map(initial);
  const progress: { done: number; total: number }[] = [];
  const target: SyncTarget = {
    known: async () => new Map(stored),
    save: async (c, listedUpdatedAt) => void stored.set(c.sourceId, listedUpdatedAt),
    progress: (p) => void progress.push(p),
  };
  return { target, stored, progress };
}

const summaries = (n: number, updatedAt = (i: number) => i): ConversationSummary[] =>
  Array.from({ length: n }, (_, i) => ({ id: `c${i}`, title: `c${i}`, updatedAt: updatedAt(i) }));

test("first sync downloads everything", async () => {
  const { client, fetched } = fakeClient(summaries(3));
  const { target, stored, progress } = memoryTarget();
  assert.deepEqual(await syncProvider(client, target, { mode: "full" }), { listed: 3, fetched: 3, failed: 0 });
  assert.deepEqual(fetched, ["c0", "c1", "c2"]);
  assert.deepEqual([...stored], [["c0", 0], ["c1", 1], ["c2", 2]]);
  assert.deepEqual(progress.at(-1), { done: 3, total: 3 });
});

test("later syncs only download new and changed conversations", async () => {
  const { client, fetched } = fakeClient(summaries(4, (i) => (i === 1 ? 100 : i)));
  const { target } = memoryTarget([["c0", 0], ["c1", 1], ["c2", 2]]);
  const result = await syncProvider(client, target, { mode: "full" });
  assert.deepEqual(result, { listed: 4, fetched: 2, failed: 0 });
  assert.deepEqual(fetched, ["c1", "c3"]);
});

test("quick sync stops listing after a run of unchanged conversations", async () => {
  const all = summaries(100);
  const known = all.slice(2).map((s): [string, number | null] => [s.id, s.updatedAt]);
  const { client, fetched, listedCount } = fakeClient(all);
  const { target } = memoryTarget(known);
  const result = await syncProvider(client, target, { mode: "quick" });
  assert.deepEqual(fetched, ["c0", "c1"]);
  assert.equal(result.listed, 22);
  assert.equal(listedCount(), 22);
});

test("a failed conversation is skipped and retried next time", async () => {
  const { client } = fakeClient(summaries(3), ["c1"]);
  const { target, stored } = memoryTarget();
  assert.deepEqual(await syncProvider(client, target, { mode: "full" }), { listed: 3, fetched: 2, failed: 1 });
  assert.ok(!stored.has("c1"));
});

test("a signed-out session stops the sync", async () => {
  const { client } = fakeClient(summaries(3));
  client.getConversation = async () => {
    throw new NotLoggedInError("ChatGPT");
  };
  const { target } = memoryTarget();
  await assert.rejects(syncProvider(client, target, { mode: "full" }), { name: "NotLoggedInError" });
});

test("getJson retries rate limits and server errors, then gives up", async () => {
  const site = fakeSite({ "/flaky": (attempt: number) => (attempt < 3 ? 429 : { ok: 1 }), "/down": 503, "/gone": 404 });
  const options = { fetch: site.fetch, site: "Test", retryDelayMs: 1 };
  assert.deepEqual(await getJson("https://x.test/flaky", options), { ok: 1 });
  await assert.rejects(getJson("https://x.test/down", options), /Test returned HTTP 503 for \/down/);
  assert.equal(site.requests.filter((r) => r.path === "/down").length, 4);
  await assert.rejects(getJson("https://x.test/gone", options), /HTTP 404/);
  assert.equal(site.requests.filter((r) => r.path === "/gone").length, 1, "client errors aren't retried");
});

function groupedClient(groups: { name: string; optional?: boolean; items: ConversationSummary[] | Error }[]) {
  const fetched: string[] = [];
  const listed: string[] = [];
  const client: ProviderClient = {
    source: "chatgpt",
    async *listConversations() {
      throw new Error("listConversationGroups should be used");
    },
    async *listConversationGroups() {
      for (const group of groups) {
        yield {
          name: group.name,
          optional: group.optional ?? false,
          conversations: (async function* () {
            if (group.items instanceof Error) throw group.items;
            for (const summary of group.items) {
              listed.push(`${group.name}/${summary.id}`);
              yield summary;
            }
          })(),
        };
      }
    },
    async getConversation(id) {
      fetched.push(id);
      return conversation(id);
    },
  };
  return { client, fetched, listed };
}

const ids = (prefix: string, n: number, updatedAt = 1): ConversationSummary[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, title: `${prefix}${i}`, updatedAt }));

test("a client with several lists syncs all of them", async () => {
  const { client, fetched } = groupedClient([
    { name: "chats", items: ids("m", 2) },
    { name: "archived chats", optional: true, items: ids("a", 1) },
    { name: "Projects", optional: true, items: ids("p", 2) },
  ]);
  const { target } = memoryTarget();
  const result = await syncProvider(client, target, { mode: "full" });
  assert.deepEqual(result, { listed: 5, fetched: 5, failed: 0 }, "no incomplete field when nothing was missed");
  assert.deepEqual(fetched, ["m0", "m1", "a0", "p0", "p1"]);
});

test("quick sync counts unchanged chats per list, so later lists are still read", async () => {
  const main = ids("m", 50);
  const archived = [...ids("new-a", 1, 9), ...ids("a", 30)];
  const project = [...ids("new-p", 1, 9), ...ids("p", 30)];
  const known = [...main, ...ids("a", 30), ...ids("p", 30)].map((s): [string, number | null] => [s.id, s.updatedAt]);
  const { client, fetched, listed } = groupedClient([
    { name: "chats", items: main },
    { name: "archived chats", optional: true, items: archived },
    { name: "Projects", optional: true, items: project },
  ]);
  const { target } = memoryTarget(known);
  const result = await syncProvider(client, target, { mode: "quick" });
  assert.deepEqual(fetched, ["new-a0", "new-p0"]);
  assert.equal(listed.filter((l) => l.startsWith("chats/")).length, 20, "main list stops after 20 unchanged");
  assert.equal(listed.filter((l) => l.startsWith("archived chats/")).length, 21);
  assert.equal(listed.filter((l) => l.startsWith("Projects/")).length, 21);
  assert.equal(result.listed, 62);
});

test("a chat listed in more than one list is downloaded and saved once", async () => {
  const { client, fetched } = groupedClient([
    { name: "chats", items: ids("c", 2) },
    { name: "Projects", optional: true, items: [{ id: "c1", title: "c1", updatedAt: 1 }, { id: "p0", title: "p0", updatedAt: 1 }] },
    { name: "Projects", optional: true, items: [{ id: "p0", title: "p0", updatedAt: 1 }] },
  ]);
  const { target, stored } = memoryTarget();
  const saves: string[] = [];
  const save = target.save;
  target.save = async (c, at) => {
    saves.push(c.sourceId);
    await save(c, at);
  };
  const result = await syncProvider(client, target, { mode: "full" });
  assert.deepEqual(fetched, ["c0", "c1", "p0"]);
  assert.deepEqual(saves, ["c0", "c1", "p0"]);
  assert.equal(stored.size, 3);
  assert.equal(result.listed, 3, "duplicates aren't counted as listed");
});

test("an unreadable optional list is reported while the rest still syncs", async () => {
  const { client, fetched } = groupedClient([
    { name: "chats", items: ids("m", 2) },
    { name: "archived chats", optional: true, items: new Error("ChatGPT returned HTTP 500") },
    { name: "Projects", optional: true, items: new Error("HTTP 404") },
    { name: "Projects", optional: true, items: ids("p", 1) },
    { name: "Projects", optional: true, items: new Error("HTTP 404") },
  ]);
  const { target } = memoryTarget();
  const result = await syncProvider(client, target, { mode: "full" });
  assert.deepEqual(fetched, ["m0", "m1", "p0"]);
  assert.deepEqual(result, { listed: 3, fetched: 3, failed: 0, incomplete: ["archived chats", "Projects"] });
});

test("chats listed before an optional list fails are still saved", async () => {
  const { client, fetched } = groupedClient([{ name: "chats", items: ids("m", 1) }]);
  const base = client.listConversationGroups!.bind(client);
  client.listConversationGroups = async function* () {
    yield* base();
    yield {
      name: "archived chats",
      optional: true,
      conversations: (async function* () {
        yield { id: "a0", title: "a0", updatedAt: 1 };
        throw new Error("HTTP 500 on page 2");
      })(),
    };
  };
  const { target } = memoryTarget();
  const result = await syncProvider(client, target, { mode: "full" });
  assert.deepEqual(fetched, ["m0", "a0"]);
  assert.deepEqual(result.incomplete, ["archived chats"]);
});

test("a failing required list still fails the sync", async () => {
  const { client } = groupedClient([{ name: "chats", items: new Error("HTTP 500") }]);
  const { target } = memoryTarget();
  await assert.rejects(syncProvider(client, target, { mode: "full" }), /HTTP 500/);
});

test("signing out during an optional list still stops the sync", async () => {
  const { client } = groupedClient([
    { name: "chats", items: ids("m", 1) },
    { name: "archived chats", optional: true, items: new NotLoggedInError("ChatGPT") },
  ]);
  const { target } = memoryTarget();
  await assert.rejects(syncProvider(client, target, { mode: "full" }), { name: "NotLoggedInError" });
});

test("in quick sync, chats already seen in an earlier list count as unchanged", async () => {
  const main = ids("m", 30);
  // A project whose chats are all in the main list too: quick sync shouldn't read it to the end.
  const project = ids("m", 30);
  const known = main.map((s): [string, number | null] => [s.id, s.updatedAt]);
  const { client, listed } = groupedClient([
    { name: "chats", items: [...ids("new", 1, 9), ...main] },
    { name: "Projects", optional: true, items: project },
  ]);
  const { target } = memoryTarget(known);
  await syncProvider(client, target, { mode: "quick" });
  assert.equal(listed.filter((l) => l.startsWith("Projects/")).length, 20);
});
