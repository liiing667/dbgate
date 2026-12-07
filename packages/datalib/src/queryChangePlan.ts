import _ from 'lodash';
import type { DatabaseInfo, ForeignKeyInfo, NamedObjectInfo, QueryResultColumn, TableInfo } from 'dbgate-types';
import type { Command, Condition, Delete, Select } from 'dbgate-sqltree';
import { ChangeSet, ChangeSetItem, changeSetToSql, createChangeSet, extractChangeSetCondition } from './ChangeSet';

export interface QueryColumnMappingOverride {
  schemaName?: string;
  pureName: string;
  sourceColumnName: string;
}

export interface QueryChangePlanGroup {
  jslid?: string;
  columns?: QueryResultColumn[];
  changeSet?: ChangeSet;
}

export interface QueryChangePlanOptions {
  includeDependencies?: boolean;
  /** Path ids, dependency ids, table keys or edge ids excluded by the user. */
  disabledDependencyIds?: string[];
  maxImpactRows?: number;
  mappingOverrides?: Record<string, QueryColumnMappingOverride>;
}

export interface QueryChangePlanRequest {
  groups?: QueryChangePlanGroup[];
  changeSet?: ChangeSet;
  columns?: QueryResultColumn[];
  dbinfo?: DatabaseInfo;
  options?: QueryChangePlanOptions;
}

export interface QueryPlanColumnTarget {
  id: string;
  rootId: string;
  jslid?: string;
  displayColumnName: string;
  resultColumnNames: string[];
  requestedSchemaName?: string;
  requestedTableName: string;
  targetSchemaName?: string;
  targetTableName: string;
  targetColumnName: string;
  newValue: any;
  oldValue?: any;
  dataType?: string;
  mappingSource: 'query-metadata' | 'change-set' | 'override' | 'inferred';
  status: 'ok' | 'warning' | 'error';
  message?: string;
}

export interface QueryPlanRootTarget {
  id: string;
  kind: 'update' | 'delete';
  jslid?: string;
  schemaName?: string;
  pureName: string;
  condition: Record<string, any>;
  fields?: Record<string, any>;
  tableFound: boolean;
}

export interface QueryPlanColumnPair {
  childColumn: string;
  parentColumn: string;
}

export interface QueryPlanDependencyEdge {
  id: string;
  constraintName?: string;
  childTable: NamedObjectInfo;
  parentTable: NamedObjectInfo;
  columns: QueryPlanColumnPair[];
  deleteAction?: string;
  updateAction?: string;
}

export interface QueryPlanDependencyPath {
  id: string;
  rootId: string;
  depth: number;
  targetTable: NamedObjectInfo;
  tableKey: string;
  edges: QueryPlanDependencyEdge[];
  included: boolean;
  disabledReason?: string;
  affectedCount?: number | null;
  rows?: Record<string, any>[];
  countCommand?: Select;
  sampleCommand?: Select;
  deleteCommand?: Delete;
}

export interface QueryPlanConflict {
  id: string;
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  table?: NamedObjectInfo;
  rootId?: string;
  dependencyId?: string;
  resolvable: boolean;
}

export interface QueryPlanRootCheck {
  rootId: string;
  countCommand: Select;
  rowCommand: Select;
  currentCount?: number | null;
  currentRows?: Record<string, any>[];
}

export interface QueryChangePlanSummary {
  updateCount: number;
  deleteCount: number;
  columnTargetCount: number;
  dependencyPathCount: number;
  dependencyTableCount: number;
  cascadeDeleteCommandCount: number;
  baseDeleteCommandCount: number;
  affectedDependencyRows: number;
}

export interface QueryChangePlan {
  planId: string;
  fingerprint: string;
  createdAt: string;
  request: QueryChangePlanRequest;
  /** Rendered by the API process using the connected driver dialect. */
  sql?: string;
  /** Live COUNT fingerprint used to detect preview/database drift before execute. */
  impactFingerprint?: string;
  columnTargets: QueryPlanColumnTarget[];
  rootTargets: QueryPlanRootTarget[];
  dependencyPaths: QueryPlanDependencyPath[];
  conflicts: QueryPlanConflict[];
  warnings: QueryPlanConflict[];
  commands: Command[];
  rootChecks: QueryPlanRootCheck[];
  summary: QueryChangePlanSummary;
}

interface GraphEdge {
  id: string;
  fk: ForeignKeyInfo;
  childTable: TableInfo;
  parentTable: TableInfo;
  columnPairs: QueryPlanColumnPair[];
}

function namesEqual(left: unknown, right: unknown): boolean {
  return left != null && right != null && String(left).trim().toLowerCase() === String(right).trim().toLowerCase();
}

function tableKey(table: NamedObjectInfo | null | undefined): string {
  if (!table) return '';
  return `${(table.schemaName || '').toLowerCase()}\u0000${(table.pureName || '').toLowerCase()}`;
}

function tableRef(table: NamedObjectInfo): NamedObjectInfo {
  return { schemaName: table.schemaName, pureName: table.pureName };
}

function resolveTable(dbinfo: DatabaseInfo | null | undefined, schemaName?: string, pureName?: string): TableInfo | null {
  const tables = dbinfo?.tables || [];
  if (!pureName) return null;
  if (schemaName) {
    const exact = tables.find(table => table.pureName == pureName && table.schemaName == schemaName);
    if (exact) return exact;
    const caseInsensitive = tables.find(
      table => namesEqual(table.pureName, pureName) && namesEqual(table.schemaName, schemaName)
    );
    if (caseInsensitive) return caseInsensitive;
    const uniqueByName = tables.filter(table => namesEqual(table.pureName, pureName));
    return uniqueByName.length == 1 ? uniqueByName[0] : null;
  }
  const exact = tables.find(table => table.pureName == pureName);
  if (exact && tables.filter(table => namesEqual(table.pureName, pureName)).length == 1) return exact;
  const matching = tables.filter(table => namesEqual(table.pureName, pureName));
  return matching.length == 1 ? matching[0] : null;
}

function columnExpression(columnName: string, source?: { name?: NamedObjectInfo; alias?: string }) {
  return { exprType: 'column' as const, columnName, source };
}

function binaryCondition(leftColumn: string, right: any, leftSource?: { name?: NamedObjectInfo; alias?: string }) {
  return {
    conditionType: 'binary' as const,
    operator: '=' as const,
    left: columnExpression(leftColumn, leftSource),
    right,
  };
}

function andConditions(conditions: Condition[]): Condition | null {
  const valid = conditions.filter(Boolean) as Condition[];
  if (valid.length == 0) return null;
  if (valid.length == 1) return valid[0];
  return { conditionType: 'and', conditions: valid };
}

function cyrb53Hash(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

function mergeRequest(request: QueryChangePlanRequest): { changeSet: ChangeSet; columns: QueryResultColumn[] } {
  if (request.groups?.length) {
    const changeSet = createChangeSet();
    const columns: QueryResultColumn[] = [];
    for (const group of request.groups) {
      columns.push(...(group.columns || []));
      const groupChangeSet = group.changeSet || createChangeSet();
      changeSet.inserts.push(...(groupChangeSet.inserts || []));
      changeSet.updates.push(...(groupChangeSet.updates || []));
      changeSet.deletes.push(...(groupChangeSet.deletes || []));
    }
    return { changeSet, columns };
  }
  return {
    changeSet: request.changeSet || createChangeSet(),
    columns: request.columns || [],
  };
}

function getMappingOverride(options: QueryChangePlanOptions | undefined, ids: string[]): QueryColumnMappingOverride | null {
  const overrides = options?.mappingOverrides || {};
  for (const id of ids) {
    if (overrides[id]) return overrides[id];
  }
  return null;
}

function buildCascadeDeleteCommand(rootItem: ChangeSetItem, rootTable: TableInfo, path: GraphEdge[]): Delete {
  const finalEdge = path[path.length - 1];
  const target = tableRef(finalEdge.childTable);
  const subFrom: any = {
    name: tableRef(finalEdge.parentTable),
    alias: 't1',
    relations: [],
  };

  for (let j = path.length - 2; j >= 0; j--) {
    const edge = path[j];
    const relationAlias = `t${path.length - j}`;
    const childAlias = `t${path.length - j - 1}`;
    subFrom.relations.push({
      joinType: 'INNER JOIN',
      name: tableRef(edge.parentTable),
      alias: relationAlias,
      conditions: edge.columnPairs.map(pair =>
        binaryCondition(
          pair.childColumn,
          columnExpression(pair.parentColumn, { alias: relationAlias }),
          { alias: childAlias }
        )
      ),
    });
  }

  const correlationConditions = finalEdge.columnPairs.map(pair =>
    binaryCondition(
      pair.childColumn,
      columnExpression(pair.parentColumn, { alias: 't1' }),
      { name: target }
    )
  );
  const rootCondition = extractChangeSetCondition(rootItem, `t${path.length}`, rootTable);
  const where = andConditions([...correlationConditions, rootCondition]);

  return {
    commandType: 'delete',
    from: { name: target },
    where: {
      conditionType: 'exists',
      subQuery: {
        commandType: 'select',
        selectAll: true,
        from: subFrom,
        where: where || undefined,
      },
    },
  };
}

function buildImpactCommands(deleteCommand: Delete, target: NamedObjectInfo, maxRows: number) {
  const where = deleteCommand.where;
  const countCommand: Select = {
    commandType: 'select',
    columns: [
      {
        exprType: 'call',
        func: 'COUNT',
        args: [{ exprType: 'raw', sql: '*' }],
        alias: 'dbgate_impact_count',
      },
    ],
    from: { name: tableRef(target) },
    where,
  };
  const sampleCommand: Select = {
    commandType: 'select',
    selectAll: true,
    from: { name: tableRef(target) },
    where,
    range: { offset: 0, limit: maxRows },
  };
  return { countCommand, sampleCommand };
}

export function buildQueryChangePlan(request: QueryChangePlanRequest): QueryChangePlan {
  const options: QueryChangePlanOptions = request.options || {};
  const maxImpactRows = options.maxImpactRows ?? 20;
  const { changeSet, columns } = mergeRequest(request);
  const dbinfo = request.dbinfo || null;
  const conflicts: QueryPlanConflict[] = [];
  const warnings: QueryPlanConflict[] = [];
  const columnTargets: QueryPlanColumnTarget[] = [];
  const rootTargets: QueryPlanRootTarget[] = [];
  const rootChecks: QueryPlanRootCheck[] = [];
  const rootItemsById = new Map<string, ChangeSetItem>();

  const addConflict = (
    code: string,
    message: string,
    severity: QueryPlanConflict['severity'] = 'error',
    extra: Partial<QueryPlanConflict> = {}
  ) => {
    const conflict: QueryPlanConflict = {
      id: `${code}:${conflicts.length + warnings.length + 1}:${cyrb53Hash(message + JSON.stringify(extra)).slice(0, 8)}`,
      code,
      severity,
      message,
      resolvable: severity !== 'error' || code === 'ALIAS_MAPPING_AMBIGUOUS' || code === 'DEPENDENCY_DISABLED',
      ...extra,
    };
    if (severity === 'warning' || severity === 'info') warnings.push(conflict);
    else conflicts.push(conflict);
    return conflict;
  };

  if (!dbinfo?.tables?.length) {
    addConflict('STRUCTURE_UNAVAILABLE', 'Database structure is unavailable; target and dependency validation is incomplete.', 'warning');
  }

  const allRootItems: Array<{ kind: 'update' | 'delete'; item: ChangeSetItem; groupJslid?: string }> = [
    ...changeSet.updates.map((item, index) => ({ kind: 'update' as const, item, groupJslid: (item as any).jslid })),
    ...changeSet.deletes.map((item, index) => ({ kind: 'delete' as const, item, groupJslid: (item as any).jslid })),
  ];

  allRootItems.forEach(({ kind, item }, rootIndex) => {
    const rootId = `root-${rootIndex + 1}`;
    rootItemsById.set(rootId, item);
    const table = resolveTable(dbinfo, item.schemaName, item.pureName);
    rootTargets.push({
      id: rootId,
      kind,
      schemaName: item.schemaName,
      pureName: item.pureName,
      condition: item.condition || {},
      fields: item.fields,
      tableFound: !!table,
    });

    if (!table) {
      addConflict('TARGET_TABLE_NOT_FOUND', `Target table ${item.schemaName ? `${item.schemaName}.` : ''}${item.pureName} was not found in database structure.`, 'error', {
        rootId,
        table: { schemaName: item.schemaName, pureName: item.pureName },
      });
      return;
    }

    for (const [conditionName, value] of Object.entries(item.condition || {})) {
      const columnExists = table.columns?.some(column => namesEqual(column.columnName, conditionName));
      if (!columnExists) {
        addConflict('TARGET_KEY_COLUMN_NOT_FOUND', `Condition column ${conditionName} does not exist on ${table.pureName}.`, 'error', {
          rootId,
          table: tableRef(table),
        });
      }
      if (value === null || value === undefined) {
        addConflict('INCOMPLETE_ROW_KEY', `Key column ${conditionName} has no complete value for ${table.pureName}.`, 'error', {
          rootId,
          table: tableRef(table),
        });
      }
    }

    if (kind === 'update') {
      for (const [fieldName, newValue] of Object.entries(item.fields || {})) {
        const override = getMappingOverride(options, [
          `${rootId}.${fieldName}`,
          `${item.pureName}.${fieldName}`,
          fieldName,
        ]);
        let targetSchema = override?.schemaName ?? item.schemaName;
        let targetTable = override?.pureName ?? item.pureName;
        let targetColumn = override?.sourceColumnName ?? fieldName;
        let mappingSource: QueryPlanColumnTarget['mappingSource'] = override ? 'override' : 'change-set';
        let status: QueryPlanColumnTarget['status'] = 'ok';
        let message: string | undefined;
        let matchedResultColumns: QueryResultColumn[] = [];

        if (override) {
          const overriddenTable = resolveTable(dbinfo, targetSchema, targetTable);
          if (!overriddenTable) {
            status = 'error';
            message = `Override target ${targetTable} was not found.`;
            addConflict('MAPPING_OVERRIDE_INVALID', message, 'error', { rootId, table: { schemaName: targetSchema, pureName: targetTable } });
          } else if (!overriddenTable.columns?.some(column => namesEqual(column.columnName, targetColumn))) {
            status = 'error';
            message = `Override column ${targetColumn} was not found on ${targetTable}.`;
            addConflict('MAPPING_OVERRIDE_INVALID', message, 'error', { rootId, table: tableRef(overriddenTable) });
          }
        } else {
          const directColumn = table.columns?.find(column => namesEqual(column.columnName, fieldName));
          const schemaMatchesItem = (column: QueryResultColumn) =>
            !item.schemaName || !column.tableSchema || namesEqual(column.tableSchema, item.schemaName);
          const displayMatches = columns.filter(
            column =>
              namesEqual(column.columnName, fieldName) &&
              namesEqual(column.tableName, table.pureName) &&
              schemaMatchesItem(column)
          );
          const sourceMatches = columns.filter(
            column =>
              column.tableName &&
              column.sourceColumnName &&
              namesEqual(column.sourceColumnName, fieldName) &&
              namesEqual(column.tableName, table.pureName) &&
              schemaMatchesItem(column)
          );

          if (directColumn) {
            // The save change-set has already replaced result aliases with real source columns.
            targetColumn = directColumn.columnName;
            mappingSource = 'change-set';
            matchedResultColumns = sourceMatches.filter(column => namesEqual(column.sourceColumnName, targetColumn));
          } else if (displayMatches.length == 1) {
            const matched = displayMatches[0];
            targetSchema = matched.tableSchema || targetSchema;
            targetTable = matched.tableName || targetTable;
            targetColumn = matched.sourceColumnName || fieldName;
            mappingSource = 'query-metadata';
            matchedResultColumns = displayMatches;
          } else if (displayMatches.length > 1) {
            status = 'warning';
            message = `Display column ${fieldName} matches multiple result columns; using ${targetTable}.${targetColumn}. Review the target before confirming.`;
            addConflict('ALIAS_MAPPING_AMBIGUOUS', message, 'warning', { rootId, table: tableRef(table) });
            matchedResultColumns = displayMatches;
          } else if (sourceMatches.length == 1) {
            const matched = sourceMatches[0];
            targetSchema = matched.tableSchema || targetSchema;
            targetTable = matched.tableName || targetTable;
            targetColumn = matched.sourceColumnName || targetColumn;
            mappingSource = 'query-metadata';
            matchedResultColumns = sourceMatches;
          } else if (sourceMatches.length > 1) {
            status = 'warning';
            message = `Source column ${fieldName} matches multiple result aliases on ${table.pureName}; review the target before confirming.`;
            addConflict('ALIAS_MAPPING_AMBIGUOUS', message, 'warning', { rootId, table: tableRef(table) });
            matchedResultColumns = sourceMatches;
          } else {
            status = 'error';
            message = `Changed column ${fieldName} could not be mapped to a real column on ${table.pureName}.`;
            addConflict('COLUMN_TARGET_UNRESOLVED', message, 'error', { rootId, table: tableRef(table) });
          }
        }

        const fallbackDisplayColumns = columns.filter(
          column =>
            namesEqual(column.columnName, fieldName) &&
            namesEqual(column.tableName, targetTable) &&
            (!targetSchema || !column.tableSchema || namesEqual(column.tableSchema, targetSchema))
        );
        const resultColumns = matchedResultColumns.length > 0 ? matchedResultColumns : fallbackDisplayColumns;
        const displayNames = _.uniq(resultColumns.map(column => column.columnName).filter(Boolean));
        const targetColumnInfo = resolveTable(dbinfo, targetSchema, targetTable)?.columns?.find(column =>
          namesEqual(column.columnName, targetColumn)
        );

        columnTargets.push({
          id: `${rootId}:${fieldName}`,
          rootId,
          displayColumnName: displayNames[0] || fieldName,
          resultColumnNames: displayNames.length ? displayNames : [fieldName],
          requestedSchemaName: item.schemaName,
          requestedTableName: item.pureName,
          targetSchemaName: targetSchema,
          targetTableName: targetTable,
          targetColumnName: targetColumn,
          newValue,
          dataType: targetColumnInfo?.dataType,
          mappingSource,
          status,
          message,
        });
      }
    }

    if (table.primaryKey?.columns?.length) {
      const missingPk = table.primaryKey.columns.filter(pk => !(item.condition || {})[pk.columnName] && !Object.keys(item.condition || {}).some(key => namesEqual(key, pk.columnName)));
      if (missingPk.length) {
        addConflict(
          'COMPOSITE_KEY_INCOMPLETE',
          `Row condition is missing composite key column(s): ${missingPk.map(column => column.columnName).join(', ')}.`,
          'warning',
          { rootId, table: tableRef(table) }
        );
      }
    }

    const countCommand = extractChangeSetCondition(item, undefined, table) as any;
    rootChecks.push({
      rootId,
      countCommand: {
        commandType: 'select',
        columns: [
          { exprType: 'call', func: 'COUNT', args: [{ exprType: 'raw', sql: '*' }], alias: 'dbgate_root_count' },
        ],
        from: { name: tableRef(table) },
        where: countCommand,
      },
      rowCommand: {
        commandType: 'select',
        selectAll: true,
        from: { name: tableRef(table) },
        where: countCommand,
        range: { offset: 0, limit: maxImpactRows },
      },
    });
  });

  const graphEdges: GraphEdge[] = [];
  for (const childTable of dbinfo?.tables || []) {
    for (const fk of childTable.foreignKeys || []) {
      const parentTable =
        resolveTable(dbinfo, fk.refSchemaName, fk.refTableName) ||
        ({
          pureName: fk.refTableName,
          schemaName: fk.refSchemaName,
          columns: [],
          foreignKeys: [],
        } as TableInfo);
      const columnPairs = (fk.columns || []).map(column => ({
        childColumn: column.columnName,
        parentColumn: column.refColumnName || column.columnName,
      }));
      graphEdges.push({
        id: fk.constraintName || `fk:${tableKey(childTable)}->${tableKey(parentTable)}:${columnPairs.map(pair => `${pair.childColumn}=${pair.parentColumn}`).join(',')}`,
        fk,
        childTable,
        parentTable,
        columnPairs,
      });
      if (columnPairs.some(pair => !pair.childColumn || !pair.parentColumn)) {
        addConflict('FOREIGN_KEY_COLUMNS_INCOMPLETE', `Foreign key ${fk.constraintName || fk.pureName} has incomplete composite column mapping.`, 'warning');
      }
      if (!resolveTable(dbinfo, fk.refSchemaName, fk.refTableName)) {
        addConflict('FOREIGN_KEY_PARENT_MISSING', `Referenced table ${fk.refSchemaName ? `${fk.refSchemaName}.` : ''}${fk.refTableName} was not found.`, 'warning');
      }
    }
  }
  const edgesByParent = _.groupBy(graphEdges, edge => tableKey(edge.parentTable));
  const dependencyPaths: QueryPlanDependencyPath[] = [];
  const disabledIds = new Set((options.disabledDependencyIds || []).map(id => String(id).toLowerCase()));

  const isDisabledPath = (pathId: string, edges: GraphEdge[], targetKey: string) => {
    const candidates = [pathId, targetKey, ...edges.flatMap(edge => [edge.id, tableKey(edge.childTable), tableKey(edge.parentTable)])];
    return candidates.some(id => disabledIds.has(String(id).toLowerCase()));
  };

  for (const rootTarget of rootTargets.filter(root => root.kind === 'delete' && root.tableFound)) {
    const rootTable = resolveTable(dbinfo, rootTarget.schemaName, rootTarget.pureName)!;
    const rootItem = rootItemsById.get(rootTarget.id);
    if (!rootItem) continue;

    const visit = (currentParent: TableInfo, path: GraphEdge[], seenTables: Set<string>) => {
      for (const edge of edgesByParent[tableKey(currentParent)] || []) {
        const childKey = tableKey(edge.childTable);
        if (seenTables.has(childKey)) continue;
        const nextPath = [...path, edge];
        const pathId = nextPath.map(item => item.id).join('>');
        const included = options.includeDependencies !== false && !isDisabledPath(pathId, nextPath, childKey);
        const deleteCommand = included ? buildCascadeDeleteCommand(rootItem, rootTable, nextPath) : undefined;
        const impact = deleteCommand ? buildImpactCommands(deleteCommand, edge.childTable, maxImpactRows) : null;
        dependencyPaths.push({
          id: pathId,
          rootId: rootTarget.id,
          depth: nextPath.length,
          targetTable: tableRef(edge.childTable),
          tableKey: childKey,
          included,
          disabledReason: included ? undefined : 'Excluded by user resolution',
          affectedCount: null,
          rows: [],
          deleteCommand,
          countCommand: impact?.countCommand,
          sampleCommand: impact?.sampleCommand,
          edges: nextPath.map(item => ({
            id: item.id,
            constraintName: item.fk.constraintName,
            childTable: tableRef(item.childTable),
            parentTable: tableRef(item.parentTable),
            columns: item.columnPairs,
            deleteAction: item.fk.deleteAction,
            updateAction: item.fk.updateAction,
          })),
        });
        visit(edge.childTable, nextPath, new Set(seenTables).add(childKey));
      }
    };
    visit(rootTable, [], new Set([tableKey(rootTable)]));
  }

  const uniquePathIds = new Set<string>();
  const uniquePaths = dependencyPaths.filter(path => {
    const key = `${path.rootId}:${path.id}`;
    if (uniquePathIds.has(key)) return false;
    uniquePathIds.add(key);
    return true;
  });
  dependencyPaths.splice(0, dependencyPaths.length, ...uniquePaths);

  const multiPathTables = _.countBy(dependencyPaths.filter(path => path.included), path => path.tableKey);
  for (const [tableKeyName, count] of Object.entries(multiPathTables)) {
    if (Number(count) > 1) {
      addConflict('MULTIPLE_DEPENDENCY_PATHS', `Table ${tableKeyName.replace('\u0000', '.')} is reachable through ${count} dependency paths; impact is unioned and duplicate commands are deduplicated at execution.`, 'info');
    }
  }

  const baseCommands = (changeSetToSql(changeSet, dbinfo as any, null as any) || []) as Command[];
  const baseUpdateCommands = baseCommands.filter(command => command.commandType === 'update');
  const baseDeleteCommands = baseCommands.filter(command => command.commandType === 'delete');
  const orderedCascadeCommands = _.sortBy(
    dependencyPaths.filter(path => path.included && path.deleteCommand),
    path => -path.depth
  ).map(path => path.deleteCommand as Command);

  const commands: Command[] = [
    ...baseUpdateCommands,
    ...orderedCascadeCommands,
    ...baseDeleteCommands,
  ];

  const affectedDependencyRows = dependencyPaths
    .filter(path => path.included && typeof path.affectedCount === 'number')
    .reduce((sum, path) => sum + (path.affectedCount || 0), 0);

  const fingerprint = cyrb53Hash(
    JSON.stringify({
      request: {
        groups: request.groups?.map(group => ({
          jslid: group.jslid,
          columns: group.columns?.map(column => ({
            columnName: column.columnName,
            tableName: column.tableName,
            tableSchema: column.tableSchema,
            sourceColumnName: column.sourceColumnName,
          })),
          changeSet: group.changeSet,
        })),
        changeSet: request.changeSet,
        columns: request.columns,
        options,
      },
      graph: graphEdges.map(edge => [edge.id, edge.columnPairs]),
    })
  );

  return {
    planId: `qcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    fingerprint,
    createdAt: new Date().toISOString(),
    request,
    columnTargets,
    rootTargets,
    dependencyPaths,
    conflicts,
    warnings,
    commands,
    rootChecks,
    summary: {
      updateCount: changeSet.updates.length,
      deleteCount: changeSet.deletes.length,
      columnTargetCount: columnTargets.length,
      dependencyPathCount: dependencyPaths.length,
      dependencyTableCount: new Set(dependencyPaths.map(path => path.tableKey)).size,
      cascadeDeleteCommandCount: orderedCascadeCommands.length,
      baseDeleteCommandCount: baseDeleteCommands.length,
      affectedDependencyRows,
    },
  };
}

/** Attach live COUNT/sample results to a plan using a driver-like query gateway. */
export async function enrichQueryChangePlanImpact(
  plan: QueryChangePlan,
  querySql: (sql: string) => Promise<{ rows?: Record<string, any>[]; columns?: any[] }>,
  renderSql: (command: Command) => string
): Promise<QueryChangePlan> {
  for (const rootCheck of plan.rootChecks) {
    try {
      const countResult = await querySql(renderSql(rootCheck.countCommand));
      const countRow = countResult.rows?.[0] || {};
      rootCheck.currentCount = Number(countRow.dbgate_root_count ?? Object.values(countRow)[0] ?? 0);
    } catch (err) {
      plan.conflicts.push({
        id: `root-check-${rootCheck.rootId}`,
        code: 'ROOT_VERIFY_QUERY_FAILED',
        severity: 'error',
        message: err instanceof Error ? err.message : String(err),
        rootId: rootCheck.rootId,
        resolvable: true,
      });
      continue;
    }
    try {
      const rowResult = await querySql(renderSql(rootCheck.rowCommand));
      rootCheck.currentRows = (rowResult.rows || []).slice(0, 20);
    } catch (err) {
      plan.warnings.push({
        id: `root-row-${rootCheck.rootId}`,
        code: 'ROOT_SAMPLE_UNAVAILABLE',
        severity: 'warning',
        message: `Could not load sample rows for ${rootCheck.rootId}: ${err instanceof Error ? err.message : String(err)}`,
        rootId: rootCheck.rootId,
        resolvable: true,
      });
    }
  }

  for (const path of plan.dependencyPaths) {
    if (!path.included || !path.countCommand || !path.sampleCommand) continue;
    try {
      const countResult = await querySql(renderSql(path.countCommand));
      const countRow = countResult.rows?.[0] || {};
      path.affectedCount = Number(countRow.dbgate_impact_count ?? Object.values(countRow)[0] ?? 0);
    } catch (err) {
      path.affectedCount = null;
      plan.conflicts.push({
        id: `impact-${path.id}`,
        code: 'DEPENDENCY_IMPACT_QUERY_FAILED',
        severity: 'error',
        message: `Could not evaluate dependency path ${path.targetTable.pureName}: ${err instanceof Error ? err.message : String(err)}`,
        dependencyId: path.id,
        resolvable: true,
      });
      continue;
    }
    try {
      const sampleResult = await querySql(renderSql(path.sampleCommand));
      path.rows = (sampleResult.rows || []).slice(0, 20);
    } catch (err) {
      path.rows = [];
      plan.warnings.push({
        id: `impact-sample-${path.id}`,
        code: 'DEPENDENCY_SAMPLE_UNAVAILABLE',
        severity: 'warning',
        message: `Impact count is available, but sample rows could not be loaded for ${path.targetTable.pureName}: ${err instanceof Error ? err.message : String(err)}`,
        dependencyId: path.id,
        resolvable: true,
      });
    }
  }

  plan.summary.affectedDependencyRows = plan.dependencyPaths
    .filter(path => path.included && typeof path.affectedCount === 'number')
    .reduce((sum, path) => sum + (path.affectedCount || 0), 0);
  return plan;
}
