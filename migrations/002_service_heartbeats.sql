CREATE TABLE IF NOT EXISTS service_heartbeats (
  instance_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  service VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  queue_prefix VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  last_seen_at DATETIME(6) NOT NULL,
  KEY service_recent (service, queue_prefix, last_seen_at),
  CHECK (service = 'scheduler')
) ENGINE=InnoDB;
