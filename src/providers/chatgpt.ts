import type { ConversationGroup, ConversationSummary, ProviderClient } from "../sync.ts";
import type { NormalizedConversation, NormalizedMessage, Role } from "../types.ts";
import { getJson, isNotLoggedIn, NotLoggedInError, toEpochMs, type FetchLike } from "./http.ts";

/**
 * ChatGPT, read through the same endpoints chatgpt.com's own UI uses.
 * Conversation messages form a tree in `mapping`: editing or regenerating a
 * message creates sibling branches, and `current_node` is the visible leaf.
 */

export const CHATGPT_ORIGIN = "https://chatgpt.com";
const PAGE_SIZE = 100;

interface ChatGPTContent {
  content_type: string;
  parts?: unknown[];
  text?: string;
  result?: string;
  title?: string;
}

interface ChatGPTMessage {
  id: string;
  author: { role: string };
  create_time?: number | null;
  content?: ChatGPTContent;
  metadata?: { model_slug?: string; is_visually_hidden_from_conversation?: boolean };
}

interface ChatGPTNode {
  id: string;
  message?: ChatGPTMessage | null;
  parent?: string | null;
  children?: string[];
}

export interface ChatGPTConversation {
  id?: string;
  conversation_id?: string;
  title?: string | null;
  create_time?: number | string | null;
  update_time?: number | string | null;
  mapping: Record<string, ChatGPTNode>;
  current_node?: string | null;
}

interface ConversationListItem {
  id: string;
  title?: string | null;
  update_time?: number | string | null;
}

interface ConversationListPage {
  items: ConversationListItem[];
  total?: number;
}

/** A page of Projects ("snorlax" gizmos) from the sidebar. */
interface ProjectSidebarPage {
  items?: { gizmo?: { id?: string; gizmo?: { id?: string } } }[];
  cursor?: string | null;
}

/** A page of one project's conversations. */
interface ProjectConversationsPage {
  items?: ConversationListItem[];
  cursor?: string | number | null;
}

export function createChatGPTClient(fetch: FetchLike, origin = CHATGPT_ORIGIN): ProviderClient {
  let accessToken: Promise<string> | undefined;

  // The backend API wants a bearer token, which the session endpoint hands
  // to any page that carries the user's login cookies.
  const authHeaders = async () => {
    accessToken ??= getJson<{ accessToken?: string }>(`${origin}/api/auth/session`, { fetch, site: "ChatGPT" }).then(
      (session) => {
        if (!session.accessToken) throw new NotLoggedInError("ChatGPT");
        return session.accessToken;
      },
    );
    return { Authorization: `Bearer ${await accessToken}` };
  };
  const get = async <T>(path: string) => getJson<T>(`${origin}${path}`, { fetch, site: "ChatGPT", headers: await authHeaders() });

  async function* listByOffset(archived: boolean): AsyncIterable<ConversationSummary> {
    const filter = archived ? "&is_archived=true" : "";
    for (let offset = 0; ; ) {
      const page = await get<ConversationListPage>(
        `/backend-api/conversations?offset=${offset}&limit=${PAGE_SIZE}&order=updated${filter}`,
      );
      for (const item of page.items) yield toSummary(item);
      offset += page.items.length;
      if (page.items.length === 0 || (typeof page.total === "number" && offset >= page.total)) return;
    }
  }

  /**
   * The user's own Projects, read from the sidebar. If a page fails, the
   * projects read so far are kept and the error is returned alongside them.
   */
  async function listProjectIds(): Promise<{ ids: string[]; error?: unknown }> {
    const ids: string[] = [];
    const sidebar = "/backend-api/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0";
    const path = (cursor: string | null) => (cursor === null ? sidebar : `${sidebar}&cursor=${encodeURIComponent(cursor)}`);
    try {
      for await (const page of pagesByCursor<ProjectSidebarPage>(path, null)) {
        for (const item of page.items ?? []) {
          // Seen both as items[].gizmo.id and, in some versions, items[].gizmo.gizmo.id.
          const id = item.gizmo?.gizmo?.id ?? item.gizmo?.id;
          if (id && !ids.includes(id)) ids.push(id);
        }
      }
    } catch (error) {
      if (isNotLoggedIn(error)) throw error;
      return { ids, error };
    }
    return { ids };
  }

  async function* listProject(projectId: string): AsyncIterable<ConversationSummary> {
    for await (const page of pagesByCursor<ProjectConversationsPage>(
      (cursor) => `/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations?cursor=${encodeURIComponent(cursor ?? "0")}`,
      "0",
    )) {
      for (const item of page.items ?? []) yield toSummary(item);
    }
  }

  /**
   * Pages a cursor-paged list until a page comes back empty or without a
   * cursor, or repeats a cursor (so a misbehaving response can't loop).
   */
  async function* pagesByCursor<T extends { items?: unknown[]; cursor?: string | number | null }>(
    path: (cursor: string | null) => string,
    first: string | null,
  ): AsyncIterable<T> {
    const seen = new Set<string>();
    for (let cursor = first; ; ) {
      if (cursor !== null) seen.add(cursor);
      const page = await get<T>(path(cursor));
      yield page;
      const next = page.cursor === null || page.cursor === undefined ? "" : String(page.cursor);
      if (!page.items?.length || next === "" || seen.has(next)) return;
      cursor = next;
    }
  }

  return {
    source: "chatgpt",

    /** The main chat list only; sync reads every list through listConversationGroups. */
    listConversations: () => listByOffset(false),

    /**
     * The main list, archived chats, then each of the user's own Projects.
     * ChatGPT leaves archived chats out of the main list, and not every
     * project chat is in it either.
     */
    async *listConversationGroups(): AsyncIterable<ConversationGroup> {
      yield { name: "chats", optional: false, conversations: listByOffset(false) };
      yield { name: "archived chats", optional: true, conversations: listByOffset(true) };

      const projects = await listProjectIds();
      for (const projectId of projects.ids) {
        yield { name: PROJECTS, optional: true, conversations: listProject(projectId) };
      }
      if ("error" in projects) yield { name: PROJECTS, optional: true, conversations: failing(projects.error) };
    },

    async getConversation(id) {
      const conversation = await get<ChatGPTConversation>(`/backend-api/conversation/${id}`);
      return normalizeChatGPTConversation({ ...conversation, conversation_id: conversation.conversation_id ?? id });
    },
  };
}

const PROJECTS = "Projects";

function toSummary(item: ConversationListItem): ConversationSummary {
  return { id: item.id, title: item.title ?? "", updatedAt: toEpochMs(item.update_time) };
}

/** A list that fails as soon as it's read, so the miss is reported like any other. */
async function* failing(error: unknown): AsyncIterable<never> {
  throw error;
}

/** Content types that hold settings or model reasoning rather than conversation text. */
const SKIPPED_CONTENT_TYPES = new Set([
  "user_editable_context",
  "model_editable_context",
  "thoughts",
  "reasoning_recap",
]);

export function normalizeChatGPTConversation(conversation: ChatGPTConversation): NormalizedConversation {
  const id = conversation.conversation_id ?? conversation.id;
  if (!id) throw new Error(`ChatGPT conversation "${conversation.title}" has no id`);

  const { mapping } = conversation;
  const messages: NormalizedMessage[] = [];
  // Node id → id of the nearest kept message at or above it, so children of
  // skipped nodes (the empty root, hidden system prompts) attach correctly.
  const resolved = new Map<string, string | null>();

  // Depth-first walk keeps each branch contiguous and in conversation order.
  const roots = Object.values(mapping).filter((node) => !node.parent || !mapping[node.parent]);
  const stack: { node: ChatGPTNode; parentId: string | null }[] = roots
    .reverse()
    .map((node) => ({ node, parentId: null }));
  while (stack.length > 0) {
    const { node, parentId } = stack.pop()!;
    if (resolved.has(node.id)) continue;

    const message = node.message ? normalizeMessage(node.id, node.message, parentId) : null;
    if (message) messages.push(message);
    const resolvedId = message ? message.sourceId : parentId;
    resolved.set(node.id, resolvedId);

    for (const childId of [...(node.children ?? [])].reverse()) {
      const child = mapping[childId];
      if (child) stack.push({ node: child, parentId: resolvedId });
    }
  }

  const currentNode = conversation.current_node;
  return {
    source: "chatgpt",
    sourceId: id,
    title: conversation.title?.trim() || "Untitled",
    createdAt: toEpochMs(conversation.create_time),
    updatedAt: toEpochMs(conversation.update_time),
    url: `${CHATGPT_ORIGIN}/c/${id}`,
    activeLeafSourceId: currentNode ? (resolved.get(currentNode) ?? null) : null,
    messages,
  };
}

function normalizeMessage(
  nodeId: string,
  message: ChatGPTMessage,
  parentId: string | null,
): NormalizedMessage | null {
  if (message.metadata?.is_visually_hidden_from_conversation) return null;
  const content = message.content;
  if (!content || SKIPPED_CONTENT_TYPES.has(content.content_type)) return null;

  const text = extractText(content).trim();
  if (!text) return null;

  return {
    sourceId: nodeId,
    parentSourceId: parentId,
    role: toRole(message.author.role),
    content: text,
    createdAt: toEpochMs(message.create_time),
    model: message.metadata?.model_slug ?? null,
  };
}

function extractText(content: ChatGPTContent): string {
  switch (content.content_type) {
    case "code":
    case "execution_output":
      return content.text ?? "";
    case "tether_quote":
      return [content.title, content.text].filter(Boolean).join("\n");
    case "tether_browsing_display":
      return content.result ?? "";
    default:
      if (Array.isArray(content.parts)) return content.parts.map(partToText).filter(Boolean).join("\n");
      return content.text ?? "";
  }
}

function partToText(part: unknown): string {
  if (typeof part === "string") return part;
  if (typeof part !== "object" || part === null) return "";
  const { content_type, text } = part as { content_type?: string; text?: string };
  if (content_type === "image_asset_pointer") return "[image]";
  if (content_type === "audio_transcription") return text ?? "";
  return "";
}

function toRole(role: string): Role {
  return role === "user" || role === "assistant" || role === "system" ? role : "tool";
}
