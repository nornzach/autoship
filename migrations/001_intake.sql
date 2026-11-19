CREATE TABLE IF NOT EXISTS projects (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  event_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS change_units (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title VARCHAR(160) NOT NULL,
  relation_status VARCHAR(32) NOT NULL DEFAULT 'unknown',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY unit_project (project_id, id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  CHECK (relation_status IN ('unknown', 'assessed'))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS submissions (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  idempotency_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payload_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title VARCHAR(160) NOT NULL,
  body TEXT NOT NULL,
  visibility VARCHAR(16) NOT NULL DEFAULT 'private',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY submission_identity (project_id, actor_id, idempotency_key),
  UNIQUE KEY submission_project (project_id, id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  CHECK (visibility = 'private')
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS unit_sources (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  unit_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  submission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (unit_id, submission_id),
  FOREIGN KEY (project_id, unit_id) REFERENCES change_units(project_id, id),
  FOREIGN KEY (project_id, submission_id) REFERENCES submissions(project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS unit_runs (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  unit_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  stage VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL,
  reason VARCHAR(128) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY run_project (project_id, id),
  KEY project_runs (project_id, created_at, id),
  FOREIGN KEY (project_id, unit_id) REFERENCES change_units(project_id, id),
  CHECK (stage IN ('intake', 'relations')),
  CHECK (status IN ('queued', 'running', 'waiting_model_capacity', 'failed', 'cancelled'))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS work_items (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  stage VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL,
  reason VARCHAR(128) NULL,
  generation INT UNSIGNED NOT NULL DEFAULT 1,
  dispatch_seq INT UNSIGNED NOT NULL DEFAULT 0,
  attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
  lease_owner CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_expires_at DATETIME(6) NULL,
  active_attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  next_attempt_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  last_enqueued_at DATETIME(6) NULL,
  UNIQUE KEY work_stage (run_id, stage),
  UNIQUE KEY work_project (project_id, id),
  KEY runnable (project_id, status, next_attempt_at),
  FOREIGN KEY (project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK (stage IN ('intake', 'relations')),
  CHECK (status IN ('queued', 'running', 'succeeded', 'waiting_model_capacity', 'failed', 'cancelled')),
  CHECK (generation > 0),
  CHECK ((status = 'running' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND active_attempt_id IS NOT NULL)
    OR (status <> 'running' AND lease_owner IS NULL AND lease_expires_at IS NULL AND active_attempt_id IS NULL))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS attempts (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  work_item_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  generation INT UNSIGNED NOT NULL,
  owner CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(32) NOT NULL,
  started_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  ended_at DATETIME(6) NULL,
  UNIQUE KEY attempt_generation (work_item_id, generation),
  FOREIGN KEY (project_id, work_item_id) REFERENCES work_items(project_id, id),
  CHECK (status IN ('running', 'succeeded', 'abandoned', 'cancelled'))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS outbox_events (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  work_item_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  generation INT UNSIGNED NOT NULL,
  dispatch_seq INT UNSIGNED NOT NULL,
  stage VARCHAR(32) NOT NULL,
  available_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  lease_owner CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_expires_at DATETIME(6) NULL,
  delivered_at DATETIME(6) NULL,
  failures INT UNSIGNED NOT NULL DEFAULT 0,
  UNIQUE KEY delivery_identity (work_item_id, generation, dispatch_seq),
  KEY outbox_ready (delivered_at, available_at, lease_expires_at),
  FOREIGN KEY (project_id, work_item_id) REFERENCES work_items(project_id, id),
  CHECK (stage = 'intake')
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS audit_events (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  seq BIGINT UNSIGNED NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(64) NOT NULL,
  data JSON NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (project_id, seq),
  FOREIGN KEY (project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;
