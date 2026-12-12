# Tickets: sync ChatGPT archived chats and chats in Projects

Spec: [docs/specs/chatgpt-archived-and-projects.md](../specs/chatgpt-archived-and-projects.md)

Each ticket is done test-first (red, green, refactor).

## T1. Sync reads several lists

`src/sync.ts`

- `ProviderClient` gains an optional `listConversationGroups()`, yielding
  groups `{ name, optional, conversations }`. Clients without it sync as
  today (one required group).
- Quick sync counts unchanged chats per group.
- Ids already seen in this sync are skipped.
- An error in an optional group is caught and its name added to
  `SyncResult.incomplete` (once per name); `NotLoggedInError` still stops
  the sync. `incomplete` is omitted when empty.

Tests: `test/sync.test.ts`.

## T2. ChatGPT archived list

`src/providers/chatgpt.ts`

- The offset-paged list reader takes an `archived` flag and adds
  `&is_archived=true`.
- `listConversationGroups()` yields the main list (required), then archived
  chats (optional, name "archived chats").

Tests: `test/chatgpt.test.ts`.

## T3. ChatGPT Projects

`src/providers/chatgpt.ts`

- Read the sidebar (`owned_only=true&conversations_per_gizmo=0`), following
  `cursor`; read ids from `gizmo.id` or `gizmo.gizmo.id`.
- For each project, yield an optional group named "Projects" that pages
  `/backend-api/gizmos/{id}/conversations?cursor=…` until the cursor is
  empty, a page is empty, or a cursor repeats.
- If the sidebar itself fails, yield one failing "Projects" group so the
  miss is reported; a signed-out error is rethrown.

Tests: `test/chatgpt.test.ts`.

## T4. Popup says what couldn't be read

`src/ui/popup.ts`, `public/styles.css`

- When the last sync succeeded but `lastResult.incomplete` is non-empty,
  show "Couldn't read {names} this time. They'll be retried on the next
  sync." under the status.

Tests: end-to-end (T5).

## T5. End-to-end coverage

`test/e2e/extension.test.ts`

- The fake chatgpt.com serves archived chats, a sidebar and project chat
  lists (empty by default, so earlier tests keep their counts).
- New test: an archived chat and a project chat (one also in the main list)
  become searchable; stored once.
- New test: the project list failing shows the popup line and the sync
  still succeeds.

## T6. Docs

- README: drop "archived chats and Projects may be missing"; explain shared
  projects aren't included yet.
- BACKLOG: bring up to date (repo cleanup done except the old tags, which
  Arlo removes; archived/Projects shipped pending a real-account check; new
  items: shared projects, labels, main-list cap on huge accounts).
