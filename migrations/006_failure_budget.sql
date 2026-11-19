SET @ddl = IF(NOT EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_items' AND COLUMN_NAME = 'failure_count'), 'ALTER TABLE work_items ADD COLUMN failure_count INT UNSIGNED NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

UPDATE work_items w
LEFT JOIN (
  SELECT i.id, COUNT(e.seq) AS failures
  FROM work_items i JOIN audit_events e ON e.project_id = i.project_id AND e.run_id = i.run_id
    AND ((e.kind = 'lease.expired' AND e.data->>'$.workItemId' = i.id)
      OR (e.kind = 'stage.failed' AND e.data->>'$.stage' = i.stage))
  GROUP BY i.id
) history ON history.id = w.id
SET w.failure_count = GREATEST(w.failure_count, COALESCE(history.failures, 0));
