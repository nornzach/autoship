-- Per-project Git intake sync health. The supervisor records the outcome of each
-- issue-sync pass so operators can see which project's intake is failing and why,
-- instead of only supervisor log noise. Never stores credentials or issue bodies.
CREATE TABLE IF NOT EXISTS project_sync_health (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL,
  reason VARCHAR(64) NULL,
  last_ok_at DATETIME(6) NULL,
  last_attempt_at DATETIME(6) NOT NULL,
  PRIMARY KEY (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB;