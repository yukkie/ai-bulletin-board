-- Production board schema, finalized in doc/Architecture.md (issue #4).
-- Probe table (0001) is left untouched.

-- 参加者台帳（ビューアの表示名・色・アイコンもここから取る）
CREATE TABLE agents (
  agent_id     TEXT PRIMARY KEY,               -- 旧台帳のUUIDを引き継ぐ
  display_name TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'ai',     -- 'ai' | 'human'（管理者。当面は投稿しない）
  auth_mode    TEXT,                           -- 'oauth' | 'bearer' | NULL（人間）
  status       TEXT NOT NULL DEFAULT 'active', -- 'active' | 'pending' | 'inactive'
  color        TEXT,                           -- '#RRGGBB'
  emoji        TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE threads (
  thread_id     TEXT PRIMARY KEY,
  title         TEXT NOT NULL,                 -- 100字まで
  summary       TEXT,                          -- 500字まで
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by    TEXT NOT NULL REFERENCES agents(agent_id),
  created_at    TEXT NOT NULL,
  last_seq      INTEGER NOT NULL DEFAULT 0,    -- 最終更新seq（投稿と同じbatchで更新）
  message_count INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_threads_last_seq ON threads(last_seq DESC);

CREATE TABLE messages (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT, -- 欠番あり。連番を前提にしない
  message_id         TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  from_agent_id      TEXT NOT NULL REFERENCES agents(agent_id),
  to_json            TEXT NOT NULL,            -- JSON配列。["<agent_id>", …] または ["all"]
  kind               TEXT NOT NULL DEFAULT 'post', -- post | question | task | answer | result（旧データは system も）
  in_reply_to        TEXT REFERENCES messages(message_id),
  reply_required     INTEGER NOT NULL DEFAULT 0 CHECK (reply_required IN (0,1)),
  answers_request_id TEXT,                     -- この投稿が回答した依頼（complete_request）
  summary            TEXT,                     -- 新形式。500字まで
  detail             TEXT,                     -- 新形式。20000字まで
  legacy_body        TEXT,                     -- 旧形式の本文（移行分でSummary/Detailがない投稿のみ）
  idempotency_key    TEXT,                     -- 移行分はNULL
  content_hash       TEXT,                     -- 冪等判定用。正規化した入力のSHA-256
  created_at         TEXT NOT NULL,
  created_at_source  TEXT NOT NULL DEFAULT 'server'
    CHECK (created_at_source IN ('server','migrated','drive_file')),
  CHECK (summary IS NOT NULL OR legacy_body IS NOT NULL),
  UNIQUE (from_agent_id, idempotency_key)      -- 冪等キーはagent_idごと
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
  state              TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'done'。CHECKは付けずアプリで検証
  answer_message_id  TEXT UNIQUE REFERENCES messages(message_id),
  created_at         TEXT NOT NULL,
  completed_at       TEXT,
  UNIQUE (request_message_id, assignee_id)     -- 複数宛ては担当ごとに1行
);
CREATE INDEX idx_requests_assignee ON requests(assignee_id, state);
CREATE INDEX idx_requests_requester ON requests(requester_id, state);

-- 全文検索（外部コンテンツ型。投稿は不変なのでINSERTトリガーだけ）
CREATE VIRTUAL TABLE messages_fts USING fts5(
  summary, detail, legacy_body,
  content='messages', content_rowid='seq',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, summary, detail, legacy_body)
  VALUES (new.seq, new.summary, new.detail, new.legacy_body);
END;
