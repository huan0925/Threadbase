import { sendToBackground, type GeminiInstruction, type GeminiOpened } from "../messages.ts";
import {
  chatTurns,
  isSignedIn,
  LIST_TOKEN_KEY,
  listChats,
  nextListToken,
  normalizeGeminiConversation,
  parseBatchResponse,
  pauseMs,
  RPC_LIST_CHATS,
  RPC_READ_CHAT,
  SYNC_TAB_PARAM,
} from "../providers/gemini.ts";
import {
  BRIDGE_SOURCE,
  isBridgeMessage,
  PAGE_STATS_ATTRIBUTE,
  type CapturedCall,
  type PageStats,
  type ReplayRequest,
} from "./gemini-bridge.ts";

/**
 * Gemini content script. Receives the page's own list and read calls from
 * gemini-page.ts and passes the chats to the background worker. In the sync
 * tab, it also follows the background's instructions (see gemini-backfill.ts).
 */

const LIST_TIMEOUT_MS = 20_000;
const CHAT_TIMEOUT_MS = 25_000;
/** sessionStorage key for the list pages the sync tab already asked for, so paging can't loop. */
const LIST_PAGES_KEY = "threadbase:gemini-list-pages";
const MAX_LIST_PAGES = 100;
/**
 * Pauses before opening the next chat, so a sync reads at a person's pace:
 * longer before a full page load, which costs dozens of requests. They vary
 * within these bounds rather than tick at a fixed rhythm.
 */
const inPagePause = () => pauseMs(2000, 4000);
const loadPause = () => pauseMs(5000, 8000);
/**
 * A chat the sidebar doesn't link to is first opened by switching the
 * address in the page, which Gemini's router follows like a step back in
 * history. If its read doesn't come in this long, the chat's page is loaded
 * instead; after a few such misses (kept per tab, so per run), switching stops.
 */
const SWITCH_TIMEOUT_MS = 10_000;
const SWITCH_MISSES_KEY = "threadbase:gemini-switch-misses";
const MAX_SWITCH_MISSES = 2;

/** The sync tab's mode ("enlarge" or "plain") this page was loaded with, if it's the sync tab. */
const loadedMode = new URLSearchParams(location.search).get(SYNC_TAB_PARAM);
const readChats = new Set<string>();
let listedAt = 0;
/** The latest chat list's next-page token. */
let listToken: string | null = null;
/** Whether the latest list page holds chats to read, as the background judged it. */
let listChanged: Promise<boolean> = Promise.resolve(true);
/** Gemini refused a call Threadbase rewrote (larger pages or a list page). */
let rewriteRefused = false;
/** How many rewritten calls Gemini refused, so a chat's step only counts refusals made after it began. */
let refusals = 0;

/** Problems parsing captured responses, for the diagnosis shown when a sync finds no chats. */
let parseError = "";

function onCaptured(call: CapturedCall): void {
  for (const rpcid of call.rpcids) {
    if (rpcid !== RPC_LIST_CHATS && rpcid !== RPC_READ_CHAT) continue;
    let payload: unknown;
    try {
      payload = parseBatchResponse(call.text, rpcid);
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
      // Gemini refused the page's call; if Threadbase rewrote it, that's why.
      if (call.modified) {
        rewriteRefused = true;
        refusals++;
      }
      continue;
    }
    if (rpcid === RPC_LIST_CHATS) {
      const listed = sendToBackground<{ changed: boolean } | null>({ type: "gemini-listed", chats: listChats(payload) });
      // Paging follows the load's first list call, the one that carries the
      // page token (see gemini-page.ts), not any later list the page makes.
      if (listedAt === 0) {
        listToken = nextListToken(payload);
        listChanged = listed.then((reply) => reply?.changed ?? true, () => true);
      } else {
        listed.catch(() => {});
      }
      listedAt = Date.now();
      continue;
    }
    // Each turn starts with [chatId, responseId], so the chat id needs no request body.
    const turns = chatTurns(payload);
    const id = turns.map((turn) => (Array.isArray(turn[0]) ? turn[0][0] : null)).find((v) => typeof v === "string");
    if (typeof id !== "string") continue;
    const conversation = normalizeGeminiConversation(id, "", turns);
    if (conversation.messages.length === 0) continue;
    void sendToBackground({ type: "gemini-captured", conversation })
      .then(() => readChats.add(id))
      .catch(() => {});
  }
}

/** Why no chats were listed, in terms of what the page did. */
function diagnosis(): string {
  let stats: PageStats | null = null;
  try {
    stats = JSON.parse(document.documentElement.getAttribute(PAGE_STATS_ATTRIBUTE) ?? "null");
  } catch {
    // Unreadable stats; report what is known.
  }
  if (!stats) return "the page watcher isn't running; reload the Gemini tab";
  const problem = stats.lastError || parseError;
  return (
    `page made ${stats.batchCalls} calls, ${stats.chatCalls} for chats, ${stats.captured} read` +
    (problem ? `; ${problem}` : "")
  );
}

window.addEventListener("message", (event) => {
  if (event.source === window && isBridgeMessage<CapturedCall>(event.data, "captured")) onCaptured(event.data);
});
// Calls the page made before this script loaded.
window.postMessage({ source: BRIDGE_SOURCE, type: "replay" } satisfies ReplayRequest, location.origin);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; !condition() && Date.now() < deadline; ) await sleep(250);
}

/** The page's own link to a chat, if its chat list shows it. */
function chatLink(id: string): HTMLAnchorElement | null {
  const path = `/app/${id.replace(/^c_/, "")}`;
  return [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/app/"]')].find(
    (link) => new URL(link.href, location.href).pathname === path,
  ) ?? null;
}

/** Waits for a chat's read; `since` is the refusal count when its step began (0 on a fresh page). */
async function capture(id: string, opened: GeminiOpened, since = 0): Promise<void> {
  await waitFor(() => readChats.has(id) || refusals > since, CHAT_TIMEOUT_MS);
  return follow(
    await sendToBackground<GeminiInstruction>({
      type: "gemini-step-done",
      id,
      ok: readChats.has(id),
      enlargeFailed: refusals > since,
      opened,
    }),
  );
}

/**
 * Opens a chat the sidebar doesn't link to without loading a page: switches
 * the address and lets Gemini's router follow it, as on a step back in
 * history. Returns false if the chat's read didn't come in (nothing to undo:
 * the caller loads the page at the new address).
 */
async function switchTo(id: string, url: string, since: number): Promise<boolean> {
  const target = new URL(url);
  history.pushState(null, "", target.pathname + target.search);
  window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  const answered = () => readChats.has(id) || refusals > since;
  await waitFor(answered, SWITCH_TIMEOUT_MS);
  if (answered()) return true;
  sessionStorage.setItem(SWITCH_MISSES_KEY, String(switchMisses() + 1));
  return false;
}

function switchMisses(): number {
  return Number(sessionStorage.getItem(SWITCH_MISSES_KEY) ?? "0");
}

/**
 * In a full sync, asks for the chat list's next page by reloading: the page's
 * own first list call then carries the token (see gemini-page.ts). Stops at
 * the list's end ("end") or, with `stopWhenUnchanged`, after a page with
 * nothing to read, or when paging can't go on ("stopped").
 */
async function loadNextListPage(stopWhenUnchanged: boolean): Promise<"loading" | "end" | "stopped"> {
  const requested = JSON.parse(sessionStorage.getItem(LIST_PAGES_KEY) ?? "[]") as string[];
  const atEnd = listedAt > 0 && !rewriteRefused && !listToken;
  const unchanged = stopWhenUnchanged && !(await listChanged);
  if (atEnd || unchanged || !listToken || rewriteRefused || requested.includes(listToken) || requested.length >= MAX_LIST_PAGES) {
    sessionStorage.removeItem(LIST_PAGES_KEY);
    sessionStorage.removeItem(LIST_TOKEN_KEY);
    return atEnd ? "end" : "stopped";
  }
  sessionStorage.setItem(LIST_PAGES_KEY, JSON.stringify([...requested, listToken]));
  sessionStorage.setItem(LIST_TOKEN_KEY, listToken);
  await sleep(loadPause());
  location.reload();
  return "loading";
}

async function follow(instruction: GeminiInstruction): Promise<void> {
  switch (instruction.action) {
    case "list": {
      await waitFor(() => listedAt > 0 || rewriteRefused, LIST_TIMEOUT_MS);
      let reachedEnd = listedAt > 0 && !rewriteRefused && !listToken;
      if (instruction.allPages) {
        const paged = await loadNextListPage(instruction.stopWhenUnchanged);
        if (paged === "loading") return;
        reachedEnd = paged === "end";
      }
      sessionStorage.removeItem(LIST_PAGES_KEY);
      sessionStorage.removeItem(LIST_TOKEN_KEY);
      return follow(
        await sendToBackground<GeminiInstruction>({
          type: "gemini-list-done",
          enlargeFailed: rewriteRefused,
          diagnosis: listedAt > 0 ? null : diagnosis(),
          reachedEnd,
        }),
      );
    }
    case "capture":
      return capture(instruction.id, "load");
    case "navigate": {
      // Opening the chat from the page's own chat list loads just that chat,
      // like a person clicking it; a full page load costs dozens of requests.
      // A different mode (enlarging turned off) only takes effect on a fresh load.
      // Without a link, switching the address in the page usually does the same.
      const sameMode = new URL(instruction.url).searchParams.get(SYNC_TAB_PARAM) === loadedMode;
      const id = sameMode ? instruction.id : null;
      const link = id ? chatLink(id) : null;
      if (id && link) {
        await sleep(inPagePause());
        const since = refusals;
        link.click();
        return capture(id, "click", since);
      }
      if (id && switchMisses() < MAX_SWITCH_MISSES) {
        await sleep(inPagePause());
        const since = refusals;
        if (await switchTo(id, instruction.url, since)) return capture(id, "switch", since);
      }
      await sleep(loadPause());
      location.assign(instruction.url);
      return;
    }
    case "none":
    case "done":
      return;
  }
}

const signedIn = isSignedIn([...document.scripts].map((script) => script.textContent ?? "").join("\n"));
void sendToBackground<GeminiInstruction>({ type: "gemini-ready", signedIn }).then(follow, () => {});
