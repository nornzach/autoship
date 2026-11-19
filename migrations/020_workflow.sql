SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'system_configs' AND CONSTRAINT_NAME = 'system_config_key'),
  'ALTER TABLE system_configs DROP CHECK system_config_key, ADD CONSTRAINT system_config_key_v2 CHECK (config_key IN (''runtime'', ''git.intake'', ''ai.nodes'', ''ai.gates'', ''workflow''))',
  'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

INSERT INTO system_configs (scope_type, scope_id, config_key, value_json) VALUES
('system', 'global', 'workflow', JSON_OBJECT('delivery', 'internal', 'acceptanceRuns', 2,
  'audits', JSON_OBJECT('before_coding', JSON_ARRAY(), 'after_verification', JSON_ARRAY(), 'pull_request', JSON_ARRAY(), 'before_merge', JSON_ARRAY())))
ON DUPLICATE KEY UPDATE config_key = system_configs.config_key;
