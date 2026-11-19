CREATE TABLE IF NOT EXISTS github_issue_plan_closures (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  grant_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  ref VARCHAR(512) NULL,
  PRIMARY KEY (project_id, run_id),
  FOREIGN KEY (project_id, run_id) REFERENCES github_issue_plan_comments(project_id, run_id)
) ENGINE=InnoDB;
