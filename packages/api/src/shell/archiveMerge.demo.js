/**
 * Manual end-to-end demonstration of the full scenario from the task description. Not a test file
 * (no *.test.js suffix), run directly:
 *   node packages/api/src/shell/archiveMerge.demo.js
 *
 * Scenario:
 *  1. Open the merge preview with two incoming rows sharing the same merge key.
 *  2. Resolve the duplicate and confirm the publish.
 *  3. Inject a failure in the middle of the replacement write and verify recovery.
 *  4. Verify content through the read interface and through a reopened "preview".
 *  5. Verify an old reader (open file descriptor) keeps the old version until it reopens.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const { ArchiveMergeService } = require('./archiveMergeService');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dbgate-merge-demo-'));
  const folder = 'default';
  const file = 'customers';
  const dir = path.join(root, 'archive', folder);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${file}.jsonl`);

  const resolvePath = (f, n) => path.join(root, 'archive', f, `${n}.jsonl`);
  const service = new ArchiveMergeService({ resolvePath });

  // original archive content
  const original = [
    { id: 1, name: 'Alice', age: '31' },
    { id: 2, name: 'Bob', age: 28 },
  ];
  fs.writeFileSync(filePath, original.map(row => JSON.stringify(row) + '\n').join(''));
  console.log('1. Original archive:', JSON.stringify(original));

  // incoming data contains TWO rows with the same merge key id=3 and one empty-key row
  const incomingRows = [
    { id: 3, name: 'Cyril', age: 40 },
    { id: 3, name: 'Cyril-duplicate', age: 41 },
    { id: null, name: 'Walk-in' },
  ];
  const preview = await service.preview({ folder, file, incomingRows, mergeKey: ['id'] });
  console.log('2. Preview conflicts:', preview.conflicts.map(c => ({ type: c.type, key: c.key })));
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].type, 'duplicate-incoming-key');

  // user fixes the duplicate by publishing one corrected row
  const committed = await service.commit({
    folder,
    file,
    incomingRows,
    mergeKey: ['id'],
    baseFingerprint: preview.baseFingerprint,
    resolutions: [{ conflictIndex: 0, row: { id: 3, name: 'Cyril', age: 40 } }],
  });
  console.log('3. Committed, new fingerprint:', committed.newFingerprint.slice(0, 12), '...');
  const afterCommit = await service.readDataRows(folder, file);
  console.log('   Read interface now returns:', JSON.stringify(afterCommit));
  assert.equal(afterCommit.filter(r => r.id === 3).length, 1);
  assert.ok(afterCommit.some(r => r.id === null && r.name === 'Walk-in'));

  // reopen the preview: no more conflicts for the same incoming data against the new archive
  const reopen = await service.preview({ folder, file, incomingRows, mergeKey: ['id'] });
  console.log('4. Reopened preview conflict count:', reopen.conflicts.length);

  // mid-write failure: simulate a crash while the temp file is being written
  const beforeFailure = fs.readFileSync(filePath, 'utf8');
  const failing = new ArchiveMergeService({
    resolvePath,
    faultInjection: { failAtomicWriteAfterRows: 1 },
  });
  const preview2 = await failing.preview({
    folder,
    file,
    incomingRows: [{ id: 9, name: 'Late' }],
    mergeKey: ['id'],
  });
  let failed = false;
  try {
    await failing.commit({
      folder,
      file,
      incomingRows: [{ id: 9, name: 'Late' }],
      mergeKey: ['id'],
      baseFingerprint: preview2.baseFingerprint,
    });
  } catch (err) {
    failed = true;
    console.log('5. Injected mid-write failure:', err.message);
  }
  assert.ok(failed);
  assert.equal(fs.readFileSync(filePath, 'utf8'), beforeFailure, 'original content must be restored');
  const leftovers = fs.readdirSync(dir).filter(n => n.endsWith('.tmp') || n.endsWith('.bak'));
  assert.deepEqual(leftovers, []);
  console.log('   Original file intact, no temp/backup artifacts remain');

  // old reader keeps the old inode across a successful swap
  const oldFd = fs.openSync(filePath, 'r');
  const oldInode = fs.fstatSync(oldFd).ino;
  const healthy = new ArchiveMergeService({ resolvePath });
  const preview3 = await healthy.preview({
    folder,
    file,
    incomingRows: [{ id: 9, name: 'Late' }],
    mergeKey: ['id'],
  });
  await healthy.commit({
    folder,
    file,
    incomingRows: [{ id: 9, name: 'Late' }],
    mergeKey: ['id'],
    baseFingerprint: preview3.baseFingerprint,
  });
  const oldContent = fs.readFileSync(oldFd, 'utf8');
  fs.closeSync(oldFd);
  assert.ok(oldContent.includes('Cyril') && !oldContent.includes('Late'));
  assert.equal(fs.fstatSync(fs.openSync(filePath, 'r')).ino !== oldInode, true);
  const finalRows = await healthy.readDataRows(folder, file);
  console.log('6. Old reader kept the previous version; reopened read interface returns:');
  console.log('  ', JSON.stringify(finalRows));
  assert.ok(finalRows.some(r => r.id === 9 && r.name === 'Late'));

  await fsp.rm(root, { recursive: true, force: true });
  console.log('\nALL CHECKS PASSED');
}

main().catch(err => {
  console.error('DEMO FAILED:', err);
  process.exit(1);
});
