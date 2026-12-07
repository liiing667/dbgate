jest.mock('dbgate-tools', () => {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    log: jest.fn(),
  };
  return {
    getLogger: () => logger,
    safeJsonParse: jest.fn((data, fallback) => fallback),
    pinoLogRecordToMessageRecord: record => record,
    extractErrorLogData: error => ({ message: error?.message || String(error) }),
    extractErrorMessage: error => error?.message || String(error),
    extractShellApiPlugins: () => [],
    compileShellApiFunctionName: name => name,
    jsonScriptToJavascript: jest.fn(),
    assertValidShellApiFunctionName: jest.fn(),
  };
});

jest.mock('./config', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../utility/auditlog', () => ({ sendToAuditLog: jest.fn(), logJsonRunnerScript: jest.fn() }));
jest.mock('../utility/hasPermission', () => ({ testStandardPermission: jest.fn(async () => {}) }));
jest.mock('../utility/jsonScriptAccess', () => ({
  checkJsonScriptAccess: jest.fn(async () => {}),
  checkShellFunctionCall: jest.fn(async () => {}),
}));
jest.mock('../utility/socket', () => ({
  runnerOwnerKey: runid => `runner:${runid}`,
  setOwner: jest.fn(),
  emitOwned: jest.fn(),
  emitChanged: jest.fn(),
}));
jest.mock('../utility/processComm', () => ({ handleProcessCommunication: jest.fn(() => false) }));
jest.mock('../utility/directories', () => ({
  rundir: () => '/tmp/dbgate-test-run',
  uploadsdir: () => '/tmp/dbgate-test-uploads',
  pluginsdir: () => '/tmp/dbgate-test-plugins',
  getPluginBackendPath: () => '/tmp/dbgate-test-plugin.js',
  packagedPluginList: [],
}));

const runners = require('./runners');

describe('scheduled shell script lifecycle template', () => {
  test('user errors still run finalizers and cancellation uses a graceful signal handler', async () => {
    const generated = await runners.getNodeScript({ script: 'await longWork();' });

    expect(generated).toContain('async function __dbgateRunFinalizers()');
    expect(generated).toContain('try {');
    expect(generated).toContain('await __dbgateRunFinalizers()');
    expect(generated).toContain('if (__dbgateScriptError) throw __dbgateScriptError;');
    expect(generated).toContain("process.on('SIGTERM'");
    expect(generated).toContain("process.on('SIGINT'");
    expect(generated).toContain("process.exit(signal === 'SIGINT' ? 130 : 143)");
    expect(generated).toContain('DBGM-00000');
  });

  test('cancel requests SIGTERM, marks the runner, and arms SIGKILL escalation', async () => {
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockReturnValue(12345);
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout').mockImplementation(() => {});
    const subprocess = {
      pid: 4321,
      killed: false,
      kill: jest.fn(signal => {
        subprocess.killed = true;
        expect(signal).toBe('SIGTERM');
      }),
    };
    runners.opened.push({ runid: 'cancel-lifecycle-run', subprocess, killTimer: null });

    await expect(runners.cancel({ runid: 'cancel-lifecycle-run' })).resolves.toEqual({ state: 'ok' });
    expect(subprocess.kill).toHaveBeenCalledTimes(1);
    expect(runners.opened.find(x => x.runid === 'cancel-lifecycle-run').cancelRequested).toBe(true);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 5000);

    runners.opened = [];
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });
});
