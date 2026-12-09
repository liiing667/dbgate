module.exports = `
SELECT
    n.nspname AS "schema_name",
    p.proname AS "pure_name",
    p.oid AS "routine_id",
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS "identity_arguments",
    CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END AS "routine_type",
    (p.proargnames)[a.ordinal_position] AS "parameter_name",
    CASE (p.proargmodes::text[])[a.ordinal_position]
        WHEN 'o' THEN 'OUT'
        WHEN 'b' THEN 'INOUT'
        WHEN 'v' THEN 'VARIADIC'
        WHEN 't' THEN 'TABLE'
        ELSE 'IN'
    END AS "parameter_mode",
    pg_catalog.format_type(a.parameter_type, NULL) AS "data_type",
    a.ordinal_position AS "parameter_index"
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN LATERAL unnest(
    COALESCE(p.proallargtypes, p.proargtypes::oid[])
) WITH ORDINALITY AS a(parameter_type, ordinal_position)
WHERE p.prokind IN ('f', 'p')
    AND n.nspname !~ '^_timescaledb_'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname =SCHEMA_NAME_CONDITION
    AND (
        (p.prokind = 'p' AND ('procedures:' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')') =OBJECT_ID_CONDITION)
        OR
        (p.prokind != 'p' AND ('functions:' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')') =OBJECT_ID_CONDITION)
    )
ORDER BY n.nspname, p.oid, a.ordinal_position
`;
