CREATE TABLE IF NOT EXISTS executors (
  id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  status ENUM('active', 'revoked') NOT NULL DEFAULT 'active',
  capabilities JSON NULL,
  workspace_root VARCHAR(1024) NULL,
  last_seen_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY executor_token_hash (token_hash),
  CHECK(capabilities IS NULL OR JSON_TYPE(capabilities) = 'OBJECT')
) ENGINE=InnoDB;

INSERT INTO executors(id, name, status) VALUES ('primary', 'AutoShip 主执行服务器', 'active')
  ON DUPLICATE KEY UPDATE id = VALUES(id);

SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'project_execution' AND COLUMN_NAME = 'executor_id'),
  'ALTER TABLE project_execution ADD COLUMN executor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''primary''', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'project_execution' AND INDEX_NAME = 'project_execution_executor'),
  'ALTER TABLE project_execution ADD KEY project_execution_executor (executor_id)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND TABLE_NAME = 'project_execution' AND CONSTRAINT_NAME = 'project_execution_executor_fk'),
  'ALTER TABLE project_execution ADD CONSTRAINT project_execution_executor_fk FOREIGN KEY(executor_id) REFERENCES executors(id)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'harness_probes' AND COLUMN_NAME = 'executor_id'),
  'ALTER TABLE harness_probes ADD COLUMN executor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''primary''', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'harness_probes' AND INDEX_NAME = 'PRIMARY' AND COLUMN_NAME = 'executor_id'),
  'ALTER TABLE harness_probes DROP PRIMARY KEY, ADD PRIMARY KEY(executor_id, agent_id, image, route_id, route_revision)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND TABLE_NAME = 'harness_probes' AND CONSTRAINT_NAME = 'harness_probe_executor_fk'),
  'ALTER TABLE harness_probes ADD CONSTRAINT harness_probe_executor_fk FOREIGN KEY(executor_id) REFERENCES executors(id)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

CREATE TABLE IF NOT EXISTS executor_jobs (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  executor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind ENUM('coding', 'harness_probe', 'repository_check') NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  work_item_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  generation INT UNSIGNED NULL,
  payload JSON NOT NULL,
  result JSON NULL,
  status ENUM('queued', 'running', 'cancel_requested', 'completed', 'failed', 'cancelled', 'unknown') NOT NULL DEFAULT 'queued',
  owner CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  reason VARCHAR(64) NULL,
  lease_expires_at DATETIME(6) NULL,
  cancel_requested_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  started_at DATETIME(6) NULL,
  finished_at DATETIME(6) NULL,
  UNIQUE KEY executor_job_attempt (attempt_id),
  KEY executor_job_claim (executor_id, status, created_at, id),
  KEY executor_job_workflow (project_id, run_id, generation),
  FOREIGN KEY(executor_id) REFERENCES executors(id),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK(JSON_TYPE(payload) = 'OBJECT'),
  CHECK(result IS NULL OR JSON_TYPE(result) = 'OBJECT'),
  CHECK((project_id IS NULL AND run_id IS NULL AND work_item_id IS NULL AND attempt_id IS NULL AND generation IS NULL)
    OR (project_id IS NOT NULL AND run_id IS NOT NULL AND work_item_id IS NOT NULL AND attempt_id IS NOT NULL AND generation IS NOT NULL)),
  CHECK(status NOT IN ('running', 'cancel_requested') OR (owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK(status NOT IN ('completed', 'failed', 'cancelled', 'unknown') OR finished_at IS NOT NULL)
) ENGINE=InnoDB;
