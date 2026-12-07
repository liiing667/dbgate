import { SqlDumper, driverBase } from 'dbgate-tools';
import { scriptToSql } from 'dbgate-sqltree';
import { createQueryResultSaveChangeSet } from '../QueryResultChangeSet';
import { getDeleteCascades } from '../deleteCascade';
import { buildQueryChangePlan } from '../queryChangePlan';

const dbinfo: any = {
  tables: [
    {
      pureName: 'organizations',
      columns: [
        { columnName: 'tenant_id', dataType: 'integer' },
        { columnName: 'org_code', dataType: 'text' },
      ],
      primaryKey: { columns: [{ columnName: 'tenant_id' }, { columnName: 'org_code' }] },
      foreignKeys: [],
    },
    {
      pureName: 'customers',
      columns: [
        { columnName: 'tenant_id', dataType: 'integer' },
        { columnName: 'customer_id', dataType: 'integer' },
        { columnName: 'org_code', dataType: 'text' },
        { columnName: 'customer_name', dataType: 'text' },
      ],
      primaryKey: { columns: [{ columnName: 'tenant_id' }, { columnName: 'customer_id' }] },
      foreignKeys: [
        {
          constraintName: 'FK_customers_org',
          pureName: 'customers',
          refTableName: 'organizations',
          columns: [
            { columnName: 'tenant_id', refColumnName: 'tenant_id' },
            { columnName: 'org_code', refColumnName: 'org_code' },
          ],
        },
      ],
    },
    {
      pureName: 'orders',
      columns: [
        { columnName: 'tenant_id', dataType: 'integer' },
        { columnName: 'order_id', dataType: 'integer' },
        { columnName: 'customer_id', dataType: 'integer' },
        { columnName: 'org_code', dataType: 'text' },
        { columnName: 'order_total', dataType: 'real' },
      ],
      primaryKey: { columns: [{ columnName: 'tenant_id' }, { columnName: 'order_id' }] },
      foreignKeys: [
        {
          constraintName: 'FK_orders_customer',
          pureName: 'orders',
          refTableName: 'customers',
          columns: [
            { columnName: 'tenant_id', refColumnName: 'tenant_id' },
            { columnName: 'customer_id', refColumnName: 'customer_id' },
          ],
        },
        {
          constraintName: 'FK_orders_org',
          pureName: 'orders',
          refTableName: 'organizations',
          columns: [
            { columnName: 'tenant_id', refColumnName: 'tenant_id' },
            { columnName: 'org_code', refColumnName: 'org_code' },
          ],
        },
      ],
    },
    {
      pureName: 'order_items',
      columns: [
        { columnName: 'tenant_id', dataType: 'integer' },
        { columnName: 'order_id', dataType: 'integer' },
        { columnName: 'item_id', dataType: 'integer' },
      ],
      primaryKey: {
        columns: [{ columnName: 'tenant_id' }, { columnName: 'order_id' }, { columnName: 'item_id' }],
      },
      foreignKeys: [
        {
          constraintName: 'FK_items_order',
          pureName: 'order_items',
          refTableName: 'orders',
          columns: [
            { columnName: 'tenant_id', refColumnName: 'tenant_id' },
            { columnName: 'order_id', refColumnName: 'order_id' },
          ],
        },
      ],
    },
  ],
};

const columns: any[] = [
  { columnName: 'customer_alias', tableName: 'customers', sourceColumnName: 'customer_name' },
  { columnName: 'order_total_alias', tableName: 'orders', sourceColumnName: 'order_total' },
  { columnName: 'customer_tenant', tableName: 'customers', sourceColumnName: 'tenant_id' },
  { columnName: 'customer_id_alias', tableName: 'customers', sourceColumnName: 'customer_id' },
  { columnName: 'order_tenant', tableName: 'orders', sourceColumnName: 'tenant_id' },
  { columnName: 'order_id_alias', tableName: 'orders', sourceColumnName: 'order_id' },
  { columnName: 'org_tenant', tableName: 'organizations', sourceColumnName: 'tenant_id' },
  { columnName: 'org_code_alias', tableName: 'organizations', sourceColumnName: 'org_code' },
];

function render(commands: any[]) {
  return scriptToSql({ ...driverBase, createDumper: () => new SqlDumper({ ...driverBase, dialect: driverBase.dialect } as any) } as any, commands);
}

describe('query change plan', () => {
  test('maps joined alias display columns to their real target tables', () => {
    const rawChangeSet: any = {
      inserts: [],
      updates: [
        {
          pureName: 'customers',
          condition: { tenant_id: 1, customer_id: 100 },
          fields: { customer_alias: 'Alice Updated' },
        },
        {
          pureName: 'orders',
          condition: { tenant_id: 1, order_id: 1000 },
          fields: { order_total_alias: 29.99 },
        },
      ],
      deletes: [],
    };

    const changeSet = createQueryResultSaveChangeSet(rawChangeSet, { columns });
    expect(changeSet.updates).toEqual([
      {
        pureName: 'customers',
        schemaName: undefined,
        condition: { tenant_id: 1, customer_id: 100 },
        fields: { customer_name: 'Alice Updated' },
      },
      {
        pureName: 'orders',
        schemaName: undefined,
        condition: { tenant_id: 1, order_id: 1000 },
        fields: { order_total: 29.99 },
      },
    ]);

    const plan = buildQueryChangePlan({ groups: [{ jslid: 'jsl-1', columns, changeSet }], dbinfo });
    expect(plan.columnTargets.map(target => [target.displayColumnName, target.targetTableName, target.targetColumnName])).toEqual([
      ['customer_alias', 'customers', 'customer_name'],
      ['order_total_alias', 'orders', 'order_total'],
    ]);
    expect(plan.conflicts).toEqual([]);
    expect(render(plan.commands)).toContain("SET customer_name='Alice Updated'");
    expect(render(plan.commands)).toContain('SET order_total=29.99');
  });

  test('supports composite keys and multiple dependency paths with correct child/parent columns', () => {
    const changeSet: any = {
      inserts: [],
      updates: [],
      deletes: [{ pureName: 'organizations', condition: { tenant_id: 2, org_code: 'ORG2' } }],
    };

    const plan = buildQueryChangePlan({ changeSet, dbinfo });
    const orderPaths = plan.dependencyPaths.filter(path => path.targetTable.pureName === 'orders');

    expect(orderPaths.some(path => path.id === 'FK_customers_org>FK_orders_customer')).toBe(true);
    expect(orderPaths.some(path => path.id === 'FK_orders_org')).toBe(true);

    const deepItemPath = plan.dependencyPaths.find(path => path.id === 'FK_customers_org>FK_orders_customer>FK_items_order');
    expect(deepItemPath?.depth).toBe(3);
    expect(deepItemPath?.edges.map(edge => edge.columns)).toEqual([
      [{ childColumn: 'tenant_id', parentColumn: 'tenant_id' }, { childColumn: 'org_code', parentColumn: 'org_code' }],
      [{ childColumn: 'tenant_id', parentColumn: 'tenant_id' }, { childColumn: 'customer_id', parentColumn: 'customer_id' }],
      [{ childColumn: 'tenant_id', parentColumn: 'tenant_id' }, { childColumn: 'order_id', parentColumn: 'order_id' }],
    ]);

    const sql = render(plan.commands);
    expect(sql).toContain('customers.tenant_id = t1.tenant_id');
    expect(sql).toContain('customers.org_code = t1.org_code');
    expect(sql).toContain('orders.tenant_id = t1.tenant_id');
    expect(sql).toContain('orders.customer_id = t1.customer_id');
    expect(sql).toContain('t1.tenant_id = t2.tenant_id AND t1.customer_id = t2.customer_id');
    expect(sql).toContain('t2.tenant_id = t3.tenant_id AND t2.org_code = t3.org_code');
    expect(sql).toContain('t3.tenant_id = 2');
    expect(sql).toContain("t3.org_code = 'ORG2'");
    expect(sql).not.toMatch(/t0\.\w+\s*=\s*\w+\.\w+/);
  });

  test('getDeleteCascades returns deep-first composite cascade commands without the old wrong correlation', () => {
    const changeSet: any = {
      inserts: [],
      updates: [],
      deletes: [{ pureName: 'organizations', condition: { tenant_id: 2, org_code: 'ORG2' } }],
    };

    const cascades = getDeleteCascades(changeSet, dbinfo as any);
    expect(cascades[0].title).toBe('order_items');
    const sql = cascades.flatMap(group => group.commands).map(command => render([command])).join('\n');
    expect(sql).toContain('order_items.tenant_id = t1.tenant_id');
    expect(sql).toContain('order_items.order_id = t1.order_id');
    expect(sql).not.toContain('"id" =');
  });

  test('excluding a dependency path removes its command and records the decision', () => {
    const changeSet: any = {
      inserts: [],
      updates: [],
      deletes: [{ pureName: 'organizations', condition: { tenant_id: 2, org_code: 'ORG2' } }],
    };
    const first = buildQueryChangePlan({ changeSet, dbinfo });
    const excludedPath = first.dependencyPaths.find(path => path.targetTable.pureName === 'order_items' && path.depth === 3)!;
    const plan = buildQueryChangePlan({
      changeSet,
      dbinfo,
      options: { disabledDependencyIds: [excludedPath.id] },
    });
    const excluded = plan.dependencyPaths.find(path => path.id === excludedPath.id)!;
    expect(excluded.included).toBe(false);
    expect(excluded.deleteCommand).toBeUndefined();
    expect(plan.summary.dependencyPathCount).toBe(5);
    expect(plan.summary.cascadeDeleteCommandCount).toBe(4);
    expect(plan.commands.filter(command => command.commandType === 'delete')).toHaveLength(5);
  });
});
