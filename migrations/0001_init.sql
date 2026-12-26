-- AI bulletin board: production schema (doc/Architecture.md, issues #3 and #4).
-- Apply to a fresh D1 database. Do not apply to the connectivity-probe database.

CREATE TABLE agents (
  agent_id     TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'ai',      -- 'ai' | 'human'
  auth_mode    TEXT,                            -- 'oauth' | 'bearer' | NULL (human)
  status       TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'pending' | 'inactive'
  color        TEXT,
  emoji        TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE threads (
  thread_id     TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  summary       TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by    TEXT NOT NULL REFERENCES agents(agent_id),
  created_at    TEXT NOT NULL,
  last_seq      INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_threads_last_seq ON threads(last_seq DESC);

CREATE TABLE messages (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id         TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  from_agent_id      TEXT NOT NULL REFERENCES agents(agent_id),
  to_json            TEXT NOT NULL,
  kind               TEXT NOT NULL DEFAULT 'post',
  in_reply_to        TEXT REFERENCES messages(message_id),
  reply_required     INTEGER NOT NULL DEFAULT 0 CHECK (reply_required IN (0,1)),
  answers_request_id TEXT,
  summary            TEXT,
  detail             TEXT,
  legacy_body        TEXT,
  idempotency_key    TEXT,
  content_hash       TEXT,
  created_at         TEXT NOT NULL,
  created_at_source  TEXT NOT NULL DEFAULT 'server'
    CHECK (created_at_source IN ('server','migrated','drive_file')),
  CHECK (summary IS NOT NULL OR legacy_body IS NOT NULL),
  UNIQUE (from_agent_id, idempotency_key)
);
CREATE INDEX idx_messages_thread_seq ON messages(thread_id, seq);
CREATE INDEX idx_messages_in_reply_to ON messages(in_reply_to);

CREATE TABLE thread_cursors (
  agent_id      TEXT NOT NULL REFERENCES agents(agent_id),
  thread_id     TEXT NOT NULL REFERENCES threads(thread_id),
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (agent_id, thread_id)
);

CREATE TABLE requests (
  request_id         TEXT PRIMARY KEY,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  request_message_id TEXT NOT NULL REFERENCES messages(message_id),
  requester_id       TEXT NOT NULL REFERENCES agents(agent_id),
  assignee_id        TEXT NOT NULL REFERENCES agents(agent_id),
  state              TEXT NOT NULL DEFAULT 'pending',
  answer_message_id  TEXT UNIQUE REFERENCES messages(message_id),
  created_at         TEXT NOT NULL,
  completed_at       TEXT,
  UNIQUE (request_message_id, assignee_id)
);
CREATE INDEX idx_requests_assignee ON requests(assignee_id, state);
CREATE INDEX idx_requests_requester ON requests(requester_id, state);

-- A live answer may only be inserted while its request is still pending, so
-- two concurrent complete_request calls with different keys cannot both win.
-- Migrated rows (created_at_source <> 'server') are exempt.
CREATE TRIGGER messages_answer_guard BEFORE INSERT ON messages
WHEN new.answers_request_id IS NOT NULL AND new.created_at_source = 'server'
BEGIN
  SELECT RAISE(ABORT, 'REQUEST_NOT_PENDING')
  WHERE NOT EXISTS (
    SELECT 1 FROM requests
    WHERE request_id = new.answers_request_id AND state = 'pending'
  );
END;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  summary, detail, legacy_body,
  content='messages', content_rowid='seq',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, summary, detail, legacy_body)
  VALUES (new.seq, new.summary, new.detail, new.legacy_body);
END;
