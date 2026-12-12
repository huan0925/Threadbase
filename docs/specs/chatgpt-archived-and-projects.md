# Spec: sync ChatGPT archived chats and chats in Projects

Status: approved for implementation (grill round 1 answered 2026-12-12).

## Problem

Threadbase promises that every chat you had is searchable. Today the ChatGPT
sync only reads the main chat list (`/backend-api/conversations`), which
leaves out:

- **archived chats**, and
- **chats inside Projects** (ChatGPT's main list doesn't include all of them).

A user who searches for something they know they discussed, and gets nothing,
stops trusting every other result.

## Goal

After a ChatGPT sync, archived chats and chats in the user's own Projects are
saved and searchable like any other chat, each conversation is stored once,
and the existing sync behaves exactly as before.

## What ChatGPT's site exposes (unofficial, checked 2026-12-12)

These are the endpoints chatgpt.com's own UI and several public exporters
use. They are not a public API and can change.

| List | Request | Paging |
| --- | --- | --- |
| Main (today) | `GET /backend-api/conversations?offset=N&limit=100&order=updated` | offset; `total` |
| Archived | same, plus `&is_archived=true` | offset; `total` |
| Projects | `GET /backend-api/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0` | `cursor` if present |
| One project's chats | `GET /backend-api/gizmos/{projectId}/conversations?cursor=0` | `cursor`, `null`/empty when done |

Each conversation, wherever it was listed, is downloaded with the existing
`GET /backend-api/conversation/{id}`.

Sources: the chatgpt-prune and chatgpt-exporter (24kchengYe) READMEs, the
ChatGPT_Exporter "Project (Gizmos) APIs" write-up, and tingtt/agentsctl
issue #133 (project chat list still working on 2026-10-06).

## Behaviour

1. **Lists.** A ChatGPT sync reads, in order: the main list, the archived
   list, then each of the user's own Projects.
2. **Quick sync per list.** Quick sync stops a list after 20 unchanged chats
   in a row. Each list (main, archived, each project) keeps its own count,
   so a long unchanged main list never hides new archived or project chats.
   Cost: on each quick sync, about one extra list request per project plus
   one for archived. Full sync reads every list to the end.
3. **No duplicates.** Within one sync, a conversation id seen in an earlier
   list is skipped in later lists (not counted in `listed`, not downloaded
   twice). Storage is keyed by `chatgpt:{id}`, so a chat that moves between
   lists (archived, unarchived, moved into a project) keeps one record.
4. **Failures don't break the main sync.** The main list behaves as today: an
   error there fails the sync. If the archived list, the project list or one
   project's chats can't be read, the sync still succeeds with everything it
   could read, and reports which parts it missed.
   - `SyncResult.incomplete` lists the missed parts by name ("archived
     chats", "Projects"). The field is left out when nothing was missed, so
     results look exactly as before for Claude and in the normal case.
   - The popup shows one line under ChatGPT's status, for example
     "Couldn't read archived chats this time. They'll be retried on the next
     sync." The user is never left with silently missing data.
   - A signed-out error in any list still stops the sync and asks the user to
     sign in, as today.
5. **Links.** A project chat links to `https://chatgpt.com/c/{id}`, the same
   as other chats. (Assumption, to verify on a real account: that link opens
   project chats.)
6. **Data format.** `NormalizedConversation` and the backup format don't
   change. Search, the saved-copy viewer and backup see project and archived
   chats as ordinary chats.

## Decisions (grill round 1, answered by 啾啾)

| # | Question | Decision |
| --- | --- | --- |
| 1 | Projects shared with you by others? | Not now (`owned_only=true`); listed in BACKLOG. |
| 2 | Quick-sync counter | One per list. More requests are fine; missing data is not. |
| 3 | Archived/Projects can't be read | Main sync still succeeds; popup says what couldn't be read. |
| 4 | "Archived" / project name on results | Not in this change; BACKLOG. |
| 5 | Project chat link | Keep `/c/{id}`; real-account check is a follow-up step. |
| 6 | BACKLOG | Bring up to date; leave tag/branch deletion to Arlo. |
| 7 | README / version | Update README; no version bump, no release. |

## Assumptions (made without an answer, or needing a real account)

- The sidebar returns each project's id at `items[].gizmo.id`; some versions
  nest it as `items[].gizmo.gizmo.id`. Both are read.
- If the sidebar response carries a non-empty `cursor`, more projects follow
  and are requested with `&cursor=…`. Paging stops on an empty page, a
  missing/empty cursor, or a cursor seen before (so a misbehaving response
  can't loop forever).
- Project chat list items carry `id`, `title` and `update_time` (seconds or
  ISO string), like the main list.
- Pinned custom GPTs, if the sidebar ever includes them, are harmless: their
  chats are deduplicated against the main list.

## Out of scope

- Projects shared with you, labels on results, images and files.
- The report that the main list can stop early on very large accounts
  (an article by a vendor of a recovery tool, measured July 2026). Noted in
  BACKLOG for later.

## How it's verified

Automated (no ChatGPT account needed):

- Unit tests with a fake chatgpt.com: archived paging uses `is_archived=true`;
  projects are discovered from the sidebar and paged by cursor; both id
  shapes are read; a repeated cursor stops paging.
- Unit tests of the sync: per-list quick-sync counts; a chat listed twice is
  downloaded once; an unreadable archived list or project list is reported
  in `incomplete` while the main list still syncs; signed-out still stops the
  sync; results without misses have no `incomplete` field.
- End-to-end test (built extension in Chromium, fake chatgpt.com): an
  archived chat and a project chat become searchable in the popup; a chat
  that is in both the main list and a project is stored once; when the
  project list fails, the popup shows the "couldn't read" line and the
  sync still succeeds. All earlier end-to-end tests pass unchanged.

Manual, on Arlo's real account (see the PR for steps): archived and project
chats appear in search; counts look right; a project chat's link opens.
