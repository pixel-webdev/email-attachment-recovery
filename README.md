# Email Attachment Recovery

A Google Apps Script (`Save email attachments`) that automatically pulls attachments from Gmail (`in:inbox OR in:sent`) into a Google Drive folder (`Email Docs`) on a 15-minute trigger, with resumable backfill for older mail.

## Project Background

After an external drive failed, Jorge started this project himself using Google Workspace to recover important documents that still existed as email attachments. He built the initial Google Apps Script, **Save email attachments**, to sweep his Gmail inbox and sent mail into a single Google Drive folder called **`Email Docs`** on a recurring 15-minute trigger, backfilling older threads in batches.

The goal is a **flat-dump-first recovery**: safely capture every real document and photo attachment into Drive without missing anything, then sift, rename, and organize the collection afterward (potentially using AWS-based filtering and classification later).

## Review & Optimizations

Benson (Chief of Staff) audited the original script and `Email Docs` folder, uncovered three bugs, and optimized the script for reliable full-history backfill:

1. **Filename-collision skipping**
   - *Problem:* The original script skipped any attachment whose filename already existed in `Email Docs`, which missed roughly **16 documents from 2020–2021** that shared generic names with other files.
   - *Fix:* Deduplicates using both per-attachment keys (`msgId:i` for regular attachments, `msgId:inline:j` for inline images) and a **SHA-256 content hash** (plus a fast one-time `name:byteSize` seed of pre-existing files). Distinct files that share a filename are automatically disambiguated with the message date and short ID (`<base>_YYYY-MM-DD_<msgIdSuffix>_<attIdx>.<ext>`), and unnamed attachments receive a generated fallback name.

2. **Regular attachments & inline image handling**
   - *Problem:* Inline email clutter (tiny signature logos, icons, tracking pixels) was being saved alongside real files, while an early extension filter risked skipping attached or pasted photos.
   - *Fix:* Fetches regular attachments (`includeInlineImages: false, includeAttachments: true`) and inline images (`includeInlineImages: true, includeAttachments: false`) separately through a shared `saveAttachment_` helper:
     - **All regular attachments** (documents, archives, `.jpg`/`.png`/`.heic` photos, etc.) are saved regardless of type or size.
     - **Inline images >= 50 KB** (`MIN_INLINE_IMAGE_BYTES = 50 * 1024`) are saved so real pasted photos aren't lost, while tiny inline signature logos and icons (`< 50 KB`) stay skipped (tracked via `Skipped small inline` in the execution log).

3. **9 KB `UserProperties` backfill limit**
   - *Problem:* Storing sync state in `PropertiesService.getUserProperties()` hits Google Apps Script's 9 KB per-property limit during large historical backfills.
   - *Fix:* Moved sync state (`processedKeys`, `contentHashes`, `existingNameSize`, `backfillOffset`, `backfillDone`) into a JSON file in Google Drive (`email-docs-sync-state.json`), keeping only the file ID in `UserProperties`. Also respects a 4.5-minute runtime guard (`MAX_RUNTIME_MS`) so each 15-minute trigger resumes cleanly where the previous run paused.

## Current Status

- **Recovered:** Initial 817 files (~431 MB) plus ongoing captures of regular attachments and inline photos >= 50 KB in `Email Docs`.
- **Deployed & verified:** Updated `Code.gs` live in Google Apps Script on the 15-minute trigger.
- **Next phase:** Sift and organize the flat recovery collection in Drive — potentially with an AWS-based filtering/organization pipeline.

## Files

- `Code.gs` — Google Apps Script source (`syncAllEmailAttachments` and optional `resetSync`).
- `README.md` — Project write-up, fixes summary, and setup notes.

## Setup (Google Apps Script)

1. Open [script.google.com](https://script.google.com) and create or open the **Save email attachments** project.
2. Paste `Code.gs` into the editor and save.
3. Run `syncAllEmailAttachments` once to authorize Gmail and Google Drive permissions.
4. Add a time-driven trigger for `syncAllEmailAttachments` running every **15 minutes**.
5. *(Optional)* Run `resetSync()` only if you want to trash `email-docs-sync-state.json` and force a full re-scan from scratch.
