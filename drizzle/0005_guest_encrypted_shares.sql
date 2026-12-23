CREATE TABLE shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  ciphertext_base64 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  has_password INTEGER NOT NULL DEFAULT 0,
  max_downloads INTEGER NOT NULL,
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX shares_expires_idx ON shares (expires_at);
