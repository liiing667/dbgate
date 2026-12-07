const crypto = require('crypto');
const { SchedulerStateStore, workspaceRoot, shellDirectory } = require('../utility/schedulerState');
const { loadPlanCandidate } = require('./schedulerPlan');

let dbgateLogger;

function getLogger() {
  if (dbgateLogger) return dbgateLogger;
  try {
    ({ getLogger: createLogger } = require('dbgate-tools'));
    dbgateLogger = createLogger('scheduler');
  } catch {
    dbgateLogger = {
      info: (...args) => console.log('[scheduler]', ...args),
      warn: (...args) => console.warn('[scheduler]', ...args),
      error: (...args) => console.error('[scheduler]', ...args),
    };
  }
  return dbgateLogger;
}

function destroyCronTask(task) {
  try {
    task?.destroy?.();
    task?.stop?.();
  } catch (error) {
    getLogger().warn({ error: error.message }, 'DBGM-00000 Error stopping scheduler cron task');
  }
}

function sanitizeError(error) {
  if (!error) return null;
  if (typeof error === 'string') return { message: error };
  return {
    message: error.message || String(error),
    code: error.code || null,
    name: error.name || null,
  };
}

function mapTerminalEvent(event = {}, cancellationRequested = false) {
  if (event.kind === 'error') {
    return {
      status: 'failed',
      outcome: 'process-error',
      exitCode: null,
      signal: null,
      error: sanitizeError(event.error),
    };
  }

  const cancelled = cancellationRequested || event.cancelRequested === true;
  if (cancelled) {
    return {
      status: 'cancelled',
      outcome: 'cancelled',
      exitCode: Number.isInteger(event.code) ? event.code : null,
      signal: event.signal || 'SIGTERM',
      error: null,
    };
  }

  if (event.code === 0) {
    return {
      status: 'succeeded',
      outcome: 'completed',
      exitCode: 0,
      signal: event.signal || null,
      error: null,
    };
  }

  return {
    status: 'failed',
    outcome: 'process-exited',
    exitCode: Number.isInteger(event.code) ? event.code : null,
    signal: event.signal || null,
    error: {
      message: `Scheduled job process exited with code ${event.code ?? 'null'}${
        event.signal ? ` signal ${event.signal}` : ''
      }`,
      stderrTail: event.stderrTail || null,
    },
  };
}

async function defaultCheckReloadPermission(req) {
  const { loadPermissionsFromRequest, hasPermission } = require('../utility/hasPermission');
  const loadedPermissions = await loadPermissionsFromRequest(req);
  return hasPermission('files/shell/read', loadedPermissions);
}

async function defaultCheckRunPermission(req) {
  const { testStandardPermission } = require('../utility/hasPermission');
  await testStandardPermission('run-shell-script', req);
}

async function defaultStartJob({ plan, runId, req, lifecycle }) {
  const runners = require('./runners');
  return runners.start({ script: plan.script }, req, { runId, lifecycle });
}

async function defaultCancelJob({ runId }) {
  const runners = require('./runners');
  return runners.cancel({ runid: runId });
}

function defaultEmitChanged(key, params) {
  try {
    require('../utility/socket').emitChanged(key, params);
  } catch {
    // Socket state is optional for headless/direct controller use.
  }
}

function createSchedulerController(deps = {}) {
  const state = deps.state || new SchedulerStateStore({ root: deps.root || workspaceRoot() });
  let cronAdapter = deps.cron || null;
  const loadCandidate = deps.loadCandidate || loadPlanCandidate;
  const checkReloadPermission = deps.checkReloadPermission || defaultCheckReloadPermission;
  const checkRunPermission = deps.checkRunPermission || defaultCheckRunPermission;
  const startJob = deps.startJob || defaultStartJob;
  const cancelJob = deps.cancelJob || defaultCancelJob;
  const emitChanged = deps.emitChanged || defaultEmitChanged;
  const logger = deps.logger || getLogger();

  const controller = {
    /** Active cron adapters. Each entry owns one fully activated plan generation. */
    tasks: [],
    activePlans: [],
    activeGeneration: 0,
    lastReload: null,
    reloadChain: Promise.resolve(),

    /** runId -> runtime bookkeeping for jobs started by this controller process. */
    runningRuns: new Map(),
    runCancellers: new Map(),
    cancellationRequested: new Set(),
    planActiveRuns: new Map(),

    state,

    async _init() {
      try {
        const recovered = await state.recoverInterruptedRuns();
        if (recovered.length > 0) {
          logger.warn(
            { count: recovered.length, runIds: recovered.map(x => x.runId) },
            'DBGM-00000 Marked scheduler runs interrupted after process restart'
          );
        }
      } catch (error) {
        logger.error({ error: sanitizeError(error) }, 'DBGM-00000 Error recovering scheduler run records');
      }
      this.reload().catch(error => {
        logger.error({ error: sanitizeError(error) }, 'DBGM-00000 Initial scheduler reload failed');
      });
    },

    reload_access: 'self',
    reload_meta: true,

    // Serialize reloads. A save while a reload is building its candidate waits for the current
    // activation and then scans the latest directory state; two reloads can never interleave
    // destruction and activation.
    reload(params = {}, req) {
      const operation = this.reloadChain.then(() => this._reload(params, req));
      this.reloadChain = operation.catch(() => {});
      return operation;
    },

    async _reload(_params, req) {
      const at = new Date().toISOString();
      let permitted = true;
      try {
        permitted = await checkReloadPermission(req);
      } catch (error) {
        permitted = false;
        logger.warn({ error: sanitizeError(error) }, 'DBGM-00000 Scheduler reload permission check failed');
      }

      if (!permitted) {
        const result = {
          ok: false,
          forbidden: true,
          activated: false,
          generation: this.activeGeneration,
          plans: this.publicPlans(),
          at,
        };
        this.lastReload = result;
        await state.appendReloadEvent(result).catch(() => {});
        return result;
      }

      const previousSnapshot = await state.readActivePlans().catch(error => {
        logger.error({ error: sanitizeError(error) }, 'DBGM-00000 Cannot read previous scheduler plan snapshot');
        return { generation: this.activeGeneration, plans: this.activePlans };
      });

      const cron = this.getCronAdapter();
      const shellDir = shellDirectory(state.root);
      let candidate;
      try {
        candidate = await loadCandidate(shellDir, { cron, ...(deps.loadCandidateOptions || {}) });
      } catch (error) {
        return this.retainPreviousPlanSet({ error, previousSnapshot, at });
      }

      const generation = Math.max(previousSnapshot.generation || 0, this.activeGeneration || 0) + 1;
      const plans = candidate.plans.map(plan => ({ ...plan, generation }));
      const activatedAt = new Date().toISOString();

      // Build every timer before touching the active set. Validation already passed, but this
      // second construction is also all-or-nothing.
      const newTasks = [];
      try {
        for (const plan of plans) {
          const task = cron.schedule(plan.pattern, () => {
            this.triggerPlan(plan, { trigger: 'schedule' }).catch(error => {
              logger.error({ planId: plan.id, error: sanitizeError(error) }, 'DBGM-00000 Scheduled trigger failed');
            });
          });
          newTasks.push({ task, planId: plan.id, generation, pattern: plan.pattern });
        }
      } catch (error) {
        newTasks.forEach(entry => destroyCronTask(entry.task));
        return this.activationFailure({
          error,
          phase: 'schedule-create',
          at,
          previousSnapshot,
        });
      }

      // Persist the complete candidate before publishing it in memory. A rename is atomic.
      try {
        await state.commitPlans({ generation, activatedAt, plans });
      } catch (error) {
        newTasks.forEach(entry => destroyCronTask(entry.task));
        return this.activationFailure({
          error,
          phase: 'commit',
          at,
          previousSnapshot,
        });
      }

      const oldTasks = this.tasks;
      this.tasks = newTasks;
      this.activePlans = plans;
      this.activeGeneration = generation;

      // The new generation is live before old timers are destroyed. Jobs already running from the
      // old generation are not killed by reload; their ledger records and cleanup callbacks remain
      // attached to their run IDs.
      for (const oldEntry of oldTasks) {
        destroyCronTask(oldEntry.task);
      }

      const result = {
        ok: true,
        activated: true,
        generation,
        activatedAt,
        at,
        plans: this.publicPlans(),
        skipped: candidate.skipped,
        taskCount: newTasks.length,
        replacedTaskCount: oldTasks.length,
      };
      this.lastReload = result;
      await state.appendReloadEvent(result).catch(() => {});
      emitChanged('scheduler-plans-changed', { generation, plans: result.plans });
      logger.info(
        { generation, planCount: plans.length, replacedTaskCount: oldTasks.length },
        'DBGM-00000 Activated complete scheduler candidate'
      );
      return result;
    },

    getCronAdapter() {
      if (!cronAdapter) cronAdapter = require('node-cron');
      return cronAdapter;
    },

    publicPlans() {
      return this.activePlans.map(plan => ({
        id: plan.id,
        file: plan.file,
        pattern: plan.pattern,
        sha256: plan.sha256,
        overlap: plan.overlap || 'skip',
        generation: plan.generation || this.activeGeneration,
        activeRunIds: [...(this.planActiveRuns.get(plan.id) || [])],
        activeRunCount: this.planActiveRuns.get(plan.id)?.size || 0,
      }));
    },

    async retainPreviousPlanSet({ error, previousSnapshot, at }) {
      const errors =
        Array.isArray(error?.errors) && error.errors.length > 0
          ? error.errors
          : [{ file: null, phase: error?.phase || 'load', message: error?.message || String(error) }];

      let retainedSource = this.activePlans.length > 0 ? 'active-memory' : null;

      // A fresh process has no in-memory old set. Recreate timers from the last atomically committed
      // snapshot so a bad new candidate cannot leave the restarted scheduler with no usable plans.
      if (this.activePlans.length === 0 && Array.isArray(previousSnapshot.plans) && previousSnapshot.plans.length > 0) {
        const restoredTasks = [];
        try {
          const cron = this.getCronAdapter();
          for (const plan of previousSnapshot.plans) {
            const task = cron.schedule(plan.pattern, () => {
              this.triggerPlan(plan, { trigger: 'schedule' }).catch(() => {});
            });
            restoredTasks.push({
              task,
              planId: plan.id,
              generation: previousSnapshot.generation,
              pattern: plan.pattern,
            });
          }
          this.tasks = restoredTasks;
          this.activePlans = previousSnapshot.plans;
          this.activeGeneration = previousSnapshot.generation;
          retainedSource = 'persisted-snapshot';
        } catch (restoreError) {
          restoredTasks.forEach(entry => destroyCronTask(entry.task));
          logger.error({ error: sanitizeError(restoreError) }, 'DBGM-00000 Failed to restore last scheduler snapshot');
        }
      }

      const result = {
        ok: false,
        activated: false,
        generation: this.activeGeneration,
        retainedSource,
        plans: this.publicPlans(),
        errors,
        error: error?.message || 'Scheduler candidate failed validation',
        at,
      };
      this.lastReload = result;
      await state.appendReloadEvent(result).catch(() => {});
      emitChanged('scheduler-plans-changed', { generation: this.activeGeneration, failed: true });
      logger.warn(
        { error: result.error, errors, retainedSource, planCount: result.plans.length },
        'DBGM-00000 Scheduler candidate rejected; previous usable plan set retained'
      );
      return result;
    },

    async activationFailure({ error, phase, at }) {
      const result = {
        ok: false,
        activated: false,
        phase,
        generation: this.activeGeneration,
        plans: this.publicPlans(),
        error: error?.message || String(error),
        errors: error?.errors || [{ phase, message: error?.message || String(error) }],
        at,
      };
      this.lastReload = result;
      await state.appendReloadEvent(result).catch(() => {});
      logger.error(
        { phase, error: sanitizeError(error) },
        'DBGM-00000 Scheduler activation failed; old plan set retained'
      );
      return result;
    },

    list_access: 'self',
    list_meta: true,

    async list(_params = {}, req) {
      if (!(await checkReloadPermission(req))) {
        throw new Error('DBGM-00000 Permission denied for scheduler plans');
      }
      return {
        ok: true,
        generation: this.activeGeneration,
        plans: this.publicPlans(),
        tasks: this.tasks.length,
        lastReload: this.lastReload,
      };
    },

    runs_access: 'self',
    runs_meta: true,

    async runs(params = {}, req) {
      if (!(await checkReloadPermission(req))) {
        throw new Error('DBGM-00000 Permission denied for scheduler run records');
      }
      const limit = Number.isFinite(Number(params.limit)) ? Number(params.limit) : 100;
      const runs = await state.listRuns({ limit, planId: params.planId || null });
      return { ok: true, runs };
    },

    runNow_access: 'self',
    runNow_meta: true,

    async runNow(params = {}, req) {
      await checkRunPermission(req);
      const plan =
        this.activePlans.find(item => item.id === params.planId) ||
        this.activePlans.find(item => item.file === params.file) ||
        null;
      if (!plan) {
        throw new Error('DBGM-00000 Unknown or inactive scheduler plan');
      }
      return this.triggerPlan(plan, { trigger: 'manual', req });
    },

    cancelRun_access: 'self',
    cancelRun_meta: true,

    async cancelRun(params = {}, req) {
      await checkRunPermission(req);
      const runId = params.runid || params.runId;
      if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) {
        throw new Error('DBGM-00000 Invalid scheduler run id');
      }

      const run = await state.getRun(runId);
      if (!run) {
        throw new Error('DBGM-00000 Unknown scheduler run');
      }
      if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(run.status)) {
        return { ok: true, runId, status: run.status, alreadyTerminal: true };
      }

      this.cancellationRequested.add(runId);
      await state.appendRunEvent({
        type: 'run-cancel-requested',
        runId,
        planId: run.planId,
        planFile: run.planFile,
        status: 'cancelling',
        requestedAt: new Date().toISOString(),
      });

      try {
        const canceller = this.runCancellers.get(runId);
        if (typeof canceller === 'function') {
          await canceller();
        } else {
          await cancelJob({ runId });
        }
      } catch (error) {
        this.cancellationRequested.delete(runId);
        await state
          .appendRunEvent({
            type: 'run-cancel-error',
            runId,
            status: 'cancel-error',
            error: sanitizeError(error),
            at: new Date().toISOString(),
          })
          .catch(() => {});
        throw error;
      }

      return { ok: true, runId, status: 'cancelling' };
    },

    async triggerPlan(plan, options = {}) {
      const trigger = options.trigger || 'schedule';
      const activePlanRuns = this.planActiveRuns.get(plan.id) || new Set();

      // Explicit overlap rule: a plan never runs two instances concurrently. A tick while the prior
      // run is still active records a skip; long jobs are not queued indefinitely and reload does
      // not reset this guard.
      if ((plan.overlap || 'skip') === 'skip' && activePlanRuns.size > 0) {
        const skipId = crypto.randomUUID();
        const activeRunIds = [...activePlanRuns];
        await state.appendRunEvent({
          type: 'run-skipped',
          skipId,
          planId: plan.id,
          planFile: plan.file,
          generation: plan.generation || this.activeGeneration,
          trigger,
          status: 'skipped',
          reason: 'previous-run-active',
          activeRunIds,
          at: new Date().toISOString(),
        });
        return { ok: true, skipped: true, skipId, reason: 'previous-run-active', activeRunIds };
      }

      const runId = crypto.randomUUID();
      const startedAt = new Date();
      this.runningRuns.set(runId, { planId: plan.id, startedAt: startedAt.toISOString() });
      if (!this.planActiveRuns.has(plan.id)) this.planActiveRuns.set(plan.id, new Set());
      this.planActiveRuns.get(plan.id).add(runId);

      await state.appendRunEvent({
        type: 'run-started',
        runId,
        planId: plan.id,
        planFile: plan.file,
        generation: plan.generation || this.activeGeneration,
        pattern: plan.pattern,
        sha256: plan.sha256 || null,
        trigger,
        status: 'running',
        startedAt: startedAt.toISOString(),
      });

      let terminalHandled = false;
      const lifecycle = {
        onTerminal: async event => {
          if (terminalHandled) return;
          terminalHandled = true;

          const outcome = mapTerminalEvent(event, this.cancellationRequested.has(runId));
          try {
            await state.appendRunEvent({
              type: 'run-finished',
              runId,
              planId: plan.id,
              planFile: plan.file,
              generation: plan.generation || this.activeGeneration,
              status: outcome.status,
              outcome: outcome.outcome,
              exitCode: outcome.exitCode,
              signal: outcome.signal,
              error: outcome.error,
              startedAt: startedAt.toISOString(),
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAt.getTime(),
            });
          } finally {
            this.runningRuns.delete(runId);
            const activeSet = this.planActiveRuns.get(plan.id);
            activeSet?.delete(runId);
            if (activeSet && activeSet.size === 0) this.planActiveRuns.delete(plan.id);
            this.runCancellers.delete(runId);
            this.cancellationRequested.delete(runId);
            emitChanged('scheduler-run-changed', { runId, planId: plan.id, status: outcome.status });
          }
        },
      };

      try {
        const started = await startJob({ plan, runId, req: options.req, lifecycle });
        if (typeof started?.cancel === 'function') {
          this.runCancellers.set(runId, started.cancel);
        }
        return { ok: true, runId };
      } catch (error) {
        await state
          .appendRunEvent({
            type: 'run-finished',
            runId,
            planId: plan.id,
            planFile: plan.file,
            status: 'failed',
            outcome: 'start-failed',
            exitCode: null,
            signal: null,
            error: sanitizeError(error),
            startedAt: startedAt.toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt.getTime(),
          })
          .catch(() => {});
        this.runningRuns.delete(runId);
        const activeSet = this.planActiveRuns.get(plan.id);
        activeSet?.delete(runId);
        if (activeSet && activeSet.size === 0) this.planActiveRuns.delete(plan.id);
        this.runCancellers.delete(runId);
        this.cancellationRequested.delete(runId);
        return { ok: false, runId, error: error.message || String(error) };
      }
    },

    async unload() {
      const count = this.tasks.length;
      for (const entry of this.tasks) destroyCronTask(entry.task);
      this.tasks = [];
      // Intentionally do not kill in-flight jobs here: unloading schedules stops future triggers,
      // while each started run owns its process/ledger cleanup and reaches a terminal record.
      return { ok: true, stoppedTasks: count };
    },
  };

  return controller;
}

const scheduler = createSchedulerController();

module.exports = scheduler;
module.exports.createSchedulerController = createSchedulerController;
module.exports.SchedulerStateStore = SchedulerStateStore;
module.exports.mapTerminalEvent = mapTerminalEvent;
