CREATE TABLE shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  ciphertext_base64 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  has_password INTEGER NOT NULL DEFAULT 0,
  manage_proof_hash TEXT,
  max_downloads INTEGER NOT NULL,
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX shares_expires_idx ON shares (expires_at);
--> statement-breakpoint
CREATE TABLE host_state (
  id INTEGER PRIMARY KEY,
  disk_total_bytes INTEGER,
  disk_used_bytes INTEGER,
  disk_free_bytes INTEGER,
  disk_reported_at INTEGER
);
