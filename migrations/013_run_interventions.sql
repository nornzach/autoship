-- Append-only authorizations, not replacement stage/model evidence. Cascades
-- permit the existing project/run/work fixture and retention cleanup order.
CREATE TABLE IF NOT EXISTS run_interventions (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  work_item_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  generation INT UNSIGNED NOT NULL,
  stage VARCHAR(32) NOT NULL,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reason VARCHAR(1000) NOT NULL,
  binding CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  decision JSON NOT NULL,
  request_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY intervention_request (project_id, run_id, request_id),
  UNIQUE KEY intervention_generation (work_item_id, generation),
  KEY intervention_history (project_id, run_id, created_at, id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, run_id) REFERENCES unit_runs(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, work_item_id) REFERENCES work_items(project_id, id) ON DELETE CASCADE,
  CHECK (stage IN ('planning', 'verification')),
  CHECK (generation > 1),
  CHECK (CHAR_LENGTH(TRIM(reason)) BETWEEN 1 AND 1000),
  CHECK (JSON_TYPE(decision) = 'OBJECT')
) ENGINE=InnoDB;
