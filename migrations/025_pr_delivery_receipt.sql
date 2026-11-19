SET @ddl = IF(EXISTS(
  SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_actions' AND CONSTRAINT_NAME = 'followup_kind_v2'
), 'ALTER TABLE followup_actions DROP CHECK followup_kind_v2,
  ADD CONSTRAINT followup_kind_v3 CHECK(kind IN (''pr_comment'', ''merge'', ''pr_comment_final'', ''release_tag'', ''release'', ''pr_receipt''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
