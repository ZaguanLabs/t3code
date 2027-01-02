/** A message that resumes a settled thread. Migration 186 has its partial index. */
export const resumingMessageCondition = (payload: string) =>
  `CASE WHEN json_valid(${payload}) = 1 THEN
    json_extract(${payload}, '$.createdBy') = 'user'
    OR (json_extract(${payload}, '$.createdBy') = 'agent'
      AND json_extract(${payload}, '$.creationSource') = 'mcp')
  ELSE false END`;
