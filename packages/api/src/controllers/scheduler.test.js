const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSchedulerController } = require('./scheduler');
const { loadPlanCandidate, SchedulerCandidateError } = require('./schedulerPlan');
const { SchedulerStateStore } = require('../utility/schedulerState');

function tempRoot(prefix = 'dbgate-scheduler-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fakeCron() {
  const tasks = [];
  return {
    tasks,
    validate: pattern => typeof pattern === 'string' && pattern.trim().split(/\s+/).length === 5,
    schedule(pattern, callback) {
      const task = {
        pattern,
        callback,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
        stop() {
          this.destroyed = true;
        },
      };
      tasks.push(task);
      return task;
    },
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for scheduler condition');
}

function createController(root, overrides = {}) {
  const cron = fakeCron();
  const starts = [];
  const controller = createSchedulerController({
    root,
    cron,
    checkReloadPermission: async () => true,
    checkRunPermission: async () => true,
    startJob: async args => {
      starts.push(args);
      return { runId: args.runId };
    },
    cancelJob: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  });
  return { controller, cron, starts };
}

const oldPlan = '// @schedule */10 * * * *\nconst old = true;\n';
const newPlan = '// @schedule */5 * * * *\nconst next = true;\n';

describe('transactional scheduler plan activation', () => {
  test('a failed candidate leaves the previous plan set and timers active', async () => {
    const root = tempRoot();
    const shellDir = path.join(root, 'files', 'shell');
    writeFile(path.join(shellDir, 'aaa-old.js'), oldPlan);

    let failCandidate = false;
    const loadCandidate = async (directory, options) => {
      if (failCandidate) {
        throw new SchedulerCandidateError('candidate failed', {
          errors: [{ file: 'bbb-broken.js', phase: 'read', code: 'EACCES', message: 'denied' }],
          plans: [],
        });
      }
      return loadPlanCandidate(directory, options);
    };

    const { controller, cron } = createController(root, { loadCandidate });
    const first = await controller.reload();
    expect(first.ok).toBe(true);
    expect(first.generation).toBe(1);
    expect(first.plans.map(plan => plan.file)).toEqual(['aaa-old.js']);
    expect(cron.tasks).toHaveLength(1);

    failCandidate = true;
    const failed = await controller.reload();
    expect(failed.ok).toBe(false);
    expect(failed.activated).toBe(false);
    expect(failed.errors[0]).toMatchObject({ file: 'bbb-broken.js', phase: 'read', code: 'EACCES' });

    const list = await controller.list({}, {});
    expect(list.generation).toBe(1);
    expect(list.plans).toHaveLength(1);
    expect(list.plans[0].file).toBe('aaa-old.js');
    expect(cron.tasks[0].destroyed).toBe(false);
    expect(controller.activeGeneration).toBe(1);
  });

  test('a valid candidate is committed and activated as one complete generation', async () => {
    const root = tempRoot();
    const shellDir = path.join(root, 'files', 'shell');
    writeFile(path.join(shellDir, 'aaa-old.js'), oldPlan);

    const { controller, cron } = createController(root);
    const first = await controller.reload();
    expect(first.generation).toBe(1);

    writeFile(path.join(shellDir, 'zzz-new.js'), newPlan);
    const second = await controller.reload();
    expect(second.ok).toBe(true);
    expect(second.generation).toBe(2);
    expect(second.plans.map(plan => plan.file)).toEqual(['aaa-old.js', 'zzz-new.js']);
    expect(second.plans.some(plan => plan.script)).toBe(false);

    expect(controller.activePlans.map(plan => plan.file)).toEqual(['aaa-old.js', 'zzz-new.js']);
    expect(controller.tasks).toHaveLength(2);
    expect(cron.tasks[0].destroyed).toBe(true);
    expect(cron.tasks[1].destroyed).toBe(false);
    expect(cron.tasks[2].destroyed).toBe(false);

    const snapshot = JSON.parse(fs.readFileSync(path.join(root, 'scheduler', 'plans.json'), 'utf8'));
    expect(snapshot.generation).toBe(2);
    expect(snapshot.plans.map(plan => plan.file)).toEqual(['aaa-old.js', 'zzz-new.js']);
  });

  test('concurrent reloads are serialized through the controller chain', async () => {
    const root = tempRoot();
    const shellDir = path.join(root, 'files', 'shell');
    writeFile(path.join(shellDir, 'aaa-old.js'), oldPlan);
    const { controller } = createController(root);

    const [first, second] = await Promise.all([controller.reload(), controller.reload()]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(controller.activeGeneration).toBeGreaterThanOrEqual(1);
  });
});

describe('scheduled run lifecycle', () => {
  test('same-plan overlap is skipped, cancellation is recorded, and terminal state is appended', async () => {
    const root = tempRoot();
    const shellDir = path.join(root, 'files', 'shell');
    writeFile(path.join(shellDir, 'job.js'), oldPlan);

    let terminalCallback = null;
    const { controller } = createController(root, {
      startJob: async ({ runId, lifecycle }) => {
        terminalCallback = lifecycle.onTerminal;
        return { runId };
      },
    });

    await controller.reload();
    const planId = controller.activePlans[0].id;
    const started = await controller.runNow({ planId }, {});
    expect(started.runId).toEqual(expect.any(String));

    const overlapping = await controller.runNow({ planId }, {});
    expect(overlapping.skipped).toBe(true);
    expect(overlapping.reason).toBe('previous-run-active');

    const cancel = await controller.cancelRun({ runid: started.runId }, {});
    expect(cancel.status).toBe('cancelling');

    await terminalCallback({ kind: 'exit', code: 143, signal: null, cancelRequested: true });
    const run = await waitFor(() => controller.state.getRun(started.runId));
    expect(run.status).toBe('cancelled');
    expect(run.outcome).toBe('cancelled');
    expect(run.exitCode).toBe(143);

    const jsonl = fs.readFileSync(path.join(root, 'scheduler', 'runs.jsonl'), 'utf8');
    expect(jsonl).toContain('"type":"run-started"');
    expect(jsonl).toContain('"type":"run-cancel-requested"');
    expect(jsonl).toContain('"type":"run-finished"');
    expect(jsonl).toContain('"type":"run-skipped"');
  });

  test('records left running by a reopened store are marked interrupted', async () => {
    const root = tempRoot();
    const store = new SchedulerStateStore({ root });
    await store.appendRunEvent({
      type: 'run-started',
      runId: 'orphan-run',
      planId: 'plan',
      planFile: 'job.js',
      status: 'running',
      startedAt: new Date().toISOString(),
    });

    const recovered = await store.recoverInterruptedRuns();
    expect(recovered).toHaveLength(1);
    expect(recovered[0].status).toBe('interrupted');

    const runs = await store.listRuns();
    expect(runs.find(run => run.runId === 'orphan-run').status).toBe('interrupted');
  });
});

describe('scheduler plan candidate parser', () => {
  test('loads only files with valid schedule directives and reports skipped files', async () => {
    const root = tempRoot();
    const shellDir = path.join(root, 'files', 'shell');
    writeFile(path.join(shellDir, 'good.js'), '// @schedule */5 * * * *\nconst value = 1;\n');
    writeFile(path.join(shellDir, 'plain.js'), 'console.log("no schedule");\n');

    const candidate = await loadPlanCandidate(shellDir, { cron: fakeCron() });
    expect(candidate.plans.map(plan => plan.file)).toEqual(['good.js']);
    expect(candidate.skipped).toEqual([{ file: 'plain.js', reason: 'missing-schedule-directive' }]);
    expect(candidate.plans[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a read failure rejects the whole candidate', async () => {
    const shellDir = tempRoot();
    await expect(
      loadPlanCandidate(shellDir, {
        cron: fakeCron(),
        readDirectory: async () => [{ name: 'denied.js', isFile: () => true }],
        readFile: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      })
    ).rejects.toMatchObject({ errors: [{ file: 'denied.js', phase: 'read', code: 'EACCES' }] });
  });

  test('invalid cron and invalid syntax are validation errors', async () => {
    const cron = fakeCron();
    const invalidCron = tempRoot();
    writeFile(path.join(invalidCron, 'bad-cron.js'), '// @schedule not-a-cron\n');
    await expect(loadPlanCandidate(invalidCron, { cron })).rejects.toMatchObject({
      errors: [{ file: 'bad-cron.js', phase: 'validate' }],
    });

    const invalidSyntax = tempRoot();
    writeFile(path.join(invalidSyntax, 'bad-syntax.js'), '// @schedule * * * * *\nfunction broken(\n');
    await expect(loadPlanCandidate(invalidSyntax, { cron: fakeCron() })).rejects.toMatchObject({
      errors: [{ file: 'bad-syntax.js', phase: 'syntax' }],
    });
  });
});
