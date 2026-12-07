const crypto = require('crypto');
const { buildQueryChangePlan, enrichQueryChangePlanImpact } = require('dbgate-datalib');
const { scriptToSql } = require('dbgate-sqltree');
const { extractErrorMessage, serializeJsTypesForJsonStringify } = require('dbgate-tools');

function normalizeComparisonValue(value) {
  if (value == null) return '';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object' && value.$bigint != null) return String(value.$bigint);
  if (typeof value === 'object' && value.$decimal != null) return String(value.$decimal);
  return String(value);
}

function renderCommand(driver, command) {
  return scriptToSql(driver, [command]);
}

function computeImpactFingerprint(plan) {
  const payload = JSON.stringify({
    roots: (plan.rootChecks || []).map(check => [check.rootId, check.currentCount ?? null]),
    paths: (plan.dependencyPaths || []).map(path => [path.id, path.included ? path.affectedCount ?? null : 'excluded']),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

async function queryCommand(driver, dbhan, command) {
  const sql = renderCommand(driver, command);
  const result = await driver.query(dbhan, sql);
  return { sql, result };
}

async function buildLivePlan({ driver, dbhan, dbinfo, request }) {
  const effectiveRequest = {
    ...(request || {}),
    dbinfo: dbinfo || request?.dbinfo || null,
  };
  const plan = buildQueryChangePlan(effectiveRequest);
  await enrichQueryChangePlanImpact(plan, async sql => {
    const result = await driver.query(dbhan, sql);
    return result || { rows: [] };
  }, command => renderCommand(driver, command));
  plan.sql = scriptToSql(driver, plan.commands);
  plan.impactFingerprint = computeImpactFingerprint(plan);
  return serializeJsTypesForJsonStringify(plan);
}

async function verifyPlanAfterExecution({ driver, dbhan, plan }) {
  const verification = [];
  const tables = plan.request?.dbinfo?.tables || [];
  const findTable = (schemaName, pureName) =>
    tables.find(table => table.pureName == pureName && (!schemaName || table.schemaName == schemaName)) ||
    tables.find(table => table.pureName?.toLowerCase() == pureName?.toLowerCase());

  for (const rootCheck of plan.rootChecks || []) {
    const root = plan.rootTargets.find(item => item.id === rootCheck.rootId);
    if (!root) continue;
    const before = rootCheck.currentCount;
    const { result: countResult } = await queryCommand(driver, dbhan, rootCheck.countCommand);
    const countRow = countResult.rows?.[0] || {};
    const afterCount = Number(countRow.dbgate_root_count ?? Object.values(countRow)[0] ?? 0);

    if (root.kind === 'delete') {
      verification.push({
        type: 'root-delete',
        rootId: root.id,
        target: { schemaName: root.schemaName, pureName: root.pureName },
        beforeCount: before,
        afterCount,
        ok: afterCount === 0,
      });
      continue;
    }

    const { result: rowResult } = await queryCommand(driver, dbhan, rootCheck.rowCommand);
    const currentRow = rowResult.rows?.[0] || null;
    const table = findTable(root.schemaName, root.pureName);
    const keyColumns = new Set(
      (table?.primaryKey?.columns || []).map(column => column.columnName) || Object.keys(root.condition || {})
    );
    const columnChecks = [];
    for (const target of plan.columnTargets.filter(item => item.rootId === root.id)) {
      // If the primary/key value itself changed, the old-condition reread no longer locates the row;
      // the query tab's re-executed join result is the authoritative reread for that case.
      if (keyColumns.has(target.targetColumnName) || Object.keys(root.condition || {}).some(key => key.toLowerCase() === target.targetColumnName.toLowerCase())) {
        columnChecks.push({ column: target.targetColumnName, skipped: true, reason: 'key-column-update' });
        continue;
      }
      const actual = currentRow?.[target.targetColumnName];
      const ok = currentRow != null && normalizeComparisonValue(actual) === normalizeComparisonValue(target.newValue);
      columnChecks.push({
        column: target.targetColumnName,
        expected: target.newValue,
        actual,
        ok,
      });
    }
    verification.push({
      type: 'root-update',
      rootId: root.id,
      target: { schemaName: root.schemaName, pureName: root.pureName },
      beforeCount: before,
      afterCount,
      rowFound: !!currentRow,
      columns: columnChecks,
      ok: afterCount === 1 && columnChecks.every(check => check.skipped || check.ok),
    });
  }

  for (const path of plan.dependencyPaths || []) {
    if (!path.included || !path.countCommand) continue;
    const { result } = await queryCommand(driver, dbhan, path.countCommand);
    const countRow = result.rows?.[0] || {};
    const afterCount = Number(countRow.dbgate_impact_count ?? Object.values(countRow)[0] ?? 0);
    verification.push({
      type: 'dependency-delete',
      dependencyId: path.id,
      target: path.targetTable,
      pathDepth: path.depth,
      beforeCount: path.affectedCount ?? null,
      afterCount,
      ok: afterCount === 0,
    });
  }

  return verification;
}

async function executePlan({ driver, dbhan, dbinfo, request }) {
  const effectiveRequest = {
    ...(request || {}),
    dbinfo: dbinfo || request?.dbinfo || null,
  };
  const plan = buildQueryChangePlan(effectiveRequest);
  await enrichQueryChangePlanImpact(plan, async sql => {
    const result = await driver.query(dbhan, sql);
    return result || { rows: [] };
  }, command => renderCommand(driver, command));
  const impactFingerprint = computeImpactFingerprint(plan);
  const expectedImpactFingerprint = effectiveRequest.options?.expectedImpactFingerprint || null;
  if (expectedImpactFingerprint && expectedImpactFingerprint !== impactFingerprint) {
    return serializeJsTypesForJsonStringify({
      blocked: true,
      stalePreview: true,
      plan: {
        ...plan,
        sql: scriptToSql(driver, plan.commands),
        impactFingerprint,
      },
      blockingConflicts: [
        {
          id: 'dependency-impact-changed',
          code: 'DEPENDENCY_IMPACT_CHANGED',
          severity: 'error',
          message: 'Dependency data changed after the preview was calculated. Recalculate the plan and confirm the new impact scope before execution.',
          resolvable: true,
        },
      ],
    });
  }

  const blockingConflicts = plan.conflicts.filter(conflict => conflict.severity === 'error');
  const rootCountMismatches = plan.rootChecks.filter(check => {
    const root = plan.rootTargets.find(item => item.id === check.rootId);
    if (check.currentCount == null) return false;
    // Every plan item addresses one grid row/key tuple. A count other than one means the preview
    // snapshot no longer matches the database or the key is not selective enough.
    return check.currentCount !== 1 && root?.kind !== 'delete' ? true : check.currentCount !== 1;
  });

  if (blockingConflicts.length > 0 || rootCountMismatches.length > 0) {
    return serializeJsTypesForJsonStringify({
      blocked: true,
      plan: {
        ...plan,
        sql: scriptToSql(driver, plan.commands),
      },
      blockingConflicts: [...blockingConflicts, ...rootCountMismatches.map(check => ({
        id: `root-count-${check.rootId}`,
        code: 'ROOT_ROW_COUNT_MISMATCH',
        severity: 'error',
        message: `Target row check for ${check.rootId} matched ${check.currentCount} rows instead of 1. Recalculate after resolving the data change.`,
        rootId: check.rootId,
        resolvable: true,
      }))],
    });
  }

  const sql = scriptToSql(driver, plan.commands);
  await driver.script(dbhan, sql, { useTransaction: true });
  const verification = await verifyPlanAfterExecution({ driver, dbhan, plan });
  const verificationOk = verification.every(item => item.ok);

  return serializeJsTypesForJsonStringify({
    blocked: false,
    plan: {
      ...plan,
      sql,
      impactFingerprint,
      verification,
    },
    result: {
      state: 'ok',
      executedAt: new Date().toISOString(),
      commandCount: plan.commands.length,
      verificationOk,
      verification,
    },
  });
}

async function handleQueryChangePlanMessage(payload, context) {
  const { request, options, mode } = payload || {};
  const { driver, dbhan, getDbinfo, waitConnected } = context;
  await waitConnected?.();
  const dbinfo = getDbinfo ? getDbinfo() : null;
  const requestWithOptions = {
    ...(request || {}),
    options: {
      ...(request?.options || {}),
      ...(options || {}),
    },
  };
  if (mode === 'execute') {
    return executePlan({ driver, dbhan, dbinfo, request: requestWithOptions });
  }
  return buildLivePlan({ driver, dbhan, dbinfo, request: requestWithOptions });
}

module.exports = {
  handleQueryChangePlanMessage,
  buildLivePlan,
  executePlan,
  verifyPlanAfterExecution,
  extractErrorMessage,
};
