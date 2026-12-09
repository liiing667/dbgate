// pg_relation_size takes an AccessShareLock on the table. When another session
// is waiting for an AccessExclusiveLock (for example during ALTER TABLE), a new
// AccessShareLock request may queue behind that pending DDL. That would make the
// whole structure refresh wait for the DDL, even though all other objects could
// be read immediately. For such tables we fall back to the page count stored in
// pg_class, which can be read from the catalogue without taking a table lock.
module.exports = `
SELECT
    n.nspname AS "schema_name",
    c.relname AS "pure_name",
    CASE
        WHEN EXISTS (
            SELECT 1
            FROM pg_catalog.pg_locks l
            WHERE l.locktype = 'relation'
                AND l.relation = c.oid
                AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
                AND l.mode = 'AccessExclusiveLock'
                AND l.pid <> pg_backend_pid()
        )
        THEN c.relpages::bigint * current_setting('block_size')::bigint
        ELSE pg_catalog.pg_relation_size(c.oid)
    END AS "size_bytes"
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'f')
    AND ('tables:' || n.nspname || '.' || c.relname) =OBJECT_ID_CONDITION
    AND n.nspname <> 'pg_internal'
    AND n.nspname !~ '^_timescaledb_'
    AND n.nspname =SCHEMA_NAME_CONDITION
`;
