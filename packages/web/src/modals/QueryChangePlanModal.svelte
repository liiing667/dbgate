<script lang="ts">
  import { onMount } from 'svelte';
  import ModalBase from './ModalBase.svelte';
  import FormStyledButton from '../buttons/FormStyledButton.svelte';
  import { apiCall } from '../utility/api';
  import { closeCurrentModal } from './modalTools';
  import { _t } from '../translations';

  export let groups = [];
  export let conid = null;
  export let database = null;
  export let sessionId = null;
  export let dbinfo = null;
  export let singleConnectionOnly = false;
  export let onSaved = null;

  let plan = null;
  let loading = false;
  let executing = false;
  let errorMessage = '';
  let executionResult = null;
  let selectedPaths = {};
  let runAgainAfterSave = true;
  let showSql = true;
  let awaitingRecalculation = false;

  $: activeConflicts = plan?.conflicts || [];
  $: activeWarnings = plan?.warnings || [];
  $: columnTargets = plan?.columnTargets || [];
  $: dependencyPaths = plan?.dependencyPaths || [];
  $: summary = plan?.summary || null;
  $: hasBlockingConflict = activeConflicts.some(conflict => conflict.severity === 'error');

  function formatValue(value) {
    if (value == null) return 'NULL';
    if (typeof value === 'object') {
      if (value.$bigint != null) return String(value.$bigint);
      if (value.$decimal != null) return String(value.$decimal);
      if (value.$binary?.base64) return `<binary ${value.$binary.base64.length} chars>`;
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  }

  function targetLabel(target) {
    return target?.schemaName ? `${target.schemaName}.${target.pureName}` : target?.pureName || '?';
  }

  function pathLabel(path) {
    return path.edges
      .map((edge, index) => {
        const pairs = edge.columns.map(pair => `${pair.childColumn}=${pair.parentColumn}`).join(', ');
        return `${index === 0 ? targetLabel(edge.parentTable) + ' ← ' : ''}${targetLabel(edge.childTable)} (${pairs})`;
      })
      .join(' → ');
  }

  function buildRequest() {
    return {
      groups: (groups || []).map(group => ({
        jslid: group.jslid,
        columns: group.columns || [],
        changeSet: group.changeSet,
      })),
      dbinfo,
      options: {
        includeDependencies: true,
        maxImpactRows: 20,
        disabledDependencyIds: dependencyPaths.filter(path => !selectedPaths[path.id]).map(path => path.id),
        expectedImpactFingerprint: plan?.impactFingerprint || null,
      },
    };
  }

  function useSessionEndpoint() {
    return !singleConnectionOnly && !!sessionId;
  }

  function callPlanEndpoint(action, request) {
    const endpoint = useSessionEndpoint()
      ? `sessions/${action}`
      : `database-connections/${action}`;
    const args = useSessionEndpoint() ? { sesid: sessionId, request } : { conid, database, request };
    return apiCall(endpoint, args);
  }

  async function loadPlan() {
    loading = true;
    errorMessage = '';
    executionResult = null;
    awaitingRecalculation = false;
    try {
      const request = buildRequest();
      const response = await callPlanEndpoint('plan-query-result-change', request);
      if (response?.errorMessage) {
        errorMessage = response.errorMessage;
        plan = null;
      } else {
        plan = response;
        selectedPaths = Object.fromEntries((response?.dependencyPaths || []).map(path => [path.id, path.included !== false]));
        awaitingRecalculation = false;
      }
    } catch (err) {
      errorMessage = err?.message || String(err);
      plan = null;
    } finally {
      loading = false;
    }
  }

  function togglePath(path) {
    selectedPaths = { ...selectedPaths, [path.id]: !selectedPaths[path.id] };
  }

  async function confirmPlan() {
    if (loading || executing || hasBlockingConflict || awaitingRecalculation) return;
    executing = true;
    errorMessage = '';
    try {
      const request = buildRequest();
      const response = await callPlanEndpoint('execute-query-result-change-plan', request);
      if (response?.errorMessage) {
        errorMessage = response.errorMessage;
        return;
      }
      if (response?.blocked) {
        plan = response.plan || plan;
        selectedPaths = Object.fromEntries((plan?.dependencyPaths || []).map(path => [path.id, path.included !== false]));
        awaitingRecalculation = !!response.stalePreview;
        errorMessage = (response.blockingConflicts || [])
          .map(conflict => conflict.message)
          .filter(Boolean)
          .join('\n');
        return;
      }
      executionResult = response.result;
      plan = response.plan || plan;
      if (response.result?.verificationOk === false) {
        errorMessage = _t('queryChangePlan.verificationFailed', {
          defaultMessage: 'Execution finished, but post-execution row verification reported differences. Review the verification section.',
        });
        return;
      }
      await onSaved?.({ runAgain: runAgainAfterSave, result: response.result });
      closeCurrentModal();
    } catch (err) {
      errorMessage = err?.message || String(err);
    } finally {
      executing = false;
    }
  }

  onMount(loadPlan);
</script>

<ModalBase fullScreen data-testid="QueryChangePlanModal">
  <div slot="header">
    <span>{_t('queryChangePlan.title', { defaultMessage: 'Query result change plan' })}</span>
  </div>

  <div class="plan-content">
    {#if loading && !plan}
      <div class="muted" data-testid="QueryChangePlanModal_loading">
        {_t('queryChangePlan.loading', { defaultMessage: 'Computing targets and dependency impact…' })}
      </div>
    {/if}

    {#if errorMessage}
      <div class="alert alert-error" data-testid="QueryChangePlanModal_error">
        <pre>{errorMessage}</pre>
        <FormStyledButton outline value={_t('queryChangePlan.recalculate', { defaultMessage: 'Recalculate' })} on:click={loadPlan} data-testid="QueryChangePlanModal_recalculateError" />
      </div>
    {/if}

    {#if plan}
      <div class="summary-grid" data-testid="QueryChangePlanModal_summary">
        <div><strong>{summary?.updateCount || 0}</strong><span>{_t('queryChangePlan.updates', { defaultMessage: 'Updates' })}</span></div>
        <div><strong>{summary?.deleteCount || 0}</strong><span>{_t('queryChangePlan.deletes', { defaultMessage: 'Row deletes' })}</span></div>
        <div><strong>{summary?.columnTargetCount || 0}</strong><span>{_t('queryChangePlan.columnTargets', { defaultMessage: 'Column targets' })}</span></div>
        <div><strong>{summary?.dependencyPathCount || 0}</strong><span>{_t('queryChangePlan.dependencyPaths', { defaultMessage: 'Dependency paths' })}</span></div>
        <div><strong>{summary?.affectedDependencyRows ?? 0}</strong><span>{_t('queryChangePlan.affectedRows', { defaultMessage: 'Affected dependency rows' })}</span></div>
      </div>

      {#if activeConflicts.length > 0 || activeWarnings.length > 0}
        <section class="section" data-testid="QueryChangePlanModal_conflicts">
          <h3>{_t('queryChangePlan.conflicts', { defaultMessage: 'Conflicts and checks' })}</h3>
          {#each activeConflicts as conflict (conflict.id)}
            <div class="conflict conflict-error" data-testid={`QueryChangePlanModal_conflict_${conflict.code}`}>
              <strong>{conflict.code}</strong>
              <span>{conflict.message}</span>
            </div>
          {/each}
          {#each activeWarnings as warning (warning.id)}
            <div class="conflict conflict-warning" data-testid={`QueryChangePlanModal_warning_${warning.code}`}>
              <strong>{warning.code}</strong>
              <span>{warning.message}</span>
            </div>
          {/each}
          <FormStyledButton
            outline
            value={_t('queryChangePlan.recalculate', { defaultMessage: 'Recalculate after data change' })}
            disabled={loading || executing}
            on:click={loadPlan}
            data-testid="QueryChangePlanModal_recalculate"
          />
        </section>
      {/if}

      <section class="section" data-testid="QueryChangePlanModal_columnTargets">
        <h3>{_t('queryChangePlan.columnTargetTable', { defaultMessage: 'Column target tables' })}</h3>
        <p class="muted">{_t('queryChangePlan.columnTargetHint', { defaultMessage: 'Each result alias is resolved through the JOIN metadata to one real table and column.' })}</p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{_t('queryChangePlan.resultColumn', { defaultMessage: 'Result column' })}</th>
                <th>{_t('queryChangePlan.targetTable', { defaultMessage: 'Target table' })}</th>
                <th>{_t('queryChangePlan.targetColumn', { defaultMessage: 'Target column' })}</th>
                <th>{_t('queryChangePlan.newValue', { defaultMessage: 'New value' })}</th>
                <th>{_t('common.status', { defaultMessage: 'Status' })}</th>
              </tr>
            </thead>
            <tbody>
              {#each columnTargets as target (target.id)}
                <tr class:row-error={target.status === 'error'} class:row-warning={target.status === 'warning'} data-testid={`QueryChangePlanModal_columnTarget_${target.rootId}_${target.targetColumnName}`}>
                  <td>
                    <code>{target.displayColumnName}</code>
                    {#if target.resultColumnNames.length > 1}<div class="muted small">{target.resultColumnNames.join(', ')}</div>{/if}
                  </td>
                  <td><code data-testid="QueryChangePlanModal_targetTable">{targetLabel(target)}</code></td>
                  <td><code>{target.targetColumnName}</code></td>
                  <td class="value-cell">{formatValue(target.newValue)}</td>
                  <td>{target.status}{#if target.message}<div class="muted small">{target.message}</div>{/if}</td>
                </tr>
              {/each}
              {#if columnTargets.length == 0}
                <tr><td colspan="5" class="muted">{_t('queryChangePlan.noColumnChanges', { defaultMessage: 'No column updates in this plan.' })}</td></tr>
              {/if}
            </tbody>
          </table>
        </div>
      </section>

      <section class="section" data-testid="QueryChangePlanModal_dependencies">
        <h3>{_t('queryChangePlan.dependencyImpact', { defaultMessage: 'Delete dependency impact' })}</h3>
        {#if dependencyPaths.length == 0}
          <p class="muted" data-testid="QueryChangePlanModal_noDependencies">
            {_t('queryChangePlan.noDependencies', { defaultMessage: 'No delete operations or foreign-key dependency paths were found.' })}
          </p>
        {:else}
          <p class="muted">{_t('queryChangePlan.dependencyHint', { defaultMessage: 'Composite key pairs and all graph paths are used. Uncheck a path to exclude its generated cascade DELETE, then recalculate.' })}</p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th></th>
                  <th>{_t('queryChangePlan.dependencyPath', { defaultMessage: 'Path / join columns' })}</th>
                  <th>{_t('queryChangePlan.dependentTable', { defaultMessage: 'Dependent table' })}</th>
                  <th>{_t('queryChangePlan.impactRows', { defaultMessage: 'Rows' })}</th>
                  <th>{_t('queryChangePlan.operation', { defaultMessage: 'Operation' })}</th>
                </tr>
              </thead>
              <tbody>
                {#each dependencyPaths as path (path.id)}
                  <tr data-testid={`QueryChangePlanModal_dependencyPath_${path.depth}`} class:excluded={!selectedPaths[path.id]}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selectedPaths[path.id] !== false}
                        on:change={() => togglePath(path)}
                        data-testid={`QueryChangePlanModal_includeDependency_${path.depth}`}
                        aria-label={_t('queryChangePlan.includePath', { defaultMessage: 'Include dependency path' })}
                      />
                    </td>
                    <td><code class="path-code">{pathLabel(path)}</code></td>
                    <td><code>{targetLabel(path.targetTable)}</code></td>
                    <td data-testid={`QueryChangePlanModal_dependencyCount_${path.depth}`}>
                      {path.affectedCount == null ? '—' : path.affectedCount}
                      {#if path.rows?.length > 0}
                        <details><summary>{_t('queryChangePlan.sampleRows', { defaultMessage: 'Sample rows' })}</summary><pre>{JSON.stringify(path.rows, null, 2)}</pre></details>
                      {/if}
                    </td>
                    <td>{selectedPaths[path.id] === false ? _t('common.excluded', { defaultMessage: 'Excluded' }) : _t('common.delete', { defaultMessage: 'Delete' })}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </section>

      <section class="section">
        <div class="sql-header">
          <h3>{_t('queryChangePlan.sqlPlan', { defaultMessage: 'SQL plan' })}</h3>
          <label class="inline-check">
            <input type="checkbox" bind:checked={showSql} data-testid="QueryChangePlanModal_toggleSql" />
            {_t('queryChangePlan.showSql', { defaultMessage: 'Show SQL' })}
          </label>
        </div>
        {#if showSql}
          <pre class="sql-plan" data-testid="QueryChangePlanModal_sql">{plan.sql || _t('queryChangePlan.sqlUnavailable', { defaultMessage: 'SQL will be rendered by the database driver during execution.' })}</pre>
        {/if}
      </section>

      {#if executionResult?.verification?.length}
        <section class="section" data-testid="QueryChangePlanModal_verification">
          <h3>{_t('queryChangePlan.postExecutionChecks', { defaultMessage: 'Post-execution reread checks' })}</h3>
          <ul>
            {#each executionResult.verification as check (check.type + check.rootId + check.dependencyId)}
              <li class:ok={check.ok} class:bad={!check.ok} data-testid="QueryChangePlanModal_verificationItem">
                {check.type} {check.target ? targetLabel(check.target) : ''}: {check.ok ? 'OK' : 'FAILED'}
                {#if check.afterCount != null} (after={check.afterCount}){/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {/if}
  </div>

  <div slot="footer" class="footer-actions">
    <label class="inline-check run-again">
      <input type="checkbox" bind:checked={runAgainAfterSave} data-testid="QueryChangePlanModal_runAgain" />
      {_t('query.runAgainAfterSave', { defaultMessage: 'Run query again after saving' })}
    </label>
    <FormStyledButton
      outline
      value={_t('common.close', { defaultMessage: 'Close' })}
      on:click={closeCurrentModal}
      data-testid="QueryChangePlanModal_cancel"
    />
    <FormStyledButton
      value={executing ? _t('common.saving', { defaultMessage: 'Saving…' }) : _t('queryChangePlan.confirmExecute', { defaultMessage: 'Confirm and execute plan' })}
      disabled={loading || executing || hasBlockingConflict || awaitingRecalculation || !plan}
      on:click={confirmPlan}
      data-testid="QueryChangePlanModal_confirm"
    />
  </div>
</ModalBase>

<style>
  .plan-content {
    width: 100%;
    min-width: 0;
    padding: 16px 20px 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .summary-grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(110px, 1fr));
    gap: 8px;
  }
  .summary-grid > div {
    border: 1px solid var(--theme-formbutton-border);
    border-radius: var(--dim-radius-md);
    padding: 10px;
    background: var(--theme-modal-background);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .summary-grid strong {
    font-size: 22px;
  }
  .summary-grid span,
  .muted,
  .small {
    color: var(--theme-generic-font-grayed);
    font-size: 12px;
  }
  .section h3 {
    margin: 0 0 8px;
    font-size: 15px;
  }
  .table-wrap {
    overflow: auto;
    border: 1px solid var(--theme-formbutton-border);
    border-radius: var(--dim-radius-md);
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th,
  td {
    text-align: left;
    padding: 8px;
    border-bottom: 1px solid var(--theme-table-border, rgba(128, 128, 128, 0.2));
    vertical-align: top;
  }
  th {
    position: sticky;
    top: 0;
    background: var(--theme-content-background);
    z-index: 1;
  }
  code,
  pre {
    font-family: var(--theme-font-monospace, monospace);
  }
  .path-code {
    white-space: normal;
    word-break: break-word;
  }
  .value-cell {
    max-width: 220px;
    word-break: break-word;
  }
  .sql-plan {
    max-height: 34vh;
    overflow: auto;
    margin: 0;
    padding: 12px;
    border-radius: var(--dim-radius-md);
    background: var(--theme-code-background, rgba(128, 128, 128, 0.12));
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 12px;
  }
  .alert {
    border-radius: var(--dim-radius-md);
    padding: 12px;
  }
  .alert-error {
    border: 1px solid var(--theme-error-border, #e5484d);
    background: var(--theme-error-background, rgba(229, 72, 77, 0.08));
  }
  .conflict {
    display: flex;
    gap: 8px;
    align-items: baseline;
    padding: 6px 8px;
    border-radius: var(--dim-radius-sm);
    margin-bottom: 4px;
    font-size: 13px;
  }
  .conflict-error {
    background: rgba(229, 72, 77, 0.1);
  }
  .conflict-warning {
    background: rgba(245, 166, 35, 0.12);
  }
  tr.row-error td {
    background: rgba(229, 72, 77, 0.08);
  }
  tr.row-warning td {
    background: rgba(245, 166, 35, 0.08);
  }
  tr.excluded {
    opacity: 0.55;
  }
  .sql-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .inline-check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
  }
  .footer-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    width: 100%;
  }
  .run-again {
    margin-right: auto;
  }
  .ok {
    color: #2f9e44;
  }
  .bad {
    color: #e03131;
  }
  details pre {
    max-width: 420px;
    max-height: 160px;
    overflow: auto;
  }
</style>
