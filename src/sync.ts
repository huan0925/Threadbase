import { isNotLoggedIn } from "./providers/http.ts";
import type { NormalizedConversation, SourceId } from "./types.ts";

export interface ConversationSummary {
  id: string;
  title: string;
  /** Update time as the site's conversation list reports it. */
  updatedAt: number | null;
}

/**
 * One of a site's conversation lists, such as ChatGPT's main list, its
 * archived chats, or one project. Each list is ordered by update time on its
 * own, so quick sync judges each separately.
 */
export interface ConversationGroup {
  /** Shown to the user when the list couldn't be read ("archived chats"). */
  name: string;
  /**
   * An optional list that can't be read is reported in the result instead of
   * failing the sync; a required one fails the sync, as a single list does.
   */
  optional: boolean;
  /** Most recently updated first. */
  conversations: AsyncIterable<ConversationSummary>;
}

/** Reads one site's conversations using the signed-in user's session. */
export interface ProviderClient {
  source: SourceId;
  /** Yields every conversation, most recently updated first. */
  listConversations(): AsyncIterable<ConversationSummary>;
  /**
   * For sites with several separately ordered lists. When present, sync uses
   * it instead of listConversations.
   */
  listConversationGroups?(): AsyncIterable<ConversationGroup>;
  getConversation(id: string): Promise<NormalizedConversation>;
}

/** Where synced conversations go (the background service worker, in the extension). */
export interface SyncTarget {
  /** Conversation id → the list update time recorded when it was last saved. */
  known(): Promise<Map<string, number | null>>;
  save(conversation: NormalizedConversation, listedUpdatedAt: number | null): Promise<void>;
  progress(progress: { done: number; total: number }): void;
}

/**
 * "full" checks every conversation in the list; "quick" stops listing after a
 * run of unchanged conversations, since the list is ordered by update time.
 * Both only download conversations that are new or changed.
 */
export type SyncMode = "full" | "quick";

export interface SyncResult {
  listed: number;
  fetched: number;
  failed: number;
  /** Names of optional lists that couldn't be read; absent when none were missed. */
  incomplete?: string[];
  /** Chats left for the next run (Gemini reads in short runs); absent when none. */
  remaining?: number;
}

export interface SyncOptions {
  mode: SyncMode;
  /** Pause between conversation downloads, to stay well under rate limits. */
  delayMs?: number;
}

/** In quick mode, this many unchanged conversations in a row end a list. */
const QUICK_SYNC_UNCHANGED_RUN = 20;

export async function syncProvider(
  client: ProviderClient,
  target: SyncTarget,
  options: SyncOptions,
): Promise<SyncResult> {
  const known = await target.known();
  const changed: ConversationSummary[] = [];
  const seen = new Set<string>();
  const incomplete = new Set<string>();
  let listed = 0;

  for await (const group of groupsOf(client)) {
    let unchangedRun = 0;
    try {
      for await (const summary of group.conversations) {
        // The same chat can sit in more than one list (say, the main list and a
        // project). It's handled once; later lists count it as unchanged.
        const duplicate = seen.has(summary.id);
        const unchanged = duplicate || (known.has(summary.id) && known.get(summary.id) === summary.updatedAt);
        if (!duplicate) {
          seen.add(summary.id);
          listed++;
        }
        if (!unchanged) {
          changed.push(summary);
          unchangedRun = 0;
        } else if (options.mode === "quick" && ++unchangedRun >= QUICK_SYNC_UNCHANGED_RUN) {
          break;
        }
      }
    } catch (error) {
      if (!group.optional || isNotLoggedIn(error)) throw error;
      incomplete.add(group.name);
    }
  }

  const result: SyncResult = { listed, fetched: 0, failed: 0 };
  if (incomplete.size > 0) result.incomplete = [...incomplete];
  target.progress({ done: 0, total: changed.length });
  for (const [index, summary] of changed.entries()) {
    if (index > 0 && options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
    try {
      await target.save(await client.getConversation(summary.id), summary.updatedAt);
      result.fetched++;
    } catch (error) {
      // A signed-out session fails every request; stop instead of retrying each one.
      if (isNotLoggedIn(error)) throw error;
      result.failed++;
    }
    target.progress({ done: index + 1, total: changed.length });
  }
  return result;
}

function groupsOf(client: ProviderClient): AsyncIterable<ConversationGroup> {
  if (client.listConversationGroups) return client.listConversationGroups();
  return (async function* () {
    yield { name: "chats", optional: false, conversations: client.listConversations() };
  })();
}

