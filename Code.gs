const FOLDER_NAME = 'Email Docs';
const STATE_FILE_NAME = 'email-docs-sync-state.json';
const QUERY = 'has:attachment (in:inbox OR in:sent)';
const BATCH_SIZE = 50;
const MAX_RUNTIME_MS = 4.5 * 60 * 1000;
const MIN_INLINE_IMAGE_BYTES = 50 * 1024;

function syncAllEmailAttachments() {
  const startTime = Date.now();
  const folder = getOrCreateFolder_(FOLDER_NAME);
  const state = loadState_();

  let existingNames = null;
  function getExistingNames_() {
    if (existingNames) return existingNames;
    existingNames = new Set();
    const iter = folder.getFiles();
    while (iter.hasNext()) {
      existingNames.add(iter.next().getName());
    }
    return existingNames;
  }

  // Fast metadata seed (name + byte size) of pre-existing files in Email Docs once,
  // avoiding slow Drive blob downloads while still preventing re-saving existing files.
  if (!state.seededFromFolder) {
    existingNames = new Set();
    const iter = folder.getFiles();
    while (iter.hasNext()) {
      const f = iter.next();
      try {
        const name = f.getName();
        existingNames.add(name);
        const mime = (f.getMimeType() || '').toLowerCase();
        if (mime.startsWith('application/vnd.google-apps.')) continue;
        state.existingNameSize[name + ':' + f.getSize()] = 1;
      } catch (e) {}
    }
    state.seededFromFolder = true;
    saveState_(state);
  }

  let savedCount = 0;
  let skippedDupCount = 0;
  let skippedNoNameCount = 0;
  let skippedSmallInlineCount = 0;
  let errorCount = 0;

  function makeUniqueName_(origName, msgDate, msgId, attIdx) {
    const names = getExistingNames_();
    if (!names.has(origName)) return origName;
    const dot = origName.lastIndexOf('.');
    const base = dot > 0 ? origName.slice(0, dot) : origName;
    const ext = dot > 0 ? origName.slice(dot) : '';
    const datePart = Utilities.formatDate(msgDate, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    const shortId = msgId.slice(-6) + '_' + attIdx;
    let candidate = base + '_' + datePart + '_' + shortId + ext;
    let counter = 2;
    while (names.has(candidate)) {
      candidate = base + '_' + datePart + '_' + shortId + '_' + counter + ext;
      counter++;
    }
    return candidate;
  }

  // Save one attachment (regular or inline) with content-hash + name/size dedup
  // and safe unique filenames. Returns true when handled (saved or duplicate),
  // false on error so the caller leaves the key unprocessed for a retry.
  function saveAttachment_(att, key, msgId, msgDate, attIdx) {
    try {
      const origName = (att.getName() || '').trim() ||
        ('attachment_' + Utilities.formatDate(msgDate, Session.getScriptTimeZone(), 'yyyy-MM-dd') + '_' + msgId.slice(-6) + '_' + attIdx);
      const blob = att.copyBlob();
      const bytes = blob.getBytes();
      const hashBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
      const hash = hashBytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');

      if (state.contentHashes[hash]) {
        skippedDupCount++;
        state.processedKeys[key] = 1;
        return true;
      }

      // Skip files already present in Email Docs before this script ran (matched by exact name + byte size)
      const nameSizeKey = origName + ':' + bytes.length;
      if (state.existingNameSize[nameSizeKey]) {
        state.contentHashes[hash] = origName;
        state.processedKeys[key] = 1;
        skippedDupCount++;
        return true;
      }

      const uniqueName = makeUniqueName_(origName, msgDate, msgId, attIdx);
      folder.createFile(blob).setName(uniqueName);
      getExistingNames_().add(uniqueName);

      state.contentHashes[hash] = uniqueName;
      state.existingNameSize[uniqueName + ':' + bytes.length] = 1;
      state.processedKeys[key] = 1;
      savedCount++;
      return true;
    } catch (err) {
      errorCount++;
      Logger.log('Error on msg ' + msgId + ' att ' + attIdx + ' (' + att.getName() + '): ' + err);
      return false;
    }
  }

  function processMessage_(message) {
    const msgId = message.getId();
    const msgDate = message.getDate();

    // 1. All regular (non-inline) attachments, any type, any size
    const attachments = message.getAttachments({
      includeInlineImages: false,
      includeAttachments: true
    });

    for (let i = 0; i < attachments.length; i++) {
      const key = msgId + ':' + i;
      if (state.processedKeys[key]) continue;
      saveAttachment_(attachments[i], key, msgId, msgDate, i);
    }

    // 2. Inline images: save those >= 50 KB (real pasted photos),
    //    skip tiny ones (signature logos, icons, tracking pixels)
    const inlineImages = message.getAttachments({
      includeInlineImages: true,
      includeAttachments: false
    });

    for (let j = 0; j < inlineImages.length; j++) {
      const key = msgId + ':inline:' + j;
      if (state.processedKeys[key]) continue;

      const att = inlineImages[j];
      let size;
      try {
        size = att.getBytes().length;
      } catch (err) {
        errorCount++;
        Logger.log('Error sizing inline image on msg ' + msgId + ' #' + j + ': ' + err);
        continue;
      }

      if (size < MIN_INLINE_IMAGE_BYTES) {
        skippedSmallInlineCount++;
        state.processedKeys[key] = 1;
        continue;
      }

      saveAttachment_(att, key, msgId, msgDate, 'inline' + j);
    }
  }

  // 1. Always scan recent emails (last 2 days)
  const recentThreads = GmailApp.search(QUERY + ' newer_than:2d', 0, 500);
  for (const thread of recentThreads) {
    for (const message of thread.getMessages()) {
      processMessage_(message);
    }
    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      saveState_(state);
      Logger.log('Paused during recent scan. Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped unnamed: ' + skippedNoNameCount + ', Skipped small inline: ' + skippedSmallInlineCount + ', Errors: ' + errorCount);
      return;
    }
  }

  // 2. Backfill older Inbox & Sent emails
  if (!state.backfillDone) {
    while (true) {
      const threads = GmailApp.search(QUERY, state.backfillOffset || 0, BATCH_SIZE);

      if (threads.length === 0) {
        state.backfillDone = true;
        state.backfillOffset = 0;
        saveState_(state);
        Logger.log('Backfill complete! Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped unnamed: ' + skippedNoNameCount + ', Skipped small inline: ' + skippedSmallInlineCount + ', Errors: ' + errorCount);
        return;
      }

      for (const thread of threads) {
        for (const message of thread.getMessages()) {
          processMessage_(message);
        }
        if (Date.now() - startTime > MAX_RUNTIME_MS) {
          saveState_(state);
          Logger.log('Paused backfill at offset ' + (state.backfillOffset || 0) + '. Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped unnamed: ' + skippedNoNameCount + ', Skipped small inline: ' + skippedSmallInlineCount + ', Errors: ' + errorCount);
          return;
        }
      }

      state.backfillOffset = (state.backfillOffset || 0) + threads.length;
      saveState_(state);
    }
  }

  saveState_(state);
  Logger.log('Run complete. Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped unnamed: ' + skippedNoNameCount + ', Skipped small inline: ' + skippedSmallInlineCount + ', Errors: ' + errorCount);
}

function getOrCreateFolder_(name) {
  const folders = DriveApp.getFoldersByName(name);
  while (folders.hasNext()) {
    const f = folders.next();
    if (!f.isTrashed()) return f;
  }
  return DriveApp.createFolder(name);
}

function loadState_() {
  const props = PropertiesService.getUserProperties();
  const fileId = props.getProperty('STATE_FILE_ID');
  let file = null;
  if (fileId) {
    try {
      const f = DriveApp.getFileById(fileId);
      if (!f.isTrashed()) file = f;
    } catch (e) {}
  }
  if (!file) {
    const iter = DriveApp.getRootFolder().getFilesByName(STATE_FILE_NAME);
    while (iter.hasNext()) {
      const f = iter.next();
      if (!f.isTrashed()) { file = f; break; }
    }
  }
  if (file) {
    props.setProperty('STATE_FILE_ID', file.getId());
    try {
      const parsed = JSON.parse(file.getBlob().getDataAsString() || '{}');
      return {
        processedKeys: parsed.processedKeys || {},
        contentHashes: parsed.contentHashes || {},
        existingNameSize: parsed.existingNameSize || {},
        seededFromFolder: !!parsed.seededFromFolder,
        backfillDone: !!parsed.backfillDone,
        backfillOffset: parsed.backfillOffset || 0
      };
    } catch (e) {}
  }
  return {
    processedKeys: {},
    contentHashes: {},
    existingNameSize: {},
    seededFromFolder: false,
    backfillDone: false,
    backfillOffset: 0
  };
}

function saveState_(state) {
  const props = PropertiesService.getUserProperties();
  const content = JSON.stringify(state);
  const fileId = props.getProperty('STATE_FILE_ID');
  if (fileId) {
    try {
      const f = DriveApp.getFileById(fileId);
      if (!f.isTrashed()) {
        f.setContent(content);
        return;
      }
    } catch (e) {}
  }
  const f = DriveApp.getRootFolder().createFile(STATE_FILE_NAME, content, MimeType.PLAIN_TEXT);
  props.setProperty('STATE_FILE_ID', f.getId());
}

// Optional: run only to force a full re-scan from scratch
function resetSync() {
  const props = PropertiesService.getUserProperties();
  const fileId = props.getProperty('STATE_FILE_ID');
  if (fileId) {
    try { DriveApp.getFileById(fileId).setTrashed(true); } catch (e) {}
  }
  props.deleteAllProperties();
}
