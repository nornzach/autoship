SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'executor_jobs' AND COLUMN_NAME = 'step_key'),
  'ALTER TABLE executor_jobs ADD COLUMN step_key VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''legacy''', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

UPDATE executor_jobs SET step_key = CASE
  WHEN kind = 'coding' THEN 'coding'
  WHEN payload->>'$.step' = 'isolation' THEN 'isolation'
  WHEN CONCAT(payload->>'$.step', ':', payload->>'$.suffix') REGEXP '^(acceptance:(baseline(-r[23])?|verification-[01])|policy:policy|regression:regression)$'
    THEN CONCAT(payload->>'$.step', ':', payload->>'$.suffix')
  ELSE 'legacy'
END WHERE step_key = 'legacy' AND attempt_id IS NOT NULL;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'executor_jobs' AND INDEX_NAME = 'executor_job_attempt'),
  'ALTER TABLE executor_jobs DROP KEY executor_job_attempt, ADD UNIQUE KEY executor_job_attempt_step (attempt_id, step_key)', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
