const { applySourceKey } = require('./jsonKeyField');

describe('applySourceKey', () => {
  test('adds source key when there is no conflict', () => {
    const res = applySourceKey({ id: 1 }, 'k1', { keyField: '_key' });
    expect(res.row).toEqual({ id: 1, _key: 'k1' });
    expect(res.conflict).toBe(false);
  });

  test('rename keeps the original field and the source key apart', () => {
    const res = applySourceKey({ _key: 'original', id: 1 }, 'k1', { keyField: '_key', keyFieldConflict: 'rename' });
    expect(res.row).toEqual({ _key: 'original', id: 1, _key_1: 'k1' });
    expect(res.conflict).toBe(true);
    expect(res.renamed).toBe(true);
    expect(res.keyField).toBe('_key_1');
  });

  test('rename skips occupied suffixed fields', () => {
    const res = applySourceKey({ _key: 'a', _key_1: 'b' }, 'k1', { keyField: '_key', keyFieldConflict: 'rename' });
    expect(res.row).toEqual({ _key: 'a', _key_1: 'b', _key_2: 'k1' });
  });

  test('error rejects the row', () => {
    expect(() => applySourceKey({ _key: 'original' }, 'k1', { keyField: '_key', keyFieldConflict: 'error' })).toThrow(
      /DBGM-00000/
    );
  });

  test('overwrite is the legacy behaviour', () => {
    const res = applySourceKey({ _key: 'original' }, 'k1', { keyField: '_key', keyFieldConflict: 'overwrite' });
    expect(res.row).toEqual({ _key: 'k1' });
    expect(res.conflict).toBe(true);
    expect(res.renamed).toBe(false);
  });
});
