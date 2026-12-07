const fs = require('fs/promises');
const fssync = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const processArgs = require('./processArgs');

function workspaceRoot() {
  if (process.env.WORKSPACE_DIR) return process.env.WORKSPACE_DIR;
  if (processArgs.workspaceDir) return processArgs.workspaceDir;
  return path.join(os.homedir(), '.dbgate');
}

function schedulerDirectory(root = workspaceRoot()) {
  return path.join(root, 'scheduler');
}

function shellDirectory(root = workspaceRoot()) {
  // Keep this aligned with utility/directories.filesdir(): the E2E harness uses a separate
  // files-e2etests root so local manual runs never see E2E scripts.
  return path.join(root, processArgs.runE2eTests ? 'files-e2etests' : 'files', 'shell');
}

async function writeJsonAtomic(fileName, value) {
  await fs.mkdir(path.dirname(fileName), { recursive: true });
  const temporaryFile = `${fileName}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await fs.rename(temporaryFile, fileName);
  } catch (error) {
    await fs.unlink(temporaryFile).catch(() => {});
    throw error;
  }
}

function parseJsonLines(content) {
  const records = [];
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      records.push({ ...JSON.parse(line), _line: index });
    } catch {
      // A torn final append must not make the whole execution history unreadable.
      records.push({ type: 'record-corrupt', status: 'unknown', _line: index, raw: line });
    }
  }
  return records;
}

class SchedulerStateStore {
  constructor({ root = workspaceRoot(), directory = schedulerDirectory(root) } = {}) {
    this.root = root;
    this.directory = directory;
    this.plansFile = path.join(this.directory, 'plans.json');
    this.runsFile = path.join(this.directory, 'runs.jsonl');
    this.reloadsFile = path.join(this.directory, 'reloads.jsonl');
    this.appendChain = Promise.resolve();
  }

  async ensureDirectory() {
    await fs.mkdir(this.directory, { recursive: true });
  }

  async readActivePlans() {
    try {
      const snapshot = JSON.parse(await fs.readFile(this.plansFile, 'utf8'));
      return {
        generation: Number.isInteger(snapshot.generation) ? snapshot.generation : 0,
        activatedAt: snapshot.activatedAt || null,
        plans: Array.isArray(snapshot.plans) ? snapshot.plans : [],
      };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { generation: 0, activatedAt: null, plans: [] };
      }
      throw error;
    }
  }

  async commitPlans(snapshot) {
    await writeJsonAtomic(this.plansFile, snapshot);
    return snapshot;
  }

  appendEvent(fileName, event) {
    const record = {
      ...event,
      ts: event.ts || new Date().toISOString(),
    };
    const line = `${JSON.stringify(record)}\n`;
    this.appendChain = this.appendChain
      .then(() => this.ensureDirectory())
      .then(() => fs.appendFile(fileName, line, 'utf8'))
      .catch(error => {
        // Keep the chain alive; callers that await the returned promise still see the failure.
        this.appendChain = Promise.resolve();
        throw error;
      });
    return this.appendChain;
  }

  appendRunEvent(event) {
    return this.appendEvent(this.runsFile, event);
  }

  appendReloadEvent(record) {
    return this.appendEvent(this.reloadsFile, { type: 'reload', ...record });
  }

  async readRunEvents() {
    try {
      return parseJsonLines(await fs.readFile(this.runsFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async listRuns({ limit = 100, planId = null } = {}) {
    const events = await this.readRunEvents();
    const latestById = new Map();

    for (const event of events) {
      const key = event.runId || event.skipId || (event.type === 'record-corrupt' ? `corrupt-${event._line}` : null);
      if (!key) continue;
      const previous = latestById.get(key) || {};
      latestById.set(key, { ...previous, ...event, key });
    }

    return [...latestById.values()]
      .filter(record => !planId || record.planId === planId)
      .sort((a, b) => b._line - a._line)
      .slice(0, Number.isFinite(limit) ? limit : 100)
      .map(({ _line, ...record }) => record);
  }

  async getRun(runId) {
    const runs = await this.listRuns({ limit: 10000 });
    return runs.find(record => record.runId === runId) || null;
  }

  // Runs left in a non-terminal state when a new process opens the ledger did not get a
  // supervisor-observed completion. Mark them interrupted instead of pretending they succeeded.
  async recoverInterruptedRuns() {
    const runs = await this.listRuns({ limit: 10000 });
    const recovered = [];
    for (const run of runs) {
      if (!run.runId) continue;
      if (run.status !== 'running' && run.status !== 'cancelling') continue;
      const event = {
        type: 'run-finished',
        runId: run.runId,
        planId: run.planId,
        planFile: run.planFile,
        status: 'interrupted',
        outcome: 'restart',
        reason: 'process-restart-without-terminal-record',
        finishedAt: new Date().toISOString(),
      };
      await this.appendRunEvent(event);
      recovered.push({ ...run, ...event });
    }
    return recovered;
  }
}

function createSchedulerState(options) {
  return new SchedulerStateStore(options);
}

// Synchronous convenience for code that only needs the default location before async setup.
function defaultSchedulerDirectory() {
  return schedulerDirectory();
}

module.exports = {
  SchedulerStateStore,
  createSchedulerState,
  workspaceRoot,
  schedulerDirectory,
  shellDirectory,
  writeJsonAtomic,
  parseJsonLines,
  defaultSchedulerDirectory,
  // Re-exported for tests and diagnostic scripts.
  fsSync: fssync,
};
