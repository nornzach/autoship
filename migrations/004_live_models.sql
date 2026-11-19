SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'project_execution' AND CONSTRAINT_NAME = 'project_execution_chk_1'), 'ALTER TABLE project_execution DROP CHECK project_execution_chk_1, ADD CONSTRAINT execution_mode_v2 CHECK (mode IN (''mock'', ''live''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

CREATE TABLE IF NOT EXISTS harness_probes (
  agent_id VARCHAR(64) NOT NULL,
  image VARCHAR(80) NOT NULL,
  route_id VARCHAR(64) NOT NULL,
  route_revision INT UNSIGNED NOT NULL,
  evidence JSON NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY(agent_id, image, route_id, route_revision)
) ENGINE=InnoDB;

-- Lifetime pilot budget, shared by probes and every project/worker. Never reset on restart.
CREATE TABLE IF NOT EXISTS model_budgets (
  id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  limit_microusd INT UNSIGNED NOT NULL,
  committed_microusd INT UNSIGNED NOT NULL DEFAULT 0,
  max_calls INT UNSIGNED NOT NULL,
  calls INT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS model_calls (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  budget_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  route_id VARCHAR(64) NOT NULL,
  route_revision INT UNSIGNED NOT NULL,
  purpose VARCHAR(64) NOT NULL,
  request_digest CHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'reserved',
  charged_microusd INT UNSIGNED NOT NULL,
  input_tokens INT UNSIGNED NULL,
  output_tokens INT UNSIGNED NULL,
  response_model VARCHAR(160) NULL,
  response_digest CHAR(64) NULL,
  reason VARCHAR(128) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  finished_at DATETIME(6) NULL,
  FOREIGN KEY(budget_id) REFERENCES model_budgets(id),
  KEY run_calls(run_id),
  CHECK(status IN ('reserved', 'completed', 'unknown'))
) ENGINE=InnoDB;
