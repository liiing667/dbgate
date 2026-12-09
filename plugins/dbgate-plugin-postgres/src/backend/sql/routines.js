module.exports = `
SELECT
    p.proname AS "pure_name",
    n.nspname AS "schema_name",
    p.oid AS "routine_id",
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS "identity_arguments",
    pg_catalog.pg_get_function_arguments(p.oid) AS "arguments",
    pg_catalog.pg_get_functiondef(p.oid) AS "definition",
    $md5Function(COALESCE(pg_catalog.pg_get_functiondef(p.oid), '')) AS "hash_code",
    CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END AS "object_type",
    pg_catalog.format_type(p.prorettype, NULL) AS "data_type",
    l.lanname AS "language"
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
JOIN pg_catalog.pg_language l ON l.oid = p.prolang
WHERE p.prokind IN ('f', 'p')
    AND n.nspname !~ '^_timescaledb_'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname =SCHEMA_NAME_CONDITION
    AND (
        (p.prokind = 'p' AND ('procedures:' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')') =OBJECT_ID_CONDITION)
        OR
        (p.prokind != 'p' AND ('functions:' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')') =OBJECT_ID_CONDITION)
    )
ORDER BY n.nspname, p.proname, p.oid
`;
