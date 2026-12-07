/**
 * End-to-end, dependency-free tests for the file-level archive merge service.
 * Run with: node --test packages/api/src/shell/archiveMergeService.node-test.js
 *
 * Exercises real files in a temp directory: an injected mid-write failure, recovery, an "old
 * reader" holding the previous inode, and the stale-archive re-adjudication.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { ArchiveMergeService } = require('./archiveMergeService');
const { writeJsonlAtomic, replaceFile } = require('./atomicJsonlFile');

let workspaceDir;
let archiveRoot;
let service;

const FOLDER = 'default';
const FILE = 'customers';

function targetPath(folder, file) {
  return path.join(archiveRoot, folder, `${file}.jsonl`);
}

function serialize(rows) {
  return rows.map(row => `${JSON.stringify(row)}\n`).join('');
}

function writeArchive(folder, file, rows) {
  const filePath = targetPath(folder, file);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, serialize(rows));
  return filePath;
}

function readArchive(folder, file) {
  return fs
    .readFileSync(targetPath(folder, file), 'utf8')
    .split('\n')
    .filter(line => line.trim())
    .map(JSON.parse);
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbgate-merge-e2e-'));
  archiveRoot = path.join(workspaceDir, 'archive');
  fs.mkdirSync(path.join(archiveRoot, FOLDER), { recursive: true });
  service = new ArchiveMergeService({ resolvePath: targetPath });
});

afterEach(async () => {
  await fsp.rm(workspaceDir, { recursive: true, force: true });
});

describe('merge preview and commit', () => {
  test('full flow with two duplicate-key rows: preview, fix, commit and read back', async () => {
    writeArchive(FOLDER, FILE, [
      { id: 1, name: 'Alice', age: '30' },
      { id: 2, name: 'Bob', age: 25 },
    ]);
    const incomingRows = [
      { id: 3, name: 'Cyril', age: 40 },
      { id: 3, name: 'Cyril-duplicate', age: 41 },
      { id: null, name: 'No-key row' },
    ];

    const preview = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });
    assert.equal(preview.hasConflicts, true);
    const dup = preview.conflicts.find(c => c.type === 'duplicate-incoming-key');
    assert.ok(dup);
    assert.equal(dup.occurrences.length, 2);

    // committing without a resolution must fail and leave the file untouched
    const before = fs.readFileSync(targetPath(FOLDER, FILE), 'utf8');
    await assert.rejects(
      () =>
        service.commit({
          folder: FOLDER,
          file: FILE,
          incomingRows,
          mergeKey: ['id'],
          baseFingerprint: preview.baseFingerprint,
        }),
      err => err.code === 'unresolved-conflict'
    );
    assert.equal(fs.readFileSync(targetPath(FOLDER, FILE), 'utf8'), before);

    // user fixes the duplicate with one revised row; the empty-key row is still appended
    const committed = await service.commit({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: preview.baseFingerprint,
      resolutions: [
        { conflictIndex: preview.conflicts.indexOf(dup), row: { id: 3, name: 'Cyril', age: 40 } },
      ],
    });
    assert.equal(committed.committed, true);

    const dataRows = await service.readDataRows(FOLDER, FILE);
    assert.deepEqual(
      dataRows.map(row => row.id),
      // automatic appends (incl. the empty-key row) keep incoming order; the user-revised row for
      // the formerly duplicated key is appended when the conflict is resolved
      [1, 2, null, 3]
    );
    const cyril = dataRows.find(row => row.id === 3);
    assert.deepEqual(cyril, { id: 3, name: 'Cyril', age: 40 });
    assert.equal(dataRows.filter(row => row.id === 3).length, 1);
  });

  test('field type change keeps the original value until the user resolves it', async () => {
    writeArchive(FOLDER, FILE, [{ id: 1, age: '30' }]);
    const incomingRows = [{ id: 1, age: 31 }];
    const preview = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });
    assert.equal(preview.conflicts[0].type, 'field-type-change');
    assert.equal(preview.previewRows[0].age, '30');

    await service.commit({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: preview.baseFingerprint,
      resolutions: [{ conflictIndex: 0, resolution: 'keep-original' }],
    });
    assert.deepEqual(readArchive(FOLDER, FILE), [{ id: 1, age: '30' }]);

    const preview2 = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });
    await service.commit({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: preview2.baseFingerprint,
      resolutions: [{ conflictIndex: 0, row: { id: 1, age: 31 } }],
    });
    assert.deepEqual(readArchive(FOLDER, FILE), [{ id: 1, age: 31 }]);
  });
});

describe('stale archive re-adjudication', () => {
  test('an external change between preview and commit is refused and nothing is written', async () => {
    const filePath = writeArchive(FOLDER, FILE, [{ id: 1, v: 'a' }]);
    const incomingRows = [{ id: 2, v: 'b' }];
    const preview = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });

    // another writer publishes a new version before confirm
    writeArchive(FOLDER, FILE, [{ id: 1, v: 'changed-elsewhere' }]);
    const changedContent = fs.readFileSync(filePath, 'utf8');

    await assert.rejects(
      () =>
        service.commit({
          folder: FOLDER,
          file: FILE,
          incomingRows,
          mergeKey: ['id'],
          baseFingerprint: preview.baseFingerprint,
        }),
      err => err.code === 'stale-archive'
    );
    // the newer archive must not be overwritten by the old preview
    assert.equal(fs.readFileSync(filePath, 'utf8'), changedContent);

    // re-running the adjudication against the current content succeeds
    const rePreview = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });
    await service.commit({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: rePreview.baseFingerprint,
    });
    assert.deepEqual(readArchive(FOLDER, FILE), [
      { id: 1, v: 'changed-elsewhere' },
      { id: 2, v: 'b' },
    ]);
  });
});

describe('mid-write failure and recovery', () => {
  test('an injected failure during the temp write restores the original content', async () => {
    const originalRows = [
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
    ];
    const filePath = writeArchive(FOLDER, FILE, originalRows);
    const originalContent = fs.readFileSync(filePath, 'utf8');

    const failingService = new ArchiveMergeService({
      resolvePath: targetPath,
      faultInjection: { failAtomicWriteAfterRows: 1 },
    });
    const incomingRows = [{ id: 3, name: 'Cyril' }];
    const preview = await failingService.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });

    await assert.rejects(
      () =>
        failingService.commit({
          folder: FOLDER,
          file: FILE,
          incomingRows,
          mergeKey: ['id'],
          baseFingerprint: preview.baseFingerprint,
        }),
      /Injected write failure/
    );

    // original file is intact at its original path
    assert.equal(fs.readFileSync(filePath, 'utf8'), originalContent);
    assert.deepEqual(readArchive(FOLDER, FILE), originalRows);
    // no temp or backup artifacts remain in the folder
    const leftovers = fs
      .readdirSync(path.dirname(filePath))
      .filter(name => name.includes('.tmp') || name.includes('.bak'));
    assert.deepEqual(leftovers, []);

    // a retry with a healthy service publishes the merge successfully
    const retryPreview = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });
    await service.commit({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: retryPreview.baseFingerprint,
    });
    assert.deepEqual(readArchive(FOLDER, FILE), [...originalRows, { id: 3, name: 'Cyril' }]);
  });

  test('writeJsonlAtomic recovers when failure happens after rows were streamed', async () => {
    const filePath = path.join(workspaceDir, 'plain.jsonl');
    await fsp.writeFile(filePath, serialize([{ id: 1 }]));
    const original = await fsp.readFile(filePath, 'utf8');
    await assert.rejects(
      () =>
        writeJsonlAtomic(
          filePath,
          [
            { id: 1 },
            { id: 2 },
          ],
          {
            onBeforeClose: async tempPath => {
              // simulate process crash while the temp file already contains partial data
              await fsp.appendFile(tempPath, '{"broken":');
              throw new Error('DBGM-00000 simulated crash');
            },
          }
        ),
      /simulated crash/
    );
    assert.equal(await fsp.readFile(filePath, 'utf8'), original);
    assert.equal(fs.existsSync(filePath), true);
  });
});

describe('old reader visibility across the swap', () => {
  test('a reader opened before the swap keeps the old inode; reopen sees the new version', async () => {
    const filePath = writeArchive(FOLDER, FILE, [{ id: 1, v: 'old' }]);
    // "old reader": file descriptor opened against the current (old) inode
    const oldFd = fs.openSync(filePath, 'r');
    const oldInode = fs.fstatSync(oldFd).ino;

    const incomingRows = [{ id: 2, v: 'new' }];
    const preview = await service.preview({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
    });
    await service.commit({
      folder: FOLDER,
      file: FILE,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: preview.baseFingerprint,
    });

    // old reader still observes the old version through its held inode
    const oldBuffer = Buffer.alloc(1024);
    const oldBytes = fs.readSync(oldFd, oldBuffer, 0, oldBuffer.length, 0);
    assert.ok(oldBuffer.slice(0, oldBytes).toString('utf8').includes('"v":"old"'));
    assert.equal(fs.fstatSync(oldFd).ino, oldInode);
    fs.closeSync(oldFd);

    // the read interface / a reopened reader sees exactly the new version
    const dataRows = await service.readDataRows(FOLDER, FILE);
    assert.deepEqual(dataRows, [
      { id: 1, v: 'old' },
      { id: 2, v: 'new' },
    ]);
    const newFd = fs.openSync(filePath, 'r');
    assert.notEqual(fs.fstatSync(newFd).ino, oldInode);
    fs.closeSync(newFd);
  });

  test('the Windows-style backup swap swaps content and removes the backup', async () => {
    const filePath = path.join(workspaceDir, 'win.jsonl');
    await fsp.writeFile(filePath, serialize([{ id: 1, v: 'win-original' }]));
    const original = await fsp.readFile(filePath, 'utf8');
    const tempPath = path.join(workspaceDir, 'win.tmp');
    await fsp.writeFile(tempPath, serialize([{ id: 1, v: 'win-new' }]));

    await replaceFile(filePath, tempPath, { isWindows: true });
    assert.equal(await fsp.readFile(filePath, 'utf8'), serialize([{ id: 1, v: 'win-new' }]));
    const backups = fs.readdirSync(workspaceDir).filter(name => name.endsWith('.bak'));
    assert.deepEqual(backups, []);
    assert.notEqual(await fsp.readFile(filePath, 'utf8'), original);
  });
});

describe('append mode', () => {
  test('appends every incoming row and preserves the header', async () => {
    const header = { __isStreamHeader: true, tableInfo: { pureName: FILE } };
    writeArchive(FOLDER, FILE, [header, { id: 1, v: 'a' }]);
    await service.append({
      folder: FOLDER,
      file: FILE,
      incomingRows: [
        { id: 2, v: 'b' },
        { id: 2, v: 'b-duplicate' },
      ],
    });
    const rows = readArchive(FOLDER, FILE);
    assert.deepEqual(rows[0], header);
    assert.equal(rows.length, 4);
    const dataRows = await service.readDataRows(FOLDER, FILE);
    assert.equal(dataRows.length, 3);
  });

  test('append also rejects a stale fingerprint', async () => {
    writeArchive(FOLDER, FILE, [{ id: 1, v: 'a' }]);
    const { fingerprintRows } = require('./archiveMergeEngine');
    const staleFingerprint = fingerprintRows([{ id: 999 }]);
    await assert.rejects(
      () =>
        service.append({
          folder: FOLDER,
          file: FILE,
          incomingRows: [{ id: 2, v: 'b' }],
          baseFingerprint: staleFingerprint,
        }),
      err => err.code === 'stale-archive'
    );
    assert.deepEqual(readArchive(FOLDER, FILE), [{ id: 1, v: 'a' }]);
  });
});
