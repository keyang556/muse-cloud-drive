DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id INTEGER,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  blob_key TEXT,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  trashed_at INTEGER
);
--> statement-breakpoint
CREATE INDEX items_parent_idx ON items (parent_id, trashed_at);
--> statement-breakpoint
CREATE TABLE sync_state (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'never',
  last_checked_at INTEGER,
  missing_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  folder_count INTEGER NOT NULL DEFAULT 0
);
