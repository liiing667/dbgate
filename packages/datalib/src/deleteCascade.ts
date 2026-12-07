import _ from 'lodash';
import type { DatabaseInfo } from 'dbgate-types';
import type { Command } from 'dbgate-sqltree';
import { ChangeSet } from './ChangeSet';
import { buildQueryChangePlan } from './queryChangePlan';

export interface ChangeSetDeleteCascade {
  title: string;
  commands: Command[];
}

/**
 * Builds manual cascade DELETE scripts for explicit row deletes.
 *
 * The planner keeps every foreign-key column pair and every path in a dependency graph.  Commands
 * are ordered from the deepest dependent table to the root so that earlier statements in the same
 * transaction cannot remove the parent rows used by a later correlated DELETE.
 */
export function getDeleteCascades(changeSet: ChangeSet, dbinfo: DatabaseInfo): ChangeSetDeleteCascade[] {
  const plan = buildQueryChangePlan({
    changeSet,
    dbinfo,
    options: {
      includeDependencies: true,
      maxImpactRows: 0,
    },
  });

  const paths = _.sortBy(
    plan.dependencyPaths.filter(path => path.included && path.deleteCommand),
    path => -path.depth
  );

  const result: ChangeSetDeleteCascade[] = [];
  for (const path of paths) {
    const title = path.targetTable.pureName;
    let group = result.find(item => item.title == title);
    if (!group) {
      group = { title, commands: [] };
      result.push(group);
    }
    group.commands.push(path.deleteCommand as Command);
  }

  return result;
}
