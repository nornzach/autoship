SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'github_sources' AND COLUMN_NAME = 'dispatch_kind'), 'SELECT 1',
  'ALTER TABLE github_sources ADD COLUMN dispatch_kind TINYINT UNSIGNED NOT NULL DEFAULT 0,
    DROP PRIMARY KEY, ADD PRIMARY KEY(project_id, issue_number, source_digest, dispatch_kind)');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
