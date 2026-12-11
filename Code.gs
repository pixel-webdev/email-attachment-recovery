const FOLDER_NAME = 'Email Docs';
const STATE_FILE_NAME = 'email-docs-sync-state.json';
const QUERY = 'has:attachment (in:inbox OR in:sent)';
const BATCH_SIZE = 50;
const MAX_RUNTIME_MS = 4.5 * 60 * 1000;
const ALLOWED_EXTS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'zip'
]);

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
  let skippedInlineCount = 0;
  let errorCount = 0;

  function isAllowedAttachment_(att) {
    const name = (att.getName() || '').trim();
    if (!name) return false;
    const mime = (att.getContentType() || '').toLowerCase();
    const extMatch = name.toLowerCase().match(/\.([a-z0-9]+)$/);
    const ext = extMatch ? extMatch[1] : '';
    if (ALLOWED_EXTS.has(ext)) return true;
    if (mime && !mime.startsWith('image/')) return true;
    return false;
  }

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

  function processMessage_(message) {
    const msgId = message.getId();
    const msgDate = message.getDate();
    const attachments = message.getAttachments({
      includeInlineImages: false,
      includeAttachments: true
    });

    for (let i = 0; i < attachments.length; i++) {
      const key = msgId + ':' + i;
      if (state.processedKeys[key]) continue;

      const att = attachments[i];
      if (!isAllowedAttachment_(att)) {
        skippedInlineCount++;
        state.processedKeys[key] = 1;
        continue;
      }

      try {
        const origName = att.getName().trim();
        const blob = att.copyBlob();
        const bytes = blob.getBytes();
        const hashBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
        const hash = hashBytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');

        if (state.contentHashes[hash]) {
          skippedDupCount++;
          state.processedKeys[key] = 1;
          continue;
        }

        // Skip files already present in Email Docs before this script ran (matched by exact name + byte size)
        const nameSizeKey = origName + ':' + bytes.length;
        if (state.existingNameSize[nameSizeKey]) {
          state.contentHashes[hash] = origName;
          state.processedKeys[key] = 1;
          skippedDupCount++;
          continue;
        }

        const uniqueName = makeUniqueName_(origName, msgDate, msgId, i);
        folder.createFile(blob).setName(uniqueName);
        getExistingNames_().add(uniqueName);

        state.contentHashes[hash] = uniqueName;
        state.existingNameSize[uniqueName + ':' + bytes.length] = 1;
        state.processedKeys[key] = 1;
        savedCount++;
      } catch (err) {
        errorCount++;
        Logger.log('Error on msg ' + msgId + ' att #' + i + ' (' + att.getName() + '): ' + err);
      }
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
      Logger.log('Paused during recent scan. Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped inline/img: ' + skippedInlineCount + ', Errors: ' + errorCount);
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
        Logger.log('Backfill complete! Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped inline/img: ' + skippedInlineCount + ', Errors: ' + errorCount);
        return;
      }

      for (const thread of threads) {
        for (const message of thread.getMessages()) {
          processMessage_(message);
        }
        if (Date.now() - startTime > MAX_RUNTIME_MS) {
          saveState_(state);
          Logger.log('Paused backfill at offset ' + (state.backfillOffset || 0) + '. Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped inline/img: ' + skippedInlineCount + ', Errors: ' + errorCount);
          return;
        }
      }

      state.backfillOffset = (state.backfillOffset || 0) + threads.length;
      saveState_(state);
    }
  }

  saveState_(state);
  Logger.log('Run complete. Saved: ' + savedCount + ', Skipped dups: ' + skippedDupCount + ', Skipped inline/img: ' + skippedInlineCount + ', Errors: ' + errorCount);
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
