// Migration of object-style JSON into database scripts. The preview keeps the difference between
// data and source keys, builds a reviewable field mapping, converts it to a target dialect and
// generates a script which imports back exactly the confirmed values.
//
// Explicit value representation:
//   - numbers keep their exact source text (no float rounding, scale is preserved)
//   - null stays null (column nullable) and is never confused with an empty string or zero
//   - text is quoted and escaped per target dialect
//   - binary ({$binary: {base64}} or {type: 'Buffer', data: [...]}) becomes a dialect binary literal

const fs = require('fs');
const path = require('path');
const { applySourceKey } = require('./jsonKeyField');

// ---------------------------------------------------------------------------
// precise JSON reading
// ---------------------------------------------------------------------------

// Parses JSON text keeping the exact source text of every number, so decimal scale and integers
// beyond Number.MAX_SAFE_INTEGER survive the migration unchanged.
function parseJsonPrecise(text) {
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && context && typeof context.source === 'string') {
      return { $number: context.source };
    }
    return value;
  });
}

// Normalizes a JSON number literal to a canonical decimal text without exponent.
// Returns { text, isInteger, integerDigits, precision, scale }.
function normalizeNumberLiteral(raw) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(raw).trim());
  if (!m) return null;
  const [, sign, intPart, fracPart = '', expStr] = m;
  const exp = expStr ? parseInt(expStr, 10) : 0;
  let digits = intPart + fracPart;
  let scale = fracPart.length - exp;
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  digits = digits.replace(/^0+(?=\d)/, '');
  let text;
  if (scale === 0) {
    text = digits;
  } else if (digits.length > scale) {
    text = `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  } else {
    text = `0.${'0'.repeat(scale - digits.length)}${digits}`;
  }
  const integerDigits = Math.max(digits.length - scale, 0);
  return {
    text: sign + text,
    isInteger: scale === 0,
    integerDigits,
    precision: Math.max(integerDigits + scale, scale, 1),
    scale,
  };
}

function isBinaryValue(value) {
  return (
    (value && value.$binary && typeof value.$binary.base64 === 'string') ||
    (value && value.type === 'Buffer' && Array.isArray(value.data))
  );
}

function getBinaryBuffer(value) {
  if (value && value.$binary && typeof value.$binary.base64 === 'string') {
    return Buffer.from(value.$binary.base64, 'base64');
  }
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  return null;
}

function getNumberLiteral(value) {
  if (value && typeof value.$number === 'string') return normalizeNumberLiteral(value.$number);
  if (value && typeof value.$bigint === 'string') return normalizeNumberLiteral(value.$bigint);
  if (value && typeof value.$decimal === 'string') return normalizeNumberLiteral(value.$decimal);
  if (typeof value === 'number') return normalizeNumberLiteral(String(value));
  return null;
}

// ---------------------------------------------------------------------------
// source reading - keeps data and source keys apart
// ---------------------------------------------------------------------------

function readJsonMigrationSource({
  fileName = null,
  data = undefined,
  jsonStyle = 'object',
  keyField = '_key',
  keyFieldConflict = 'rename',
  rootField = null,
  limitRows = undefined,
}) {
  let parsed = data !== undefined ? data : parseJsonPrecise(fs.readFileSync(fileName, 'utf-8'));
  if (rootField) {
    if (parsed == null || typeof parsed !== 'object' || !(rootField in parsed)) {
      throw new Error(`DBGM-00000 Root field "${rootField}" not found in JSON source`);
    }
    parsed = parsed[rootField];
  }

  const rows = [];
  const conflicts = [];
  const sourceKeyFields = new Set();

  if (jsonStyle === 'object') {
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('DBGM-00000 Object-style JSON source must be a JSON object');
    }
    for (const [key, value] of Object.entries(parsed)) {
      const applied = applySourceKey(value, key, { keyField, keyFieldConflict });
      rows.push(applied.row);
      sourceKeyFields.add(applied.keyField);
      if (applied.conflict) {
        conflicts.push({
          sourceKey: key,
          keyField,
          resolvedField: applied.keyField,
          policy: keyFieldConflict,
        });
      }
      if (limitRows && rows.length >= limitRows) break;
    }
  } else {
    if (!Array.isArray(parsed)) {
      throw new Error('DBGM-00000 Array-style JSON source must be a JSON array');
    }
    for (const value of parsed) {
      rows.push(value != null && typeof value === 'object' ? value : { value });
      if (limitRows && rows.length >= limitRows) break;
    }
  }

  return { rows, conflicts, sourceKeyFields };
}

// ---------------------------------------------------------------------------
// field mapping inference
// ---------------------------------------------------------------------------

function classifyValue(value) {
  if (value == null) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number' || (value && (value.$number || value.$bigint || value.$decimal))) {
    const literal = getNumberLiteral(value);
    return literal && literal.isInteger ? 'integer' : 'decimal';
  }
  if (typeof value === 'string') return 'text';
  if (isBinaryValue(value)) return 'binary';
  return 'json';
}

const INT32_MAX_DIGITS = '2147483647';
const INT64_MAX_DIGITS = '9223372036854775807';

function compareDigitMagnitude(a, b) {
  if (a.length != b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function integerRangeOf(literal) {
  const digits = literal.text.replace(/^-/, '');
  if (compareDigitMagnitude(digits, INT32_MAX_DIGITS) <= 0) return 'int32';
  if (compareDigitMagnitude(digits, INT64_MAX_DIGITS) <= 0) return 'int64';
  return 'bigint';
}

const RANGE_ORDER = { int32: 0, int64: 1, bigint: 2 };

function inferFieldMapping(rows, { sourceKeyFields = new Set() } = {}) {
  const columns = [];
  const byName = {};

  for (const row of rows) {
    for (const [field, value] of Object.entries(row)) {
      let acc = byName[field];
      if (!acc) {
        acc = byName[field] = {
          columnName: field,
          isSourceKey: sourceKeyFields.has(field),
          types: new Set(),
          nullable: false,
          integerRange: null,
          maxIntegerDigits: 0,
          maxScale: 0,
          maxLength: 0,
          maxBytes: 0,
        };
        columns.push(acc);
      }
      const type = classifyValue(value);
      acc.types.add(type);
      switch (type) {
        case 'null':
          acc.nullable = true;
          break;
        case 'integer':
        case 'decimal': {
          const literal = getNumberLiteral(value);
          acc.maxIntegerDigits = Math.max(acc.maxIntegerDigits, literal.integerDigits);
          acc.maxScale = Math.max(acc.maxScale, literal.scale);
          if (type === 'integer') {
            const range = integerRangeOf(literal);
            if (!acc.integerRange || RANGE_ORDER[range] > RANGE_ORDER[acc.integerRange]) {
              acc.integerRange = range;
            }
          }
          break;
        }
        case 'text':
          acc.maxLength = Math.max(acc.maxLength, value.length);
          break;
        case 'binary':
          acc.maxBytes = Math.max(acc.maxBytes, getBinaryBuffer(value).length);
          break;
        case 'json':
          acc.maxLength = Math.max(acc.maxLength, JSON.stringify(value).length);
          break;
      }
    }
  }

  return columns.map(acc => {
    const types = [...acc.types].filter(x => x != 'null');
    const column = {
      columnName: acc.columnName,
      isSourceKey: acc.isSourceKey,
      nullable: acc.nullable || types.length === 0,
      dataType: null,
      precision: null,
      scale: null,
      maxLength: null,
      maxBytes: null,
      integerRange: null,
      mixed: false,
      jsonSerialized: false,
    };
    const only = types.length === 1 ? types[0] : null;
    if (types.length === 0) {
      column.dataType = 'null';
    } else if (only === 'integer') {
      column.dataType = 'integer';
      column.integerRange = acc.integerRange;
      column.precision = acc.maxIntegerDigits;
      column.scale = 0;
    } else if (types.every(x => x === 'integer' || x === 'decimal')) {
      column.dataType = 'decimal';
      column.precision = Math.max(acc.maxIntegerDigits + acc.maxScale, acc.maxScale, 1);
      column.scale = acc.maxScale;
    } else if (only === 'boolean') {
      column.dataType = 'boolean';
    } else if (only === 'text') {
      column.dataType = 'text';
      column.maxLength = acc.maxLength;
    } else if (only === 'binary') {
      column.dataType = 'binary';
      column.maxBytes = acc.maxBytes;
    } else if (only === 'json') {
      column.dataType = 'text';
      column.maxLength = acc.maxLength;
      column.jsonSerialized = true;
    } else {
      // incompatible source types - serialized as text, flagged so the mapping can be reviewed
      column.dataType = 'text';
      column.maxLength = null;
      column.mixed = true;
    }
    return column;
  });
}

// ---------------------------------------------------------------------------
// target dialect conversion
// ---------------------------------------------------------------------------

const MYSQL_ESCAPES = {
  '\0': '\\0',
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\r': '\\r',
  '\x1a': '\\Z',
  '\\': '\\\\',
  "'": "\\'",
  '"': '\\"',
};

const MIGRATION_DIALECTS = {
  mysql: {
    name: 'mysql',
    quoteIdentifier: s => '`' + String(s).replace(/`/g, '``') + '`',
    escapeString: s => String(s).replace(/[\0\b\t\n\r\x1a\\'"]/g, ch => MYSQL_ESCAPES[ch]),
    booleanLiteral: value => (value ? '1' : '0'),
    binaryLiteral: hex => `X'${hex}'`,
    columnType(column) {
      switch (column.dataType) {
        case 'integer':
          if (column.integerRange === 'int32') return 'INT';
          if (column.integerRange === 'int64') return 'BIGINT';
          return `DECIMAL(${column.precision}, 0)`;
        case 'decimal':
          return `DECIMAL(${column.precision}, ${column.scale})`;
        case 'boolean':
          return 'TINYINT(1)';
        case 'text':
          return column.maxLength != null && column.maxLength <= 16383
            ? `VARCHAR(${Math.max(column.maxLength, 1)})`
            : 'LONGTEXT';
        case 'binary':
          return column.maxBytes != null && column.maxBytes <= 65535
            ? `VARBINARY(${Math.max(column.maxBytes, 1)})`
            : 'LONGBLOB';
        default:
          return 'TEXT';
      }
    },
  },
  postgresql: {
    name: 'postgresql',
    quoteIdentifier: s => '"' + String(s).replace(/"/g, '""') + '"',
    escapeString: s => String(s).replace(/'/g, "''"),
    booleanLiteral: value => (value ? 'TRUE' : 'FALSE'),
    binaryLiteral: hex => `'\\x${hex}'`,
    columnType(column) {
      switch (column.dataType) {
        case 'integer':
          if (column.integerRange === 'int32') return 'INTEGER';
          if (column.integerRange === 'int64') return 'BIGINT';
          return `NUMERIC(${column.precision}, 0)`;
        case 'decimal':
          return `NUMERIC(${column.precision}, ${column.scale})`;
        case 'boolean':
          return 'BOOLEAN';
        case 'text':
          return column.maxLength != null && column.maxLength <= 10485760
            ? `VARCHAR(${Math.max(column.maxLength, 1)})`
            : 'TEXT';
        case 'binary':
          return 'BYTEA';
        default:
          return 'TEXT';
      }
    },
  },
  sqlite: {
    name: 'sqlite',
    quoteIdentifier: s => '"' + String(s).replace(/"/g, '""') + '"',
    escapeString: s => String(s).replace(/'/g, "''"),
    booleanLiteral: value => (value ? '1' : '0'),
    binaryLiteral: hex => `X'${hex}'`,
    columnType(column) {
      switch (column.dataType) {
        case 'integer':
          // SQLite INTEGER is 64-bit; bigger integers stay exact in TEXT
          return column.integerRange === 'bigint' ? 'TEXT' : 'INTEGER';
        case 'decimal':
          // SQLite has no exact decimal type - TEXT keeps the confirmed value unchanged
          return 'TEXT';
        case 'boolean':
          return 'INTEGER';
        case 'binary':
          return 'BLOB';
        default:
          return 'TEXT';
      }
    },
  },
};

const DIALECT_ALIASES = {
  postgres: 'postgresql',
  mariadb: 'mysql',
};

// Accepts a dialect name ('mysql', 'postgresql', 'sqlite') or an engine string
// ('mysql@dbgate-plugin-mysql'). Unknown dialects are rejected, never silently substituted.
function normalizeDialectName(dialect) {
  if (!dialect || typeof dialect !== 'string') {
    throw new Error(`DBGM-00000 Missing target dialect for JSON migration`);
  }
  const short = dialect.split('@')[0];
  const name = MIGRATION_DIALECTS[short] ? short : DIALECT_ALIASES[short];
  if (!name || !MIGRATION_DIALECTS[name]) {
    throw new Error(`DBGM-00000 Unknown target dialect for JSON migration: ${dialect}`);
  }
  return name;
}

// Adds the reviewable targetType of every column for the given dialect.
function convertMappingToDialect(mapping, dialect) {
  const dialectDef = MIGRATION_DIALECTS[normalizeDialectName(dialect)];
  return mapping.map(column => ({
    ...column,
    targetType: dialectDef.columnType(column),
  }));
}

// ---------------------------------------------------------------------------
// script generation
// ---------------------------------------------------------------------------

function sqlCommentText(text) {
  return String(text).replace(/[\r\n\u2028\u2029]/g, ' ');
}

function valueToSqlLiteral(value, column, dialectDef) {
  if (value == null) return 'NULL';
  if (typeof value === 'boolean') return dialectDef.booleanLiteral(value);
  // when the target column is a text type (e.g. sqlite stores exact decimals as TEXT), the
  // literal must be quoted - otherwise database type affinity would silently change the value
  const targetIsText = column && /text|char|clob/i.test(column.targetType || '');
  const numberLiteral = getNumberLiteral(value);
  if (numberLiteral) {
    if ((column && column.dataType === 'text') || targetIsText) {
      return `'${dialectDef.escapeString(numberLiteral.text)}'`;
    }
    // exact source text - no float rounding, scale preserved
    return numberLiteral.text;
  }
  if (typeof value === 'string') return `'${dialectDef.escapeString(value)}'`;
  if (isBinaryValue(value)) {
    const hex = getBinaryBuffer(value).toString('hex');
    if ((column && column.dataType === 'text') || targetIsText) {
      return `'${dialectDef.escapeString(getBinaryBuffer(value).toString('base64'))}'`;
    }
    return dialectDef.binaryLiteral(hex);
  }
  // objects and arrays are stored as their JSON text
  return `'${dialectDef.escapeString(JSON.stringify(value))}'`;
}

function generateMigrationScript({ tableName, mapping, rows, dialect }) {
  const dialectDef = MIGRATION_DIALECTS[normalizeDialectName(dialect)];
  const lines = [];
  lines.push(`-- JSON migration script`);
  lines.push(`-- table: ${sqlCommentText(tableName)}`);
  lines.push(`-- dialect: ${dialectDef.name}`);
  lines.push(`-- rows: ${rows.length}`);
  lines.push(`-- field mapping (source => column : type):`);
  for (const column of mapping) {
    const source = column.isSourceKey ? '<source key>' : sqlCommentText(column.columnName);
    lines.push(
      `--   ${source} => ${sqlCommentText(column.columnName)} : ${column.targetType}${column.nullable ? '' : ' NOT NULL'}`
    );
  }
  lines.push('');
  const quotedTable = dialectDef.quoteIdentifier(tableName);
  lines.push(`DROP TABLE IF EXISTS ${quotedTable};`);
  const columnDefs = mapping.map(
    column => `  ${dialectDef.quoteIdentifier(column.columnName)} ${column.targetType}${column.nullable ? '' : ' NOT NULL'}`
  );
  lines.push(`CREATE TABLE ${quotedTable} (`);
  lines.push(columnDefs.join(',\n'));
  lines.push(`);`);
  const columnList = mapping.map(column => dialectDef.quoteIdentifier(column.columnName)).join(', ');
  for (const row of rows) {
    const values = mapping.map(column => valueToSqlLiteral(row[column.columnName], column, dialectDef));
    lines.push(`INSERT INTO ${quotedTable} (${columnList}) VALUES (${values.join(', ')});`);
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// preview
// ---------------------------------------------------------------------------

/**
 * Builds the migration preview for a JSON source: the reviewable field mapping per target
 * dialect and the generated SQL scripts.
 * @param {object} options
 * @param {string} [options.fileName] - JSON file to read (alternative to data)
 * @param {*} [options.data] - parsed JSON data (alternative to fileName)
 * @param {string} [options.jsonStyle] - 'object' (default) or 'array'
 * @param {string} [options.keyField] - field for the source key (object style)
 * @param {string} [options.keyFieldConflict] - 'rename' (default) | 'error' | 'overwrite'
 * @param {string} [options.rootField] - root field holding the object/array
 * @param {string} [options.tableName] - target table name (default: file base name)
 * @param {string[]} [options.dialects] - target dialects ('mysql', 'postgresql', 'sqlite' or engine strings)
 * @param {number} [options.limitRows] - maximum number of rows
 * @returns {{ tableName, rowCount, conflicts, mapping, mappings, scripts }}
 */
function jsonMigrationPreview({
  fileName = null,
  data = undefined,
  jsonStyle = 'object',
  keyField = '_key',
  keyFieldConflict = 'rename',
  rootField = null,
  tableName = null,
  dialects = ['mysql'],
  limitRows = undefined,
}) {
  const { rows, conflicts, sourceKeyFields } = readJsonMigrationSource({
    fileName,
    data,
    jsonStyle,
    keyField,
    keyFieldConflict,
    rootField,
    limitRows,
  });
  const mapping = inferFieldMapping(rows, { sourceKeyFields });
  const table = tableName || (fileName ? path.parse(fileName).name : 'json_migration');

  const mappings = {};
  const scripts = {};
  for (const dialect of dialects) {
    const name = normalizeDialectName(dialect);
    mappings[name] = convertMappingToDialect(mapping, name);
    scripts[name] = generateMigrationScript({ tableName: table, mapping: mappings[name], rows, dialect: name });
  }

  return {
    tableName: table,
    rowCount: rows.length,
    conflicts,
    mapping,
    mappings,
    scripts,
  };
}

// Writes content so a failed or interrupted generation never leaves a partial file behind -
// the write can simply be retried.
function writeFileAtomic(fileName, content) {
  const tmpName = `${fileName}.tmp-${process.pid}`;
  fs.writeFileSync(tmpName, content, 'utf-8');
  fs.renameSync(tmpName, fileName);
}

module.exports = {
  parseJsonPrecise,
  normalizeNumberLiteral,
  readJsonMigrationSource,
  inferFieldMapping,
  convertMappingToDialect,
  generateMigrationScript,
  jsonMigrationPreview,
  normalizeDialectName,
  writeFileAtomic,
  MIGRATION_DIALECTS,
};
