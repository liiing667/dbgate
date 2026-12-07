/**
 * Dependency-free tests for the archive merge engine, runnable with the built-in test runner:
 *   node --test packages/api/src/shell/archiveMergeEngine.node-test.js
 * The *.node-test.js suffix keeps Jest (testMatch **\/*.test.js) from picking these up in CI.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  extractMergeKey,
  stableStringify,
  previewMerge,
  commitMerge,
  fingerprintRows,
} = require('./archiveMergeEngine');

describe('merge key extraction', () => {
  test('object key order does not change the merge key', () => {
    assert.equal(
      extractMergeKey({ id: 1, name: 'a' }, ['id', 'name']),
      extractMergeKey({ name: 'a', id: 1 }, ['id', 'name'])
    );
    assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
  });

  test('missing, null and empty-string key columns make an empty-key row', () => {
    assert.equal(extractMergeKey({ id: null }, ['id']), null);
    assert.equal(extractMergeKey({ id: '' }, ['id']), null);
    assert.equal(extractMergeKey({ other: 1 }, ['id']), null);
    assert.equal(extractMergeKey({ id: 0, code: 'x' }, ['id', 'code']), stableStringify({ id: 0, code: 'x' }));
  });
});

describe('empty merge key', () => {
  const mergeKey = ['id'];
  const existingRows = [{ id: 1, v: 'old' }];
  const incomingRows = [
    { id: null, v: 'null-key' },
    { v: 'no-key-column' },
    { id: '', v: 'empty-string-key' },
  ];

  test('empty-key rows are always inserted and never conflict with each other', () => {
    const preview = previewMerge({ existingRows, incomingRows, mergeKey });
    assert.equal(preview.conflicts.length, 0);
    assert.equal(preview.incomingEmptyRows.length, 3);
    assert.equal(preview.outputRows.length, 4);
    assert.deepEqual(
      preview.outputRows.map(row => row.v),
      ['old', 'null-key', 'no-key-column', 'empty-string-key']
    );
  });

  test('an empty-key incoming row cannot match an existing row', () => {
    const preview = previewMerge({
      existingRows: [{ id: null, v: 'existing-null' }],
      incomingRows: [{ id: null, v: 'incoming-null' }],
      mergeKey,
    });
    assert.equal(preview.outputRows.length, 2);
    assert.deepEqual(preview.outputRows[0], { id: null, v: 'existing-null' });
  });
});

describe('duplicate incoming merge key', () => {
  const mergeKey = ['id'];
  const incomingRows = [
    { id: 1, v: 'first' },
    { id: 1, v: 'second' },
  ];

  test('two identical keys matching an archive row produce one conflict and keep the original', () => {
    const existingRows = [{ id: 1, v: 'original' }];
    const preview = previewMerge({ existingRows, incomingRows, mergeKey });
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0].type, 'duplicate-incoming-key');
    assert.equal(preview.conflicts[0].occurrences.length, 2);
    assert.deepEqual(preview.outputRows[0], { id: 1, v: 'original' });
    assert.equal(preview.appendedRows.length, 0);
  });

  test('two identical keys without an archive row are not both appended', () => {
    const preview = previewMerge({ existingRows: [], incomingRows, mergeKey });
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0].existingIndex, null);
    assert.equal(preview.outputRows.length, 0);
  });

  test('commit is refused while the duplicate conflict is unresolved', () => {
    const existingRows = [{ id: 1, v: 'original' }];
    const { baseFingerprint } = previewMerge({ existingRows, incomingRows, mergeKey });
    assert.throws(
      () => commitMerge({ existingRows, incomingRows, mergeKey, baseFingerprint }),
      err => err.code === 'unresolved-conflict'
    );
  });

  test('a custom resolution applies one user-revised row in the archive position', () => {
    const existingRows = [{ id: 1, v: 'original' }];
    const preview = previewMerge({ existingRows, incomingRows, mergeKey });
    const committed = commitMerge({
      existingRows,
      incomingRows,
      mergeKey,
      baseFingerprint: preview.baseFingerprint,
      resolutions: [{ conflictIndex: 0, row: { id: 1, v: 'user-fixed' } }],
    });
    assert.deepEqual(committed.outputRows, [{ id: 1, v: 'user-fixed' }]);
  });

  test('a discard resolution restores the original row', () => {
    const existingRows = [{ id: 1, v: 'original' }];
    const committed = commitMerge({
      existingRows,
      incomingRows,
      mergeKey,
      baseFingerprint: previewMerge({ existingRows, incomingRows, mergeKey }).baseFingerprint,
      resolutions: [{ conflictIndex: 0, resolution: 'discard' }],
    });
    assert.deepEqual(committed.outputRows, existingRows);
  });

  test('an append-only duplicate resolved with a custom row appends exactly one row', () => {
    const preview = previewMerge({ existingRows: [], incomingRows, mergeKey });
    const committed = commitMerge({
      existingRows: [],
      incomingRows,
      mergeKey,
      baseFingerprint: preview.baseFingerprint,
      resolutions: [{ conflictIndex: 0, row: { id: 1, v: 'deduplicated' } }],
    });
    assert.deepEqual(committed.outputRows, [{ id: 1, v: 'deduplicated' }]);
  });
});

describe('field type changes', () => {
  const mergeKey = ['id'];
  const existingRows = [{ id: 1, v: 'text', flag: true, n: 5 }];

  test('a changed JSON type is reported and the original value is kept', () => {
    const preview = previewMerge({
      existingRows,
      incomingRows: [{ id: 1, v: 123, flag: false, n: 6 }],
      mergeKey,
    });
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0].type, 'field-type-change');
    assert.deepEqual(preview.conflicts[0].fields.map(f => f.field), ['v']);
    // conflicting field keeps the original value, compatible updates still apply
    assert.deepEqual(preview.outputRows[0], { id: 1, v: 'text', flag: false, n: 6 });
  });

  test('an incoming null clears the field instead of raising a conflict', () => {
    const preview = previewMerge({
      existingRows,
      incomingRows: [{ id: 1, v: null }],
      mergeKey,
    });
    assert.equal(preview.conflicts.length, 0);
    assert.equal(preview.outputRows[0].v, null);
  });

  test('a new field and a string-to-string update do not conflict', () => {
    const preview = previewMerge({
      existingRows,
      incomingRows: [{ id: 1, v: 'new-text', extra: ['x'] }],
      mergeKey,
    });
    assert.equal(preview.conflicts.length, 0);
    assert.deepEqual(preview.outputRows[0], { id: 1, v: 'new-text', flag: true, n: 5, extra: ['x'] });
  });

  test('a custom resolution accepts the user revision including the typed value', () => {
    const preview = previewMerge({
      existingRows,
      incomingRows: [{ id: 1, v: 123 }],
      mergeKey,
    });
    const committed = commitMerge({
      existingRows,
      incomingRows: [{ id: 1, v: 123 }],
      mergeKey,
      baseFingerprint: preview.baseFingerprint,
      resolutions: [{ conflictIndex: 0, row: { id: 1, v: 123, flag: true, n: 5 } }],
    });
    assert.equal(committed.outputRows[0].v, 123);
  });

  test('discard and keep-original both retain the original typed value', () => {
    const incomingRows = [{ id: 1, v: 123 }];
    const preview = previewMerge({ existingRows, incomingRows, mergeKey });
    for (const resolution of ['discard', 'keep-original']) {
      const committed = commitMerge({
        existingRows,
        incomingRows,
        mergeKey,
        baseFingerprint: preview.baseFingerprint,
        resolutions: [{ conflictIndex: 0, resolution }],
      });
      assert.deepEqual(committed.outputRows, [{ id: 1, v: 'text', flag: true, n: 5 }]);
    }
  });
});

describe('fingerprint and re-adjudication', () => {
  const mergeKey = ['id'];
  const incomingRows = [{ id: 2, v: 'new' }];

  test('any archive change between preview and commit is refused as stale', () => {
    const existingRows = [{ id: 1, v: 'a' }];
    const preview = previewMerge({ existingRows, incomingRows, mergeKey });
    const changedRows = [{ id: 1, v: 'changed-by-someone-else' }];
    assert.throws(
      () =>
        commitMerge({
          existingRows: changedRows,
          incomingRows,
          mergeKey,
          baseFingerprint: preview.baseFingerprint,
        }),
      err => err.code === 'stale-archive'
    );
  });

  test('a same-length rewrite still changes the fingerprint', () => {
    assert.notEqual(fingerprintRows([{ id: 1, v: 'a' }]), fingerprintRows([{ id: 1, v: 'b' }]));
  });

  test('an unchanged archive commits and returns a new fingerprint', () => {
    const existingRows = [{ id: 1, v: 'a' }];
    const preview = previewMerge({ existingRows, incomingRows, mergeKey });
    const committed = commitMerge({
      existingRows,
      incomingRows,
      mergeKey,
      baseFingerprint: preview.baseFingerprint,
    });
    assert.deepEqual(committed.rowsToWrite, [{ id: 1, v: 'a' }, { id: 2, v: 'new' }]);
    assert.notEqual(committed.newFingerprint, preview.baseFingerprint);
  });
});

describe('stream header handling', () => {
  test('the header is preserved as the first written row', () => {
    const header = { __isStreamHeader: true, tableInfo: { pureName: 't' } };
    const committed = commitMerge({
      existingRows: [header, { id: 1, v: 'old' }],
      incomingRows: [{ id: 2, v: 'new' }],
      mergeKey: ['id'],
      baseFingerprint: fingerprintRows([header, { id: 1, v: 'old' }]),
    });
    assert.equal(committed.rowsToWrite[0], header);
    assert.equal(committed.header, header);
    assert.equal(committed.rowsToWrite.length, 3);
  });
});

describe('normal merge flow', () => {
  test('matched rows are updated, unmatched archive rows kept, new rows appended', () => {
    const existingRows = [
      { id: 1, v: 'a' },
      { id: 2, v: 'b' },
    ];
    const incomingRows = [
      { id: 2, v: 'b2' },
      { id: 3, v: 'c' },
    ];
    const committed = commitMerge({
      existingRows,
      incomingRows,
      mergeKey: ['id'],
      baseFingerprint: previewMerge({ existingRows, incomingRows, mergeKey: ['id'] }).baseFingerprint,
    });
    assert.deepEqual(committed.outputRows, [
      { id: 1, v: 'a' },
      { id: 2, v: 'b2' },
      { id: 3, v: 'c' },
    ]);
  });

  test('composite merge keys match on all columns and treat partial-empty keys as empty', () => {
    const preview = previewMerge({
      existingRows: [{ a: 1, b: 'x', v: 1 }],
      incomingRows: [
        { a: 1, b: 'x', v: 2 },
        { a: 1, b: null, v: 3 },
        { a: 1, b: 'x', v: 4 },
      ],
      mergeKey: ['a', 'b'],
    });
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0].type, 'duplicate-incoming-key');
    // the matched archive row keeps its original value; the partial-empty row is inserted
    assert.deepEqual(preview.outputRows, [
      { a: 1, b: 'x', v: 1 },
      { a: 1, b: null, v: 3 },
    ]);
  });
});
