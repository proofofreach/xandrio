# Better offline downloads: plan v2

## What was measured

- Server narration is the wait. Last 15 real downloads: median about 2.8 h from tap to prepared, for files of 70-250 MB. The engine now runs at about 7x real time and is at the VPS arithmetic ceiling (4 cores). A 10 h book needs roughly 1.4 h.
- Preparation always starts at chapter 0, whatever the listener's place (`runBook`, `nextChapter` frontier).
- One failing chapter fails the book. A 791-chapter title stopped on one wordless chapter from Dec 5 to Dec 23 (18 failures, retried only at server restart). Wordless chapters are now marked empty, but any other single-chapter failure still stops the whole title until a tap or a restart.
- Transfer (`node scripts/benchmark-offline-download.js`, shaped 100 Mbit/s, 80 ms): 20 chapters of 10 MiB cost 1.10x the connection alone; 400 of 1 MiB 1.4x; 791 of 2 MiB at 300 Mbit/s 1.9x. Two chapters at once; the manifest is rewritten per chapter.
- The CacheStorage writer's fetches have no header or inactivity deadline. A dead connection after a phone sleeps can hold `session.downloadAbort`, which blocks every later pass until relaunch.
- Automatic passes are refused while `document.hidden`, even when the page is alive because audio is playing.
- Safari has no Background Fetch, iOS 27 included. The page must be visible or playing.
- The Activity sheet opens by itself whenever a pass starts (`queue-status.js`), so a progressive download can open it many times.
- UI has about 15 states ("Checking audio", "Waiting for audio", "All ready", "Narration failed", "Partial 9/21"...). None says when the book will be ready or how much listening is saved.
- The IndexedDB block writer is off for everyone behind a flag nothing sets. Its document keeps a gate: physical iPhone checks. Those have not happened.

## Defects the debate added (each reproduced)

- The server marks wordless chapters empty, but the device checks its own chapter snapshot, so such a book can never finish.
- When the server stops with an error, chapters it had already prepared are never fetched.
- The playback probe accepts a 206 with no body. A missing cover blocks a book whose audio is complete.
- A full device fetches the same chapters again and again.
- Offline, the library opens Downloaded, which hides books that are partly saved and playable.
- Status can say "ready" before the ready commit; a finished notification can go to an owner who cancelled.

## Plan

1. Device truth and recovery
   - Take empty chapters from the server's manifest and store them with the title.
   - Fetch every prepared chapter even when the server has stopped with an error.
   - The probe reads its two bytes. The cover is best effort.
   - Deadlines for headers and for a stalled body. On return to the foreground, a transfer with no recent progress is retired and restarted. That is never a cancellation.
   - Check free space first. A storage failure stops automatic retries and says how much is needed.
2. Useful listening first
   - The client sends its chapter. The server prepares from there to the end, then the start. The latest request sets the place; no per-owner preferences.
   - The device saves in the same order. Two transfers, one while streamed audio plays; none while it buffers, for up to a minute (after that the stream is waiting for the narrator or failing, and a saved chapter helps more).
   - Automatic passes may run while hidden only if audio is playing.
   - Durable `nextChapter`, `readyChapters` and `preparedBytes` keep describing the contiguous prefix, so the previous release can still read them. Chapters ready beyond it are found again from their published files. The start chapter is a separate field.
3. One chapter cannot stop a book
   - A failed chapter (narration or packaging) is recorded and the rest go on. Then failed ones are tried again after about 1 and 5 minutes, only for transient failures, within the existing attempt budget. Disk, sign-in and configuration failures stop the title. A title that cannot finish says which chapters failed; the others stay saved.
4. Experience
   - "3h 10m offline from here": verified audio from the listener's place to the first gap, at their speed. If the current chapter is missing: "This chapter needs internet".
   - A rough time while preparing ("about 50 min left"), from this title's own recent rate, shown only after enough progress and hidden when it stalls. Never a clock time.
   - One progress ring from tap to finish that never goes backwards.
   - "You can close Xandrio" while preparing; "Keep Xandrio open to finish" while saving.
   - Partly saved books appear in Downloaded, under their own words.
   - The Activity sheet never opens itself. Download is in the player's ••• menu. Cancel means the same everywhere.
5. Batch manifest writes (bounded by time and count).

6. Corrections agreed in the second round
   - A new start chapter applies at the next chapter boundary. A request without one keeps the saved one.
   - Status carries the real (sparse) count and a change mark, so the device starts another pass even while chapter one is missing.
   - "Ready" is reported only after the ready commit; the finished notification goes to the owners in that commit.
   - Failure budgets survive restarts. A restart never retries a title whose failures are exhausted.
   - Progress may go down when saved audio is really lost or replaced; nothing else lowers it.

Left out: idle narration (offline packages are not evicted, so it grows without limit), four transfers at once, the IndexedDB writer (needs a physical iPhone), a second narration machine.
