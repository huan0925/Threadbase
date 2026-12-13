import { patchStatus, serialized } from "./background-status.ts";
import { getConversation, knownUpdates, saveConversation } from "./db.ts";
import { NOT_LOGGED_IN, readStatus, ROBOT_CHECK, type GeminiInstruction, type GeminiOpened } from "./messages.ts";
import { geminiSyncUrl } from "./providers/gemini.ts";
import { decideSyncMode } from "./schedule.ts";
import type { ConversationSummary, SyncMode } from "./sync.ts";
import { conversationKey, type NormalizedConversation, type StoredConversation } from "./types.ts";

/**
 * Gemini sync, run by the background worker. Gemini only answers calls its own
 * page builds, so a sync opens a background "sync tab" and steers it: first it
 * lets the page list chats, then it opens each new or changed chat in turn,
 * and the content script reports what the page loaded. The tab asks what to do
 * next after every step, so the sync survives the worker being stopped between
 * steps. Gemini tabs the user opens are only watched passively.
 */

/** Every chat seen in a Gemini list, by id: its title and list update time. */
export type GeminiIndex = Record<string, { title: string; updatedAt: number | null }>;

interface SyncTabState {
  tabId: number;
  mode: SyncMode;
  phase: "list" | "fetch";
  /** Chats to open, newest first; `index` is the one being read. */
  queue: string[];
  index: number;
  listed: number;
  fetched: number;
  failed: number;
  /** Consecutive chats that didn't load; several in a row mean Gemini stopped answering. */
  failedInARow: number;
  /** A scheduled sync: never brings its tab forward, even to sign in or pass a robot check. */
  quiet: boolean;
  /** What the run cost, for the run report (see GeminiRun). */
  startedAt: number;
  pageLoads: number;
  listLoads: number;
  inPage: number;
  switched: number;
}

/** The last Gemini run, as shown in the popup: what it read and how many page loads it took. */
export interface GeminiRun {
  startedAt: number;
  finishedAt: number;
  read: number;
  failed: number;
  /** Every load of the sync tab: the first, list pages, and chats opened by loading their page. */
  pageLoads: number;
  /** Loads that listed chats. */
  listLoads: number;
  /** Chats opened inside the page, by a sidebar click or by switching the address. */
  inPage: number;
  /** Of those, opened by switching the address (no sidebar link). */
  switched: number;
}

/** Chats that failed to read: the list update time they failed at, and how many times. */
export type GeminiFailures = Record<string, { updatedAt: number | null; count: number }>;

/** After a robot check, automatic syncs wait until `until`; `strikes` counts checks in a row. */
export interface RobotPause {
  strikes: number;
  until: number;
}

/**
 * A sync reads chats at a person's pace (see the pauses in content/gemini.ts)
 * and stops after several failures in a row, usually Google asking "are you
 * a robot?", rather than pushing on.
 */
const MAX_FAILURES_IN_A_ROW = 3;
/** A chat that failed this often waits until it changes. */
const MAX_CHAT_FAILURES = 3;
/** A sync tab silent this long is stuck. */
const STALLED_MS = 60_000;
export const WATCHDOG_ALARM = "gemini-watchdog";
/** Continues a sync after a run's break or a robot check's pause. */
export const CONTINUE_ALARM = "gemini-continue";

/**
 * After a robot check, automatic syncs wait this long, doubling with each
 * check in a row: hitting Google again at once only brings the check back.
 */
const ROBOT_PAUSE_MS = 30 * 60_000;
const MAX_ROBOT_PAUSE_MS = 6 * 60 * 60_000;
/**
 * A run reads at most this many chats, then breaks and continues by itself:
 * short runs with breaks look less like a robot than one long run.
 */
const RUN_LIMIT = 40;
const RUN_BREAK_MS = 10 * 60_000;

const INDEX_KEY = "gemini:index";
const STATE_KEY = "gemini:syncTab";
/** Turned off once Gemini rejects enlarged page sizes, so later syncs use the page's defaults. */
const ENLARGE_KEY = "gemini:enlarge";
/** Set once a sync has listed every chat; later full syncs page only as far as there are changes. */
const LISTED_TO_END_KEY = "gemini:listedToEnd";
export const ROBOT_PAUSE_KEY = "gemini:robotPause";
/** Overrides RUN_LIMIT (tests and tuning; not in the UI). */
const RUN_LIMIT_KEY = "gemini:runLimit";
export const LAST_RUN_KEY = "gemini:lastRun";
const FAILURES_KEY = "gemini:failed";

// ---- Pure helpers ---------------------------------------------------------------

/** How long automatic syncs wait after `strikes` robot checks in a row. */
export function robotPauseMs(strikes: number): number {
  return Math.min(ROBOT_PAUSE_MS * 2 ** Math.max(0, strikes - 1), MAX_ROBOT_PAUSE_MS);
}

/**
 * Whether a list page holds a chat to read: one never read whole, or updated
 * since. Gemini lists chats by latest activity, so after a page without any,
 * older pages have none either.
 */
export function listPageChanged(chats: ConversationSummary[], known: Map<string, number | null>): boolean {
  return chats.some((chat) => !known.has(chat.id) || known.get(chat.id) !== chat.updatedAt);
}

/**
 * Chats whose list update time differs from the one recorded at their last
 * full read, newest first. Chats that failed to read since they last changed
 * come last, so they can't hold up the rest, and after MAX_CHAT_FAILURES
 * they wait until they change (a chat deleted on Gemini never reads again).
 */
export function geminiQueue(index: GeminiIndex, known: Map<string, number | null>, failures: GeminiFailures = {}): string[] {
  const changed = Object.entries(index)
    .filter(([id, { updatedAt }]) => !known.has(id) || known.get(id) !== updatedAt)
    .sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map(([id]) => id);
  const failing = (id: string) => failingSince(failures, index, id);
  return [
    ...changed.filter((id) => !failing(id)),
    ...changed.filter((id) => failing(id) && failures[id]!.count < MAX_CHAT_FAILURES),
  ];
}

/** Whether a chat failed to read and hasn't changed since. */
function failingSince(failures: GeminiFailures, index: GeminiIndex, id: string): boolean {
  const failure = failures[id];
  return failure !== undefined && failure.updatedAt === (index[id]?.updatedAt ?? null);
}

/**
 * Combines what the page loaded with what was stored before. A page load may
 * hold only a chat's latest turns, so messages are merged by id, never dropped.
 */
export function mergeGeminiConversation(
  existing: StoredConversation | undefined,
  incoming: NormalizedConversation,
  listedTitle: string | undefined,
): NormalizedConversation {
  const byId = new Map((existing?.messages ?? []).map((message) => [message.sourceId, message]));
  for (const message of incoming.messages) byId.set(message.sourceId, message);
  // Stable sort: a prompt and its reply share a timestamp and keep their order.
  const ordered = [...byId.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const messages = ordered.map((message, i) => ({ ...message, parentSourceId: ordered[i - 1]?.sourceId ?? null }));
  const named = (title: string | undefined) => (title && title !== "Untitled" ? title : undefined);
  const times = (pick: (c: NormalizedConversation) => number | null) =>
    [existing, incoming].map((c) => (c ? pick(c) : null)).filter((t): t is number => t !== null);
  return {
    ...incoming,
    title: named(listedTitle) ?? named(existing?.title) ?? incoming.title,
    createdAt: times((c) => c.createdAt).length ? Math.min(...times((c) => c.createdAt)) : null,
    updatedAt: times((c) => c.updatedAt).length ? Math.max(...times((c) => c.updatedAt)) : null,
    activeLeafSourceId: null,
    messages,
  };
}

/** The last run, for the popup: what it read and the page loads it took. */
export function describeGeminiRun(run: GeminiRun): string {
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const seconds = Math.round((run.finishedAt - run.startedAt) / 1000);
  const took = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
  const parts = [`read ${count(run.read, "chat")} in ${took}`];
  parts.push(count(run.pageLoads, "page load") + (run.listLoads > 0 ? ` (${run.listLoads} for the list)` : ""));
  if (run.inPage > 0) {
    parts.push(`${run.inPage} opened in the page` + (run.switched > 0 ? ` (${run.switched} without a sidebar link)` : ""));
  }
  if (run.failed > 0) parts.push(`${run.failed} failed`);
  return `Last run: ${parts.join(", ")}.`;
}

// ---- Messages from Gemini tabs ---------------------------------------------------

export function onGeminiReady(tabId: number | undefined, signedIn: boolean): Promise<GeminiInstruction> {
  return serialized(async () => {
    const state = await readState();
    if (!state || state.tabId !== tabId) return { action: "none" };
    const loaded: SyncTabState = {
      ...state,
      pageLoads: state.pageLoads + 1,
      listLoads: state.listLoads + (state.phase === "list" ? 1 : 0),
    };
    if (!signedIn) return finish(loaded, NOT_LOGGED_IN);
    await writeState(loaded);
    await patchStatus("gemini", { heartbeatAt: Date.now() });
    if (loaded.phase === "list") {
      return { action: "list", allPages: loaded.mode === "full", stopWhenUnchanged: await readListedToEnd() };
    }
    const id = loaded.queue[loaded.index];
    return id ? { action: "capture", id } : finish(loaded);
  });
}

/**
 * Records listed chats and replies whether they hold any to read; a list seen
 * in the user's own tab may start an automatic sync.
 */
export function onGeminiListed(chats: ConversationSummary[]): Promise<{ changed: boolean }> {
  return serialized(async () => {
    const index = await readIndex();
    for (const chat of chats) index[chat.id] = { title: chat.title, updatedAt: chat.updatedAt };
    await chrome.storage.local.set({ [INDEX_KEY]: index });
    const known = new Map(await knownUpdates("gemini"));
    const reply = { changed: listPageChanged(chats, known) };

    const state = await readState();
    // Listing (and scrolling the list) in the sync tab counts as progress.
    if (state) {
      await patchStatus("gemini", { heartbeatAt: Date.now() });
      return reply;
    }
    if (await robotPaused()) return reply;
    const mode = decideSyncMode(await readStatus("gemini"), Date.now());
    if (mode === "full") await startSyncTab("full", null);
    if (mode === "quick") {
      const queue = geminiQueue(index, known, await readFailures());
      if (queue.length > 0) await startSyncTab("quick", queue);
      else {
        await patchStatus("gemini", {
          error: null,
          lastSuccessAt: Date.now(),
          lastResult: { listed: Object.keys(index).length, fetched: 0, failed: 0 },
        });
      }
    }
    return reply;
  });
}

export function onGeminiCaptured(tabId: number | undefined, conversation: NormalizedConversation): Promise<void> {
  return serialized(async () => {
    // The sync tab reads whole chats (enlarged); a user's tab may hold only the latest turns.
    const complete = (await readState())?.tabId === tabId;
    const listed = (await readIndex())[conversation.sourceId];
    const existing = await getConversation(conversationKey("gemini", conversation.sourceId));
    const merged = mergeGeminiConversation(existing, conversation, listed?.title);
    // Only a read by the sync tab (whole chat) counts as up to date with the list.
    const listedUpdatedAt = complete ? (listed?.updatedAt ?? null) : (existing?.listedUpdatedAt ?? null);
    await saveConversation(merged, listedUpdatedAt);
  });
}

/**
 * `diagnosis` explains, when no chats were listed, what the page did instead;
 * `reachedEnd` says the list was read to its last page.
 */
export function onGeminiListDone(
  tabId: number | undefined,
  enlargeFailed: boolean,
  diagnosis: string | null,
  reachedEnd: boolean,
): Promise<GeminiInstruction> {
  return serialized(async () => {
    const state = await readState();
    if (!state || state.tabId !== tabId) return { action: "none" };
    if (reachedEnd && !enlargeFailed) await chrome.storage.local.set({ [LISTED_TO_END_KEY]: true });
    if (enlargeFailed && (await readEnlarge())) {
      await chrome.storage.local.set({ [ENLARGE_KEY]: false });
      return { action: "navigate", url: geminiSyncUrl(null, false), id: null };
    }
    const index = await readIndex();
    if (diagnosis !== null && Object.keys(index).length === 0) {
      return finish(state, `Couldn't read Gemini's chat list (${diagnosis})`);
    }
    const queue = geminiQueue(index, new Map(await knownUpdates("gemini")), await readFailures());
    const next: SyncTabState = { ...state, phase: "fetch", queue, index: 0, listed: Object.keys(index).length };
    await writeState(next);
    await patchStatus("gemini", { done: 0, total: queue.length, heartbeatAt: Date.now() });
    return advance(next);
  });
}

/** `opened` says how the chat was opened: a sidebar click, an address switch, or a page load. */
export function onGeminiStepDone(
  tabId: number | undefined,
  id: string,
  ok: boolean,
  enlargeFailed: boolean,
  opened: GeminiOpened,
): Promise<GeminiInstruction> {
  return serialized(async () => {
    const state = await readState();
    if (!state || state.tabId !== tabId || state.queue[state.index] !== id) return { action: "none" };
    if (!ok && enlargeFailed && (await readEnlarge())) {
      await chrome.storage.local.set({ [ENLARGE_KEY]: false });
      return { action: "navigate", url: geminiSyncUrl(id, false), id };
    }
    // A chat that already failed since it last changed is likely gone or
    // broken, not a sign that Google stopped answering.
    const wasFailing = await recordChatResult(id, ok);
    const next: SyncTabState = {
      ...state,
      index: state.index + 1,
      fetched: state.fetched + (ok ? 1 : 0),
      failed: state.failed + (ok ? 0 : 1),
      failedInARow: ok ? 0 : state.failedInARow + (wasFailing ? 0 : 1),
      inPage: state.inPage + (opened === "load" ? 0 : 1),
      switched: state.switched + (opened === "switch" ? 1 : 0),
    };
    // Usually a robot check shown inside the page; let the user see it.
    if (next.failedInARow >= MAX_FAILURES_IN_A_ROW) return finish(next, ROBOT_CHECK);
    await writeState(next);
    await patchStatus("gemini", { done: next.index, total: next.queue.length, heartbeatAt: Date.now() });
    return advance(next);
  });
}

/**
 * Starts a sync (the user's, or a quiet scheduled one), unless one is already
 * running. A quiet one also waits out a robot check's pause; the user's runs at once.
 */
export function startGeminiSync(mode: SyncMode, quiet: boolean): Promise<void> {
  return serialized(async () => {
    if (await readState()) return;
    if (quiet && (await robotPaused())) return;
    await startSyncTab(mode, null, quiet);
  });
}

/**
 * Continues a sync after a run's break or a robot check's pause: lists again
 * if the list was never read to the end, else reads the chats not read yet.
 */
export function onGeminiContinue(): Promise<void> {
  return serialized(async () => {
    if ((await readState()) || (await robotPaused())) return;
    if (!(await readListedToEnd())) return startSyncTab("full", null, true);
    const queue = geminiQueue(await readIndex(), new Map(await knownUpdates("gemini")), await readFailures());
    if (queue.length > 0) await startSyncTab("quick", queue, true);
  });
}

/**
 * Runs every minute while a sync is going. A sync tab that hasn't reported in
 * that long is stuck, typically on Google's "are you a robot?" check (which
 * replaces the page, so the content script can't report it): stop and show it.
 */
/**
 * Sets the continue alarm again if Chrome dropped it (a browser restart or an
 * extension update): for a pause after a robot check, or chats left after a run.
 */
export function rearmGeminiContinue(): Promise<void> {
  return serialized(async () => {
    if ((await chrome.alarms.get(CONTINUE_ALARM)) || (await readState())) return;
    const pause = await readRobotPause();
    if (pause && pause.until > Date.now()) return chrome.alarms.create(CONTINUE_ALARM, { when: pause.until });
    const { lastResult } = await readStatus("gemini");
    if (pause || (lastResult?.remaining ?? 0) > 0) {
      await chrome.alarms.create(CONTINUE_ALARM, { when: Date.now() + RUN_BREAK_MS });
    }
  });
}

export function onGeminiWatchdog(): Promise<void> {
  return serialized(async () => {
    const state = await readState();
    if (!state) return chrome.alarms.clear(WATCHDOG_ALARM).then(() => {});
    const { heartbeatAt } = await readStatus("gemini");
    if (heartbeatAt === null || Date.now() - heartbeatAt > STALLED_MS) await finish(state, ROBOT_CHECK);
  });
}

export function onGeminiTabRemoved(tabId: number): Promise<void> {
  return serialized(async () => {
    const state = await readState();
    if (state?.tabId === tabId) await finish(state, "The Gemini sync tab was closed", false);
  });
}

// ---- Internals (call only inside serialized) -------------------------------------

/** Opens the sync tab: on the app to list chats, or straight on the first chat of `queue`. */
async function startSyncTab(mode: SyncMode, queue: string[] | null, quiet = false): Promise<void> {
  const enlarge = await readEnlarge();
  const tab = await chrome.tabs.create({ url: geminiSyncUrl(queue?.[0] ?? null, enlarge), active: false });
  if (tab.id === undefined) return;
  const listed = Object.keys(await readIndex()).length;
  await writeState({
    tabId: tab.id,
    mode,
    phase: queue ? "fetch" : "list",
    queue: queue ?? [],
    index: 0,
    listed,
    fetched: 0,
    failed: 0,
    failedInARow: 0,
    quiet,
    startedAt: Date.now(),
    pageLoads: 0,
    listLoads: 0,
    inPage: 0,
    switched: 0,
  });
  await patchStatus("gemini", {
    running: true,
    heartbeatAt: Date.now(),
    done: 0,
    total: queue?.length ?? 0,
    error: null,
    pendingMode: null,
  });
  await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
}

async function advance(state: SyncTabState): Promise<GeminiInstruction> {
  const id = state.queue[state.index];
  if (id === undefined) return finish(state);
  if (state.index >= (await readRunLimit())) return finish(state);
  return { action: "navigate", url: geminiSyncUrl(id, await readEnlarge()), id };
}

/**
 * Ends the run: records the result, closes the tab (or shows it to sign in or
 * pass a robot check), and plans what comes next: a break before the chats
 * still to read, a pause after a robot check, or nothing.
 */
async function finish(state: SyncTabState, error?: string, closeTab = true): Promise<GeminiInstruction> {
  await chrome.storage.session.remove(STATE_KEY);
  await chrome.alarms.clear(WATCHDOG_ALARM);
  await chrome.alarms.clear(CONTINUE_ALARM);
  const now = Date.now();
  const remaining = state.phase === "fetch" ? state.queue.length - state.index : 0;
  // Everything the popup shows is stored before the status says the run ended.
  await chrome.storage.local.set({ [LAST_RUN_KEY]: runReport(state, now) });
  if (error === ROBOT_CHECK) {
    const strikes = ((await readRobotPause())?.strikes ?? 0) + 1;
    const pause: RobotPause = { strikes, until: now + robotPauseMs(strikes) };
    await chrome.storage.local.set({ [ROBOT_PAUSE_KEY]: pause });
    await chrome.alarms.create(CONTINUE_ALARM, { when: pause.until });
  } else if (!error) {
    await chrome.storage.local.remove(ROBOT_PAUSE_KEY);
    if (remaining > 0) await chrome.alarms.create(CONTINUE_ALARM, { when: now + RUN_BREAK_MS });
  } else {
    // A run the user started during a pause ended some other way: keep the pause's continue.
    const pause = await readRobotPause();
    if (pause && pause.until > now) await chrome.alarms.create(CONTINUE_ALARM, { when: pause.until });
  }
  await patchStatus("gemini", (status) => ({
    running: false,
    heartbeatAt: null,
    error: error ?? null,
    lastResult: {
      listed: state.listed,
      fetched: state.fetched,
      failed: state.failed,
      ...(!error && remaining > 0 ? { remaining } : {}),
    },
    lastSuccessAt: error ? status.lastSuccessAt : now,
  }));
  if (closeTab) {
    if ((error === NOT_LOGGED_IN || error === ROBOT_CHECK) && !state.quiet) {
      await chrome.tabs.update(state.tabId, { active: true }).catch(() => {});
    } else {
      await chrome.tabs.remove(state.tabId).catch(() => {});
    }
  }
  return { action: "done" };
}

function runReport(state: SyncTabState, finishedAt: number): GeminiRun {
  const { startedAt, fetched: read, failed, pageLoads, listLoads, inPage, switched } = state;
  return { startedAt, finishedAt, read, failed, pageLoads, listLoads, inPage, switched };
}

/** Records a chat's read in the failures map; returns whether it was already failing. */
async function recordChatResult(id: string, ok: boolean): Promise<boolean> {
  const [failures, index] = [await readFailures(), await readIndex()];
  const wasFailing = failingSince(failures, index, id);
  if (ok) delete failures[id];
  else failures[id] = { updatedAt: index[id]?.updatedAt ?? null, count: (wasFailing ? failures[id]!.count : 0) + 1 };
  if (ok && !wasFailing) return false;
  await chrome.storage.local.set({ [FAILURES_KEY]: failures });
  return wasFailing;
}

async function readFailures(): Promise<GeminiFailures> {
  return ((await chrome.storage.local.get(FAILURES_KEY))[FAILURES_KEY] as GeminiFailures | undefined) ?? {};
}

async function robotPaused(): Promise<boolean> {
  return ((await readRobotPause())?.until ?? 0) > Date.now();
}

async function readRobotPause(): Promise<RobotPause | null> {
  return ((await chrome.storage.local.get(ROBOT_PAUSE_KEY))[ROBOT_PAUSE_KEY] as RobotPause | undefined) ?? null;
}

async function readListedToEnd(): Promise<boolean> {
  return ((await chrome.storage.local.get(LISTED_TO_END_KEY))[LISTED_TO_END_KEY] as boolean | undefined) ?? false;
}

async function readRunLimit(): Promise<number> {
  const limit = (await chrome.storage.local.get(RUN_LIMIT_KEY))[RUN_LIMIT_KEY];
  return typeof limit === "number" && limit > 0 ? limit : RUN_LIMIT;
}

async function readIndex(): Promise<GeminiIndex> {
  return ((await chrome.storage.local.get(INDEX_KEY))[INDEX_KEY] as GeminiIndex | undefined) ?? {};
}

async function readState(): Promise<SyncTabState | null> {
  return ((await chrome.storage.session.get(STATE_KEY))[STATE_KEY] as SyncTabState | undefined) ?? null;
}

async function writeState(state: SyncTabState): Promise<void> {
  await chrome.storage.session.set({ [STATE_KEY]: state });
}

async function readEnlarge(): Promise<boolean> {
  return ((await chrome.storage.local.get(ENLARGE_KEY))[ENLARGE_KEY] as boolean | undefined) ?? true;
}
