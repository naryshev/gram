-- Convert each account's oldest legacy 1-member solo group into its canonical
-- self-DM (when no self-DM exists yet) and hide any remaining duplicate 1-member
-- phantom groups without deleting rows.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;

WITH solo_groups AS (
  SELECT
    c.id,
    c.created_by,
    ROW_NUMBER() OVER (PARTITION BY c.created_by ORDER BY c.created_at ASC, c.id ASC) AS rn,
    EXISTS (
      SELECT 1
      FROM conversations existing_dm
      WHERE existing_dm.dm_pair_key = c.created_by || ':' || c.created_by
        AND existing_dm.hidden_at IS NULL
    ) AS has_self_dm
  FROM conversations c
  JOIN acl a ON a.conversation_id = c.id
  WHERE c.kind = 'group'
    AND c.server_id IS NULL
    AND c.channel_id IS NULL
    AND c.hidden_at IS NULL
    AND c.dm_pair_key IS NULL
  GROUP BY c.id, c.created_by, c.created_at
  HAVING COUNT(*) = 1
     AND BOOL_AND(a.account = c.created_by AND a.role = 'owner')
),
promoted AS (
  UPDATE conversations c
  SET kind = 'dm',
      dm_pair_key = c.created_by || ':' || c.created_by
  FROM solo_groups sg
  WHERE c.id = sg.id
    AND sg.rn = 1
    AND NOT sg.has_self_dm
  RETURNING c.id
)
UPDATE conversations c
SET hidden_at = now()
FROM solo_groups sg
WHERE c.id = sg.id
  AND c.id NOT IN (SELECT id FROM promoted);
