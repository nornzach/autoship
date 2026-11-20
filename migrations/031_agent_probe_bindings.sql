SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'harness_probes' AND COLUMN_NAME = 'agent_digest'),
  'ALTER TABLE harness_probes ADD COLUMN agent_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''''', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'harness_probes' AND INDEX_NAME = 'PRIMARY' AND COLUMN_NAME = 'agent_digest'),
  'ALTER TABLE harness_probes DROP PRIMARY KEY, ADD PRIMARY KEY(executor_id, agent_id, image, route_id, route_revision, agent_digest)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
