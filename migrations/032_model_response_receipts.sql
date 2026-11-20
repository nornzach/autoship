CREATE TABLE IF NOT EXISTS model_response_receipts (
  model_call_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  protocol VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  http_status SMALLINT UNSIGNED NOT NULL,
  request_id VARCHAR(160) NULL,
  body MEDIUMTEXT NOT NULL,
  body_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  complete BOOLEAN NOT NULL,
  received_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  FOREIGN KEY(model_call_id) REFERENCES model_calls(id),
  CHECK(http_status BETWEEN 100 AND 599),
  CHECK(OCTET_LENGTH(body) <= 1572864)
) ENGINE=InnoDB;
