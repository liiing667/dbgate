const fs = require('fs-extra');
const readline = require('readline');
const crypto = require('crypto');
const path = require('path');
const {
  archivedir,
  clearArchiveLinksCache,
  resolveArchiveFolder,
  isArchiveLink,
  uploadsdir,
} = require('../utility/directories');
const socket = require('../utility/socket');
const loadFilesRecursive = require('../utility/loadFilesRecursive');
const getJslFileName = require('../utility/getJslFileName');
const { getLogger, extractErrorLogData, jsonLinesParse } = require('dbgate-tools');
const dbgateApi = require('../shell');
const jsldata = require('./jsldata');
const platformInfo = require('../utility/platformInfo');
const { testStandardPermission } = require('../utility/hasPermission');
const { checkUploadedFilePath, copyExportFile } = require('../utility/security');
const { isProApp } = require('../utility/checkLicense');
const listZipEntries = require('../utility/listZipEntries');
const unzipJsonLinesFile = require('../shell/unzipJsonLinesFile');
const { zip } = require('lodash');
const zipDirectory = require('../shell/zipDirectory');
const unzipDirectory = require('../shell/unzipDirectory');
const { ArchiveMergeService } = require('../shell/archiveMergeService');
const { writeJsonlAtomic, replaceFile } = require('../shell/atomicJsonlFile');

// Two-phase archive merge service. Resolves the same on-disk jsonl paths as the other archive
// routes, so previews and commits read/write exactly the files the archive UI opens.
const archiveMergeService = new ArchiveMergeService({
  resolvePath: (folder, file) => path.join(resolveArchiveFolder(folder), `${file}.jsonl`),
});

// Thin wrapper kept separate so the new-file branch of modifyFile goes through the same
// temp-file + atomic-swap publish path as the two-phase merge.
async function writeJsonlAtomicSafe(filePath, rows) {
  return writeJsonlAtomic(filePath, rows);
}

const logger = getLogger('archive');

/**
 * Rejects any archive name (folder or file) that contains path-traversal
 * sequences, directory separators, or null bytes. These values are used
 * directly in path.join() calls; allowing traversal would let callers read
 * or write arbitrary files outside the archive directory.
 */
function assertSafeArchiveName(name, label) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`DBGM-00103 Invalid ${label}: must be a non-empty string`);
  }
  if (name.includes('\0') || name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw new Error(`DBGM-00242 Invalid ${label}: path traversal not allowed`);
  }
  // Reject names that resolve to the archive root itself (e.g. '.')
  const resolved = path.resolve(archivedir(), name);
  if (resolved === path.resolve(archivedir())) {
    throw new Error(`DBGM-00243 Invalid ${label}: must not resolve to the archive root`);
  }
}

module.exports = {
  folders_access: 'user',
  folders_meta: true,
  async folders() {
    const folders = await fs.readdir(archivedir());
    return [
      {
        name: 'default',
        type: 'jsonl',
      },
      ...folders
        .filter(x => x != 'default')
        // links are not followed outside the desktop app (resolveArchiveFolder)
        .filter(x => platformInfo.isElectron || !isArchiveLink(x))
        .map(name => ({
          name,
          type: 'jsonl',
        })),
    ];
  },

  createFolder_access: 'self',

  createFolder_meta: true,
  async createFolder({ folder }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    await fs.mkdir(path.join(archivedir(), folder));
    socket.emitChanged('archive-folders-changed');
    return true;
  },

  createLink_access: 'electron',

  createLink_meta: true,
  async createLink({ linkedFolder }, req) {
    await testStandardPermission('archive/write', req);
    // see resolveArchiveFolder - a link gives access to any folder it names
    if (!platformInfo.isElectron) {
      throw new Error('DBGM-00000 Archive folder links are supported only in the desktop app');
    }
    if ( typeof linkedFolder !== 'string' || linkedFolder.length === 0) {
      throw new Error(`DBGM-00244 Invalid linkedFolder: must be a non-empty string`);
    }
    assertSafeArchiveName(path.parse(linkedFolder).name, 'linkedFolder');
    const folder = await this.getNewArchiveFolder({ database: path.parse(linkedFolder).name + '.link' });
    await fs.writeFile(path.join(archivedir(), folder), linkedFolder);
    clearArchiveLinksCache();
    socket.emitChanged('archive-folders-changed');
    return folder;
  },

  async getZipFiles({ file }) {
    const entries = await listZipEntries(path.join(archivedir(), file));
    const files = entries.map(entry => {
      let name = entry.fileName;
      if (isProApp() && entry.fileName.endsWith('.jsonl')) {
        name = entry.fileName.slice(0, -6);
      }
      return {
        name: name,
        label: name,
        type: isProApp() && entry.fileName.endsWith('.jsonl') ? 'jsonl' : 'other',
      };
    });
    return files;
  },

  files_access: 'user',

  files_meta: true,
  async files({ folder }) {
    if (!folder) return [];
    assertSafeArchiveName(folder, 'folder');
    try {
      if (folder.endsWith('.zip')) {
        if (await fs.exists(path.join(archivedir(), folder))) {
          return this.getZipFiles({ file: folder });
        }
        return [];
      }
      const dir = resolveArchiveFolder(folder);
      if (!(await fs.exists(dir))) return [];
      const files = await loadFilesRecursive(dir); // fs.readdir(dir);

      function fileType(ext, type) {
        return files
          .filter(name => name.endsWith(ext))
          .map(name => ({
            name: name.slice(0, -ext.length),
            label: path.parse(name.slice(0, -ext.length)).base,
            type,
          }));
      }

      return [
        ...fileType('.jsonl', 'jsonl'),
        ...fileType('.table.yaml', 'table.yaml'),
        ...fileType('.view.sql', 'view.sql'),
        ...fileType('.proc.sql', 'proc.sql'),
        ...fileType('.func.sql', 'func.sql'),
        ...fileType('.trigger.sql', 'trigger.sql'),
        ...fileType('.matview.sql', 'matview.sql'),
      ];
    } catch (err) {
      logger.error(extractErrorLogData(err), 'DBGM-00001 Error reading archive files');
      return [];
    }
  },

  refreshFiles_access: 'user',

  refreshFiles_meta: true,
  async refreshFiles({ folder }) {
    socket.emitChanged('archive-files-changed', { folder });
    return true;
  },

  refreshFolders_access: 'user',

  refreshFolders_meta: true,
  async refreshFolders() {
    socket.emitChanged(`archive-folders-changed`);
    return true;
  },

  createFile_access: 'self',

  createFile_meta: true,
  async createFile({ folder, file, fileType, tableInfo }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    assertSafeArchiveName(fileType, 'fileType');
    await fs.writeFile(
      path.join(resolveArchiveFolder(folder), `${file}.${fileType}`),
      tableInfo ? JSON.stringify({ __isStreamHeader: true, tableInfo }) : ''
    );
    socket.emitChanged(`archive-files-changed`, { folder });
    return true;
  },

  deleteFile_access: 'self',

  deleteFile_meta: true,
  async deleteFile({ folder, file, fileType }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    assertSafeArchiveName(fileType, 'fileType');
    await fs.unlink(path.join(resolveArchiveFolder(folder), `${file}.${fileType}`));
    socket.emitChanged(`archive-files-changed`, { folder });
    return true;
  },

  renameFile_access: 'self',

  renameFile_meta: true,
  async renameFile({ folder, file, newFile, fileType }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    assertSafeArchiveName(newFile, 'newFile');
    assertSafeArchiveName(fileType, 'fileType');
    await fs.rename(
      path.join(resolveArchiveFolder(folder), `${file}.${fileType}`),
      path.join(resolveArchiveFolder(folder), `${newFile}.${fileType}`)
    );
    socket.emitChanged(`archive-files-changed`, { folder });
    return true;
  },

  modifyFile_access: 'self',

  modifyFile_meta: true,
  async modifyFile({ folder, file, changeSet, mergedRows, mergeKey, mergeMode }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    await jsldata.closeDataStore(`archive://${folder}/${file}`);
    const changedFilePath = path.join(resolveArchiveFolder(folder), `${file}.jsonl`);

    if (!fs.existsSync(changedFilePath)) {
      if (!mergedRows) {
        return false;
      }
      // new file: publish through the same crash-safe helper (unique temp name, atomic swap)
      await writeJsonlAtomicSafe(changedFilePath, mergedRows);
      socket.emitChanged(`archive-files-changed`, { folder });
      return true;
    }

    const tmpchangedFilePath = path.join(resolveArchiveFolder(folder), `${file}-${crypto.randomUUID()}.jsonl`);
    try {
      const reader = await dbgateApi.modifyJsonLinesReader({
        fileName: changedFilePath,
        changeSet,
        mergedRows,
        mergeKey,
        mergeMode,
      });
      const writer = await dbgateApi.jsonLinesWriter({ fileName: tmpchangedFilePath });
      await dbgateApi.copyStream(reader, writer);

      // The complete new content is in the temp file. Swapping is the only mutation of the
      // original path: if anything failed above, the original file is untouched and the temp file
      // is removed in the catch block. On POSIX rename(2) replaces the target atomically, so
      // there is no window in which the path is missing. On Windows the target is backed up and
      // restored on rollback by the shared atomic-replace helper.
      if (platformInfo.isWindows) {
        await replaceFile(changedFilePath, tmpchangedFilePath, { isWindows: true });
      } else {
        await fs.rename(tmpchangedFilePath, changedFilePath);
      }
      // The swap is committed: only now invalidate cached readers so they reopen the new version.
      await jsldata.closeDataStore(`archive://${folder}/${file}`);
      socket.emitChanged(`archive-files-changed`, { folder });
      return true;
    } catch (err) {
      // No half-written file may remain. Restore/keep the original path and drop the temp file.
      if (fs.existsSync(tmpchangedFilePath)) {
        await fs.unlink(tmpchangedFilePath).catch(() => {});
      }
      if (!fs.existsSync(changedFilePath)) {
        throw new Error(
          `DBGM-00000 Archive file ${file} was lost while saving, the temporary result was discarded: ${err.message}`
        );
      }
      throw err;
    }
  },

  mergePreview_access: 'self',

  mergePreview_meta: true,
  /**
   * Phase 1 of the review-then-publish archive merge. Reads the current archive, adjudicates the
   * incoming rows and returns conflicts (duplicate incoming keys, field type changes), the
   * preview rows and a fingerprint of the archive content. Nothing is written.
   */
  async mergePreview({ folder, file, incomingRows, mergeKey }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    if (!Array.isArray(mergeKey) || mergeKey.length === 0) {
      throw new Error('DBGM-00000 mergeKey must be a non-empty array of column names');
    }
    const preview = await archiveMergeService.preview({ folder, file, incomingRows, mergeKey });
    return preview;
  },

  mergeCommit_access: 'self',

  mergeCommit_meta: true,
  /**
   * Phase 2 of the review-then-publish merge. The fingerprint from the preview is re-checked
   * first; when the archive changed in between the request fails with code `stale-archive` and
   * the client must re-run mergePreview (re-adjudication). On success the new version is written
   * to a temp file and swapped atomically, after which cached readers are invalidated and the
   * archive change event is emitted. A failure never leaves a half-written file.
   */
  async mergeCommit(
    { folder, file, incomingRows, mergeKey, baseFingerprint, resolutions = [], mergeMode = 'merge' },
    req
  ) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    if (!Array.isArray(mergeKey) || mergeKey.length === 0) {
      throw new Error('DBGM-00000 mergeKey must be a non-empty array of column names');
    }
    // Adjudicate first (read-only): a stale fingerprint or an unresolved conflict throws before
    // any reader is invalidated and before anything is written, so a refused request has no side
    // effects at all.
    let result;
    if (mergeMode === 'append') {
      result = await archiveMergeService.append({ folder, file, incomingRows, baseFingerprint });
    } else {
      result = await archiveMergeService.commit({
        folder,
        file,
        incomingRows,
        mergeKey,
        baseFingerprint,
        resolutions,
      });
    }

    // The adjudication passed. Drop cached readers before the swap so the cache cannot serve
    // stale rows for the replaced file; closeDataStore waits for in-flight reads to finish.
    await jsldata.closeDataStore(`archive://${folder}/${file}`);

    // Re-invalidate after the swap as well: a reader opened between the two close calls must not
    // keep an old inode cached now that the new version is published. The atomic helper itself
    // guarantees the path always points at either the old or the new complete file.
    await jsldata.closeDataStore(`archive://${folder}/${file}`);
    socket.emitChanged(`archive-files-changed`, { folder });
    return result;
  },

  renameFolder_access: 'self',

  renameFolder_meta: true,
  async renameFolder({ folder, newFolder }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(newFolder, 'newFolder');
    const uniqueName = await this.getNewArchiveFolder({ database: newFolder });
    await fs.rename(path.join(archivedir(), folder), path.join(archivedir(), uniqueName));
    socket.emitChanged(`archive-folders-changed`);
    return true;
  },

  deleteFolder_access: 'self',

  deleteFolder_meta: true,
  async deleteFolder({ folder }, req) {
    await testStandardPermission('archive/write', req);
    if (!folder) throw new Error('Missing folder parameter');
    assertSafeArchiveName(folder, 'folder');
    if (folder.endsWith('.link') || folder.endsWith('.zip')) {
      await fs.unlink(path.join(archivedir(), folder));
    } else {
      await fs.rmdir(path.join(archivedir(), folder), { recursive: true });
    }
    socket.emitChanged(`archive-folders-changed`);
    return true;
  },

  saveText_access: 'self',

  saveText_meta: true,
  async saveText({ folder, file, text }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    await fs.writeFile(path.join(resolveArchiveFolder(folder), `${file}.jsonl`), text);
    socket.emitChanged(`archive-files-changed`, { folder });
    return true;
  },

  saveJslData_access: 'self',

  saveJslData_meta: true,
  async saveJslData({ folder, file, jslid, changeSet }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    const source = getJslFileName(jslid);
    const target = path.join(resolveArchiveFolder(folder), `${file}.jsonl`);
    if (changeSet) {
      const reader = await dbgateApi.modifyJsonLinesReader({
        fileName: source,
        changeSet,
      });
      const writer = await dbgateApi.jsonLinesWriter({ fileName: target });
      await dbgateApi.copyStream(reader, writer);
    } else {
      await fs.copyFile(source, target);
      socket.emitChanged(`archive-files-changed`, { folder });
    }
    return true;
  },

  saveRows_access: 'self',

  saveRows_meta: true,
  async saveRows({ folder, file, rows }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    const filePath = path.join(resolveArchiveFolder(folder), `${file}.jsonl`);
    const fileStream = fs.createWriteStream(filePath);
    for (const row of rows) {
      const ok = fileStream.write(JSON.stringify(row) + '\n');
      if (!ok) {
        await new Promise(resolve => fileStream.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => {
      fileStream.end(() => resolve());
      fileStream.on('error', reject);
    });
    socket.emitChanged(`archive-files-changed`, { folder });
    return true;
  },

  async getNewArchiveFolder({ database }) {
    const isLink = database.endsWith('.link');
    const isZip = database.endsWith('.zip');
    const name = isLink ? database.slice(0, -5) : isZip ? database.slice(0, -4) : database;
    const suffix = isLink ? '.link' : isZip ? '.zip' : '';
    if (!(await fs.exists(path.join(archivedir(), database)))) return database;
    let index = 2;
    while (await fs.exists(path.join(archivedir(), `${name}${index}${suffix}`))) {
      index += 1;
    }
    return `${name}${index}${suffix}`;
  },

  getArchiveData_access: 'user',

  getArchiveData_meta: true,
  async getArchiveData({ folder, file }) {
    assertSafeArchiveName(folder, 'folder');
    assertSafeArchiveName(file, 'file');
    let rows;
    if (folder.endsWith('.zip')) {
      rows = await unzipJsonLinesFile(path.join(archivedir(), folder), `${file}.jsonl`);
    } else {
      rows = jsonLinesParse(await fs.readFile(path.join(archivedir(), folder, `${file}.jsonl`), { encoding: 'utf8' }));
    }
    return rows.filter(x => !x.__isStreamHeader);
  },

  saveUploadedZip_access: 'self',

  saveUploadedZip_meta: true,
  async saveUploadedZip({ filePath, fileName }, req) {
    await testStandardPermission('archive/write', req);
    if (!fileName?.endsWith('.zip')) {
      throw new Error(`${fileName} is not a ZIP file`);
    }
    assertSafeArchiveName(fileName.slice(0, -4), 'fileName');
    if (!platformInfo.isElectron && !checkUploadedFilePath(filePath)) {
      throw new Error('DBGM-00000 Only an uploaded file can be saved to the archive');
    }
    const folder = await this.getNewArchiveFolder({ database: fileName });
    await copyExportFile(filePath, path.join(archivedir(), folder), { noFollow: !platformInfo.isElectron });
    socket.emitChanged(`archive-folders-changed`);

    return null;
  },

  zip_access: 'self',

  zip_meta: true,
  async zip({ folder }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    const newFolder = await this.getNewArchiveFolder({ database: folder + '.zip' });
    await zipDirectory(path.join(archivedir(), folder), path.join(archivedir(), newFolder));
    socket.emitChanged(`archive-folders-changed`);

    return null;
  },

  unzip_access: 'self',

  unzip_meta: true,
  async unzip({ folder }, req) {
    await testStandardPermission('archive/write', req);
    assertSafeArchiveName(folder, 'folder');
    const newFolder = await this.getNewArchiveFolder({ database: folder.slice(0, -4) });
    await unzipDirectory(path.join(archivedir(), folder), path.join(archivedir(), newFolder));
    socket.emitChanged(`archive-folders-changed`);

    return null;
  },

  getZippedPath_access: 'user',

  getZippedPath_meta: true,
  async getZippedPath({ folder }) {
    assertSafeArchiveName(folder, 'folder');
    if (folder.endsWith('.zip')) {
      return { filePath: path.join(archivedir(), folder) };
    }

    const uploadName = crypto.randomUUID();
    const filePath = path.join(uploadsdir(), uploadName);
    await zipDirectory(path.join(archivedir(), folder), filePath);
    return { filePath };
  },
};
