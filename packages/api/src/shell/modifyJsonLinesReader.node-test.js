/**
 * Dependency-free verification of the hardened legacy modifyJsonLinesReader merge rules.
 * Run with: node --test packages/api/src/shell/modifyJsonLinesReader.node-test.js
 *
 * External packages are stubbed through Module._load; the real ParseStream transform runs.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

const lodashStub = {
  pick: (obj, keys) => Object.fromEntries(keys.map(key => [key, obj?.[key]])),
  pickBy: (obj, predicate) =>
    Object.fromEntries(Object.entries(obj || {}).filter(([key, value]) => predicate(value, key))),
  omitBy: (obj, predicate) =>
    Object.fromEntries(Object.entries(obj || {}).filter(([key, value]) => !predicate(value, key))),
};

const stubs = {
  lodash: lodashStub,
  'json-stable-stringify': stableStringify,
  '../utility/lineStream': {
    // minimal equivalent of utility/lineStream.createLineStream for the test file
    createLineStream: readStream => {
      const { Transform } = require('node:stream');
      const lineStream = new Transform({
        readableObjectMode: true,
        transform(chunk, encoding, done) {
          this._buffer = (this._buffer || '') + chunk.toString('utf8');
          const lines = this._buffer.split('\n');
          this._buffer = lines.pop();
          for (const line of lines) if (line.length > 0) this.push(line);
          done();
        },
        flush(done) {
          if (this._buffer && this._buffer.length > 0) this.push(this._buffer);
          done();
        },
      });
      readStream.pipe(lineStream);
      return lineStream;
    },
  },
  'dbgate-tools': {
    getLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
    processJsonDataUpdateCommands: obj => obj,
    removeTablePairingId: obj => obj,
  },
};

const originalLoad = Module._load;
Module._load = function patched(request) {
  if (stubs[request]) return stubs[request];
  return originalLoad.apply(this, arguments);
};

const modifyJsonLinesReader = require('./modifyJsonLinesReader');

async function runMerge({ existingLines, mergedRows, mergeKey, mergeMode = 'merge' }) {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbgate-legacy-merge-')), 'data.jsonl');
  fs.writeFileSync(tmp, existingLines.map(line => JSON.stringify(line) + '\n').join(''));
  const [liner, parser] = await modifyJsonLinesReader({
    fileName: tmp,
    mergedRows,
    mergeKey,
    mergeMode,
  });
  // copyStream wires the reader pieces together in production; do the same here
  liner.pipe(parser);
  const output = [];
  for await (const row of parser) output.push(row);
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  return output;
}

describe('legacy modifyJsonLinesReader merge hardening', () => {
  test('duplicate incoming keys do not both get appended and the original row is kept', async () => {
    const output = await runMerge({
      existingLines: [{ id: 1, v: 'original' }],
      mergedRows: [
        { id: 1, v: 'first' },
        { id: 1, v: 'second' },
      ],
      mergeKey: ['id'],
    });
    assert.deepEqual(output, [{ id: 1, v: 'original' }]);
  });

  test('duplicate incoming keys without an archive row are not appended', async () => {
    const output = await runMerge({
      existingLines: [{ id: 1, v: 'a' }],
      mergedRows: [
        { id: 2, v: 'x' },
        { id: 2, v: 'y' },
      ],
      mergeKey: ['id'],
    });
    assert.deepEqual(output, [{ id: 1, v: 'a' }]);
  });

  test('empty-key incoming rows are always inserted', async () => {
    const output = await runMerge({
      existingLines: [{ id: 1, v: 'a' }],
      mergedRows: [
        { id: null, v: 'null-key' },
        { v: 'missing-key' },
        { id: '', v: 'empty-key' },
      ],
      mergeKey: ['id'],
    });
    assert.deepEqual(output, [
      { id: 1, v: 'a' },
      { id: null, v: 'null-key' },
      { v: 'missing-key' },
      { id: '', v: 'empty-key' },
    ]);
  });

  test('a normal unique-key merge still updates and appends', async () => {
    const output = await runMerge({
      existingLines: [
        { id: 1, v: 'a' },
        { id: 2, v: 'b' },
      ],
      mergedRows: [
        { id: 2, v: 'b2' },
        { id: 3, v: 'c' },
      ],
      mergeKey: ['id'],
    });
    assert.deepEqual(output, [
      { id: 1, v: 'a' },
      { id: 2, v: 'b2' },
      { id: 3, v: 'c' },
    ]);
  });
});
