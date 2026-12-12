# Spec: sync Gemini chats longer than one page of turns

Status: approved for implementation (grill round 1 answered by 啾啾 on
2026-12-12: every default confirmed).

## Problem

The Gemini sync tab reads a chat from the page's own read call (`hNvQHb`),
enlarged to 100 turns. A chat with more turns only has its newest 100 saved.
Its older turns can't be found in search, and nothing tells the user.

## Goal

After a Gemini sync, every turn of a long chat is saved and searchable. If
the older turns can't be read, the popup says so and the next sync tries
again. Short chats, and the rest of the Gemini sync, behave exactly as
before.

## How Gemini pages a chat's turns (unofficial)

The read call's arguments are `[chatId, turnCount, pageToken, …]` and its
response is `[[turn, …], nextPageToken, …]`, turns newest first. The
positions come from recordings of the live site that the repo's earlier
Gemini work mapped (see the comments in `src/providers/gemini.ts`).

Nothing outside this repo confirms the page-token positions. The maintained
open-source client (HanaokaYuzu/Gemini-API, `read_chat`) sends
`[cid, limit, None, 1, [1], [4], None, 1]` and never pages. So this design
must fail safe: if the token isn't where we expect, the sync reports the
chat as incomplete. It never loses or breaks what it reads today.

Gemini rejects calls that its own page scripts didn't build, and scrolling a
background tab from script doesn't make the page load older turns (both
found in earlier work, see commits 81fc69a and 4c880cf). The chat list
already pages by reloading the sync tab and putting the next-page token into
the page's own first list call. Turns use the same approach.

## Behaviour

1. **Reading older pages.** After the sync tab reads a chat, if the response
   carries a next-page token, the content script stores the token (with the
   chat id) in `sessionStorage` and loads the chat again. On that load,
   `gemini-page.ts` puts the token into the page's own first read call for
   that chat. The captured turns are merged into the stored chat, as partial
   loads already are. This repeats until there is no token.
2. **Only that call changes.** The token is used once, only by a read call
   for the same chat whose token slot is empty. The user's own Gemini tabs
   are never changed, and other calls are left as they are.
3. **The kept reply at a page boundary.** Each turn names the reply the user
   kept for the turn before it. The newest turn of an older page has its
   "next" turn on the newer page, so the content script carries that reply
   id across the reload, and normalizing picks the right reply.
4. **Limits.** At most 50 pages per chat (about 5,000 turns with enlarged
   pages, 500 with the page's default 10), and a token seen before stops the
   loop. Each extra page costs one full page load at the existing pace (a
   6-second pause before each load).
5. **Up to date only when whole.** A chat counts as up to date with the chat
   list (its `listedUpdatedAt` is recorded) only once every page was read.
   Until then, quick and full syncs queue it again.
6. **When older turns can't be read.** That covers Gemini refusing the paged
   call, a token that doesn't move to a new page, the page limit, a paged
   load that doesn't answer in time, and a page that holds as many turns as
   were asked for but carries no token (the token may have moved, so the
   chat may go on). In all of these:
   - what was read is kept, and the sync still succeeds;
   - the chat is counted in `SyncResult.incomplete` as "the older turns of
     N long chat(s)", so the popup shows "Couldn't read the older turns of
     2 long chats this time. They'll be retried on the next sync." (the
     line ChatGPT's archived chats and Projects already use);
   - Gemini refusing the paged call does not turn off enlarged page sizes.
     The first page was enlarged and succeeded, so the token caused it.
7. **Data format.** `NormalizedConversation` and the backup format don't
   change.

## Decisions (grill round 1, answered by 啾啾)

| # | Question | Decision |
| --- | --- | --- |
| 1 | The token positions can't be checked without a Gemini account | Build it fail-safe; Arlo's real-account test decides |
| 2 | How to get older pages | Reload with the token, like the chat list (no debugger API, no new permission) |
| 3 | Page limit per chat | 50 pages; beyond that, report as incomplete |
| 4 | Older turns unreadable | Sync succeeds, popup line, chat retried next sync |
| 5 | Paged call refused | Mark that chat incomplete; keep enlarged pages on |
| - | README / version | Update README and BACKLOG; no version bump, no release |

## Assumptions (need a real account)

- `payload[1]` of the read response is the older page's token (a non-empty
  string), and `null` or missing on the last page.
- `args[2]` of the read call is the token slot, `null` on the page's first
  call. If the page fills it itself, Threadbase leaves the call alone and
  the repeat guard reports the chat as incomplete.
- The read call's `args[0]` is the chat id, with or without the `c_` prefix.
- Page 2 onwards keeps the page's own turn count (100 when enlarged).
- On a paged load, the rewritten read is the page's first read of the chat.
  The content script waits for that read specifically; if it never comes,
  the chat is reported incomplete after the usual 25-second wait.
- A chat of exactly one page's length (say 100 turns) can't be told apart
  from a missing token, so it is reported incomplete and retried each sync.
  Rare, and visible, which beats silent truncation.
- The page tolerates showing older turns first on a load. The sync tab is in
  the background, so what it shows doesn't matter.

## Out of scope

- Images and attachments.
- Verifying the chat list's paging past 100 chats (separate BACKLOG item).

## How it's verified

Automated (no Gemini account needed):

- Unit tests: the next-page token is read from a read response; a read call
  for the same chat gets the token in an empty slot, other chats and filled
  slots are left alone, enlarging still works alongside; the paging decision
  stops on no token, a repeated token, the page limit, and a full page with
  no token; normalizing with
  a carried reply id keeps the right reply at the boundary.
- End-to-end (built extension, fake gemini.google.com that pages turns 3 at a
  time): a 7-turn chat is read in 3 loads and every turn is searchable,
  including the oldest; when the fake refuses paged calls, the sync still
  succeeds, the popup shows the "older turns" line, enlarged pages stay on,
  and the chat is queued again next sync. All earlier tests pass unchanged.

Manual, on Arlo's account (steps in the PR): a Gemini chat with more than
100 turns, its oldest turn found by search after a full sync, and the popup
showing no "older turns" line.
