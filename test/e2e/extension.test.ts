import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";
import type { SyncStatus } from "../../src/messages.ts";
import type { ChatGPTConversation } from "../../src/providers/chatgpt.ts";
import type { ClaudeConversation } from "../../src/providers/claude.ts";
import { batchexecuteBody, fixture } from "../helpers.ts";

/**
 * Loads the built extension (dist/) into Chromium and points chatgpt.com,
 * claude.ai and gemini.google.com at a local HTTPS server playing all three. Host-level redirection
 * (rather than Playwright request routing) also covers tabs the extension
 * opens itself.
 */

const dist = fileURLToPath(new URL("../../dist", import.meta.url));
const chatgptConversations = fixture<ChatGPTConversation[]>("chatgpt-conversations.json");
const claudeConversations = fixture<ClaudeConversation[]>("claude-conversations.json");
const geminiChat = fixture<unknown[]>("gemini-chat.json");

const fakeSites = {
  chatgptLoggedIn: true,
  claudeLoggedIn: true,
  chatgpt: [...chatgptConversations],
  /** Archived ChatGPT chats (left out of the main list). */
  chatgptArchived: [] as ChatGPTConversation[],
  /** ChatGPT Projects: id → chats in it. */
  chatgptProjects: {} as Record<string, ChatGPTConversation[]>,
  /** Makes ChatGPT's project sidebar fail. */
  chatgptProjectsFail: false,
  /** Page sizes the Gemini page's list and read calls asked for, in order. */
  geminiPageSizes: [] as number[],
  /** Makes Gemini refuse page sizes above the page's defaults. */
  geminiRejectEnlarged: false,
  /** Page tokens the Gemini page's list calls asked for (null for the first page). */
  geminiListTokens: [] as (string | null)[],
  /** How many chats the Gemini sidebar links to, from the top of the list. */
  geminiSidebar: Infinity,
  /** Whether the Gemini page opens a chat when its address is switched (a popstate), like the real router. */
  geminiFollowsSwitch: true,
  /** Gemini page loads (the app or a chat), counted by the server. */
  geminiPageLoads: 0,
  /** Holds Gemini's chat reads unanswered, like a page stuck behind a robot check. */
  geminiStallReads: false,
};
/** Gemini reads held while geminiStallReads is on. */
const stalledReads: ServerResponse[] = [];

let server: Server;
let context: BrowserContext;
let worker: Worker;
let extensionId: string;

before(async () => {
  const certDir = mkdtempSync(join(tmpdir(), "threadbase-cert-"));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=threadbase-test",
    "-addext", "subjectAltName=DNS:chatgpt.com,DNS:claude.ai,DNS:gemini.google.com",
    "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"),
  ], { stdio: "ignore" });
  server = createServer(
    { key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) },
    async (request, response) => {
      const url = new URL(request.url ?? "/", `https://${request.headers.host}`);
      let body = "";
      for await (const chunk of request) body += chunk;
      const reply: Reply =
        url.hostname === "claude.ai"
          ? serveClaude(url)
          : url.hostname === "gemini.google.com"
            ? serveGemini(url, body, request.headers)
            : serveChatGPT(url, request.headers.authorization);
      if ("hang" in reply) {
        stalledReads.push(response);
      } else if ("text" in reply) {
        response.writeHead(200, { "content-type": "application/json" }).end(reply.text);
      } else if ("html" in reply) {
        response.writeHead(200, { "content-type": "text/html" }).end(reply.html);
      } else {
        response.writeHead(reply.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(reply.json ?? {}));
      }
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "threadbase-e2e-")), {
    channel: "chromium",
    ignoreHTTPSErrors: true,
    args: [
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      `--host-resolver-rules=MAP chatgpt.com 127.0.0.1:${port}, MAP claude.ai 127.0.0.1:${port}, MAP gemini.google.com 127.0.0.1:${port}`,
      "--ignore-certificate-errors",
      "--no-proxy-server",
    ],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  extensionId = new URL(worker.url()).host;
  // The manifest's key fixes the ID wherever the folder is, so updates keep the saved chats.
  assert.equal(extensionId, "hlmoblnhhckpedpbdggkelclbpfpddog");
  // DEBUG_E2E=1 prints page console output and page errors.
  if (process.env.DEBUG_E2E) {
    context.on("page", (page) => {
      page.on("console", (message) => console.log(`[${page.url()}] ${message.text()}`));
      page.on("pageerror", (error) => console.log(`[${page.url()}] error: ${error.message}`));
    });
  }
});

after(async () => {
  await context?.close();
  server?.close();
});

type Reply = { html: string } | { text: string } | { hang: true } | { status?: number; json?: unknown };

function serveChatGPT(url: URL, authorization: string | undefined): Reply {
  const authorized = authorization === "Bearer test-token";
  if (url.pathname === "/api/auth/session") {
    return { json: fakeSites.chatgptLoggedIn ? { accessToken: "test-token" } : {} };
  }
  const listItem = (c: ChatGPTConversation) => ({ id: c.conversation_id, title: c.title, update_time: c.update_time });
  if (url.pathname === "/backend-api/conversations") {
    if (!authorized) return { status: 401 };
    // One conversation per page, to exercise pagination.
    const offset = Number(url.searchParams.get("offset"));
    const list = url.searchParams.get("is_archived") === "true" ? fakeSites.chatgptArchived : fakeSites.chatgpt;
    return { json: { items: list.slice(offset, offset + 1).map(listItem), total: list.length } };
  }
  if (url.pathname === "/backend-api/gizmos/snorlax/sidebar") {
    if (!authorized) return { status: 401 };
    if (fakeSites.chatgptProjectsFail) return { status: 404 };
    const items = Object.keys(fakeSites.chatgptProjects).map((id) => ({ gizmo: { id, display: { name: id } } }));
    return { json: { items, cursor: null } };
  }
  const project = url.pathname.match(/^\/backend-api\/gizmos\/([^/]+)\/conversations$/);
  if (project) {
    if (!authorized) return { status: 401 };
    // One conversation per page, to exercise cursor paging.
    const chats = fakeSites.chatgptProjects[project[1]!] ?? [];
    const at = Number(url.searchParams.get("cursor") ?? "0");
    return { json: { items: chats.slice(at, at + 1).map(listItem), cursor: at + 1 < chats.length ? String(at + 1) : null } };
  }
  const detail = url.pathname.match(/^\/backend-api\/conversation\/(.+)$/);
  if (detail) {
    if (!authorized) return { status: 401 };
    const all = [...fakeSites.chatgpt, ...fakeSites.chatgptArchived, ...Object.values(fakeSites.chatgptProjects).flat()];
    const conversation = all.find((c) => c.conversation_id === detail[1]);
    return conversation ? { json: conversation } : { status: 404 };
  }
  return { html: "<title>ChatGPT (fake)</title><p>fake chatgpt.com</p>" };
}

function serveClaude(url: URL): Reply {
  if (url.pathname.startsWith("/api/") && !fakeSites.claudeLoggedIn) return { status: 403 };
  if (url.pathname === "/api/organizations") return { json: [{ uuid: "org-1", capabilities: ["chat"] }] };
  if (url.pathname === "/api/organizations/org-1/chat_conversations") {
    return { json: claudeConversations.map((c) => ({ uuid: c.uuid, name: c.name, updated_at: c.updated_at })) };
  }
  const detail = url.pathname.match(/^\/api\/organizations\/org-1\/chat_conversations\/(.+)$/);
  if (detail) {
    const conversation = claudeConversations.find((c) => c.uuid === detail[1]);
    return conversation ? { json: conversation } : { status: 404 };
  }
  return { html: "<title>Claude (fake)</title><p>fake claude.ai</p>" };
}

/**
 * The fake Gemini behaves like the real one where it matters to Threadbase:
 * the page's own scripts list chats (MaZiqc) on load and read the open chat
 * (hNvQHb), and the server answers only calls the page built (a stand-in
 * header added by the page's code).
 */
function geminiTurn(id: string, turn: string, prompt: string, reply: string, seconds: number) {
  return [[id, `r_${turn}`], null, [[prompt]], [[[`rc_${turn}`, [reply]]]], [seconds, 0]];
}

const geminiChats: { id: string; title: string; updatedAt: [number, number]; payload: unknown }[] = [
  { id: "c_aaaa1111bbbb2222", title: "報稅文件", updatedAt: [1792301486, 535038000], payload: geminiChat },
];

function serveGemini(url: URL, body: string, headers: Record<string, string | string[] | undefined>): Reply {
  if (url.pathname === "/_/BardChatUi/data/batchexecute") {
    const form = new URLSearchParams(body);
    const [[[rpcid, argsJson]]] = JSON.parse(form.get("f.req")!) as [[[string, string]]];
    const args = JSON.parse(argsJson) as unknown[];
    const reject = () => ({ text: `)]}'\n\n${JSON.stringify([["wrb.fr", rpcid, null, null, null, [13], "generic"]])}\n` });
    if (headers["x-built-by-page"] !== "1" || form.get("at") !== "xsrf-live") return reject();
    if (rpcid === "MaZiqc") {
      const count = args[0] as number;
      const token = args[1] as string | null;
      fakeSites.geminiPageSizes.push(count);
      fakeSites.geminiListTokens.push(token);
      if (fakeSites.geminiRejectEnlarged && count > 35) return reject();
      // Like a real server, pages are capped (here at 2 chats) whatever the count.
      const offset = token ? Number(token.replace("page-", "")) : 0;
      const end = offset + Math.min(count, 2);
      const items = geminiChats.slice(offset, end).map((c) => [c.id, c.title, null, null, null, c.updatedAt]);
      const next = end < geminiChats.length ? `page-${end}` : null;
      return { text: batchexecuteBody(rpcid, [null, next, items]) };
    }
    if (rpcid === "hNvQHb") {
      if (fakeSites.geminiStallReads) return { hang: true };
      fakeSites.geminiPageSizes.push(args[1] as number);
      if (fakeSites.geminiRejectEnlarged && (args[1] as number) > 10) return reject();
      const chat = geminiChats.find((c) => c.id === args[0]);
      return chat ? { text: batchexecuteBody(rpcid, chat.payload) } : reject();
    }
    return reject();
  }
  if (url.pathname.startsWith("/app")) fakeSites.geminiPageLoads++;
  const sidebar = geminiChats.slice(0, fakeSites.geminiSidebar);
  return {
    html: `<title>Gemini (fake)</title>
<script>WIZ_global_data={"SNlM0e":"xsrf-test","cfb2h":"bl-test","FdrFJe":"-1"}</script>
<nav id="chats">${sidebar.map((c) => `<a href="/app/${c.id.slice(2)}">${c.title}</a>`).join("")}</nav>
<script>
  WIZ_global_data.SNlM0e = "xsrf-live";
  const url = (rpcid) => "/_/BardChatUi/data/batchexecute?rpcids=" + rpcid + "&rt=c";
  const body = (rpcid, args) =>
    "f.req=" + encodeURIComponent(JSON.stringify([[[rpcid, JSON.stringify(args), null, "generic"]]])) +
    "&at=" + encodeURIComponent(WIZ_global_data.SNlM0e);
  const headers = { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8", "x-built-by-page": "1" };

  // The two calls use different transports, as a real page's might.
  const xhr = new XMLHttpRequest();
  xhr.open("POST", url("MaZiqc"));
  xhr.responseType = "arraybuffer";
  for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
  xhr.send(body("MaZiqc", [35, null, [null, null, 1, null, null, null, null, null, null, 1]]));

  function read(id) {
    fetch(new Request(url("hNvQHb"), { method: "POST", headers, body: body("hNvQHb", ["c_" + id, 10, null, 1, [0], [4], null, 1]) }));
  }
  const open = location.pathname.startsWith("/app/") ? location.pathname.split("/")[2] : null;
  if (open) read(open);
  // Like the real app, the chat list opens chats in the page, without a reload.
  document.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link) return;
    event.preventDefault();
    history.pushState({}, "", link.getAttribute("href"));
    read(link.getAttribute("href").split("/")[2]);
  });
  // Like the real router, it follows the address on popstate (back and forward).
  addEventListener("popstate", () => {
    if (!${fakeSites.geminiFollowsSwitch}) return;
    const id = location.pathname.startsWith("/app/") ? location.pathname.split("/")[2] : null;
    if (id) read(id);
  });
</script>`,
  };
}

async function status(source: string): Promise<Partial<SyncStatus>> {
  return worker.evaluate(
    async (key) => ((await chrome.storage.local.get(key))[key] ?? {}) as Partial<SyncStatus>,
    `status:${source}`,
  );
}

async function waitForStatus(
  source: string,
  predicate: (status: Partial<SyncStatus>) => boolean,
  timeoutMs = 20_000,
): Promise<Partial<SyncStatus>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await status(source);
    if (predicate(current)) return current;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${source} status; last: ${JSON.stringify(current)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function openPopup(): Promise<Page> {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  return popup;
}

async function resultTitles(popup: Page, query: string): Promise<string[]> {
  await popup.fill("#query", query);
  await popup.waitForTimeout(300);
  return popup.locator(".result-title").allTextContents();
}

test("visiting each site syncs its whole history automatically", async () => {
  const chatgpt = await context.newPage();
  await chatgpt.goto("https://chatgpt.com/");
  const chatgptStatus = await waitForStatus("chatgpt", (s) => typeof s.lastSuccessAt === "number");
  assert.deepEqual(chatgptStatus.lastResult, { listed: 2, fetched: 2, failed: 0 });
  assert.equal(chatgptStatus.error, null);

  const claude = await context.newPage();
  await claude.goto("https://claude.ai/");
  const claudeStatus = await waitForStatus("claude", (s) => typeof s.lastSuccessAt === "number");
  assert.deepEqual(claudeStatus.lastResult, { listed: 2, fetched: 2, failed: 0 });

  // Gemini: the user's tab only lists chats; a sync tab opens to read them.
  const gemini = await context.newPage();
  await gemini.goto("https://gemini.google.com/app");
  const geminiStatus = await waitForStatus("gemini", (s) => typeof s.lastSuccessAt === "number");
  assert.deepEqual(geminiStatus.lastResult, { listed: 1, fetched: 1, failed: 0 });
  // The user's tab lists 35; the sync tab lists 100, then opens the chat from
  // its list in the page and reads 100 turns.
  assert.deepEqual(fakeSites.geminiPageSizes, [35, 100, 100], "the sync tab asks for larger pages");
  await gemini.waitForTimeout(500);
  assert.equal(context.pages().filter((p) => p.url().startsWith("https://gemini.google.com")).length, 1, "sync tab closed");

  await chatgpt.close();
  await claude.close();
  await gemini.close();
});

test("the popup searches across services", async () => {
  const popup = await openPopup();
  await popup.waitForSelector("text=Search 5 conversations");

  assert.deepEqual(await resultTitles(popup, "房貸"), ["報稅文件", "報稅文件整理"], "Gemini's chat is newer");
  // SCREENSHOT_DIR=… npm run test:e2e saves what the popup looks like.
  if (process.env.SCREENSHOT_DIR) await popup.screenshot({ path: join(process.env.SCREENSHOT_DIR, "popup.png") });
  assert.deepEqual(await resultTitles(popup, "pg_trgm ilike"), ["Postgres index for search"]);
  assert.deepEqual(await resultTitles(popup, "nothing-matches-this"), []);
  await popup.waitForSelector("text=No matches.");

  const rows = await popup.locator(".source-row .status").allTextContents();
  assert.match(rows[0]!, /^2 chats · synced just now$/);
  assert.match(rows[1]!, /^2 chats · synced just now$/);
  assert.match(rows[2]!, /^1 chat · synced just now$/);
  await popup.close();
});

test("the saved copy shows the active branch with matches highlighted", async () => {
  const popup = await openPopup();
  assert.deepEqual(await resultTitles(popup, "扣除"), ["報稅文件整理"]);
  const [viewer] = await Promise.all([context.waitForEvent("page"), popup.click("text=Saved copy")]);
  await viewer.waitForSelector(".message");

  const text = await viewer.locator("#viewer").innerText();
  assert.match(text, /房貸利息可以扣除嗎/);
  assert.doesNotMatch(text, /那房貸呢/, "abandoned branch is hidden");
  assert.ok((await viewer.locator("mark").count()) > 0);
  await viewer.close();
  await popup.close();
});

test("a backup can be downloaded and restored", async () => {
  const popup = await openPopup();
  const [data] = await Promise.all([context.waitForEvent("page"), popup.click("text=Back up & restore")]);
  await popup.close();
  await data.waitForSelector("text=5 conversations saved in this browser.");

  const [download] = await Promise.all([data.waitForEvent("download"), data.click("#export-json")]);
  assert.match(download.suggestedFilename(), /^threadbase-\d{4}-\d{2}-\d{2}\.json$/);
  const backupPath = join(mkdtempSync(join(tmpdir(), "threadbase-backup-")), download.suggestedFilename());
  await download.saveAs(backupPath);
  const [markdown] = await Promise.all([data.waitForEvent("download"), data.click("#export-md")]);
  assert.match(markdown.suggestedFilename(), /\.md$/);

  // Lose everything, then restore it from the file.
  await data.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("threadbase");
        request.onsuccess = () => {
          const transaction = request.result.transaction("conversations", "readwrite");
          transaction.objectStore("conversations").clear();
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
        };
      }),
  );
  await data.reload();
  await data.waitForSelector("text=0 conversations saved in this browser.");
  await data.setInputFiles("#import-file", backupPath);
  await data.waitForSelector("text=Added 5 conversations, updated 0, kept 0 you already had.");
  await data.waitForSelector("text=5 conversations saved in this browser.");

  // Importing the same file again changes nothing.
  await data.setInputFiles("#import-file", backupPath);
  await data.waitForSelector("text=Added 0 conversations, updated 0, kept 5 you already had.");
  if (process.env.SCREENSHOT_DIR) await data.screenshot({ path: join(process.env.SCREENSHOT_DIR, "backup.png") });
  await data.close();

  const restored = await openPopup();
  assert.deepEqual(await resultTitles(restored, "房貸"), ["報稅文件", "報稅文件整理"]);
  await restored.close();
});

test("Sync opens the site in a background tab, syncs new chats and closes it", async () => {
  fakeSites.chatgpt.push({
    ...chatgptConversations[1]!,
    conversation_id: "c0ffee00-0000-4000-8000-000000000003",
    title: "壽司店推薦",
    update_time: 1720000000,
  });
  const popup = await openPopup();
  const before = await status("chatgpt");
  await popup.locator(".source-row", { hasText: "ChatGPT" }).locator("button").click();

  const after = await waitForStatus("chatgpt", (s) => s.lastSuccessAt !== before.lastSuccessAt && !s.running);
  assert.deepEqual(after.lastResult, { listed: 3, fetched: 1, failed: 0 }, "only the new chat is downloaded");
  await popup.waitForSelector("text=Search 6 conversations");
  assert.deepEqual(await resultTitles(popup, "壽司"), ["壽司店推薦"]);

  await popup.waitForTimeout(500);
  const open = context.pages().map((p) => p.url());
  assert.ok(!open.some((url) => url.startsWith("https://chatgpt.com")), `background tab was closed; open: ${open}`);
  await popup.close();
});

test("Gemini falls back to the page's own page sizes when larger ones are refused", async () => {
  geminiChats.unshift({
    id: "c_bbbb2222cccc3333",
    title: "週末去哪",
    updatedAt: [1792400000, 0],
    payload: [[geminiTurn("c_bbbb2222cccc3333", "w1", "週末去哪玩？", "可以去陽明山走走。", 1792400000)], null, null, []],
  });
  fakeSites.geminiRejectEnlarged = true;
  fakeSites.geminiPageSizes = [];
  const popup = await openPopup();
  const before = await status("gemini");
  await popup.locator(".source-row", { hasText: "Gemini" }).locator("button").click();

  const after = await waitForStatus("gemini", (s) => s.lastSuccessAt !== before.lastSuccessAt && !s.running);
  assert.deepEqual(after.lastResult, { listed: 2, fetched: 1, failed: 0 }, "only the new chat is read");
  // Refused list of 100, then a fresh plain load lists 35 and opens the chat in the page.
  assert.deepEqual(fakeSites.geminiPageSizes, [100, 35, 10], "retried with the page's defaults");
  assert.deepEqual(await resultTitles(popup, "陽明山"), ["週末去哪"]);
  await popup.close();
});

test("a full Gemini sync pages through the whole chat list", async () => {
  geminiChats.push({
    id: "c_cccc3333dddd4444",
    title: "舊的食譜",
    updatedAt: [1700000000, 0],
    payload: [[geminiTurn("c_cccc3333dddd4444", "o1", "番茄炒蛋怎麼做？", "先炒蛋，再加番茄。", 1700000000)], null, null, []],
  });
  fakeSites.geminiListTokens = [];
  // As if no sync had listed every chat yet (the first sync, or one cut short).
  await worker.evaluate(() => chrome.storage.local.set({ "gemini:listedToEnd": false }));
  const popup = await openPopup();
  const before = await status("gemini");
  await popup.locator(".source-row", { hasText: "Gemini" }).locator("button").click();

  const after = await waitForStatus("gemini", (s) => s.lastSuccessAt !== before.lastSuccessAt && !s.running, 40_000);
  assert.deepEqual(after.lastResult, { listed: 3, fetched: 1, failed: 0 }, "the chat on page 2 is found and read");
  assert.deepEqual(fakeSites.geminiListTokens, [null, "page-2"], "reloads for the next page, then stops");
  assert.deepEqual(await resultTitles(popup, "番茄"), ["舊的食譜"]);
  assert.equal(await localValue("gemini:listedToEnd"), true);
  await popup.close();
});

async function localValue(key: string): Promise<unknown> {
  return worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
}

async function syncGeminiFromPopup(popup: Page, timeoutMs = 40_000): Promise<Partial<SyncStatus>> {
  const before = await status("gemini");
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: "start-sync", source: "gemini" }));
  return waitForStatus("gemini", (s) => s.lastSuccessAt !== before.lastSuccessAt && !s.running, timeoutMs);
}

function addGeminiChat(id: string, title: string, seconds: number, prompt: string, reply: string): void {
  geminiChats.unshift({
    id,
    title,
    updatedAt: [seconds, 0],
    payload: [[geminiTurn(id, id.slice(2, 6), prompt, reply, seconds)], null, null, []],
  });
}

test("a later full Gemini sync stops paging at the first page with nothing new", async () => {
  fakeSites.geminiListTokens = [];
  const popup = await openPopup();
  const after = await syncGeminiFromPopup(popup);
  assert.deepEqual(after.lastResult, { listed: 3, fetched: 0, failed: 0 });
  assert.deepEqual(fakeSites.geminiListTokens, [null], "page 1 had nothing new, so page 2 isn't loaded");
  await popup.close();
});

test("Gemini opens a chat the sidebar doesn't show without loading its page", async () => {
  fakeSites.geminiSidebar = 0;
  fakeSites.geminiPageLoads = 0;
  addGeminiChat("c_ffff6666aaaa7777", "露營清單", 1792600000, "露營要帶什麼？", "帳篷、睡袋和頭燈。");
  const popup = await openPopup();
  const after = await syncGeminiFromPopup(popup);
  assert.equal(after.lastResult?.fetched, 1);
  // Page 1 had the new chat, so page 2 is listed too; then the chat opens in the page.
  assert.equal(fakeSites.geminiPageLoads, 2, "only the two list pages were loaded");
  const run = (await localValue("gemini:lastRun")) as Record<string, number>;
  assert.deepEqual(
    [run.read, run.pageLoads, run.listLoads, run.inPage, run.switched],
    [1, 2, 2, 1, 1],
  );
  assert.deepEqual(await resultTitles(popup, "頭燈"), ["露營清單"]);
  const row = popup.locator(".source-row", { hasText: "Gemini" });
  await row.locator(".detail", { hasText: "Last run: read 1 chat" }).waitFor();
  await popup.close();
});

test("when the page doesn't follow the switch, Gemini loads the chat's page instead", async () => {
  fakeSites.geminiFollowsSwitch = false;
  fakeSites.geminiPageLoads = 0;
  addGeminiChat("c_gggg7777bbbb8888", "咖啡豆", 1792700000, "淺焙還是深焙？", "手沖可以先試淺焙。");
  const popup = await openPopup();
  const after = await syncGeminiFromPopup(popup, 60_000);
  assert.equal(after.lastResult?.fetched, 1);
  assert.equal(fakeSites.geminiPageLoads, 3, "two list pages, then the chat's page");
  const run = (await localValue("gemini:lastRun")) as Record<string, number>;
  assert.deepEqual([run.read, run.pageLoads, run.inPage, run.switched], [1, 3, 0, 0]);
  assert.deepEqual(await resultTitles(popup, "淺焙"), ["咖啡豆"]);
  fakeSites.geminiFollowsSwitch = true;
  fakeSites.geminiSidebar = Infinity;
  await popup.close();
});

test("Gemini reads in short runs and continues after a break", async () => {
  await worker.evaluate(() => chrome.storage.local.set({ "gemini:runLimit": 1 }));
  addGeminiChat("c_hhhh8888cccc9999", "跑步鞋", 1792800000, "跑步鞋多久換？", "大約跑 600 公里。");
  addGeminiChat("c_iiii9999dddd0000", "書單", 1792900000, "推薦科幻小說？", "可以讀《三體》。");
  const popup = await openPopup();
  const first = await syncGeminiFromPopup(popup);
  assert.equal(first.lastResult?.fetched, 1);
  assert.equal(first.lastResult?.remaining, 1, "one chat left for the next run");
  const row = popup.locator(".source-row", { hasText: "Gemini" });
  await row.locator(".detail", { hasText: "1 more chat to read" }).waitFor();
  const alarm = await worker.evaluate(() => chrome.alarms.get("gemini-continue"));
  assert.ok(alarm && alarm.scheduledTime > Date.now() + 9 * 60_000, "continues about 10 minutes later");

  // Let the break end now.
  await worker.evaluate(() => chrome.alarms.create("gemini-continue", { when: Date.now() + 100 }));
  const second = await waitForStatus("gemini", (s) => s.lastSuccessAt !== first.lastSuccessAt && !s.running);
  assert.equal(second.lastResult?.fetched, 1);
  assert.equal(second.lastResult?.remaining, undefined);
  assert.deepEqual(await resultTitles(popup, "跑步鞋"), ["跑步鞋"]);
  assert.deepEqual(await resultTitles(popup, "三體"), ["書單"]);
  await worker.evaluate(() => chrome.storage.local.remove("gemini:runLimit"));
  await popup.close();
});

test("after a robot check, automatic Gemini syncs wait, and the Sync button still runs", async () => {
  fakeSites.geminiStallReads = true;
  addGeminiChat("c_jjjj0000eeee1111", "仙人掌換盆", 1793000000, "仙人掌什麼時候換盆？", "春秋兩季最好。");
  const popup = await openPopup();
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: "start-sync", source: "gemini" }));
  // The sync tab waits on a chat Gemini doesn't answer; the watchdog finds it silent.
  await waitForStatus("gemini", (s) => s.running === true && (s.total ?? 0) > 0);
  await worker.evaluate(async () => {
    const key = "status:gemini";
    const stored = (await chrome.storage.local.get(key))[key] as object;
    await chrome.storage.local.set({ [key]: { ...stored, heartbeatAt: 1 } });
    await chrome.alarms.create("gemini-watchdog", { when: Date.now() + 100 });
  });
  await waitForStatus("gemini", (s) => s.error === "robot-check" && !s.running);
  const pause = (await localValue("gemini:robotPause")) as { strikes: number; until: number };
  assert.equal(pause.strikes, 1);
  assert.ok(pause.until > Date.now() + 29 * 60_000, "automatic syncs wait about 30 minutes");
  const alarm = await worker.evaluate(() => chrome.alarms.get("gemini-continue"));
  assert.ok(alarm && Math.abs(alarm.scheduledTime - pause.until) < 1000, "and then continue by themselves");
  await popup.locator(".source-row", { hasText: "Gemini" }).locator(".detail", { hasText: "Automatic syncs wait until" }).waitFor();

  // Unstick the page and close the tab left open for the check.
  fakeSites.geminiStallReads = false;
  for (const response of stalledReads.splice(0)) response.writeHead(500).end();
  for (const page of context.pages()) if (page.url().startsWith("https://gemini.google.com")) await page.close();

  // An early continue does nothing while paused.
  await worker.evaluate(() => chrome.alarms.create("gemini-continue", { when: Date.now() + 100 }));
  await popup.waitForTimeout(2000);
  assert.equal((await status("gemini")).running, false);
  assert.ok(!context.pages().some((p) => p.url().startsWith("https://gemini.google.com")), "no sync tab opened");

  // The user's own Sync, still offered beside Open Gemini, runs at once; a sync that gets through clears the pause.
  const blocked = await status("gemini");
  const row = popup.locator(".source-row", { hasText: "Gemini" });
  assert.deepEqual(await row.locator("button").allTextContents(), ["Open Gemini", "Sync"]);
  await row.locator("button", { hasText: "Sync" }).click();
  const after = await waitForStatus("gemini", (s) => s.lastSuccessAt !== blocked.lastSuccessAt && !s.running, 40_000);
  assert.equal(after.error, null);
  assert.equal(after.lastResult?.fetched, 1);
  assert.equal(await localValue("gemini:robotPause"), undefined);
  assert.deepEqual(await resultTitles(popup, "換盆"), ["仙人掌換盆"]);
  await popup.close();
});

test("scheduled syncs run quietly in background tabs", async () => {
  fakeSites.chatgpt.push({
    ...chatgptConversations[1]!,
    conversation_id: "c0ffee00-0000-4000-8000-000000000004",
    title: "電影推薦",
    update_time: 1730000000,
  });
  geminiChats.unshift({
    id: "c_dddd4444eeee5555",
    title: "盆栽照顧",
    updatedAt: [1792500000, 0],
    payload: [[geminiTurn("c_dddd4444eeee5555", "p1", "多肉植物多久澆水？", "大約兩週一次。", 1792500000)], null, null, []],
  });
  fakeSites.claudeLoggedIn = false;

  // Pretend the last syncs were long ago, then let the schedule fire now.
  await worker.evaluate(async () => {
    const keys = ["status:chatgpt", "status:claude", "status:gemini"];
    const statuses = await chrome.storage.local.get(keys);
    for (const key of keys) statuses[key] = { ...(statuses[key] as object), lastSuccessAt: 1 };
    await chrome.storage.local.set(statuses);
    await chrome.alarms.create("auto-sync", { when: Date.now() + 100 });
  });

  const chatgpt = await waitForStatus("chatgpt", (s) => (s.lastSuccessAt ?? 0) > 1 && !s.running, 40_000);
  assert.deepEqual(chatgpt.lastResult, { listed: 4, fetched: 1, failed: 0 });
  const gemini = await waitForStatus("gemini", (s) => (s.lastSuccessAt ?? 0) > 1 && !s.running, 40_000);
  assert.equal(gemini.lastResult?.fetched, 1, "the new Gemini chat is read");
  const claude = await waitForStatus("claude", (s) => s.error === "not-logged-in" && !s.running, 40_000);
  assert.equal(claude.lastSuccessAt, 1);

  await new Promise((r) => setTimeout(r, 500));
  const open = context.pages().map((p) => p.url());
  assert.ok(
    !open.some((url) => /chatgpt\.com|claude\.ai|gemini\.google\.com/.test(url)),
    `quiet syncs close their tabs, even signed out; open: ${open}`,
  );

  const popup = await openPopup();
  assert.deepEqual(await resultTitles(popup, "電影"), ["電影推薦"]);
  assert.deepEqual(await resultTitles(popup, "多肉"), ["盆栽照顧"]);
  assert.equal(await popup.locator("#auto-sync").inputValue(), "60", "hourly by default");
  await popup.close();
});

function chatgptChat(id: string, title: string, update_time: number, question: string): ChatGPTConversation {
  const base = chatgptConversations[1]!;
  const mapping = structuredClone(base.mapping);
  const firstUser = Object.values(mapping).find((node) => node.message?.author.role === "user");
  firstUser!.message!.content = { content_type: "text", parts: [question] };
  return { ...base, mapping, conversation_id: id, id, title, update_time };
}

test("ChatGPT archived chats and chats in Projects become searchable, each saved once", async () => {
  fakeSites.chatgptArchived.push(chatgptChat("c0ffee00-0000-4000-8000-0000000000a1", "舊的旅行計畫", 1600000000, "京都紅葉季住哪裡？"));
  const inBoth = chatgptChat("c0ffee00-0000-4000-8000-0000000000b2", "搬家清單", 1740000000, "搬家前要先停哪些帳單？");
  // ChatGPT lists some project chats in the main list too.
  fakeSites.chatgpt.push(inBoth);
  fakeSites.chatgptProjects["g-p-move"] = [
    inBoth,
    chatgptChat("c0ffee00-0000-4000-8000-0000000000b1", "搬家公司比較", 1735000000, "搬家公司怎麼估價？"),
  ];
  const popup = await openPopup();
  const before = await status("chatgpt");
  await popup.locator(".source-row", { hasText: "ChatGPT" }).locator("button").click();

  const after = await waitForStatus("chatgpt", (s) => s.lastSuccessAt !== before.lastSuccessAt && !s.running);
  // 4 main-list chats + the shared one, 1 archived, 1 more in the project; the shared one counted once.
  assert.deepEqual(after.lastResult, { listed: 7, fetched: 3, failed: 0 });
  assert.equal(after.error, null);
  assert.deepEqual(await resultTitles(popup, "紅葉"), ["舊的旅行計畫"], "archived chat is searchable");
  assert.deepEqual(await resultTitles(popup, "估價"), ["搬家公司比較"], "project chat is searchable");
  assert.deepEqual(await resultTitles(popup, "停哪些帳單"), ["搬家清單"], "a chat in two lists shows up once");
  assert.equal(await popup.locator(".source-row", { hasText: "ChatGPT" }).locator(".detail").count(), 0, "nothing was missed");

  const stored = await worker.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("threadbase");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const all = db.transaction("conversations").objectStore("conversations").getAllKeys();
          all.onsuccess = () => {
            // An open connection would block a later test from deleting the database.
            db.close();
            resolve(all.result.filter((key) => String(key).startsWith("chatgpt:")).length);
          };
        };
      }),
  );
  assert.equal(stored, 7, "4 + 1 + 1 + 1 ChatGPT chats, no duplicates");

  // Syncing again downloads nothing new and still lists each chat once.
  const again = await status("chatgpt");
  await popup.locator(".source-row", { hasText: "ChatGPT" }).locator("button").click();
  const second = await waitForStatus("chatgpt", (s) => s.lastSuccessAt !== again.lastSuccessAt && !s.running);
  assert.deepEqual(second.lastResult, { listed: 7, fetched: 0, failed: 0 });
  await popup.close();
});

test("when ChatGPT Projects can't be read, the sync still succeeds and the popup says so", async () => {
  fakeSites.chatgptProjectsFail = true;
  const popup = await openPopup();
  const before = await status("chatgpt");
  await popup.locator(".source-row", { hasText: "ChatGPT" }).locator("button").click();

  const after = await waitForStatus("chatgpt", (s) => s.lastSuccessAt !== before.lastSuccessAt && !s.running);
  assert.equal(after.error, null, "the main list still synced");
  assert.deepEqual(after.lastResult?.incomplete, ["Projects"]);
  const row = popup.locator(".source-row", { hasText: "ChatGPT" });
  await row.locator(".detail", { hasText: "Couldn't read Projects this time" }).waitFor();
  assert.match(await row.locator(".status").textContent() ?? "", /synced just now/);
  if (process.env.SCREENSHOT_DIR) await popup.screenshot({ path: join(process.env.SCREENSHOT_DIR, "popup-incomplete.png") });

  // Once Projects can be read again, the note goes away.
  fakeSites.chatgptProjectsFail = false;
  const failed = await status("chatgpt");
  await row.locator("button").click();
  const fixed = await waitForStatus("chatgpt", (s) => s.lastSuccessAt !== failed.lastSuccessAt && !s.running);
  assert.equal(fixed.lastResult?.incomplete, undefined);
  await popup.close();
});

test("a signed-out site asks the user to sign in and leaves the tab open", async () => {
  fakeSites.claudeLoggedIn = false;
  const popup = await openPopup();
  await popup.locator(".source-row", { hasText: "Claude" }).locator("button").click();

  await waitForStatus("claude", (s) => s.error === "not-logged-in" && !s.running);
  await popup.waitForSelector("text=⚠ Sign in to claude.ai");
  assert.equal(await popup.locator(".source-row", { hasText: "Claude" }).locator("button").textContent(), "Open Claude");
  assert.ok(context.pages().some((p) => p.url().startsWith("https://claude.ai")), "tab stays open for signing in");
  await popup.close();
});

test("chats saved by earlier versions become searchable after an update", async () => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/data.html`);
  // Replace the database with one in the v1 layout (conversations only).
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("threadbase");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open("threadbase", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("conversations", { keyPath: "key" }).createIndex("source", "source");
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise<void>((resolve) => {
      const transaction = db.transaction("conversations", "readwrite");
      transaction.objectStore("conversations").put({
        key: "claude:old", source: "claude", sourceId: "old", title: "Sourdough starter", createdAt: 1, updatedAt: 2,
        url: "https://claude.ai/chat/old", activeLeafSourceId: null, listedUpdatedAt: 2, syncedAt: 3,
        messages: [{ sourceId: "m1", parentSourceId: null, role: "user", content: "How often do I feed a Sourdough starter?", createdAt: null, model: null }],
      });
      transaction.oncomplete = () => resolve();
    });
    db.close();
  });
  await page.close();

  const popup = await openPopup();
  await popup.waitForSelector("text=Search 1 conversation across");
  assert.deepEqual(await resultTitles(popup, "feed sourdough"), ["Sourdough starter"]);
  await popup.waitForSelector("text=How often do I feed a Sourdough starter?");
  await popup.close();
});
