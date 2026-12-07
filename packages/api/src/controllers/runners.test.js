// Regression tests for the runners routes.
//
// * runners/files used runid as a directory name under rundir(), so '../..' listed any directory.
// * JSON scripts (runners/start, script-result, load-reader) could call any shell API function on
//   any connection - see utility/jsonScriptAccess.test.js; here only that the routes apply it.

jest.mock('./config', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../utility/auditlog', () => ({ sendToAuditLog: jest.fn(), logJsonRunnerScript: jest.fn() }));
jest.mock('../utility/hasPermission', () => ({ testStandardPermission: jest.fn() }));
jest.mock('../utility/jsonScriptAccess', () => ({
  checkJsonScriptAccess: jest.fn(async () => {
    throw new Error('DBGM-00000 Function executeQuery is not allowed in scripts');
  }),
  checkShellFunctionCall: jest.fn(async () => {
    throw new Error('DBGM-00000 Function executeQuery is not allowed in scripts');
  }),
}));

const runners = require('./runners');

const req = { user: { login: 'alice' }, headers: {} };

test('runners/files refuses a runid that is not an id', async () => {
  await expect(runners.files({ runid: '../..' })).rejects.toThrow('Invalid runid');
  await expect(runners.files({ runid: '/etc' })).rejects.toThrow('Invalid runid');
});

test('JSON scripts are checked before they run', async () => {
  const script = {
    type: 'json',
    commands: [{ type: 'assign', functionName: 'executeQuery', props: {} }],
    packageNames: [],
  };
  jest.spyOn(runners, 'startCore');
  await expect(runners.start({ script }, req)).rejects.toThrow('not allowed');
  await expect(runners.scriptResult({ script }, req)).rejects.toThrow('not allowed');
  await expect(runners.loadReader({ functionName: 'executeQuery', props: {} }, req)).rejects.toThrow('not allowed');
  expect(runners.startCore).not.toHaveBeenCalled();
});

// A worker can deliver a result after the run it belongs to was cancelled, after the process
// exited, or simply more than once. Those late messages used to dereference a deleted request and
// threw inside the process message handler (or re-resolved an already settled promise).
describe('late worker results', () => {
  function registerRequest(runid, options = {}) {
    const states = [];
    new Promise((resolve, reject) => {
      runners.requests[runid] = {
        resolve: value => states.push({ state: 'resolved', value }),
        reject: error => states.push({ state: 'rejected', error }),
        ...options,
      };
    });
    return { states };
  }

  test('a dataResult arriving after cancellation no longer throws and is ignored', () => {
    const runid = 'cancelled-run';
    const { states } = registerRequest(runid, { exitOnStreamError: true });

    // The process exit / cancel path settles and removes the request first.
    runners.rejectRequest(runid, { message: 'DBGM-00000 cancelled' });
    expect(runners.requests[runid]).toBeUndefined();

    // Old worker then reports its result - must not throw and must not change the completion state.
    expect(() => runners.handle_dataResult(runid, { dataResult: { rows: [] } })).not.toThrow();
    expect(states).toEqual([{ state: 'rejected', error: { message: 'DBGM-00000 cancelled' } }]);
  });

  test('the first dataResult resolves the run and duplicate results are dropped', () => {
    const runid = 'duplicate-result-run';
    const { states } = registerRequest(runid);

    runners.handle_dataResult(runid, { dataResult: { rows: [{ n: 1 }] } });
    runners.handle_dataResult(runid, { dataResult: { rows: [{ n: 2 }] } });

    expect(runners.requests[runid]).toBeUndefined();
    expect(states).toEqual([{ state: 'resolved', value: { rows: [{ n: 1 }] } }]);
  });

  test('a stream error and a later result cannot both settle the same run', () => {
    const runid = 'error-then-result-run';
    const { states } = registerRequest(runid, { exitOnStreamError: true });

    runners.handle_copyStreamError(runid, { copyStreamError: { message: 'DBGM-00000 boom' } });
    expect(() => runners.handle_dataResult(runid, { dataResult: { rows: [] } })).not.toThrow();

    expect(runners.requests[runid]).toBeUndefined();
    expect(states).toEqual([{ state: 'rejected', error: { message: 'DBGM-00000 boom' } }]);
  });

  test('a retry under a fresh runid is independent of the old worker', () => {
    const oldRunid = 'old-run';
    const newRunid = 'new-run';
    const oldRequest = registerRequest(oldRunid);
    const newRequest = registerRequest(newRunid);

    // Old worker was cancelled; the query is retried with a new runid.
    runners.rejectRequest(oldRunid, { message: 'DBGM-00000 cancelled' });

    // Stale result from the old worker must not reach the retry.
    expect(() => runners.handle_dataResult(oldRunid, { dataResult: { rows: [{ stale: true }] } })).not.toThrow();

    // The retry receives and keeps only its own result.
    runners.handle_dataResult(newRunid, { dataResult: { rows: [{ fresh: true }] } });

    expect(oldRequest.states).toEqual([{ state: 'rejected', error: { message: 'DBGM-00000 cancelled' } }]);
    expect(newRequest.states).toEqual([{ state: 'resolved', value: { rows: [{ fresh: true }] } }]);
    expect(runners.requests).toEqual({});
  });
});
