ALTER TABLE sync_state ADD COLUMN disk_total_bytes INTEGER;
--> statement-breakpoint
ALTER TABLE sync_state ADD COLUMN disk_used_bytes INTEGER;
--> statement-breakpoint
ALTER TABLE sync_state ADD COLUMN disk_free_bytes INTEGER;
--> statement-breakpoint
ALTER TABLE sync_state ADD COLUMN disk_reported_at INTEGER;
--> statement-breakpoint
ALTER TABLE sync_state ADD COLUMN last_external_sync_at INTEGER;
