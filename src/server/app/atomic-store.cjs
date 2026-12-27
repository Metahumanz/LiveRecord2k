'use strict';

const fsp = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

const CURRENT_STORE_SCHEMA_VERSION = 2;

function migrateStore(input) {
  const source = input && typeof input === 'object' ? input : {};
  const schemaVersion = Number(source.schemaVersion || 0);
  const migrated = {
    schemaVersion: CURRENT_STORE_SCHEMA_VERSION,
    settings: source.settings && typeof source.settings === 'object' ? { ...source.settings } : {},
    rooms: Array.isArray(source.rooms) ? source.rooms : [],
    recordings: Array.isArray(source.recordings) ? source.recordings : [],
    mediaJobs: Array.isArray(source.mediaJobs) ? source.mediaJobs : [],
    segmentCleanups: Array.isArray(source.segmentCleanups) ? source.segmentCleanups : [],
    mergeCancelledGroups: Array.isArray(source.mergeCancelledGroups)
      ? source.mergeCancelledGroups.filter(key => typeof key === 'string' && key.includes('\u0000')) : [],
    mergeFailedSelections: Array.isArray(source.mergeFailedSelections) ? source.mergeFailedSelections : [],
    mergeCancelledSelections: Array.isArray(source.mergeCancelledSelections) ? source.mergeCancelledSelections
      : (Array.isArray(source.rooms) ? source.rooms : []).filter(room => room.cancelledMergeProgress?.manual)
        .map(room => ({ roomId: room.id, mergeGroup: room.cancelledMergeProgress.mergeGroup,
          sourcePaths: room.cancelledMergeProgress.sourcePaths }))
  };
  if (schemaVersion < 2 && migrated.settings.accessPassword && !migrated.settings.accessPasswordHash) {
    migrated.settings.legacyAccessPassword = String(migrated.settings.accessPassword);
  }
  delete migrated.settings.accessPassword;
  return migrated;
}

async function readJson(pathname) {
  const value = JSON.parse(await fsp.readFile(pathname, 'utf8'));
  // A syntactically valid scalar or a damaged room list must not become an
  // empty installation on the next automatic save. Older stores may omit keys.
  const isObject = (item) => item && typeof item === 'object' && !Array.isArray(item);
  if (!isObject(value) || ('settings' in value && !isObject(value.settings)) ||
      ('rooms' in value && (!Array.isArray(value.rooms) || !value.rooms.every(isObject))) ||
      ('recordings' in value && !Array.isArray(value.recordings))) {
    throw new Error('配置文件结构无效。');
  }
  return value;
}

async function loadAtomicStore(storePath) {
  const backupPath = `${storePath}.backup`;
  try {
    return { store: migrateStore(await readJson(storePath)), recoveredFromBackup: false };
  } catch (primaryError) {
    try {
      return { store: migrateStore(await readJson(backupPath)), recoveredFromBackup: true, primaryError };
    } catch (backupError) {
      if (primaryError.code === 'ENOENT') {
        if (backupError.code === 'ENOENT') return { store: migrateStore({}), recoveredFromBackup: false };
        throw backupError;
      }
      throw primaryError;
    }
  }
}

class AtomicJsonStore {
  constructor(storePath, options = {}) {
    this.storePath = storePath;
    this.backupPath = `${storePath}.backup`;
    this.mode = options.mode ?? 0o600;
    this.writeChain = Promise.resolve();
    this.preserveBackupOnNextWrite = false;
  }

  async load() {
    const result = await loadAtomicStore(this.storePath);
    if (result.recoveredFromBackup) this.preserveBackupOnNextWrite = true;
    return result;
  }

  save(payload) {
    const snapshot = `${JSON.stringify(migrateStore(payload), null, 2)}\n`;
    const operation = this.writeChain.then(() => this.writeSnapshot(snapshot));
    this.writeChain = operation.catch(() => {});
    return operation;
  }

  flush() {
    return this.writeChain;
  }

  async writeSnapshot(snapshot) {
    await fsp.mkdir(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.storePath}.${process.pid}.${randomUUID()}.tmp`;
    const backupTemporary = `${temporary}.backup`;
    let handle;
    try {
      handle = await fsp.open(temporary, 'wx', this.mode);
      await handle.writeFile(snapshot, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      if (!this.preserveBackupOnNextWrite) {
        // Keep the previous backup intact if copying fails part-way through.
        const copied = await fsp.copyFile(this.storePath, backupTemporary, fsp.constants.COPYFILE_EXCL)
          .then(() => true, (error) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          });
        if (copied) {
          await fsp.chmod(backupTemporary, this.mode);
          await fsp.rename(backupTemporary, this.backupPath);
        }
      }
      await fsp.rename(temporary, this.storePath);
      await fsp.chmod(this.storePath, this.mode);
      this.preserveBackupOnNextWrite = false;
    } finally {
      await handle?.close().catch(() => {});
      await fsp.rm(temporary, { force: true }).catch(() => {});
      await fsp.rm(backupTemporary, { force: true }).catch(() => {});
    }
  }
}

module.exports = { AtomicJsonStore, loadAtomicStore, migrateStore, CURRENT_STORE_SCHEMA_VERSION };
