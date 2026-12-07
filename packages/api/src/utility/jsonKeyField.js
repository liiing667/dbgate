// Object-style JSON rows carry their source key next to the original fields. The source key and
// an original field can share the same name - the conflict policies below decide whether the
// source key field is renamed ('rename'), the row is rejected ('error') or the original field is
// overwritten by the source key ('overwrite', the legacy behaviour).
const KEY_FIELD_CONFLICT_POLICIES = ['rename', 'error', 'overwrite'];

function findFreeKeyFieldName(row, keyField) {
  if (!(keyField in row)) return keyField;
  let index = 1;
  while (`${keyField}_${index}` in row) index += 1;
  return `${keyField}_${index}`;
}

/**
 * Adds the source key of an object-style JSON entry to the row, keeping the source key and an
 * original field with the same name apart.
 * @param {object} row - original fields of the JSON object value
 * @param {string} key - source key of the JSON object entry
 * @param {object} options
 * @param {string} [options.keyField] - field the source key is stored in
 * @param {string} [options.keyFieldConflict] - 'rename' | 'error' | 'overwrite'
 * @returns {{ row: object, keyField: string, conflict: boolean, renamed: boolean }}
 */
function applySourceKey(row, key, { keyField = '_key', keyFieldConflict = 'rename' } = {}) {
  const base = row != null && typeof row === 'object' ? row : {};
  const conflict = keyField in base;
  if (!conflict) {
    return { row: { ...base, [keyField]: key }, keyField, conflict: false, renamed: false };
  }
  switch (keyFieldConflict) {
    case 'rename': {
      const renamedField = findFreeKeyFieldName(base, keyField);
      return { row: { ...base, [renamedField]: key }, keyField: renamedField, conflict: true, renamed: true };
    }
    case 'error':
      throw new Error(
        `DBGM-00000 JSON source key field "${keyField}" conflicts with an original field of the same name`
      );
    case 'overwrite':
      return { row: { ...base, [keyField]: key }, keyField, conflict: true, renamed: false };
    default:
      throw new Error(`DBGM-00000 Unknown key field conflict policy: ${keyFieldConflict}`);
  }
}

module.exports = {
  KEY_FIELD_CONFLICT_POLICIES,
  applySourceKey,
};
