CREATE TABLE external_accounts (
  provider_hash TEXT NOT NULL CHECK(length(provider_hash) = 64),
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 64),
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  username TEXT NOT NULL CHECK(length(username) BETWEEN 1 AND 100),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(provider_hash, subject)
) STRICT;
CREATE TABLE external_sessions (
  token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
  provider_hash TEXT NOT NULL CHECK(length(provider_hash) = 64),
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 64),
  upstream_token_hash TEXT NOT NULL CHECK(length(upstream_token_hash) = 64),
  upstream_expires_at INTEGER NOT NULL
) STRICT;
