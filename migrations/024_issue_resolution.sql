CREATE TABLE IF NOT EXISTS github_issue_resolution_actions (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issue_number INT UNSIGNED NOT NULL,
  source_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(12) NOT NULL,
  grant_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  ref VARCHAR(512) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY(project_id, issue_number, source_digest, kind),
  KEY (project_id, run_id),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK(kind IN ('comment', 'close'))
) ENGINE=InnoDB;
