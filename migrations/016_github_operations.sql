SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND TABLE_NAME = 'unit_runs' AND CONSTRAINT_NAME = 'run_stage_v2'),
  'ALTER TABLE unit_runs DROP CHECK run_stage_v2, ADD CONSTRAINT run_stage_v3 CHECK (stage IN (''intake'', ''pr_review'', ''relations'', ''planning'', ''coding'', ''verification'', ''publishing'', ''observing''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND TABLE_NAME = 'work_items' AND CONSTRAINT_NAME = 'work_stage_v2'),
  'ALTER TABLE work_items DROP CHECK work_stage_v2, ADD CONSTRAINT work_stage_v3 CHECK (stage IN (''intake'', ''pr_review'', ''relations'', ''planning'', ''coding'', ''verification'', ''publishing'', ''observing''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND TABLE_NAME = 'outbox_events' AND CONSTRAINT_NAME = 'outbox_stage_v2'),
  'ALTER TABLE outbox_events DROP CHECK outbox_stage_v2, ADD CONSTRAINT outbox_stage_v3 CHECK (stage IN (''intake'', ''pr_review'', ''relations'', ''planning'', ''coding'', ''verification'', ''publishing'', ''observing''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND TABLE_NAME = 'github_sources' AND CONSTRAINT_NAME = 'PRIMARY') = 2,
  'ALTER TABLE github_sources DROP PRIMARY KEY, ADD PRIMARY KEY(project_id, issue_number, source_digest), ADD KEY github_source_run (project_id, run_id)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

CREATE TABLE IF NOT EXISTS github_pr_sources (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  repository VARCHAR(160) NOT NULL,
  pull_number INT UNSIGNED NOT NULL,
  source_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  head_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  base_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  pr_url VARCHAR(512) NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY(project_id, pull_number, source_digest),
  UNIQUE KEY github_pr_source_run(project_id, run_id),
  KEY github_pr_source_revision(project_id, pull_number, head_sha),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS github_pr_reviews (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  pull_number INT UNSIGNED NOT NULL,
  source_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  head_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grant_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  body_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  route_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  route_revision INT UNSIGNED NOT NULL,
  review_json JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'prepared',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY(project_id, pull_number, source_digest),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK(status IN ('prepared', 'unknown', 'confirmed')),
  CHECK(review_json IS NULL OR JSON_TYPE(review_json) = 'OBJECT'),
  CHECK((status = 'confirmed' AND review_json IS NOT NULL) OR (status <> 'confirmed' AND review_json IS NULL))
) ENGINE=InnoDB;

UPDATE system_configs
SET value_json = JSON_SET(value_json, '$.labels', JSON_ARRAY(), '$.authors', 'all', '$.history', 'all'),
    revision = revision + 1, updated_at = UTC_TIMESTAMP(6)
WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'git.intake' AND revision = 1
  AND JSON_LENGTH(JSON_EXTRACT(value_json, '$.labels')) = 1
  AND JSON_UNQUOTE(JSON_EXTRACT(value_json, '$.labels[0]')) = 'autoship'
  AND JSON_UNQUOTE(JSON_EXTRACT(value_json, '$.authors')) = 'owner'
  AND JSON_UNQUOTE(JSON_EXTRACT(value_json, '$.history')) = 'since_connection';
