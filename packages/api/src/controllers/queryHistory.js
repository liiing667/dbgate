const fs = require('fs-extra');
const path = require('path');
const { datadir } = require('../utility/directories');
const _ = require('lodash');
const { filterName } = require('dbgate-tools');
const socket = require('../utility/socket');
const readFileReverse = require('../utility/readFileReverse');

function readCore(reader, skip, limit, filter) {
  return new Promise((resolve, reject) => {
    const res = [];
    // Number of records that matched the filter, regardless of whether they were skipped or
    // returned. Paging is driven by this counter so each matching record has a stable position
    // even while new lines are being appended to the file.
    let matched = 0;
    const skipCount = skip || 0;
    const maxResults = limit || 0;
    reader.on('data', line => {
      if (!line || !line.trim()) return;
      try {
        const json = JSON.parse(line);
        if (filterName(filter, json.sql, json.database)) {
          if (matched >= skipCount) {
            res.push(json);
          }
          matched++;
          // Stop as soon as the requested page is full. Using >= (not >) guarantees exactly
          // `limit` rows per page; the previous comparison returned one extra record on every
          // page, which made consecutive pages overlap when new records were appended.
          if (maxResults && res.length >= maxResults) {
            reader.destroy();
            resolve(res);
          }
        }
      } catch (err) {
        reader.destroy();
        reject(err);
      }
    });
    reader.on('error', err => reject(err));
    reader.on('end', () => resolve(res));
  });
}

async function readJsonl({ skip, limit, filter }) {
  const fileName = path.join(datadir(), 'query-history.jsonl');
  // @ts-ignore
  if (!(await fs.exists(fileName))) return [];
  const reader = readFileReverse(fileName);
  return readCore(reader, skip, limit, filter);
}

module.exports = {
  read_access: { permission: 'widgets/history' },
  read_meta: true,
  async read({ skip, limit, filter }, req) {
    const storage = require('./storage');
    const storageResult = await storage.readQueryHistory({ skip, limit, filter }, req);
    if (storageResult) return storageResult;
    return readJsonl({ skip, limit, filter });
  },

  write_access: 'user',

  write_meta: true,
  async write({ data }, req) {
    const storage = require('./storage');
    const written = await storage.writeQueryHistory({ data }, req);
    if (written) {
      socket.emit('query-history-changed');
      return 'OK';
    }

    const fileName = path.join(datadir(), 'query-history.jsonl');
    await fs.appendFile(fileName, JSON.stringify(data) + '\n');
    socket.emit('query-history-changed');
    return 'OK';
  },
};
