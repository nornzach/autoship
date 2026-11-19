-- Secret material is insert-only in the store; rotation creates a new id.
CREATE TABLE IF NOT EXISTS credentials (
  id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  kind ENUM('github', 'typesafe', 'deepseek') NOT NULL,
  ciphertext BLOB NOT NULL,
  iv VARBINARY(12) NOT NULL,
  tag VARBINARY(16) NOT NULL,
  masked VARCHAR(8) NOT NULL,
  status ENUM('not_checked', 'ready', 'unavailable') NOT NULL DEFAULT 'not_checked',
  reason VARCHAR(512) NULL,
  metadata JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  verified_at DATETIME(6) NULL,
  CHECK(OCTET_LENGTH(ciphertext) > 0),
  CHECK(OCTET_LENGTH(iv) = 12),
  CHECK(OCTET_LENGTH(tag) = 16),
  CHECK(metadata IS NULL OR JSON_TYPE(metadata) = 'OBJECT')
) ENGINE=InnoDB;

-- Resume safely if CREATE succeeded but a previous migration process stopped.
-- Existing run snapshots, grants and route references are intentionally untouched.
SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_execution' AND COLUMN_NAME = 'github_credential_id'
), 'ALTER TABLE project_execution ADD COLUMN github_credential_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
