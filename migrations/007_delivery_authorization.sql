SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'external_actions' AND COLUMN_NAME = 'authorization_revoked_at'
), 'ALTER TABLE external_actions ADD COLUMN authorization_revoked_at DATETIME(6) NULL', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @kind_check = (
  SELECT tc.CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS tc
  JOIN information_schema.CHECK_CONSTRAINTS cc
    ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
  WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'followup_actions'
    AND cc.CHECK_CLAUSE LIKE '%pr_comment%' AND cc.CHECK_CLAUSE NOT LIKE '%pr_comment_final%'
  LIMIT 1
);
SET @ddl = IF(@kind_check IS NULL, 'SELECT 1', CONCAT(
  'ALTER TABLE followup_actions DROP CHECK `', REPLACE(@kind_check, '`', '``'),
  '`, ADD CONSTRAINT followup_kind CHECK(kind IN (''pr_comment'', ''merge'', ''pr_comment_final''))'
));
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
