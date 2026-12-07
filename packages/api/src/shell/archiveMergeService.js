/**
 * File-level archive merge service.
 *
 * Orchestrates the dependency-free merge engine together with the crash-safe file replacement.
 * The service itself only needs Node built-ins (fs/path); the controller injects the real archive
 * paths, tests inject a temp directory. This keeps the whole "preview -> resolve -> commit with
 * rollback" flow verifiable with `node --test` without the workspace's external dependencies.
 *
 * Consistency contract:
 *  - preview reads the archive and returns a fingerprint;
 *  - commit refuses with `stale-archive` when the archive changed after the preview;
 *  - the new version is written to a temp file and swapped atomically, so a mid-write failure
 *    leaves the original file intact (no half file, no old preview overwriting a newer archive);
 *  - readers that already opened the old inode keep reading it until they reopen the path, while
 *    every reader opening the path after the swap sees the new version.
 */

const fsp = require('fs/promises');
const path = require('path');
const engine = require('./archiveMergeEngine');
const { writeJsonlAtomic } = require('./atomicJsonlFile');

function parseJsonLines(content) {
  return content
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line));
}

function serializeJsonLines(rows) {
  return rows.map(row => `${JSON.stringify(row)}\n`).join('');
}

class ArchiveMergeService {
  /**
   * @param {object} options
   * @param {Function} options.resolvePath (folder, file) => absolute jsonl path
   * @param {object} [options.faultInjection] test hooks, e.g. { failAtomicWriteAfterRows: n }
   */
  constructor({ resolvePath, faultInjection = {} }) {
    this.resolvePath = resolvePath;
    this.faultInjection = faultInjection;
  }

  targetPath(folder, file) {
    return this.resolvePath(folder, file);
  }

  async readRows(folder, file) {
    const filePath = this.targetPath(folder, file);
    const content = await fsp.readFile(filePath, 'utf8').catch(err => {
      if (err && err.code === 'ENOENT') return '';
      throw err;
    });
    return content === '' ? [] : parseJsonLines(content);
  }

  /**
   * Phase 1: read the current archive and adjudicate the merge. Nothing is written.
   */
  async preview({ folder, file, incomingRows, mergeKey }) {
    const existingRows = await this.readRows(folder, file);
    const preview = engine.previewMerge({ existingRows, incomingRows, mergeKey });
    return {
      folder,
      file,
      mergeKey,
      baseFingerprint: preview.baseFingerprint,
      conflicts: preview.conflicts,
      hasConflicts: preview.hasConflicts,
      stats: preview.stats,
      // rows the automatic adjudication would write, useful for the preview UI
      previewRows: preview.header ? [preview.header, ...preview.outputRows] : [...preview.outputRows],
      incomingRowCount: Array.isArray(incomingRows) ? incomingRows.length : 0,
    };
  }

  /**
   * Phase 2: re-check the archive, re-adjudicate and publish the new version atomically.
   *
   * @returns {object} commit descriptor including the new fingerprint and stats
   * @throws stale-archive / unresolved-conflict errors from the engine
   */
  async commit({ folder, file, incomingRows, mergeKey, baseFingerprint, resolutions = [] }) {
    const filePath = this.targetPath(folder, file);
    const existingRows = await this.readRows(folder, file);

    const result = engine.commitMerge({
      existingRows,
      incomingRows,
      mergeKey,
      baseFingerprint,
      resolutions,
    });

    const options = {};
    if (typeof this.faultInjection.onBeforeAtomicClose === 'function') {
      options.onBeforeClose = tempPath => this.faultInjection.onBeforeAtomicClose({ tempPath, filePath });
    }
    if (Number.isInteger(this.faultInjection.failAtomicWriteAfterRows)) {
      const failAfter = this.faultInjection.failAtomicWriteAfterRows;
      options.onBeforeClose = async tempPath => {
        const partial = await fsp.readFile(tempPath, 'utf8').catch(() => '');
        throw new Error(`DBGM-00000 Injected write failure after ${failAfter} rows (temp had ${partial.length} bytes)`);
      };
    }

    await writeJsonlAtomic(filePath, result.rowsToWrite, options);

    return {
      folder,
      file,
      committed: true,
      newFingerprint: result.newFingerprint,
      stats: result.stats,
      rowCount: result.rowsToWrite.length,
    };
  }

  /**
   * Append mode used by the legacy mergeMode='append' flow: every incoming row is added without
   * key matching. It still goes through the same fingerprint check and atomic publish, and the
   * optional stream header of the existing file is preserved.
   */
  async append({ folder, file, incomingRows, baseFingerprint = null }) {
    const filePath = this.targetPath(folder, file);
    const existingRows = await this.readRows(folder, file);
    if (baseFingerprint) {
      const currentFingerprint = engine.fingerprintRows(existingRows);
      if (currentFingerprint !== baseFingerprint) {
        const err = new Error('DBGM-00000 Archive changed since the append preview was opened');
        err.code = 'stale-archive';
        throw err;
      }
    }
    const { header, dataRows } = engine.splitHeader(existingRows);
    const rowsToWrite = [
      ...(header ? [header] : []),
      ...dataRows,
      ...(Array.isArray(incomingRows) ? incomingRows : []),
    ];
    await writeJsonlAtomic(filePath, rowsToWrite);
    return {
      folder,
      file,
      committed: true,
      newFingerprint: engine.fingerprintRows(rowsToWrite),
      rowCount: rowsToWrite.length,
    };
  }

  /**
   * Read-back helper mirroring the archive getArchiveData route: header rows are filtered out.
   */
  async readDataRows(folder, file) {
    const rows = await this.readRows(folder, file);
    return rows.filter(row => !engine.isHeaderRow(row));
  }
}

module.exports = {
  ArchiveMergeService,
  parseJsonLines,
  serializeJsonLines,
};
