/**
 * Controller-level tests for the two-phase archive merge routes.
 * Run with: node --test packages/api/src/controllers/archiveMerge.node-test.js
 *
 * The controller's external dependencies are stubbed (the same approach as archive.test.js), while
 * the real merge engine, merge service and atomic file replacement run against a temp workspace.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbgate-archive-merge-ctrl-'));
process.env.WORKSPACE_DIR = workspaceDir;

const mocks = {
  '../utility/platformInfo': { isElectron: false },
  '../utility/socket': {
    emit: (...args) => mocks.emitted.push(args),
    emitChanged: (...args) => mocks.emitted.push(args),
  },
  '../utility/hasPermission': { testStandardPermission: (...args) => mocks.permissionHandler(...args) },
  '../shell': {},
  './jsldata': { closeDataStore: async jslid => mocks.closedDataStores.push(jslid) },
  '../utility/checkLicense': { isProApp: () => true },
  '../utility/directories': {
    archivedir: () => path.join(workspaceDir, 'archive'),
    uploadsdir: () => path.join(workspaceDir, 'uploads'),
    clearArchiveLinksCache: () => {},
    resolveArchiveFolder: folder => path.join(workspaceDir, 'archive', folder),
    isArchiveLink: () => false,
  },
  '../utility/loadFilesRecursive': async () => [],
  '../utility/getJslFileName': Object.assign(jslid => path.join(workspaceDir, 'jsl', String(jslid).replace(/^archive:\/\//, '') + '.jsonl'), {
    openJslFileForRead: async () => {
      throw new Error('DBGM-00000 not used in this suite');
    },
  }),
  'dbgate-tools': {
    getLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
    extractErrorLogData: err => ({ message: err.message }),
    jsonLinesParse: content =>
      content
        .split('\n')
        .filter(line => line.trim())
        .map(line => JSON.parse(line)),
  },
  '../utility/security': {
    checkUploadedFilePath: () => true,
    copyExportFile: async () => {},
  },
  '../utility/listZipEntries': async () => [],
  '../shell/unzipJsonLinesFile': async () => [],
  '../shell/zipDirectory': async () => {},
  '../shell/unzipDirectory': async () => {},
};
mocks.emitted = [];
mocks.closedDataStores = [];
mocks.permissionHandler = async () => undefined;

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (mocks[request]) return mocks[request];
  if (request === 'lodash') return require('./archiveMerge.lodashStub');
  if (request === 'fs-extra') {
    // fs-extra adds promise-returning readFile/writeFile on top of node:fs. The routes under test
    // use those promise forms, so wrap them explicitly; the sync/stream APIs come from node:fs.
    const nodeFs = require('node:fs');
    const fspModule = require('node:fs/promises');
    return {
      ...nodeFs,
      readFile: (...args) => fspModule.readFile(...args),
      writeFile: (...args) => fspModule.writeFile(...args),
      copyFile: (...args) => fspModule.copyFile(...args),
      unlink: (...args) => fspModule.unlink(...args),
      rename: (...args) => fspModule.rename(...args),
      mkdir: (...args) => fspModule.mkdir(...args),
      mkdirp: (...args) => fspModule.mkdir(...args, { recursive: true }),
      rmdir: (...args) => fspModule.rm(...args),
      exists: (...args) => fspModule.access(...args).then(() => true, () => false),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const archive = require('./archive');

const req = { user: { userId: 7, login: 'bob' } };
const folder = 'default';
const file = 'people';
const archiveDir = path.join(workspaceDir, 'archive');
const filePath = path.join(archiveDir, folder, `${file}.jsonl`);

function writeRows(rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
}

function readRows() {
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(line => line.trim())
    .map(JSON.parse);
}

beforeEach(() => {
  mocks.emitted.length = 0;
  mocks.closedDataStores.length = 0;
  fs.rmSync(archiveDir, { recursive: true, force: true });
});

afterEach(async () => {
  await fsp.rm(workspaceDir, { recursive: true, force: true });
});

describe('archive.mergePreview / mergeCommit', () => {
  test('preview reports the duplicate-key conflict and keeps original data', async () => {
    writeRows([{ id: 1, v: 'original' }]);
    const preview = await archive.mergePreview(
      {
        folder,
        file,
        mergeKey: ['id'],
        incomingRows: [
          { id: 2, v: 'a' },
          { id: 2, v: 'b' },
        ],
      },
      req
    );
    assert.equal(preview.hasConflicts, true);
    assert.equal(preview.conflicts[0].type, 'duplicate-incoming-key');
    // preview must not write anything
    assert.deepEqual(readRows(), [{ id: 1, v: 'original' }]);
  });

  test('commit with an unresolved conflict refuses and leaves the file untouched', async () => {
    writeRows([{ id: 1, v: 'original' }]);
    const preview = await archive.mergePreview(
      { folder, file, mergeKey: ['id'], incomingRows: [{ id: 1, v: 1 }] },
      req
    );
    assert.equal(preview.hasConflicts, true);
    await assert.rejects(
      () =>
        archive.mergeCommit(
          { folder, file, mergeKey: ['id'], incomingRows: [{ id: 1, v: 1 }], baseFingerprint: preview.baseFingerprint },
          req
        ),
      err => err.code === 'unresolved-conflict'
    );
    assert.deepEqual(readRows(), [{ id: 1, v: 'original' }]);
  });

  test('a resolved commit invalidates the cached reader and emits the archive change once', async () => {
    writeRows([{ id: 1, v: 'original' }]);
    const preview = await archive.mergePreview(
      { folder, file, mergeKey: ['id'], incomingRows: [{ id: 1, v: 1 }, { id: 2, v: 'new' }] },
      req
    );
    const typeConflict = preview.conflicts[0];
    const result = await archive.mergeCommit(
      {
        folder,
        file,
        mergeKey: ['id'],
        incomingRows: [
          { id: 1, v: 1 },
          { id: 2, v: 'new' },
        ],
        baseFingerprint: preview.baseFingerprint,
        resolutions: [{ conflictIndex: preview.conflicts.indexOf(typeConflict), resolution: 'keep-original' }],
      },
      req
    );
    assert.equal(result.committed, true);
    assert.deepEqual(readRows(), [
      { id: 1, v: 'original' },
      { id: 2, v: 'new' },
    ]);
    // the datastore for this archive file was invalidated (before and after the swap)
    assert.ok(mocks.closedDataStores.includes(`archive://${folder}/${file}`));
    assert.ok(mocks.closedDataStores.length >= 2);
    const changeEvents = mocks.emitted.filter(args => args[0] === 'archive-files-changed');
    assert.equal(changeEvents.length, 1);
  });

  test('a stale fingerprint is refused and the newer archive is not overwritten', async () => {
    writeRows([{ id: 1, v: 'a' }]);
    const preview = await archive.mergePreview(
      { folder, file, mergeKey: ['id'], incomingRows: [{ id: 2, v: 'b' }] },
      req
    );
    writeRows([{ id: 1, v: 'changed-elsewhere' }]);
    await assert.rejects(
      () =>
        archive.mergeCommit(
          { folder, file, mergeKey: ['id'], incomingRows: [{ id: 2, v: 'b' }], baseFingerprint: preview.baseFingerprint },
          req
        ),
      err => err.code === 'stale-archive'
    );
    assert.deepEqual(readRows(), [{ id: 1, v: 'changed-elsewhere' }]);
    assert.equal(mocks.emitted.some(args => args[0] === 'archive-files-changed'), false);
    // a refused, stale commit must have no side effects on cached readers either
    assert.deepEqual(mocks.closedDataStores, []);
  });

  test('the read interface (getArchiveData) returns the committed rows', async () => {
    writeRows([{ id: 1, v: 'old' }]);
    const preview = await archive.mergePreview(
      { folder, file, mergeKey: ['id'], incomingRows: [{ id: 2, v: 'new' }] },
      req
    );
    await archive.mergeCommit(
      {
        folder,
        file,
        mergeKey: ['id'],
        incomingRows: [{ id: 2, v: 'new' }],
        baseFingerprint: preview.baseFingerprint,
      },
      req
    );
    const rows = await archive.getArchiveData({ folder, file });
    assert.deepEqual(rows, [
      { id: 1, v: 'old' },
      { id: 2, v: 'new' },
    ]);
  });

  test('mergePreview requires archive/write', async () => {
    mocks.permissionHandler = async () => {
      throw new Error('DBGM-00265 Permission archive/write not granted');
    };
    await assert.rejects(
      () => archive.mergePreview({ folder, file, mergeKey: ['id'], incomingRows: [] }, req),
      /not granted/
    );
    mocks.permissionHandler = async () => undefined;
  });
});
