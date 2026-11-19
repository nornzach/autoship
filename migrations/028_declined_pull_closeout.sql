CREATE TABLE IF NOT EXISTS github_declined_pull_actions (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  pull_number INT UNSIGNED NOT NULL,
  source_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(8) NOT NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  grant_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  ref VARCHAR(512) NULL,
  PRIMARY KEY (project_id, pull_number, source_digest, kind),
  UNIQUE KEY (project_id, run_id, kind),
  FOREIGN KEY (project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK (kind IN ('comment', 'close'))
) ENGINE=InnoDB;
