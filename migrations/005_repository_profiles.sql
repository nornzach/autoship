-- Versioned repository contracts, layered source snapshots and post-PR delivery
-- actions. Existing pilot projects keep working without a profile row; the
-- general adapter requires one and freezes its digest into each run.
CREATE TABLE IF NOT EXISTS repository_profiles (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  profile JSON NOT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  FOREIGN KEY(project_id) REFERENCES projects(id)
) ENGINE=InnoDB;

-- Large/embedded repository files live here, not in delivery_runs.data or model
-- requests. Only editable-scope and small context files reach the model.
CREATE TABLE IF NOT EXISTS snapshot_files (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  path VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  content MEDIUMTEXT NOT NULL,
  bytes INT UNSIGNED NOT NULL,
  blob_sha CHAR(64) NOT NULL,
  PRIMARY KEY(run_id, path),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id)
) ENGINE=InnoDB;

-- Issue comments and merges are separate journaled actions with their own
-- grants; the PR row in external_actions remains the cancel/reconcile anchor.
CREATE TABLE IF NOT EXISTS followup_actions (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(16) NOT NULL,
  grant_digest CHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'prepared',
  ref VARCHAR(512) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE KEY one_followup_per_kind(run_id, kind),
  FOREIGN KEY(project_id, run_id) REFERENCES unit_runs(project_id, id),
  CHECK(kind IN ('pr_comment', 'merge')),
  CHECK(status IN ('prepared', 'unknown', 'confirmed'))
) ENGINE=InnoDB;