# Tickets: faster Gemini sync that doesn't trip Google's robot check

Spec: [docs/specs/gemini-sync-speed.md](../specs/gemini-sync-speed.md)

Each ticket is done test-first (red, green, refactor).

## T1. Pause after a robot check

`src/gemini-backfill.ts`, `src/background.ts`

- `robotPauseMs(strikes)`: 30 min × 2^(strikes − 1), at most 6 h.
- Finishing on a robot check counts a strike, stores `pausedUntil` and sets
  the continue alarm for then. Finishing without an error clears both.
- Opening Gemini, scheduled syncs and the continue alarm don't start a sync
  while paused; the popup's Sync button does.

## T2. Continue alarm

- `onGeminiContinue()`: does nothing while a sync runs or paused; lists from
  scratch if the list was never read to the end; otherwise opens the sync tab
  on the chats not read yet; nothing when there are none.

## T3. Incremental list

`src/providers/gemini.ts` (none), `src/gemini-backfill.ts`, `src/content/gemini.ts`

- `listPageChanged(chats, known)`: whether any listed chat is new or changed.
- `gemini-listed` replies `{ changed }`.
- The list instruction carries `stopWhenUnchanged` (true once the list was
  read to the end); the sync tab stops paging after an unchanged page.
- `gemini-list-done` reports `reachedEnd`; the background records it.

## T4. Run limit

- A run stops after 40 chats with the rest counted in
  `SyncResult.remaining`, and continues 10 minutes later.
- `gemini:runLimit` in local storage overrides 40 (tests and tuning).

## T5. Open chats in the page without a sidebar link

`src/content/gemini.ts`

- Without a link: push the chat's address and fire `popstate`; wait 10 s for
  its read; else full load, counting the miss in the tab's sessionStorage;
  stop trying after 2 misses.
- Step reports say how the chat was opened (`click`, `switch`, `load`).

## T6. Varied pauses

- `pauseMs(min, max, random)` in `src/providers/gemini.ts`; 2–4 s in page,
  5–8 s before loads.

## T7. Run report

- The background counts page loads, in-page opens, address switches and list
  loads per run and stores `gemini:lastRun`; the popup shows it, and the
  pause end after a robot check, and how many chats are left.

## T8. Failing chats

- `gemini:failed` keeps each failed chat's list time and count;
  `geminiQueue` puts failing chats last and leaves them out after 3 until
  they change; a repeat failure doesn't count toward the robot check.

## T9. Docs

README and BACKLOG.
