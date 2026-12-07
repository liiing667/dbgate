/**
 * Crash-safe replacement of an archive JSONL file.
 *
 * The merge result is fully written to a temporary file first and only swapped into place once
 * every byte is on disk. The swap is atomic on POSIX (rename) and uses a backup file on Windows,
 * where rename over an existing file can fail. Any failure - including an injected failure in the
 * middle of the write - leaves the original file at its original path with its original content:
 * no half-written file can ever be observed through the archive read interface, and an old reader
 * holding the original file descriptor keeps reading the old version until it reopens the path.
 *
 * Only Node built-ins are required, so the recovery behavior is covered by `node --test`.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

function fsync(fileHandle) {
  // fsync is best-effort portability: some file systems/Windows builds reject it, and a rejected
  // fsync must not undo an otherwise successful replace.
  return fileHandle.sync().catch(() => {});
}

/**
 * Writes rows as JSON Lines to a brand-new temporary file in the same directory.
 *
 * @param {string} targetPath final path the temp file will be swapped to
 * @param {Array} rows rows to serialize (one JSON object per line)
 * @param {object} [options]
 * @param {Function} [options.onBeforeClose] called with the temp path after all rows were written
 *   but before the file is closed/fsynced; throwing here simulates a mid-write crash
 * @returns {Promise<string>} path of the fully written temporary file
 */
async function writeJsonlTempFile(targetPath, rows, { onBeforeClose = null } = {}) {
  const directory = path.dirname(targetPath);
  const tempPath = path.join(directory, `${path.basename(targetPath)}-${crypto.randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fsp.open(tempPath, 'wx');
    for (const row of rows) {
      await handle.writeFile(JSON.stringify(row) + '\n');
    }
    if (onBeforeClose) {
      await onBeforeClose(tempPath);
    }
    await fsync(handle);
    await handle.close();
    handle = null;
    return tempPath;
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fsp.unlink(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Swaps a fully written temp file into targetPath.
 *
 * On POSIX rename(2) is atomic: concurrent readers either see the old file or the new file, never
 * a mix. On Windows the target is moved to a backup first; if the final move fails, the backup is
 * moved back so the original content is restored at the original path.
 */
async function replaceFile(targetPath, tempPath, { isWindows = process.platform === 'win32' } = {}) {
  const targetExists = fs.existsSync(targetPath);

  if (!isWindows) {
    await fsp.rename(tempPath, targetPath);
    return { replaced: true, backupPath: null };
  }

  if (!targetExists) {
    await fsp.rename(tempPath, targetPath);
    return { replaced: true, backupPath: null };
  }

  const backupPath = path.join(
    path.dirname(targetPath),
    `${path.basename(targetPath)}-${crypto.randomUUID()}.bak`
  );
  try {
    await fsp.rename(targetPath, backupPath);
  } catch (err) {
    // original is untouched; drop the temp file so no partial artifact remains
    await fsp.unlink(tempPath).catch(() => {});
    throw err;
  }
  try {
    await fsp.rename(tempPath, targetPath);
  } catch (err) {
    // roll back: restore the original at the original path
    await fsp.rename(backupPath, targetPath).catch(restoreErr => {
      err.restoreError = restoreErr;
    });
    await fsp.unlink(tempPath).catch(() => {});
    throw err;
  }
  await fsp.unlink(backupPath).catch(() => {});
  return { replaced: true, backupPath: null };
}

/**
 * Atomically replaces targetPath with the JSONL serialization of rows.
 *
 * Failure contract: on any error the original targetPath (if it existed) is unchanged, every temp
 * file is removed, and the error is rethrown. Callers can therefore simply retry.
 */
async function writeJsonlAtomic(targetPath, rows, options = {}) {
  const originalExisted = fs.existsSync(targetPath);
  const originalContent = originalExisted ? await fsp.readFile(targetPath, 'utf8') : null;
  let tempPath;
  try {
    tempPath = await writeJsonlTempFile(targetPath, rows, options);
    await replaceFile(targetPath, tempPath, options);
    return { targetPath, rowCount: rows.length };
  } catch (err) {
    // Defensive recovery check: regardless of where the failure happened, make sure the original
    // content is still visible at targetPath. This also covers platforms where a rename rolled
    // back only partially.
    if (originalExisted) {
      const current = await fsp.readFile(targetPath, 'utf8').catch(() => null);
      if (current !== originalContent) {
        await fsp.writeFile(targetPath, originalContent, 'utf8');
      }
    } else if (fs.existsSync(targetPath)) {
      await fsp.unlink(targetPath).catch(() => {});
    }
    if (tempPath) {
      await fsp.unlink(tempPath).catch(() => {});
    }
    throw err;
  }
}

module.exports = {
  writeJsonlTempFile,
  replaceFile,
  writeJsonlAtomic,
};
