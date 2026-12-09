// Relations with pending (or already granted) strong locks are currently being
// structurally changed by another session. They are reported as pending, while
// the rest of the structure remains readable and usable.
module.exports = `
SELECT
    n.nspname AS "schema_name",
    c.relname AS "pure_name",
    c.oid AS "relation_id",
    MAX(l.mode) AS "lock_mode",
    BOOL_OR(l.granted) AS "is_granted"
FROM pg_catalog.pg_locks l
JOIN pg_catalog.pg_class c ON c.oid = l.relation
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE l.locktype = 'relation'
    AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
    AND l.pid <> pg_backend_pid()
    AND c.relkind IN ('r', 'p', 'f')
    AND n.nspname <> 'pg_internal'
    AND n.nspname !~ '^_timescaledb_'
    AND n.nspname =SCHEMA_NAME_CONDITION
    AND (
        l.mode = 'AccessExclusiveLock'
        OR (NOT l.granted AND l.mode IN ('ShareUpdateExclusiveLock', 'ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock'))
    )
GROUP BY
    n.nspname,
    c.relname,
    c.oid
`;
