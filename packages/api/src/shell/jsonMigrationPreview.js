const { getLogger } = require('dbgate-tools');
const { jsonMigrationPreview: buildPreview, writeFileAtomic } = require('../utility/jsonMigration');

const logger = getLogger('jsonMigrationPreview');

/**
 * Previews the migration of a JSON source (object-style keeps the source key apart from original
 * fields) into SQL scripts of the requested target dialects. Returns the reviewable field mapping
 * and the generated scripts; with outputFiles the scripts are written atomically, so an
 * interrupted generation leaves no partial file and can simply be retried.
 * @param {object} options - see jsonMigrationPreview in utility/jsonMigration
 * @param {object} [options.outputFiles] - map of dialect => output file name
 * @returns {Promise<object>} - { tableName, rowCount, conflicts, mapping, mappings, scripts }
 */
async function jsonMigrationPreview({ outputFiles = null, ...options }) {
  const preview = buildPreview(options);
  logger.info(
    `DBGM-00000 Built JSON migration preview for table ${preview.tableName}, ${preview.rowCount} rows, dialects: ${Object.keys(
      preview.scripts
    ).join(', ')}`
  );
  if (outputFiles) {
    for (const [dialect, fileName] of Object.entries(outputFiles)) {
      if (!preview.scripts[dialect]) {
        throw new Error(`DBGM-00000 No script generated for dialect ${dialect}`);
      }
      writeFileAtomic(fileName, preview.scripts[dialect]);
      logger.info(`DBGM-00000 Wrote ${dialect} migration script to ${fileName}`);
    }
  }
  return preview;
}

module.exports = jsonMigrationPreview;
