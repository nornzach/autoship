-- A request mapping is reserved and completed in the same transaction as the
-- project, paused execution configuration, repository profile and audit record.
-- Keep 003's one_project_per_repository constraint: a different request cannot
-- silently take ownership of an existing project's repository.
CREATE TABLE IF NOT EXISTS project_creation_requests (
  queue_prefix VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payload_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY(queue_prefix, idempotency_key),
  FOREIGN KEY(project_id) REFERENCES projects(id)
) ENGINE=InnoDB;

-- This is a bounded supervisor job queue, not a second workflow engine. No
-- Redis delivery or automatic retry is needed for explicitly requested probes.
CREATE TABLE IF NOT EXISTS setup_checks (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  queue_prefix VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind ENUM('repository', 'harness') NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  route_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  agent_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  request_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request JSON NOT NULL,
  status ENUM('queued', 'running', 'succeeded', 'failed') NOT NULL DEFAULT 'queued',
  active_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin
    GENERATED ALWAYS AS (CASE WHEN status IN ('queued', 'running') THEN request_key ELSE NULL END) STORED,
  owner CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  reason VARCHAR(128) NULL,
  evidence JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  started_at DATETIME(6) NULL,
  expires_at DATETIME(6) NULL,
  finished_at DATETIME(6) NULL,
  UNIQUE KEY one_active_setup_check(queue_prefix, active_key),
  KEY setup_check_queue(queue_prefix, status, created_at, id),
  KEY setup_check_project(queue_prefix, project_id, created_at, id),
  FOREIGN KEY(project_id) REFERENCES projects(id),
  CHECK(JSON_TYPE(request) = 'OBJECT'),
  CHECK(evidence IS NULL OR JSON_TYPE(evidence) = 'OBJECT'),
  CHECK((kind = 'repository' AND project_id IS NOT NULL AND route_id IS NULL AND agent_id IS NULL)
    OR (kind = 'harness' AND project_id IS NULL AND route_id IS NOT NULL AND agent_id IS NOT NULL)),
  CHECK(status <> 'running' OR (owner IS NOT NULL AND started_at IS NOT NULL AND expires_at IS NOT NULL))
) ENGINE=InnoDB;
