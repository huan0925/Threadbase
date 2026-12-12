# Tickets: sync Gemini chats longer than one page of turns

Spec: [docs/specs/gemini-long-chats.md](../specs/gemini-long-chats.md)

Each ticket is done test-first (red, green, refactor).

## T1. Read the turns' next-page token and plan the next page

`src/providers/gemini.ts`

- `nextTurnsToken(payload)`: `payload[1]` when it's a non-empty string, else null.
- `planTurnsPage(progress, { token, full })`: given what was read so far for
  a chat (tokens used) and the newest page (its token, and whether it held as
  many turns as were asked for), says whether to load another page, finish,
  or stop with turns unread (`repeat`, `limit`, `unconfirmed`). 50 pages max.
- `requestedTurns(body)`: the turn count a read call asks for, passed with
  each captured call so the content script can tell a full page.

Tests: `test/gemini.test.ts`.

## T2. Put the token into the page's own read call

`src/providers/gemini.ts`, `src/content/gemini-page.ts`, `src/content/gemini-bridge.ts`

- `rewriteSyncCall` takes `turnsPage: { id, token } | null`. A read call for
  that chat (ids compared without `c_`) with an empty `args[2]` gets the
  token; it reports `usedTurnsToken`.
- `gemini-page.ts` reads the pending page from `sessionStorage`, removes it
  once used, and marks the captured call `turnsPage: true`.

Tests: `test/gemini.test.ts`.

## T3. Keep the right reply at a page boundary

`src/providers/gemini.ts`

- `normalizeGeminiConversation` takes an optional `newerKeptId`: the reply
  the next newer turn (on the newer page) says was kept, used for this
  page's newest turn.

Tests: `test/gemini.test.ts`.

## T4. Page through a chat in the sync tab

`src/content/gemini.ts`, `src/messages.ts`

- After a chat is captured, follow `planTurnsPage`: store the progress and
  the pending page in `sessionStorage` and load the chat again in the same
  sync mode; on the next load, capture the older page with the carried
  reply id.
- A refused paged call sets its own flag, not the enlarge-refused one.
- `gemini-step-done` gains `partial`: true when older turns couldn't be read.
  `ok` is true if any page of the chat was read.

## T5. Up to date only when whole; report incomplete chats

`src/gemini-backfill.ts`, `src/background.ts`

- Captures from the sync tab no longer record `listedUpdatedAt`; a step done
  with `ok && !partial` records it.
- The sync tab state counts partial chats; `finish` puts
  "the older turns of N long chat(s)" into `lastResult.incomplete`.
- Unit test for the name.

## T6. End-to-end coverage

`test/e2e/extension.test.ts`

- The fake Gemini pages turns 3 at a time with tokens (every existing chat
  has 2 turns or fewer, so earlier tests keep their counts and page sizes).
- New test: a 7-turn chat is read in 3 loads; its oldest turn is searchable.
- New test: paged calls refused: sync succeeds, popup line shows, enlarged
  pages stay on.

## T7. Docs

- README: drop "very long Gemini chats may only be saved in part".
- BACKLOG: move the item to Done (pending a real-account check).
