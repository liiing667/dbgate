import _ from 'lodash';
import type { QueryResultColumn } from 'dbgate-types';
import { ChangeSet, createChangeSet } from './ChangeSet';

export function createQueryResultSaveChangeSet(changeSet: ChangeSet, structure: { columns?: QueryResultColumn[] }) {
  const res = createChangeSet();
  const columnMap = _.keyBy(
    (structure?.columns || []).filter(column => column.tableName && column.sourceColumnName),
    'columnName'
  );
  const columns = structure?.columns || [];
  const columnByTarget = new Map<string, QueryResultColumn>();
  for (const column of columns) {
    if (!column.tableName || !column.sourceColumnName) continue;
    const key = `${(column.tableSchema || '').toLowerCase()}\u0000${column.tableName.toLowerCase()}\u0000${column.sourceColumnName.toLowerCase()}`;
    if (!columnByTarget.has(key)) columnByTarget.set(key, column);
  }

  res.updates = (changeSet?.updates || [])
    .map(update => {
      const fields = {};
      for (const fieldName of Object.keys(update.fields || {})) {
        const targetMatches = columns.filter(
          column =>
            namesEqual(column.columnName, fieldName) &&
            namesEqual(column.tableName, update.pureName) &&
            (!update.schemaName || !column.tableSchema || namesEqual(column.tableSchema, update.schemaName))
        );
        const column = targetMatches.length == 1 ? targetMatches[0] : columnMap[fieldName];
        if (!column) continue;
        fields[column.sourceColumnName] = update.fields[fieldName];
      }
      if (_.isEmpty(fields)) return null;
      return {
        pureName: update.pureName,
        schemaName: update.schemaName,
        condition: update.condition,
        fields,
      };
    })
    .filter(Boolean);

  res.deletes = (changeSet?.deletes || [])
    .map(item => {
      const condition = {};
      for (const [conditionName, value] of Object.entries(item.condition || {})) {
        // Query-result row definitions already use real source key names. Normalize an
        // occasional display alias back to the mapped source column for the same target.
        const targetColumn = columnByTarget.get(
          `${(item.schemaName || '').toLowerCase()}\u0000${(item.pureName || '').toLowerCase()}\u0000${conditionName.toLowerCase()}`
        );
        const mappedConditionName =
          targetColumn?.sourceColumnName ||
          columns.find(
            column =>
              namesEqual(column.columnName, conditionName) &&
              namesEqual(column.tableName, item.pureName) &&
              (!item.schemaName || !column.tableSchema || namesEqual(column.tableSchema, item.schemaName))
          )?.sourceColumnName ||
          conditionName;
        condition[mappedConditionName] = value;
      }
      if (_.isEmpty(condition)) return null;
      return {
        pureName: item.pureName,
        schemaName: item.schemaName,
        condition,
        existingRowIndex: item.existingRowIndex,
      };
    })
    .filter(Boolean);

  return res;
}

function namesEqual(left: unknown, right: unknown) {
  return left != null && right != null && String(left).toLowerCase() === String(right).toLowerCase();
}
