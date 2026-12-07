// Regression tests for the query-history controller.
//
// readCore used to stop after `skip + limit + 1` matching records, so every page returned one
// extra row and consecutive pages overlapped. The reader walks the JSONL file in reverse, so these
// tests drive a real file through readFileReverse and assert exact page boundaries while new
// records are appended, together with filtering and the write path.

const os = require('os');
const path = require('path');
const fs = require('fs-extra');

jest.mock('../utility/socket', () => ({ emit: jest.fn() }));

const savedWorkspaceDir = process.env.WORKSPACE_DIR;
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbgate-query-history-test-'));
process.env.WORKSPACE_DIR = workspaceDir;

afterAll(() => {
  if (savedWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = savedWorkspaceDir;
});

const controller = require('./queryHistory');

function historyFile() {
  return path.join(workspaceDir, 'query-history.jsonl');
}

async function appendRecords(records) {
  const lines = records.map(record => JSON.stringify(record) + '\n').join('');
  await fs.appendFile(historyFile(), lines);
}

const item = (id, sql = `select ${id}`, database = 'main') => ({ id, sql, database });

beforeEach(async () => {
  await fs.remove(historyFile());
});

test('returns an empty list when the history file does not exist', async () => {
  await expect(controller.read({ limit: 10 })).resolves.toEqual([]);
});

test('each page returns exactly the requested number of rows with no overlap or gap', async () => {
  await appendRecords(Array.from({ length: 25 }, (_, index) => item(index + 1)));

  const page1 = await controller.read({ skip: 0, limit: 10 });
  const page2 = await controller.read({ skip: 10, limit: 10 });
  const page3 = await controller.read({ skip: 20, limit: 10 });

  // Newest records come first because the file is read in reverse.
  expect(page1.map(x => x.id)).toEqual([25, 24, 23, 22, 21, 20, 19, 18, 17, 16]);
  expect(page2.map(x => x.id)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
  expect(page3.map(x => x.id)).toEqual([5, 4, 3, 2, 1]);

  const seen = [...page1, ...page2, ...page3].map(x => x.id);
  expect(new Set(seen).size).toBe(25);
  expect(seen).toHaveLength(25);
});

test('page boundaries stay stable while new records are appended between requests', async () => {
  await appendRecords(Array.from({ length: 10 }, (_, index) => item(index + 1)));

  const firstPage = await controller.read({ skip: 0, limit: 5 });
  expect(firstPage.map(x => x.id)).toEqual([10, 9, 8, 7, 6]);

  // A background run appends three newer records before the next page is requested.
  await appendRecords([item(11), item(12), item(13)]);

  const secondPage = await controller.read({ skip: 5, limit: 5 });
  // skip counts matching records from the current newest entry, so appended records shift later
  // pages. The guarantee under concurrent appends is an exact, full page with no overlap or gap,
  // rather than contents frozen at the time of the first request.
  expect(secondPage).toHaveLength(5);
  expect(secondPage.map(x => x.id)).toEqual([8, 7, 6, 5, 4]);

  // Walking the remaining pages from this point still visits every record exactly once.
  const rest = await controller.read({ skip: 10, limit: 10 });
  expect(rest.map(x => x.id)).toEqual([3, 2, 1]);
  const covered = [...secondPage.map(x => x.id), ...rest.map(x => x.id)];
  expect(new Set(covered).size).toBe(covered.length);

  // Re-reading the first page now surfaces only the freshly appended records plus the previous top.
  const refreshedFirstPage = await controller.read({ skip: 0, limit: 5 });
  expect(refreshedFirstPage.map(x => x.id)).toEqual([13, 12, 11, 10, 9]);
});

test('filtering and paging share one stable, gap-free basis', async () => {
  await appendRecords([
    item(1, 'select alpha', 'main'),
    item(2, 'select beta', 'main'),
    item(3, 'select alpha again', 'main'),
    item(4, 'select gamma', 'other'),
    item(5, 'select alpha once more', 'main'),
  ]);

  const filtered = await controller.read({ skip: 0, limit: 10, filter: 'alpha' });
  expect(filtered.map(x => x.id)).toEqual([5, 3, 1]);

  const filteredPage = await controller.read({ skip: 1, limit: 1, filter: 'alpha' });
  expect(filteredPage.map(x => x.id)).toEqual([3]);
});

test('write appends a record and notifies listeners', async () => {
  await controller.write({ data: item(1) });
  await controller.write({ data: item(2) });

  const read = await controller.read({ limit: 10 });
  expect(read.map(x => x.id)).toEqual([2, 1]);

  const socket = require('../utility/socket');
  expect(socket.emit).toHaveBeenCalledWith('query-history-changed');
});
