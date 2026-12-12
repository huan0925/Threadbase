import assert from "node:assert/strict";
import { test } from "node:test";
import { createChatGPTClient, normalizeChatGPTConversation, type ChatGPTConversation } from "../src/providers/chatgpt.ts";
import { fakeSite, fixture } from "./helpers.ts";

const [taxesRaw, sourdoughRaw] = fixture<ChatGPTConversation[]>("chatgpt-conversations.json");
const taxes = normalizeChatGPTConversation(taxesRaw!);
const sourdough = normalizeChatGPTConversation(sourdoughRaw!);

test("maps conversation metadata", () => {
  assert.equal(taxes.source, "chatgpt");
  assert.equal(taxes.sourceId, "c0ffee00-0000-4000-8000-000000000001");
  assert.equal(taxes.title, "報稅文件整理");
  assert.equal(taxes.createdAt, 1710201600123);
  assert.equal(taxes.url, "https://chatgpt.com/c/c0ffee00-0000-4000-8000-000000000001");
});

test("skips hidden system prompts and custom instructions", () => {
  const ids = taxes.messages.map((m) => m.sourceId);
  assert.ok(!ids.includes("sys"));
  assert.ok(!ids.includes("ctx"));
  assert.equal(taxes.messages[0]?.parentSourceId, null, "first kept message reattaches to the root");
});

test("keeps every branch and records the active leaf", () => {
  assert.deepEqual(
    taxes.messages.map((m) => m.sourceId),
    ["u1", "a1", "u2a", "a2a", "u2b", "a2b"],
  );
  assert.equal(taxes.messages.find((m) => m.sourceId === "u2b")?.parentSourceId, "a1");
  assert.equal(taxes.activeLeafSourceId, "a2b");
  assert.equal(taxes.messages.find((m) => m.sourceId === "a1")?.model, "gpt-4o");
});

test("flattens multimodal parts and drops reasoning", () => {
  assert.deepEqual(
    sourdough.messages.map((m) => [m.role, m.content]),
    [
      ["user", "[image]\nIs my sourdough starter ready to bake with?"],
      ["assistant", "It has doubled and is bubbly, so it is ready. Try the float test to be sure."],
    ],
  );
  assert.equal(sourdough.messages[1]?.parentSourceId, "b1", "skipped thoughts node is bypassed");
});

test("client pages through the list with the session's bearer token", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    "/backend-api/conversations?offset=0&limit=100&order=updated": {
      items: [{ id: "a", title: "A", update_time: "2026-10-01T00:00:00.500000+00:00" }],
      total: 2,
    },
    "/backend-api/conversations?offset=1&limit=100&order=updated": {
      items: [{ id: "b", title: "B", update_time: 1700000000.25 }],
      total: 2,
    },
    "/backend-api/conversation/a": { ...taxesRaw, conversation_id: undefined, id: undefined },
  });
  const client = createChatGPTClient(site.fetch);

  const listed = [];
  for await (const summary of client.listConversations()) listed.push(summary);
  assert.deepEqual(listed, [
    { id: "a", title: "A", updatedAt: Date.parse("2026-10-01T00:00:00.500Z") },
    { id: "b", title: "B", updatedAt: 1700000000250 },
  ]);

  const conversation = await client.getConversation("a");
  assert.equal(conversation.sourceId, "a", "falls back to the requested id");
  assert.equal(conversation.messages.length, 6);
  assert.equal(site.requests.filter((r) => r.path === "/api/auth/session").length, 1, "token is reused");
  assert.ok(site.requests.slice(1).every((r) => r.headers.Authorization === "Bearer tok"));
});

test("client reports a signed-out session", async () => {
  const site = fakeSite({ "/api/auth/session": {} });
  const client = createChatGPTClient(site.fetch);
  await assert.rejects(client.listConversations()[Symbol.asyncIterator]().next(), { name: "NotLoggedInError" });
});

async function collectGroups(client: ReturnType<typeof createChatGPTClient>) {
  const groups: { name: string; optional: boolean; ids: string[] | string }[] = [];
  for await (const group of client.listConversationGroups!()) {
    try {
      const ids: string[] = [];
      for await (const summary of group.conversations) ids.push(summary.id);
      groups.push({ name: group.name, optional: group.optional, ids });
    } catch (error) {
      groups.push({ name: group.name, optional: group.optional, ids: `error: ${(error as Error).message}` });
    }
  }
  return groups;
}

async function collectGroupsStrict(client: ReturnType<typeof createChatGPTClient>) {
  for await (const group of client.listConversationGroups!()) for await (const _ of group.conversations);
}

const LIST = "/backend-api/conversations?offset=0&limit=100&order=updated";
const ARCHIVED = (offset: number) => `/backend-api/conversations?offset=${offset}&limit=100&order=updated&is_archived=true`;
const SIDEBAR = "/backend-api/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0";

test("lists the main chats, then archived chats, then each project's chats", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    [LIST]: { items: [{ id: "m1", title: "Main", update_time: 1700000001 }], total: 1 },
    [ARCHIVED(0)]: { items: [{ id: "a1", title: "Old", update_time: 1700000000 }], total: 2 },
    [ARCHIVED(1)]: { items: [{ id: "a2", title: "Older", update_time: 1690000000 }], total: 2 },
    [SIDEBAR]: {
      items: [
        { gizmo: { id: "g-p-aaa", display: { name: "搬家" } } },
        // Some versions nest the project one level deeper.
        { gizmo: { gizmo: { id: "g-p-bbb", display: { name: "報稅" } } } },
      ],
      cursor: null,
    },
    "/backend-api/gizmos/g-p-aaa/conversations?cursor=0": {
      items: [{ id: "p1", title: "Movers", update_time: "2026-11-01T00:00:00.000000+00:00" }],
      cursor: "c2",
    },
    "/backend-api/gizmos/g-p-aaa/conversations?cursor=c2": {
      items: [{ id: "p2", title: "Boxes", update_time: 1690000000 }],
      cursor: null,
    },
    "/backend-api/gizmos/g-p-bbb/conversations?cursor=0": { items: [{ id: "p3", title: "Receipts" }], cursor: "" },
  });
  const client = createChatGPTClient(site.fetch);

  assert.deepEqual(await collectGroups(client), [
    { name: "chats", optional: false, ids: ["m1"] },
    { name: "archived chats", optional: true, ids: ["a1", "a2"] },
    { name: "Projects", optional: true, ids: ["p1", "p2"] },
    { name: "Projects", optional: true, ids: ["p3"] },
  ]);
  assert.ok(site.requests.slice(1).every((r) => r.headers.Authorization === "Bearer tok"));

  const projectSummaries = [];
  for await (const group of client.listConversationGroups!()) {
    if (group.name !== "Projects") continue;
    for await (const summary of group.conversations) projectSummaries.push(summary);
  }
  assert.deepEqual(projectSummaries[0], { id: "p1", title: "Movers", updatedAt: Date.parse("2026-11-01T00:00:00Z") });
  assert.deepEqual(projectSummaries[2], { id: "p3", title: "Receipts", updatedAt: null });
});

test("follows the sidebar's cursor and stops when a cursor repeats", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    [LIST]: { items: [], total: 0 },
    [ARCHIVED(0)]: { items: [], total: 0 },
    [SIDEBAR]: { items: [{ gizmo: { id: "g-p-aaa" } }], cursor: "s2" },
    [`${SIDEBAR}&cursor=s2`]: { items: [{ gizmo: { id: "g-p-bbb" } }], cursor: "s2" },
    "/backend-api/gizmos/g-p-aaa/conversations?cursor=0": { items: [{ id: "p1" }], cursor: "x" },
    // A misbehaving list that keeps returning the same cursor must not loop forever.
    "/backend-api/gizmos/g-p-aaa/conversations?cursor=x": { items: [{ id: "p2" }], cursor: "x" },
    "/backend-api/gizmos/g-p-bbb/conversations?cursor=0": { items: [], cursor: "more" },
  });
  const groups = await collectGroups(createChatGPTClient(site.fetch));
  assert.deepEqual(groups.slice(2), [
    { name: "Projects", optional: true, ids: ["p1", "p2"] },
    { name: "Projects", optional: true, ids: [] },
  ]);
  assert.equal(site.requests.filter((r) => r.path.startsWith("/backend-api/gizmos/snorlax")).length, 2);
  assert.ok(!site.requests.some((r) => r.path.endsWith("cursor=more")), "an empty page ends the list");
});

test("an unreadable project list is reported as one failing Projects list", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    [LIST]: { items: [], total: 0 },
    [ARCHIVED(0)]: 404,
    [SIDEBAR]: 404,
  });
  assert.deepEqual(await collectGroups(createChatGPTClient(site.fetch)), [
    { name: "chats", optional: false, ids: [] },
    { name: "archived chats", optional: true, ids: "error: ChatGPT returned HTTP 404 for /backend-api/conversations" },
    { name: "Projects", optional: true, ids: "error: ChatGPT returned HTTP 404 for /backend-api/gizmos/snorlax/sidebar" },
  ]);
});

test("signing out while reading the project list stops the listing", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    [LIST]: { items: [], total: 0 },
    [ARCHIVED(0)]: { items: [], total: 0 },
    [SIDEBAR]: 401,
  });
  const client = createChatGPTClient(site.fetch);
  await assert.rejects(collectGroupsStrict(client), { name: "NotLoggedInError" });
});

test("a page that answers with the cursor it was asked for isn't read twice", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    [LIST]: { items: [], total: 0 },
    [ARCHIVED(0)]: { items: [], total: 0 },
    [SIDEBAR]: { items: [{ gizmo: { id: "g-p-aaa" } }], cursor: null },
    "/backend-api/gizmos/g-p-aaa/conversations?cursor=0": { items: [{ id: "p1" }], cursor: "0" },
  });
  const groups = await collectGroups(createChatGPTClient(site.fetch));
  assert.deepEqual(groups[2], { name: "Projects", optional: true, ids: ["p1"] });
  assert.equal(site.requests.filter((r) => r.path.includes("g-p-aaa")).length, 1);
});

test("projects from sidebar pages read before a failing page are still synced", async () => {
  const site = fakeSite({
    "/api/auth/session": { accessToken: "tok" },
    [LIST]: { items: [], total: 0 },
    [ARCHIVED(0)]: { items: [], total: 0 },
    [SIDEBAR]: { items: [{ gizmo: { id: "g-p-aaa" } }], cursor: "s2" },
    [`${SIDEBAR}&cursor=s2`]: 404,
    "/backend-api/gizmos/g-p-aaa/conversations?cursor=0": { items: [{ id: "p1" }], cursor: null },
  });
  const groups = await collectGroups(createChatGPTClient(site.fetch));
  assert.deepEqual(groups.slice(2), [
    { name: "Projects", optional: true, ids: ["p1"] },
    { name: "Projects", optional: true, ids: "error: ChatGPT returned HTTP 404 for /backend-api/gizmos/snorlax/sidebar" },
  ]);
});
