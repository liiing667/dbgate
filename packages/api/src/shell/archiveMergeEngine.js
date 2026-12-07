/**
 * Archive merge engine - pure, dependency-free merge semantics.
 *
 * Only Node built-ins are used so the rules can be verified with the built-in test runner
 * (`node --test`) without installing workspace dependencies.
 *
 * Merge rules:
 *  - Empty merge key: a row whose merge key columns are all missing/null/empty cannot be joined
 *    to anything. It is always inserted and never collides with other empty-key rows.
 *  - Duplicate merge key in incoming data: ambiguous, so every occurrence is reported as a
 *    `duplicate-incoming-key` conflict. Nothing is applied for the key until the user resolves it.
 *  - Field type change: a non-null incoming value with a different JSON type than the existing
 *    value is reported as a `field-type-change` conflict; the original value is kept until the
 *    user explicitly resolves it. An incoming null means "clear the field", not a type change.
 *  - Original data and user revisions are preserved: conflicts never overwrite archive rows.
 *
 * Two phases: `previewMerge` adjudicates and fingerprints the archive (SHA-256 of its content);
 * `commitMerge` re-checks the fingerprint first and refuses with code `stale-archive` when the
 * archive changed in between, so the caller must re-adjudicate.
 */

const crypto = require('crypto');

/**
 * Stable JSON stringify for merge keys. Object key order must not matter, so keys are sorted.
 * Scoped replacement for the json-stable-stringify dependency.
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/**
 * A missing column, explicit null and empty string all mean "no usable key value".
 */
function isEmptyKeyValue(value) {
  return value === undefined || value === null || value === '';
}

/**
 * Extracts the merge key of a row. Returns null for an empty-key row (cannot be joined).
 */
function extractMergeKey(row, mergeKey) {
  const picked = {};
  let hasAnyValue = false;
  for (const column of mergeKey) {
    const value = row ? row[column] : undefined;
    if (!isEmptyKeyValue(value)) {
      hasAnyValue = true;
      picked[column] = value;
    }
  }
  if (!hasAnyValue) return null;
  return stableStringify(picked);
}

/**
 * JSON type tag for field-type-change detection. Null is its own tag because an incoming null is
 * an explicit field-clear request rather than a type change.
 */
function typeTag(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value; // 'string', 'number', 'boolean', 'object', 'undefined'
}

function isHeaderRow(row) {
  return row && typeof row === 'object' && row.__isStreamHeader === true;
}

function splitHeader(rows) {
  const header = rows.find(isHeaderRow) || null;
  const dataRows = rows.filter(row => !isHeaderRow(row));
  return { header, dataRows };
}

/**
 * Fingerprint of the rows an adjudication was based on. Covers exact serialized content, so any
 * concurrent edit (including a same-length rewrite) changes it.
 */
function fingerprintRows(rows) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) {
    hash.update(stableStringify(row));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Indexes incoming rows by merge key and detects duplicate incoming keys. Empty-key rows are not
 * indexed: they are always inserted and never collide.
 */
function indexIncomingRows(incomingRows, mergeKey) {
  const incomingByKey = new Map();
  const incomingEmpty = [];
  const keyCounts = new Map();

  incomingRows.forEach((row, index) => {
    const key = extractMergeKey(row, mergeKey);
    if (key === null) {
      incomingEmpty.push({ row, index });
      return;
    }
    if (!incomingByKey.has(key)) incomingByKey.set(key, []);
    incomingByKey.get(key).push({ row, index });
    keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
  });

  const duplicateKeys = [...keyCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key]) => key);
  return { incomingByKey, incomingEmpty, duplicateKeys };
}

/**
 * Field-level merge of one existing row with one incoming row. Only non-null incoming values
 * whose JSON type differs from the existing value produce a field-type-change conflict; the
 * original value is kept for those fields.
 */
function mergeMatchedRow(existingRow, incomingRow) {
  const fieldConflicts = [];
  const merged = { ...existingRow };

  for (const [field, incomingValue] of Object.entries(incomingRow)) {
    if (incomingValue === undefined) continue;
    if (!(field in existingRow)) {
      // a brand-new column cannot change the type of anything
      merged[field] = incomingValue;
      continue;
    }
    const existingValue = existingRow[field];
    if (
      incomingValue !== null &&
      existingValue !== null &&
      existingValue !== undefined &&
      typeTag(incomingValue) !== typeTag(existingValue)
    ) {
      fieldConflicts.push({
        field,
        existingValue,
        incomingValue,
        existingType: typeTag(existingValue),
        incomingType: typeTag(incomingValue),
      });
      // keep the original value until the user resolves the conflict
      continue;
    }
    merged[field] = incomingValue;
  }

  return { merged, fieldConflicts };
}

/**
 * Phase 1: adjudicates a merge without writing anything.
 *
 * @param {object} args
 * @param {Array} args.existingRows rows currently stored (including an optional stream header)
 * @param {Array} args.incomingRows rows the user wants to merge in
 * @param {Array<string>} args.mergeKey columns that identify a row
 * @param {Array} [args.resolutions] optional user resolutions, see applyResolutions
 * @returns {object} preview descriptor with conflicts, output rows and base fingerprint
 */
function previewMerge({ existingRows, incomingRows, mergeKey, resolutions = [] }) {
  if (!Array.isArray(mergeKey) || mergeKey.length === 0) {
    throw new Error('DBGM-00000 mergeKey must be a non-empty array of column names');
  }
  const safeIncoming = Array.isArray(incomingRows) ? incomingRows : [];
  const safeExisting = Array.isArray(existingRows) ? existingRows : [];

  const { header, dataRows: existingData } = splitHeader(safeExisting);
  const baseFingerprint = fingerprintRows(safeExisting);
  const { incomingByKey, incomingEmpty, duplicateKeys } = indexIncomingRows(safeIncoming, mergeKey);
  const duplicateKeySet = new Set(duplicateKeys);

  const conflicts = [];
  const outputRows = [];
  // output position of every archive data row, keyed by its index in the archive
  const outputIndexByExistingIndex = new Map();
  const matchedKeys = new Set();

  existingData.forEach((existingRow, existingIndex) => {
    outputIndexByExistingIndex.set(existingIndex, outputRows.length);
    const key = extractMergeKey(existingRow, mergeKey);

    if (key !== null && duplicateKeySet.has(key)) {
      // Duplicate incoming key: do not guess which incoming row wins. Keep the original row and
      // report every incoming occurrence for the user to fix.
      const occurrences = incomingByKey.get(key).map(({ row, index }) => ({
        incomingIndex: index,
        row,
      }));
      conflicts.push({
        type: 'duplicate-incoming-key',
        key,
        existingIndex,
        existingRow,
        occurrences,
      });
      outputRows.push(existingRow);
      matchedKeys.add(key);
      return;
    }

    if (key !== null && incomingByKey.has(key)) {
      const [{ row: incomingRow, index: incomingIndex }] = incomingByKey.get(key);
      const { merged, fieldConflicts } = mergeMatchedRow(existingRow, incomingRow);
      if (fieldConflicts.length > 0) {
        conflicts.push({
          type: 'field-type-change',
          key,
          existingIndex,
          incomingIndex,
          existingRow,
          incomingRow,
          fields: fieldConflicts,
        });
      }
      outputRows.push(merged);
      matchedKeys.add(key);
      return;
    }

    // untouched archive row
    outputRows.push(existingRow);
  });

  // Duplicate-key groups that matched no existing row are still conflicts: appending both would
  // silently create two rows with the same merge key.
  for (const key of duplicateKeys) {
    if (matchedKeys.has(key)) continue;
    const occurrences = incomingByKey.get(key).map(({ row, index }) => ({ incomingIndex: index, row }));
    conflicts.push({
      type: 'duplicate-incoming-key',
      key,
      existingIndex: null,
      existingRow: null,
      occurrences,
    });
    matchedKeys.add(key);
  }

  const appendedRows = [];
  // Unmatched, non-duplicate incoming rows are appended in incoming order. Empty-key rows are
  // always inserted and never participate in conflict matching.
  safeIncoming.forEach((row, index) => {
    const key = extractMergeKey(row, mergeKey);
    if (key === null) {
      appendedRows.push(row);
      outputRows.push(row);
      return;
    }
    if (matchedKeys.has(key)) return;
    appendedRows.push(row);
    outputRows.push(row);
  });

  const preview = {
    mergeKey,
    header,
    baseFingerprint,
    conflicts,
    hasConflicts: conflicts.length > 0,
    outputRows,
    appendedRows,
    incomingEmptyRows: incomingEmpty.map(({ row }) => row),
    outputIndexByExistingIndex,
    stats: {
      existingRowCount: existingData.length,
      incomingRowCount: safeIncoming.length,
      appendedCount: appendedRows.length,
      conflictCount: conflicts.length,
    },
  };

  if (resolutions && resolutions.length > 0) {
    applyResolutions(preview, resolutions);
  }
  return preview;
}

/**
 * Applies user revisions on top of an adjudicated preview.
 *
 * Resolution shapes:
 *  - { conflictIndex, row }: replace/insert the explicit row the user edited for that conflict.
 *    For a conflict attached to an archive row, that row is replaced in place (its position is
 *    preserved); for an append-only conflict the row is appended once.
 *  - { conflictIndex, resolution: 'keep-original' }: accept the adjudicated output as-is (the
 *    original archive row was already retained, so this merely marks the conflict resolved).
 *  - { conflictIndex, resolution: 'discard' }: drop the incoming occurrence(s). For an
 *    append-only conflict nothing is added; for a matched conflict the original archive row is
 *    restored (this also discards any non-conflicting field updates from that incoming row).
 *
 * Each resolution marks its conflict as resolved; resolutions for unknown indexes are ignored.
 */
function applyResolutions(preview, resolutions) {
  const appendRows = [];
  for (const resolution of resolutions) {
    if (!resolution || !Number.isInteger(resolution.conflictIndex)) continue;
    const conflict = preview.conflicts[resolution.conflictIndex];
    if (!conflict || conflict.resolved) continue;
    conflict.resolved = true;
    conflict.resolution = resolution.resolution || 'custom';

    if (resolution.resolution === 'keep-original') {
      continue;
    }

    if (Number.isInteger(conflict.existingIndex)) {
      const outputIndex = preview.outputIndexByExistingIndex.get(conflict.existingIndex);
      if (resolution.resolution === 'discard') {
        // restore the untouched archive row in place
        preview.outputRows[outputIndex] = conflict.existingRow;
      } else if (resolution.row) {
        // user revision replaces the row in its archive position
        preview.outputRows[outputIndex] = resolution.row;
      }
    } else if (resolution.row && resolution.resolution !== 'discard') {
      // append-only conflict: insert exactly one user-revised row for the duplicated key
      appendRows.push(resolution.row);
    }
  }
  for (const row of appendRows) {
    preview.outputRows.push(row);
    preview.appendedRows.push(row);
  }
  preview.hasConflicts = preview.conflicts.some(conflict => !conflict.resolved);
  preview.stats.conflictCount = preview.conflicts.length;
  preview.stats.resolvedCount = preview.conflicts.filter(conflict => conflict.resolved).length;
}

/**
 * Phase 2: verifies the archive did not change and commits the merge.
 *
 * @param {object} args
 * @param {Array} args.existingRows rows found in the archive at commit time
 * @param {Array} args.incomingRows rows the user wants to merge in
 * @param {Array<string>} args.mergeKey columns that identify a row
 * @param {string} args.baseFingerprint fingerprint returned by the preview
 * @param {Array} [args.resolutions] user revisions for the reported conflicts
 * @returns {object} { rowsToWrite, outputRows, header, newFingerprint, preview, stats }
 * @throws {Error} code `stale-archive` when the archive changed since the preview
 * @throws {Error} code `unresolved-conflict` when a conflict has no resolution
 */
function commitMerge({ existingRows, incomingRows, mergeKey, baseFingerprint, resolutions = [] }) {
  const safeExisting = Array.isArray(existingRows) ? existingRows : [];
  const currentFingerprint = fingerprintRows(safeExisting);
  if (baseFingerprint && currentFingerprint !== baseFingerprint) {
    const err = new Error(
      'DBGM-00000 Archive changed since the merge preview was opened, please review the conflicts again'
    );
    err.code = 'stale-archive';
    err.expectedFingerprint = baseFingerprint;
    err.actualFingerprint = currentFingerprint;
    throw err;
  }

  const preview = previewMerge({ existingRows: safeExisting, incomingRows, mergeKey, resolutions });
  const unresolved = preview.conflicts.find(conflict => !conflict.resolved);
  if (unresolved) {
    const err = new Error(`DBGM-00000 Merge has an unresolved ${unresolved.type} conflict for key ${unresolved.key}`);
    err.code = 'unresolved-conflict';
    err.conflict = unresolved;
    throw err;
  }

  const rowsToWrite = preview.header ? [preview.header, ...preview.outputRows] : [...preview.outputRows];
  return {
    rowsToWrite,
    outputRows: preview.outputRows,
    header: preview.header,
    newFingerprint: fingerprintRows(rowsToWrite),
    preview,
    stats: preview.stats,
  };
}

module.exports = {
  stableStringify,
  isEmptyKeyValue,
  extractMergeKey,
  typeTag,
  isHeaderRow,
  splitHeader,
  fingerprintRows,
  indexIncomingRows,
  mergeMatchedRow,
  previewMerge,
  applyResolutions,
  commitMerge,
};
