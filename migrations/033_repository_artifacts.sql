CREATE TABLE IF NOT EXISTS source_artifacts (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  executor_job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  state ENUM('writing', 'ready') NOT NULL DEFAULT 'writing',
  digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  byte_size BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  finished_at DATETIME(6) NULL,
  KEY source_artifact_project (project_id),
  KEY source_artifact_executor_job (executor_job_id),
  FOREIGN KEY(project_id) REFERENCES projects(id),
  FOREIGN KEY(executor_job_id) REFERENCES executor_jobs(id),
  -- ArtifactRef uses a JavaScript safe integer, not an archive-size policy limit.
  CHECK(byte_size <= 9007199254740991),
  CHECK(digest IS NULL OR REGEXP_LIKE(digest, '^[0-9a-f]{64}$', 'c')),
  CHECK((state = 'writing' AND digest IS NULL AND finished_at IS NULL)
    OR (state = 'ready' AND digest IS NOT NULL AND finished_at IS NOT NULL))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS source_artifact_chunks (
  artifact_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `sequence` BIGINT UNSIGNED NOT NULL,
  content MEDIUMBLOB NOT NULL,
  PRIMARY KEY (artifact_id, `sequence`),
  FOREIGN KEY(artifact_id) REFERENCES source_artifacts(id) ON DELETE CASCADE,
  CHECK(OCTET_LENGTH(content) BETWEEN 1 AND 524288)
) ENGINE=InnoDB;
