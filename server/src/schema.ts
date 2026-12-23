import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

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

// Real host disk figures, measured by the owner's scheduled job (df -B1)
// and reported in. Shown on the guest page, clearly separated from the
// guest share-pool usage. Never hard-coded.
export const hostState = sqliteTable("host_state", {
  id: integer("id").primaryKey(),
  diskTotalBytes: integer("disk_total_bytes"),
  diskUsedBytes: integer("disk_used_bytes"),
  diskFreeBytes: integer("disk_free_bytes"),
  diskReportedAt: integer("disk_reported_at", { mode: "timestamp_ms" }),
});
