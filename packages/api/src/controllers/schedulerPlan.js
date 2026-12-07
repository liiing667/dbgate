const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const vm = require('vm');

// Anchored to a true line start and CRLF/BOM tolerant, matching the original scheduler parser.
const scheduleRegex = /^\uFEFF?[ \t]*\/\/[ \t]*@schedule[ \t]+([^\r\n]+)\r?\n/m;

class SchedulerPlanError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SchedulerPlanError';
    Object.assign(this, details);
  }
}

class SchedulerCandidateError extends SchedulerPlanError {
  constructor(message, { errors = [], plans = [] } = {}) {
    super(message, { errors, plans });
    this.name = 'SchedulerCandidateError';
  }
}

function planIdForFile(file) {
  return crypto.createHash('sha256').update(`scheduler-shell-file:${file}`).digest('hex').slice(0, 20);
}

function parseSchedulePattern(text) {
  const match = text.match(scheduleRegex);
  if (!match) return null;
  return match[1].trim();
}

// The file contents are later inserted as the body of an async function by runners.scriptTemplate,
// so an async wrapper is the right parse check (it permits await and top-level return).
function assertScriptSyntax(text, file) {
  try {
    // eslint-disable-next-line no-new
    new vm.Script(`(async function scheduledPlanBody() {\n${text}\n})`, {
      filename: `${file}#scheduled-plan`,
    });
  } catch (error) {
    throw new SchedulerPlanError(`Scheduled script ${file} has invalid JavaScript syntax`, {
      file,
      phase: 'syntax',
      cause: error,
      message: error.message,
    });
  }
}

async function loadPlanCandidate(shellDir, options = {}) {
  const { cron, readDirectory = fs.readdir, readFile = fs.readFile } = options;

  if (!cron || typeof cron.validate !== 'function' || typeof cron.schedule !== 'function') {
    throw new SchedulerPlanError('A cron adapter with validate() and schedule() is required');
  }

  let entries;
  try {
    entries = await readDirectory(shellDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { plans: [], skipped: [], errors: [], directoryMissing: true };
    }
    throw new SchedulerPlanError(`Cannot read scheduled script directory ${shellDir}`, {
      phase: 'readdir',
      directory: shellDir,
      cause: error,
      code: error.code,
    });
  }

  const plans = [];
  const skipped = [];
  const errors = [];

  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const file = entry.name;
    if (!entry.isFile()) {
      skipped.push({ file, reason: entry.isDirectory() ? 'directory' : 'not-a-regular-file' });
      continue;
    }

    const fullPath = path.join(shellDir, file);
    let text;
    try {
      text = await readFile(fullPath, 'utf8');
    } catch (error) {
      errors.push({
        file,
        phase: 'read',
        code: error.code,
        message: error.message,
      });
      continue;
    }

    const pattern = parseSchedulePattern(text);
    if (pattern == null) {
      skipped.push({ file, reason: 'missing-schedule-directive' });
      continue;
    }

    if (!cron.validate(pattern)) {
      errors.push({
        file,
        phase: 'validate',
        pattern,
        message: `Invalid cron expression: ${pattern}`,
      });
      continue;
    }

    try {
      assertScriptSyntax(text, file);
    } catch (error) {
      errors.push({
        file,
        phase: 'syntax',
        message: error.message,
      });
      continue;
    }

    plans.push({
      id: planIdForFile(file),
      file,
      path: fullPath,
      pattern,
      script: text,
      sha256: crypto.createHash('sha256').update(text).digest('hex'),
      overlap: 'skip',
    });
  }

  if (errors.length > 0) {
    throw new SchedulerCandidateError(
      `Refusing to activate incomplete scheduler candidate: ${errors.length} invalid/unreadable file(s)`,
      { errors, plans }
    );
  }

  return { plans, skipped, errors: [], directoryMissing: false };
}

module.exports = {
  scheduleRegex,
  SchedulerPlanError,
  SchedulerCandidateError,
  planIdForFile,
  parseSchedulePattern,
  assertScriptSyntax,
  loadPlanCandidate,
};
