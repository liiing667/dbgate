module.exports = `
select
  routine_name as "pure_name",
  routine_schema as "schema_name",
  specific_name as "routine_id",
  specific_name as "identity_arguments",
  null as "arguments",
  routine_definition as "definition",
  $md5Function(COALESCE(routine_definition, specific_name)) as "hash_code",
  routine_type as "object_type",
  data_type as "data_type",
  external_language as "language"
from
  information_schema.routines where routine_schema !~ '^_timescaledb_'
  and routine_schema =SCHEMA_NAME_CONDITION
  and (
   (routine_type = 'PROCEDURE' and ('procedures:' || routine_schema || '.' || routine_name || '(' || specific_name || ')') =OBJECT_ID_CONDITION)
   or
   (routine_type = 'FUNCTION' and ('functions:' || routine_schema || '.' || routine_name || '(' || specific_name || ')') =OBJECT_ID_CONDITION)
  )
order by routine_schema, routine_name, specific_name
`;
