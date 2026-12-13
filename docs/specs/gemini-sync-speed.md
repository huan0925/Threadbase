# Spec: faster Gemini sync that doesn't trip Google's robot check

Status: approved for implementation (grill posted to 啾啾 2026-12-12 with
defaults; built on the defaults, with the one change noted under Decisions).

## Problem

Arlo's real problem with Gemini: a sync runs for a long time and Google
asks "are you a robot?". Reading the code (main at cef6a89):

- Each chat opens either by clicking the page's own sidebar link (3 s pause,
  one read call) or, when the sidebar doesn't link to it, by a full page load
  (6 s pause, "dozens of requests", the page's own list call again). The
  sidebar most likely shows only recent chats, so older chats mostly cost a
  full load (inferred; not visible from the code).
- The first sync reads every chat in one run: with ~1000 chats that is hours
  of loads without a break (inferred estimate).
- The popup's Sync button always runs a full sync, which reloads the tab once
  per 100 chats of the list, every time.
- After a robot check the sync stops, but nothing waits: the next Gemini tab
  the user opens, or the next scheduled sync, starts again at once and hits
  the check again. While the first sync has never finished, every retry is a
  full sync that lists from page 1.
- Already-read chats are not read again (their list time is recorded), and a
  quick sync reads only the list's first page and changed chats. So progress
  on chats is already kept; what's missing is pacing and a pause.

## Goal

A Gemini sync makes far fewer page loads, reads in short runs with breaks,
and when Google shows its check, waits before trying again and then carries
on where it stopped. Long-chat paging (PR #6) is not part of this.

## Behaviour

1. **Pause after a robot check.** When a sync stops on a robot check,
   automatic syncs (opening Gemini, the schedule, continuing a sync) wait
   30 minutes, doubling with each check in a row up to 6 hours. The popup's
   Sync button still runs at once and shows the tab so the user can pass the
   check, and keeps a Sync button beside Open Gemini for that. A sync that
   ends without a check clears the pause. When the pause ends, the sync
   continues by itself; the alarm for that is set again if Chrome drops it
   (restart, update).
2. **Carry on where it stopped.** Continuing reads only chats not read yet
   (new or changed since their last read). If the chat list was never read to
   the end, it lists again from the start (a few seconds per page).
3. **List only as far as needed.** Once the list has been read to the end
   once, a full sync stops paging at the first list page with no new or
   changed chats. Paging follows each load's first list call (the one that
   carries the page token), not other list calls the page may make. This assumes Gemini lists chats by latest activity, so
   older pages can't hold changes (to be confirmed in the real-account test).
4. **Short runs.** A run reads at most 40 chats, then stops and continues by
   itself 10 minutes later, in a background tab that isn't shown, until every
   chat is read. The popup says how many are left.
5. **Open chats in the page.** When the sidebar doesn't link to a chat, the
   sync tab first switches to it inside the page (changes the address and
   lets Gemini's own router load it, like going back in history), without a
   page load. If no read arrives within 10 seconds it falls back to a full
   load; after 2 such misses in one run it stops trying for that run.
6. **Pauses vary.** The pause before opening a chat in the page is 2 to 4 s;
   before a full load, 5 to 8 s.
7. **Chats that keep failing don't hold up the rest.** A chat that failed
   to read since it last changed goes to the end of the queue, a repeat
   failure doesn't count toward the robot check (3 failures in a row), and
   after 3 failures it waits until it changes. Without this, a few chats
   deleted on Gemini would end every run as a "robot check" and pause
   syncing for good.
8. **Run report.** The popup shows the last Gemini run: chats read, how long
   it took, page loads, chats opened in the page (and how many by address
   switch), and list loads. This is how the real-account test measures the
   change.

## Decisions

| # | Question | Decision |
| --- | --- | --- |
| 1 | Pause after a robot check | 30 min, doubling to 6 h; Sync button ignores it |
| 2 | Keep progress | Chats: already kept. List: not resumed by token; relisted from page 1 until read to the end once |
| 3 | Incremental list | Stop at the first page with nothing new or changed, after one complete listing |
| 4 | Run size | 40 chats, then 10 min break, continued automatically |
| 5 | In-page switch | Try it, 10 s timeout, full load fallback, off after 2 misses per run |
| 6 | Pause jitter | 2–4 s in page, 5–8 s full load |
| 7 | Long chats (PR #6) | Left out |
| 8 | Run report | In the popup |

Decision 2 differs from the default posted to 啾啾 (resume the list by its
page token): a stored token may expire, and a refused rewritten call is
today read as "Gemini refuses larger pages", which would wrongly turn off the
enlarged pages. Relisting costs a few seconds per 100 chats and only happens
until one listing completes.

## Assumptions (checked only by the real-account test)

- Gemini's chat list is ordered by latest activity (pinned chats may break
  this; the real-account test checks it).
- Gemini's router loads a chat when the address changes and a `popstate`
  event fires.
- 40 chats per run with 10-minute breaks stays under Google's threshold.

## Not changed

Enlarged page sizes and their fallback, list paging by reload, the robot
check detection (3 failed chats in a row, or a minute of silence), user
tabs being watched passively, other sources.

## Verification

- Unit tests for the pause length, the list-page change check and the pause
  jitter.
- E2E against the fake Gemini: a chat missing from the sidebar opens without
  a page load; a page that ignores the address switch falls back to a load;
  a later full sync stops after an unchanged list page; the first full sync
  still pages to the end; a run stops at its limit and continues; a robot
  check pauses automatic syncs and the pause holds against the schedule.
- Real-account steps in the PR.
