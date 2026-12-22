-- Separate from the administrator's Twitch identity and credentials.
CREATE TABLE IF NOT EXISTS rewards_login_flows (
  state_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rewards_login_flows_expiry ON rewards_login_flows(expires_at);

CREATE TABLE IF NOT EXISTS rewards_sessions (
  session_hash TEXT PRIMARY KEY,
  token_ciphertext TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rewards_sessions_expiry ON rewards_sessions(expires_at);
