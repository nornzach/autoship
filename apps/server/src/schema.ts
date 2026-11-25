const timestamps = `
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)`;

export const schema = [
  `CREATE TABLE IF NOT EXISTS settings (
    name VARCHAR(64) PRIMARY KEY,
    value JSON NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash CHAR(64) PRIMARY KEY,
    expires_at DATETIME(3) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS providers (
    id CHAR(36) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    protocol VARCHAR(32) NOT NULL,
    base_url VARCHAR(500) NOT NULL,
    api_key TEXT NULL,
    models JSON NOT NULL,${timestamps}
  )`,
  `CREATE TABLE IF NOT EXISTS projects (
    id CHAR(36) PRIMARY KEY,
    name VARCHAR(100) NOT NULL UNIQUE,
    repo VARCHAR(200) NULL,
    local_path VARCHAR(1000) NULL,
    base_branch VARCHAR(200) NOT NULL,
    brief MEDIUMTEXT NOT NULL,
    rules MEDIUMTEXT NOT NULL,
    policy JSON NOT NULL,
    settings JSON NOT NULL,
    paused TINYINT(1) NOT NULL DEFAULT 0,
    github_cursor VARCHAR(40) NULL,${timestamps}
  )`,
  `CREATE TABLE IF NOT EXISTS items (
    id CHAR(36) PRIMARY KEY,
    project_id CHAR(36) NOT NULL,
    source VARCHAR(16) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    external_id VARCHAR(64) NULL,
    number INT NULL,
    title VARCHAR(500) NOT NULL,
    body MEDIUMTEXT NOT NULL,
    author VARCHAR(100) NOT NULL,
    trust VARCHAR(16) NOT NULL,
    url VARCHAR(500) NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'open',
    thread JSON NOT NULL,
    notes JSON NOT NULL,
    remote_updated_at VARCHAR(40) NULL,
    remote_head CHAR(40) NULL,${timestamps},
    UNIQUE KEY item_source (project_id, source, external_id),
    KEY item_project (project_id, updated_at)
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    id CHAR(36) PRIMARY KEY,
    project_id CHAR(36) NOT NULL,
    item_id CHAR(36) NOT NULL,
    replay_of CHAR(36) NULL,
    phase VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    decision JSON NULL,
    result JSON NULL,
    agent VARCHAR(32) NULL,
    provider_id CHAR(36) NULL,
    model VARCHAR(200) NULL,
    execution VARCHAR(16) NOT NULL,
    base_sha CHAR(40) NULL,
    repositories JSON NULL,
    head_sha CHAR(40) NULL,
    branch VARCHAR(200) NULL,
    round INT NOT NULL DEFAULT 0,
    verify JSON NULL,
    steps JSON NOT NULL DEFAULT (JSON_ARRAY()),
    step_queue JSON NULL,
    feedback JSON NULL,
    diff JSON NULL,
    waiting JSON NULL,
    error TEXT NULL,
    usage_stats JSON NOT NULL,
    snapshot JSON NOT NULL,
    lease_owner VARCHAR(100) NULL,
    lease_until DATETIME(3) NULL,${timestamps},
    finished_at DATETIME(3) NULL,
    KEY run_queue (status, created_at),
    KEY run_item (item_id, created_at),
    KEY run_project (project_id, created_at)
  )`,
  `CREATE TABLE IF NOT EXISTS pr_feedback (
    run_id CHAR(36) NOT NULL, comment_id VARCHAR(100) NOT NULL, note JSON NOT NULL, consumed BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (run_id, comment_id), FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id CHAR(36) PRIMARY KEY,
    run_id CHAR(36) NOT NULL,
    role VARCHAR(16) NOT NULL,
    agent VARCHAR(32) NOT NULL,
    provider_id CHAR(36) NULL,
    model VARCHAR(200) NULL,
    execution VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    error TEXT NULL,
    usage_stats JSON NOT NULL,
    started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    finished_at DATETIME(3) NULL,
    KEY session_run (run_id, started_at)
  )`,
  `CREATE TABLE IF NOT EXISTS run_events (
    run_id CHAR(36) NOT NULL,
    seq INT NOT NULL,
    session_id CHAR(36) NULL,
    type VARCHAR(24) NOT NULL,
    data JSON NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS actions (
    id CHAR(36) PRIMARY KEY,
    run_id CHAR(36) NOT NULL,
    position INT NOT NULL,
    kind VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    level VARCHAR(8) NOT NULL,
    requires_kind VARCHAR(16) NULL,
    payload JSON NOT NULL,
    result JSON NULL,
    error TEXT NULL,${timestamps},
    UNIQUE KEY action_position (run_id, position)
  )`,
  `CREATE TABLE IF NOT EXISTS channels (
    id CHAR(36) PRIMARY KEY,
    project_id CHAR(36) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    name VARCHAR(100) NOT NULL,
    config TEXT NOT NULL,
    events JSON NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,${timestamps},
    KEY channel_project (project_id)
  )`,
  `CREATE TABLE IF NOT EXISTS notifications (
    id CHAR(36) PRIMARY KEY,
    run_id CHAR(36) NOT NULL,
    channel_id CHAR(36) NOT NULL,
    dedupe_key CHAR(64) NOT NULL,
    status VARCHAR(16) NOT NULL,
    error TEXT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY notification_once (run_id, channel_id, dedupe_key)
  )`,
  `CREATE TABLE IF NOT EXISTS memories (
    id CHAR(36) PRIMARY KEY,
    project_id CHAR(36) NOT NULL,
    content TEXT NOT NULL,
    pinned TINYINT(1) NOT NULL DEFAULT 0,
    source_run_id CHAR(36) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY memory_project (project_id, created_at)
  )`,
];
