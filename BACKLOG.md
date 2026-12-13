# Backlog

What's left to do, roughly in priority order. Tick items off (or move them to
the README roadmap) as they ship.

## In progress

- [ ] **Verify Gemini paging past 100 chats on the real site.** v0.4.4 pages
      the chat list by reloading the sync tab with the next-page token. Being
      tested against a real account with more than 100 chats.

## Done

- [x] **Back up and restore your data** (v0.6.0). Popup → Back up & restore.
      Download a `.json` backup (or Markdown to read), and import it again.
      Import adds missing chats and keeps the newer copy of each.
- [x] **Fast search for large histories** (v0.7.0).
- [x] **ChatGPT archived chats and chats in your own Projects** (v0.8.0).
      If either can't be read, the rest still syncs and the popup says so.
      Checked on a real account: both show up in search.
- [x] **Faster Gemini sync that doesn't trip the robot check** (v0.9.0).
      Opens chats inside the page instead of loading them, reads in runs of
      40 with 10-minute breaks, pauses automatic syncs after a robot check,
      and lists only as far as there are changes. The popup reports each
      run's page loads. Checked on a real account: 787 chats synced, a sync
      with nothing new read 0 chats in 2 s, no robot check.
- [x] **Repo cleanup, mostly.** `main` is the default branch
      ([#1](https://github.com/huan0925/Threadbase/pull/1) merged) and the
      old v0.1.x CLI releases are gone.

## Next

- [ ] **Delete leftover git tags and branches (owner).** Tags `v0.1.1` and
      `v0.1.2` (their releases are already gone), and the branch
      `claude/vigilant-carson-kirule`, which is already in `main`.
- [ ] **Chrome Web Store listing.** This also gives automatic updates.
  - Remove `key` from the uploaded manifest. The store assigns its own ID,
    so store users start fresh or restore a backup.
  - Needs a Chrome Web Store developer account ($5, one-time; owner).
  - Needs a privacy policy page, the listing text and screenshots
    (can be prepared in the repo).

## Missing data

- [ ] ChatGPT Projects that others shared with you (only your own are read,
      with `owned_only=true`).
- [ ] ChatGPT's main chat list may stop early on very large accounts. A
      vendor of a recovery tool reported (July 2026) the list ending at 775
      of about 10,500 chats with no error, and finding the rest through
      ChatGPT's own search. Unverified here; worth checking with a large
      account.
- [ ] Gemini chats with more than 100 turns (only the first page of turns is
      saved).
- [ ] Images and attachments (all services save text only).

## Later

- [ ] More services: Perplexity, Microsoft Copilot, Grok, DeepSeek.
- [ ] Render Markdown (code blocks, lists, tables) in the saved-copy viewer.
- [ ] Show where a ChatGPT result came from ("Archived", the project's name).
- [ ] Firefox support.
- [ ] Full-text index for very large histories. Since v0.7.0 the popup opens
      without reading every chat, and searches scan newest-first, stopping
      at 50 results. A search that matches nothing still reads every chat's
      text, about 4 s at 20,000 chats. Reading the text from IndexedDB is
      the floor, so going faster needs an index (for example SQLite FTS via
      sqlite-wasm). It must still find 2-character Chinese words, which
      FTS5's trigram tokenizer can't.
