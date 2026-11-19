CREATE TABLE IF NOT EXISTS github_pr_review_actions (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  pull_number INT UNSIGNED NOT NULL,
  source_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  head_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  base_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grant_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  body_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'prepared',
  actor_id VARCHAR(32) NULL,
  review_id VARCHAR(32) NULL,
  review_url VARCHAR(512) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY(project_id, pull_number, source_digest),
  FOREIGN KEY(project_id, pull_number, source_digest)
    REFERENCES github_pr_reviews(project_id, pull_number, source_digest),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK(status IN ('prepared', 'unknown', 'confirmed')),
  CHECK((status = 'prepared' AND actor_id IS NULL) OR (status <> 'prepared' AND actor_id IS NOT NULL)),
  CHECK((status = 'confirmed' AND review_id IS NOT NULL AND review_url IS NOT NULL)
    OR (status <> 'confirmed' AND review_id IS NULL AND review_url IS NULL))
) ENGINE=InnoDB;
