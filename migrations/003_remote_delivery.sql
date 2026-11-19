-- Atomic ALTERs are individually resumable after interrupted MySQL DDL.
SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'unit_runs' AND CONSTRAINT_NAME = 'unit_runs_chk_1'), 'ALTER TABLE unit_runs DROP CHECK unit_runs_chk_1, ADD CONSTRAINT run_stage_v2 CHECK (stage IN (''intake'', ''relations'', ''planning'', ''coding'', ''verification'', ''publishing'', ''observing''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'unit_runs' AND CONSTRAINT_NAME = 'unit_runs_chk_2'), 'ALTER TABLE unit_runs DROP CHECK unit_runs_chk_2, ADD CONSTRAINT run_status_v2 CHECK (status IN (''queued'', ''running'', ''waiting_model_capacity'', ''failed'', ''cancelled'', ''succeeded''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'work_items' AND CONSTRAINT_NAME = 'work_items_chk_1'), 'ALTER TABLE work_items DROP CHECK work_items_chk_1, ADD CONSTRAINT work_stage_v2 CHECK (stage IN (''intake'', ''relations'', ''planning'', ''coding'', ''verification'', ''publishing'', ''observing''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'outbox_events' AND CONSTRAINT_NAME = 'outbox_events_chk_1'), 'ALTER TABLE outbox_events DROP CHECK outbox_events_chk_1, ADD CONSTRAINT outbox_stage_v2 CHECK (stage IN (''intake'', ''relations'', ''planning'', ''coding'', ''verification'', ''publishing'', ''observing''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

CREATE TABLE IF NOT EXISTS model_routes (
  id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  role VARCHAR(16) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  model VARCHAR(160) NOT NULL,
  endpoint VARCHAR(512) NOT NULL,
  credential_ref VARCHAR(64) NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  probe_status VARCHAR(32) NOT NULL DEFAULT 'not_probed',
  probe_reason VARCHAR(128) NULL,
  probe_digest CHAR(64) NULL,
  probed_at DATETIME(6) NULL,
  CHECK(role IN ('decision', 'coding')),
  CHECK(provider IN ('mock', 'openai', 'typesafe'))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS project_execution (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mode VARCHAR(16) NOT NULL DEFAULT 'mock',
  repository VARCHAR(160) NOT NULL,
  base_branch VARCHAR(128) NOT NULL DEFAULT 'main',
  decision_route VARCHAR(64) NOT NULL,
  coding_route VARCHAR(64) NOT NULL,
  fallback_route VARCHAR(64) NULL,
  agent_id VARCHAR(64) NOT NULL DEFAULT 'patch-agent',
  FOREIGN KEY(project_id) REFERENCES projects(id),
  UNIQUE KEY one_project_per_repository(repository),
  CHECK(mode = 'mock')
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_runs (
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  config JSON NOT NULL,
  data JSON NOT NULL,
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS stage_evidence (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  stage VARCHAR(32) NOT NULL,
  generation INT UNSIGNED NOT NULL,
  evidence JSON NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY stage_result(run_id, stage, generation),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS scope_claims (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  resource VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY(project_id, resource),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS external_actions (
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grant_digest CHAR(64) NOT NULL,
  head_sha CHAR(40) NULL,
  branch VARCHAR(160) NOT NULL,
  status VARCHAR(32) NOT NULL,
  pr_number INT UNSIGNED NULL,
  pr_url VARCHAR(512) NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK(status IN ('prepared', 'unknown', 'confirmed'))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS github_sources (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issue_number INT UNSIGNED NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_digest CHAR(64) NOT NULL,
  PRIMARY KEY(project_id, issue_number),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS configuration_audit (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  kind VARCHAR(64) NOT NULL,
  data JSON NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'service_heartbeats' AND CONSTRAINT_NAME = 'service_heartbeats_chk_1'), 'ALTER TABLE service_heartbeats DROP CHECK service_heartbeats_chk_1, ADD CONSTRAINT heartbeat_service_v2 CHECK (service IN (''scheduler'', ''supervisor''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
