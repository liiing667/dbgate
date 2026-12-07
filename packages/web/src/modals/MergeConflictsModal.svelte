<script>
  /**
   * Review-then-publish archive merge conflict dialog.
   *
   * Props:
   *  - preview: response of archive/merge-preview (conflicts, previewRows, baseFingerprint, ...)
   *  - onConfirm(resolutions): called with user resolutions when every conflict is handled
   *  - onCancel(): called when the user aborts the merge
   *
   * Each conflict can be resolved as:
   *  - 'custom' (default): an editable row, prefilled with the adjudicated value (original data
   *    kept for field-type changes; first occurrence for duplicate keys),
   *  - 'keep-original': accept the current archive value,
   *  - 'discard': drop the incoming occurrence(s) and keep the archive row as-is.
   * Confirm stays disabled until every conflict has an explicit decision.
   */
  import ModalBase from './ModalBase.svelte';
  import { closeCurrentModal } from './modalTools';
  import { _t } from '../translations';

  export let preview = { conflicts: [], previewRows: [] };
  export let onConfirm = () => {};
  export let onCancel = () => {};

  let resolutions = [];

  function conflictLabel(conflict) {
    if (conflict.type === 'duplicate-incoming-key') {
      return _t('archive.merge.duplicateKey', { defaultMessage: 'Duplicate merge key' });
    }
    return _t('archive.merge.fieldTypeChange', { defaultMessage: 'Field type change' });
  }

  function initialRow(conflict) {
    if (conflict.type === 'field-type-change') {
      // start from the original archive row; user edits only the conflicting field if desired
      return { ...conflict.existingRow };
    }
    if (conflict.type === 'duplicate-incoming-key') {
      if (conflict.existingRow) return { ...conflict.existingRow };
      // append-only duplicate: prefill the first incoming occurrence as the working revision
      return { ...(conflict.occurrences?.[0]?.row || {}) };
    }
    return {};
  }

  function initResolutions() {
    resolutions = (preview.conflicts || []).map((conflict, conflictIndex) => ({
      conflictIndex,
      decision: '', // '', 'custom', 'keep-original', 'discard'
      row: initialRow(conflict),
      rowText: JSON.stringify(initialRow(conflict), null, 2),
      parseError: null,
    }));
  }

  // re-initialize whenever a new preview is shown in the same component instance
  $: {
    preview;
    initResolutions();
  }

  function setDecision(conflictIndex, decision) {
    resolutions = resolutions.map((item, index) => (index === conflictIndex ? { ...item, decision } : item));
  }

  function editRow(conflictIndex, rowText) {
    const current = resolutions[conflictIndex];
    let parseError = null;
    let row = current.row;
    try {
      row = JSON.parse(rowText);
    } catch (err) {
      parseError = err.message;
    }
    resolutions = resolutions.map(
      (item, index) => (index === conflictIndex ? { ...item, rowText, row, parseError, decision: 'custom' } : item)
    );
  }

  $: unresolvedCount = resolutions.filter(item => !item.decision).length;
  $: hasParseError = resolutions.some(item => item.parseError);
  $: canConfirm = unresolvedCount === 0 && !hasParseError;

  function buildResolutions() {
    return resolutions.map(item => {
      if (item.decision === 'custom') {
        return { conflictIndex: item.conflictIndex, row: item.row };
      }
      return { conflictIndex: item.conflictIndex, resolution: item.decision };
    });
  }

  function handleConfirm() {
    if (!canConfirm) return;
    closeCurrentModal();
    onConfirm(buildResolutions());
  }

  function handleCancel() {
    closeCurrentModal();
    onCancel();
  }
</script>

<ModalBase data-testid="MergeConflictsModal_window">
  <svelte:fragment slot="header">
    {_t('archive.merge.reviewTitle', { defaultMessage: 'Review merge conflicts' })}
  </svelte:fragment>

  <div class="summary" data-testid="MergeConflictsModal_summary">
    {_t('archive.merge.summary', {
      defaultMessage: '{count} conflict(s) need your decision before publishing',
      values: { count: preview.conflicts?.length || 0 },
    })}
    {#if unresolvedCount > 0}
      <span class="pending" data-testid="MergeConflictsModal_pending">
        {_t('archive.merge.unresolved', {
          defaultMessage: '{count} unresolved',
          values: { count: unresolvedCount },
        })}
      </span>
    {/if}
  </div>

  <div class="conflicts">
    {#each preview.conflicts || [] as conflict, conflictIndex}
      {@const resolution = resolutions[conflictIndex]}
      <section class="conflict" data-testid="MergeConflictsModal_conflict">
        <header class="conflict-header">
          <strong data-testid="MergeConflictsModal_conflictType">{conflictLabel(conflict)}</strong>
          <code class="key" data-testid="MergeConflictsModal_conflictKey">{conflict.key}</code>
        </header>

        {#if conflict.type === 'field-type-change'}
          <ul class="fields" data-testid="MergeConflictsModal_fieldList">
            {#each conflict.fields || [] as fieldConflict}
              <li>
                <code>{fieldConflict.field}</code>:
                <span class="original">{_t('archive.merge.original', { defaultMessage: 'original' })}
                  <code>{JSON.stringify(fieldConflict.existingValue)}</code>
                  ({fieldConflict.existingType})</span
                >
                &rarr;
                <span class="incoming"
                  >{_t('archive.merge.incoming', { defaultMessage: 'incoming' })}
                  <code>{JSON.stringify(fieldConflict.incomingValue)}</code>
                  ({fieldConflict.incomingType})</span
                >
              </li>
            {/each}
          </ul>
        {/if}

        {#if conflict.type === 'duplicate-incoming-key'}
          <p class="hint">
            {_t('archive.merge.duplicateHint', {
              defaultMessage: '{count} incoming rows share this key; choose one revised row to publish',
              values: { count: conflict.occurrences?.length || 0 },
            })}
          </p>
        {/if}

        <div class="actions" data-testid="MergeConflictsModal_decisionRow">
          <label>
            <input
              type="radio"
              name="decision-{conflictIndex}"
              checked={resolution?.decision === 'custom'}
              on:change={() => setDecision(conflictIndex, 'custom')}
              data-testid="MergeConflictsModal_customRadio"
            />
            {_t('archive.merge.useEditedRow', { defaultMessage: 'Use edited row' })}
          </label>
          <label>
            <input
              type="radio"
              name="decision-{conflictIndex}"
              checked={resolution?.decision === 'keep-original'}
              on:change={() => setDecision(conflictIndex, 'keep-original')}
              data-testid="MergeConflictsModal_keepOriginalRadio"
            />
            {_t('archive.merge.keepOriginal', { defaultMessage: 'Keep original' })}
          </label>
          <label>
            <input
              type="radio"
              name="decision-{conflictIndex}"
              checked={resolution?.decision === 'discard'}
              on:change={() => setDecision(conflictIndex, 'discard')}
              data-testid="MergeConflictsModal_discardRadio"
            />
            {_t('archive.merge.discardIncoming', { defaultMessage: 'Discard incoming' })}
          </label>
        </div>

        <textarea
          class="row-editor"
          rows="6"
          value={resolution?.rowText || ''}
          on:input={event => editRow(conflictIndex, event.target.value)}
          data-testid="MergeConflictsModal_rowEditor"
        ></textarea>
        {#if resolution?.parseError}
          <div class="error" data-testid="MergeConflictsModal_parseError">{resolution.parseError}</div>
        {/if}
      </section>
    {/each}
  </div>

  <svelte:fragment slot="footer">
    <button class="btn" on:click={handleCancel} data-testid="MergeConflictsModal_cancelButton">
      {_t('common.cancel', { defaultMessage: 'Cancel' })}
    </button>
    <button class="btn btn-primary" disabled={!canConfirm} on:click={handleConfirm} data-testid="MergeConflictsModal_confirmButton">
      {_t('archive.merge.confirmPublish', { defaultMessage: 'Confirm and publish' })}
    </button>
  </svelte:fragment>
</ModalBase>

<style>
  .summary {
    margin-bottom: 12px;
    display: flex;
    gap: 12px;
    align-items: center;
  }
  .pending {
    color: var(--theme-warning-color, #b26a00);
    font-size: 0.9em;
  }
  .conflict {
    border: var(--theme-modal-border, 1px solid #ccc);
    border-radius: var(--dim-radius-md, 6px);
    padding: 10px;
    margin-bottom: 12px;
  }
  .conflict-header {
    display: flex;
    gap: 8px;
    align-items: baseline;
    margin-bottom: 6px;
  }
  .key {
    font-size: 0.85em;
    opacity: 0.8;
  }
  .fields {
    margin: 6px 0;
    padding-left: 18px;
  }
  .hint {
    font-size: 0.9em;
    opacity: 0.85;
  }
  .actions {
    display: flex;
    gap: 16px;
    margin: 8px 0;
    flex-wrap: wrap;
  }
  .row-editor {
    width: 100%;
    font-family: monospace;
    font-size: 0.9em;
  }
  .error {
    color: var(--theme-error-color, #b00020);
    font-size: 0.85em;
    margin-top: 4px;
  }
  .btn {
    padding: 6px 14px;
    margin-left: 8px;
  }
  .btn-primary {
    font-weight: 600;
  }
</style>
