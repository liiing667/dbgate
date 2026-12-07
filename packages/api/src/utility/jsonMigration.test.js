const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseJsonPrecise,
  normalizeNumberLiteral,
  jsonMigrationPreview,
  normalizeDialectName,
  writeFileAtomic,
} = require('./jsonMigration');

// written as raw text so the unsafe integer 9007199254740993 keeps its exact digits
const SOURCE_JSON = `{
  "k1": {
    "id": 1,
    "_key": "original-field-value",
    "price": 19.99,
    "big": 9007199254740993,
    "name": "O'Brien",
    "note": null,
    "flag": true,
    "blob": { "$binary": { "base64": "${Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString('base64')}" } }
  },
  "k2": {
    "id": 2,
    "_key": "other",
    "price": 0.5,
    "big": 7,
    "name": "plain",
    "note": "not null",
    "flag": false,
    "blob": { "$binary": { "base64": "${Buffer.from([0x01]).toString('base64')}" } }
  }
}`;

describe('parseJsonPrecise', () => {
  test('keeps exact number source text', () => {
    const parsed = parseJsonPrecise('{"a": 19.9900, "b": 9007199254740993}');
    expect(parsed.a).toEqual({ $number: '19.9900' });
    expect(parsed.b).toEqual({ $number: '9007199254740993' });
  });
});

describe('normalizeNumberLiteral', () => {
  test.each([
    ['19.9900', { text: '19.9900', isInteger: false, precision: 6, scale: 4 }],
    ['9007199254740993', { text: '9007199254740993', isInteger: true, precision: 16, scale: 0 }],
    ['1.5e2', { text: '150', isInteger: true, precision: 3, scale: 0 }],
    ['1e-3', { text: '0.001', isInteger: false, precision: 3, scale: 3 }],
    ['-0.5', { text: '-0.5', isInteger: false, precision: 1, scale: 1 }],
  ])('normalizes %s', (raw, expected) => {
    expect(normalizeNumberLiteral(raw)).toMatchObject(expected);
  });
});

describe('jsonMigrationPreview', () => {
  let tmpDir;
  let fileName;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbgate-json-migration-test-'));
    fileName = path.join(tmpDir, 'items.json');
    fs.writeFileSync(fileName, SOURCE_JSON, 'utf-8');
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('source key conflict is renamed, original field kept', () => {
    const preview = jsonMigrationPreview({ fileName, dialects: ['mysql'] });
    expect(preview.conflicts).toEqual([
      { sourceKey: 'k1', keyField: '_key', resolvedField: '_key_1', policy: 'rename' },
      { sourceKey: 'k2', keyField: '_key', resolvedField: '_key_1', policy: 'rename' },
    ]);
    const names = preview.mapping.map(x => x.columnName);
    expect(names).toContain('_key');
    expect(names).toContain('_key_1');
    const sourceKeyColumn = preview.mapping.find(x => x.columnName === '_key_1');
    expect(sourceKeyColumn.isSourceKey).toBe(true);
    expect(preview.mapping.find(x => x.columnName === '_key').isSourceKey).toBe(false);
  });

  test('conflict policy error rejects the generation and can be retried with rename', () => {
    expect(() => jsonMigrationPreview({ fileName, keyFieldConflict: 'error' })).toThrow(/DBGM-00000/);
    const preview = jsonMigrationPreview({ fileName, keyFieldConflict: 'rename' });
    expect(preview.rowCount).toBe(2);
  });

  test('field mapping has explicit types, precision and nullability', () => {
    const preview = jsonMigrationPreview({ fileName, dialects: ['mysql', 'postgresql'] });
    const byName = Object.fromEntries(preview.mapping.map(x => [x.columnName, x]));
    expect(byName.id).toMatchObject({ dataType: 'integer', integerRange: 'int32', nullable: false });
    expect(byName.price).toMatchObject({ dataType: 'decimal', precision: 4, scale: 2 });
    expect(byName.big).toMatchObject({ dataType: 'integer', integerRange: 'int64' });
    expect(byName.name).toMatchObject({ dataType: 'text', maxLength: 7 });
    expect(byName.note).toMatchObject({ dataType: 'text', nullable: true });
    expect(byName.flag).toMatchObject({ dataType: 'boolean' });
    expect(byName.blob).toMatchObject({ dataType: 'binary', maxBytes: 4 });
    expect(preview.mappings.mysql.find(x => x.columnName === 'price').targetType).toBe('DECIMAL(4, 2)');
    expect(preview.mappings.postgresql.find(x => x.columnName === 'price').targetType).toBe('NUMERIC(4, 2)');
    expect(preview.mappings.postgresql.find(x => x.columnName === 'blob').targetType).toBe('BYTEA');
  });

  test('mysql script uses mysql dialect and exact values', () => {
    const preview = jsonMigrationPreview({ fileName, dialects: ['mysql'] });
    const script = preview.scripts.mysql;
    expect(script).toContain('`id` INT NOT NULL');
    expect(script).toContain('`price` DECIMAL(4, 2) NOT NULL');
    expect(script).toContain('`big` BIGINT NOT NULL');
    expect(script).toContain('`flag` TINYINT(1) NOT NULL');
    expect(script).toContain('`blob` VARBINARY(4) NOT NULL');
    // exact values - no silent changes
    expect(script).toContain('9007199254740993');
    expect(script).toContain('19.99');
    expect(script).toContain("'O\\'Brien'");
    expect(script).toContain("X'deadbeef'");
    expect(script).toContain('NULL');
    // source key kept apart from the original field
    expect(script).toContain('`_key_1`');
  });

  test('postgresql script uses postgresql dialect and exact values', () => {
    const preview = jsonMigrationPreview({ fileName, dialects: ['postgresql'] });
    const script = preview.scripts.postgresql;
    expect(script).toContain('"id" INTEGER NOT NULL');
    expect(script).toContain('"price" NUMERIC(4, 2) NOT NULL');
    expect(script).toContain('"big" BIGINT NOT NULL');
    expect(script).toContain('"flag" BOOLEAN NOT NULL');
    expect(script).toContain('"blob" BYTEA NOT NULL');
    expect(script).toContain('9007199254740993');
    expect(script).toContain("'O''Brien'");
    expect(script).toContain("'\\xdeadbeef'");
    expect(script).toContain('TRUE');
  });

  test('decimal scale from source text is preserved', () => {
    const file = path.join(tmpDir, 'scale.json');
    fs.writeFileSync(file, '{"k1": {"amount": 19.9900}}', 'utf-8');
    const preview = jsonMigrationPreview({ fileName: file, dialects: ['mysql'] });
    expect(preview.mapping.find(x => x.columnName === 'amount')).toMatchObject({ precision: 6, scale: 4 });
    expect(preview.scripts.mysql).toContain('`amount` DECIMAL(6, 4) NOT NULL');
    expect(preview.scripts.mysql).toContain('19.9900');
  });

  test('unknown dialect is rejected, not silently substituted', () => {
    expect(() => jsonMigrationPreview({ fileName, dialects: ['oracle'] })).toThrow(/DBGM-00000/);
    expect(() => normalizeDialectName('nope')).toThrow(/DBGM-00000/);
    expect(normalizeDialectName('mysql@dbgate-plugin-mysql')).toBe('mysql');
    expect(normalizeDialectName('postgres@dbgate-plugin-postgres')).toBe('postgresql');
  });

  test('sqlite stores decimals as quoted text so type affinity cannot change the value', () => {
    const file = path.join(tmpDir, 'scale.json');
    const preview = jsonMigrationPreview({ fileName: file, dialects: ['sqlite'] });
    expect(preview.mappings.sqlite.find(x => x.columnName === 'amount').targetType).toBe('TEXT');
    expect(preview.scripts.sqlite).toContain("VALUES ('19.9900', 'k1')");
  });

  test('writeFileAtomic leaves no partial file and can be retried', () => {
    const target = path.join(tmpDir, 'out.sql');
    writeFileAtomic(target, 'SELECT 1;\n');
    expect(fs.readFileSync(target, 'utf-8')).toBe('SELECT 1;\n');
    expect(fs.readdirSync(tmpDir).filter(x => x.includes('.tmp-'))).toEqual([]);
    // retry overwrites with the complete new content
    writeFileAtomic(target, 'SELECT 2;\n');
    expect(fs.readFileSync(target, 'utf-8')).toBe('SELECT 2;\n');
  });
});
