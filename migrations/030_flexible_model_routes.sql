-- Generic live coding routes: upstream wire protocol, explicit price and a generic API-key credential kind.
-- Existing routes keep protocol openai_chat and their built-in pilot price (NULL price columns).
-- DDL is not transactional: every statement is guarded so an interrupted run can resume.
SET @ddl = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credentials' AND COLUMN_NAME = 'kind' AND COLUMN_TYPE LIKE '%''model_key''%'
), 'SELECT 1', 'ALTER TABLE credentials MODIFY COLUMN kind ENUM(''github'', ''typesafe'', ''deepseek'', ''model_key'') NOT NULL');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'model_routes' AND COLUMN_NAME = 'protocol'
), 'ALTER TABLE model_routes ADD COLUMN protocol VARCHAR(32) NOT NULL DEFAULT ''openai_chat'' AFTER endpoint', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'model_routes' AND COLUMN_NAME = 'input_usd_per_mtok'
), 'ALTER TABLE model_routes ADD COLUMN input_usd_per_mtok DECIMAL(12,4) NULL AFTER protocol', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'model_routes' AND COLUMN_NAME = 'output_usd_per_mtok'
), 'ALTER TABLE model_routes ADD COLUMN output_usd_per_mtok DECIMAL(12,4) NULL AFTER input_usd_per_mtok', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'model_routes' AND CONSTRAINT_NAME = 'model_routes_protocol_chk'
), 'ALTER TABLE model_routes ADD CONSTRAINT model_routes_protocol_chk CHECK (protocol IN (''openai_chat'', ''anthropic_messages'', ''openai_responses''))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;

SET @ddl = IF(NOT EXISTS(
  SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'model_routes' AND CONSTRAINT_NAME = 'model_routes_price_chk'
), 'ALTER TABLE model_routes ADD CONSTRAINT model_routes_price_chk CHECK ((input_usd_per_mtok IS NULL) = (output_usd_per_mtok IS NULL) AND (input_usd_per_mtok IS NULL OR (input_usd_per_mtok > 0 AND output_usd_per_mtok > 0)))', 'SELECT 1');
PREPARE autoship_ddl FROM @ddl;
EXECUTE autoship_ddl;
DEALLOCATE PREPARE autoship_ddl;
