import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  parentId: integer("parent_id"),
  kind: text("kind", { enum: ["folder", "file"] }).notNull(),
  name: text("name").notNull(),
  blobKey: text("blob_key"),
  // Base64 copy kept so the external sync job can export content:
  // ctx.blobs has no byte-read API and its URLs are not fetchable server-side.
  contentBase64: text("content_base64"),
  mimeType: text("mime_type"),
  sizeBytes: integer("size_bytes").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  trashedAt: integer("trashed_at", { mode: "timestamp_ms" }),
});

// Guest end-to-end-encrypted shares. The server stores only ciphertext and
// minimal metadata: no filename, no key, no password. The decryption key
// lives in the share link fragment and never reaches the server.
export const shares = sqliteTable("shares", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tokenHash: text("token_hash").notNull().unique(),
  ciphertextBase64: text("ciphertext_base64").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  hasPassword: integer("has_password").notNull().default(0),
  // SHA-256 of the manage proof (itself SHA-256 of the file key). Lets the
  // link holder who proved the password delete/extend without the server
  // ever seeing the key or password.
  manageProofHash: text("manage_proof_hash"),
  maxDownloads: integer("max_downloads").notNull(),
  downloadCount: integer("download_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

export const syncState = sqliteTable("sync_state", {
  id: integer("id").primaryKey(),
  status: text("status", { enum: ["never", "ok", "missing", "error"] })
    .notNull()
    .default("never"),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
  missingCount: integer("missing_count").notNull().default(0),
  totalBytes: integer("total_bytes").notNull().default(0),
  fileCount: integer("file_count").notNull().default(0),
  folderCount: integer("folder_count").notNull().default(0),
  diskTotalBytes: integer("disk_total_bytes"),
  diskUsedBytes: integer("disk_used_bytes"),
  diskFreeBytes: integer("disk_free_bytes"),
  diskReportedAt: integer("disk_reported_at", { mode: "timestamp_ms" }),
  lastExternalSyncAt: integer("last_external_sync_at", { mode: "timestamp_ms" }),
});
