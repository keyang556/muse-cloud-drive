import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";

// Decimal units throughout (GB = 10^9 bytes) so the guest pool quota and
// the host disk figures reported by the scheduled job never mix GB with GiB.
export const MAX_FILE_BYTES = 25_000_000; // 25 MB per file

// 10 GB guest pool: the cloud computer disk is ~161 GB with hosting
// included in the plan, shares expire within 30 days (extendable to 90)
// and are cleaned up hourly, so this stays well clear of disk or billing
// trouble while giving guests plenty of room.
export const GUEST_QUOTA_BYTES = 10_000_000_000;

const diskSchema = z.object({
  totalBytes: z.number().nullable(),
  usedBytes: z.number().nullable(),
  freeBytes: z.number().nullable(),
  reportedAt: z.string().nullable(),
});

function assertOwner(ctx: Ctx) {
  // Only for maintenance actions (disk reporting, scheduled cleanup):
  // require a verified owner. Signed-out guests have no viewer and are
  // rejected; the owner's scheduled jobs run as the owner's delegate and
  // carry isOwner. Guest share actions below are intentionally open.
  if (!ctx.viewer?.isOwner) {
    throw new Error("這個操作只有擁有者可以執行。");
  }
}

async function readDisk(ctx: Ctx) {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.hostState)
    .where(eq(schema.hostState.id, 1));
  const row = rows[0];
  return {
    totalBytes: row?.diskTotalBytes ?? null,
    usedBytes: row?.diskUsedBytes ?? null,
    freeBytes: row?.diskFreeBytes ?? null,
    reportedAt: row?.diskReportedAt ? row.diskReportedAt.toISOString() : null,
  };
}

async function guestPoolUsage(ctx: Ctx) {
  const rows = await ctx
    .db<typeof schema>()
    .select({ sizeBytes: schema.shares.sizeBytes })
    .from(schema.shares);
  const usedBytes = rows.reduce((sum, r) => sum + r.sizeBytes, 0);
  return { usedBytes, activeShareCount: rows.length };
}

export const Actions = {
  getUsage: defineAction({
    description:
      "Public aggregate usage for the guest page: share-pool quota/used/remaining and active share count, plus real host disk figures reported by the scheduled job. No per-share or personal data.",
    request: z.object({}),
    response: z.object({
      guestQuotaBytes: z.number(),
      guestUsedBytes: z.number(),
      guestRemainingBytes: z.number(),
      activeShareCount: z.number(),
      maxFileBytes: z.number(),
      disk: diskSchema,
    }),
    async handler(ctx) {
      await cleanupShares(ctx);
      const { usedBytes, activeShareCount } = await guestPoolUsage(ctx);
      return {
        guestQuotaBytes: GUEST_QUOTA_BYTES,
        guestUsedBytes: usedBytes,
        guestRemainingBytes: Math.max(0, GUEST_QUOTA_BYTES - usedBytes),
        activeShareCount,
        maxFileBytes: MAX_FILE_BYTES,
        disk: await readDisk(ctx),
      };
    },
  }),

  createShare: defineAction({
    description:
      "Guest end-to-end-encrypted share upload: stores ciphertext only (no filename, key or password) and returns a one-time share token. Separate 10 GB guest pool.",
    request: z.object({
      ciphertextBase64: z.string().min(1).max(36_000_000),
      expiresDays: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(7),
      maxDownloads: z.union([z.literal(1), z.literal(5), z.literal(10)]).default(5),
      hasPassword: z.boolean().default(false),
      manageProofHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
    }),
    response: z.object({
      token: z.string(),
      expiresAt: z.string(),
      maxDownloads: z.number(),
    }),
    async handler(ctx, args) {
      await cleanupShares(ctx);
      const sizeBytes = Math.floor((args.ciphertextBase64.length * 3) / 4);
      if (sizeBytes > MAX_FILE_BYTES + 1_000_000) {
        throw new Error("檔案超過 25 MB 上限，沒有上傳。");
      }
      const { usedBytes } = await guestPoolUsage(ctx);
      if (usedBytes + sizeBytes > GUEST_QUOTA_BYTES) {
        throw new Error("訪客分享空間已滿，請稍後再試，或縮小檔案。");
      }
      const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
      const token = base64Url(tokenBytes);
      const expiresAt = new Date(Date.now() + args.expiresDays * 24 * 60 * 60 * 1000);
      await ctx.db<typeof schema>().insert(schema.shares).values({
        tokenHash: await sha256Hex(token),
        ciphertextBase64: args.ciphertextBase64,
        sizeBytes,
        hasPassword: args.hasPassword ? 1 : 0,
        manageProofHash: args.manageProofHash,
        maxDownloads: args.maxDownloads,
        expiresAt,
      });
      ctx.invalidateQueries();
      return { token, expiresAt: expiresAt.toISOString(), maxDownloads: args.maxDownloads };
    },
  }),

  getShareInfo: defineAction({
    description:
      "Returns minimal public info for one share token (size, expiry, downloads left, whether a password is set). Never lists shares or reveals filenames.",
    request: z.object({ token: z.string().min(20).max(100) }),
    response: z.object({
      status: z.enum(["ok", "not_found", "expired", "exhausted"]),
      sizeBytes: z.number().nullable(),
      expiresAt: z.string().nullable(),
      downloadsRemaining: z.number().nullable(),
      hasPassword: z.boolean(),
      canManage: z.boolean(),
    }),
    async handler(ctx, args) {
      const row = await findShare(ctx, args.token);
      if (!row) {
        return {
          status: "not_found" as const,
          sizeBytes: null,
          expiresAt: null,
          downloadsRemaining: null,
          hasPassword: false,
          canManage: false,
        };
      }
      const status = shareStatus(row);
      if (status !== "ok") await deleteShare(ctx, row.id);
      return {
        status,
        sizeBytes: row.sizeBytes,
        expiresAt: row.expiresAt.toISOString(),
        downloadsRemaining: Math.max(0, row.maxDownloads - row.downloadCount),
        hasPassword: row.hasPassword === 1,
        canManage: Boolean(row.manageProofHash),
      };
    },
  }),

  downloadShare: defineAction({
    description:
      "Returns the ciphertext for one share token and counts the download; deletes the share when downloads are exhausted or it has expired.",
    request: z.object({ token: z.string().min(20).max(100) }),
    response: z.object({
      status: z.enum(["ok", "not_found", "expired", "exhausted"]),
      ciphertextBase64: z.string().nullable(),
      downloadsRemaining: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const row = await findShare(ctx, args.token, true);
      if (!row) {
        return { status: "not_found" as const, ciphertextBase64: null, downloadsRemaining: null };
      }
      const status = shareStatus(row);
      if (status !== "ok") {
        await deleteShare(ctx, row.id);
        return { status, ciphertextBase64: null, downloadsRemaining: 0 };
      }
      const newCount = row.downloadCount + 1;
      const remaining = row.maxDownloads - newCount;
      const db = ctx.db<typeof schema>();
      if (remaining <= 0) {
        await deleteShare(ctx, row.id);
      } else {
        await db
          .update(schema.shares)
          .set({ downloadCount: newCount })
          .where(eq(schema.shares.id, row.id));
      }
      ctx.invalidateQueries();
      return {
        status: "ok" as const,
        ciphertextBase64: row.ciphertextBase64,
        downloadsRemaining: Math.max(0, remaining),
      };
    },
  }),

  deleteShare: defineAction({
    description:
      "Deletes a guest share when the caller presents the manage proof derived from the file key (after password verification in the browser).",
    request: z.object({
      token: z.string().min(20).max(100),
      proof: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    response: z.object({ deleted: z.boolean() }),
    async handler(ctx, args) {
      const row = await findShare(ctx, args.token);
      if (!row || !(await verifyManageProof(row, args.proof))) {
        throw new Error("無法刪除：連結或密碼驗證不正確，或這個分享不支援管理動作。");
      }
      await deleteShare(ctx, row.id);
      ctx.invalidateQueries();
      return { deleted: true };
    },
  }),

  extendShare: defineAction({
    description:
      "Extends a guest share expiry by 1, 7 or 30 days when the caller presents the manage proof and host space is sufficient; expiry is capped at 90 days from now.",
    request: z.object({
      token: z.string().min(20).max(100),
      proof: z.string().regex(/^[0-9a-f]{64}$/),
      extendDays: z.union([z.literal(1), z.literal(7), z.literal(30)]),
    }),
    response: z.object({ expiresAt: z.string() }),
    async handler(ctx, args) {
      const row = await findShare(ctx, args.token);
      if (!row || !(await verifyManageProof(row, args.proof))) {
        throw new Error("無法延長：連結或密碼驗證不正確，或這個分享不支援管理動作。");
      }
      if (shareStatus(row) !== "ok") {
        throw new Error("這個分享已到期或下載次數用完，無法延長。");
      }
      const { usedBytes } = await guestPoolUsage(ctx);
      const disk = await readDisk(ctx);
      if (
        usedBytes > GUEST_QUOTA_BYTES ||
        (disk.freeBytes != null && disk.freeBytes < 5_000_000_000)
      ) {
        throw new Error("主機空間不足，目前無法延長儲存期限。");
      }
      const cap = Date.now() + 90 * 24 * 60 * 60 * 1000;
      const next = Math.min(
        row.expiresAt.getTime() + args.extendDays * 24 * 60 * 60 * 1000,
        cap,
      );
      if (next <= row.expiresAt.getTime()) {
        throw new Error("已達最長儲存期限（90 天），無法再延長。");
      }
      const expiresAt = new Date(next);
      await ctx
        .db<typeof schema>()
        .update(schema.shares)
        .set({ expiresAt })
        .where(eq(schema.shares.id, row.id));
      return { expiresAt: expiresAt.toISOString() };
    },
  }),

  cleanupExpiredShares: defineAction({
    description:
      "Hourly scheduled cleanup: deletes expired or download-exhausted guest shares and reports how many remain. Safe to call without owner identity: it can only remove shares that are already expired or exhausted.",
    request: z.object({}),
    response: z.object({ deleted: z.number(), activeShareCount: z.number() }),
    async handler(ctx) {
      const deleted = await cleanupShares(ctx);
      const { activeShareCount } = await guestPoolUsage(ctx);
      ctx.invalidateQueries();
      return { deleted, activeShareCount };
    },
  }),

  reportDiskUsage: defineAction({
    description:
      "For the owner's scheduled job: records the real host disk total/used/free bytes it measured on the cloud computer, shown on the guest page.",
    request: z.object({
      totalBytes: z.number().int().nonnegative(),
      usedBytes: z.number().int().nonnegative(),
      freeBytes: z.number().int().nonnegative(),
    }),
    response: z.object({ disk: diskSchema }),
    async handler(ctx, args) {
      assertOwner(ctx);
      if (args.usedBytes > args.totalBytes || args.freeBytes > args.totalBytes) {
        throw new Error("磁碟數字不一致，沒有記錄。");
      }
      const values = {
        diskTotalBytes: args.totalBytes,
        diskUsedBytes: args.usedBytes,
        diskFreeBytes: args.freeBytes,
        diskReportedAt: new Date(),
      };
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.hostState)
        .where(eq(schema.hostState.id, 1));
      if (existing[0]) {
        await db.update(schema.hostState).set(values).where(eq(schema.hostState.id, 1));
      } else {
        await db.insert(schema.hostState).values({ id: 1, ...values });
      }
      ctx.invalidateQueries();
      return { disk: await readDisk(ctx) };
    },
  }),
} satisfies ActionsModule;

async function verifyManageProof(row: ShareRow, proof: string): Promise<boolean> {
  if (!row.manageProofHash) return false;
  return (await sha256Hex(proof)) === row.manageProofHash;
}

type ShareRow = typeof schema.shares.$inferSelect;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function findShare(
  ctx: Ctx,
  token: string,
  withCiphertext = false,
): Promise<ShareRow | null> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.shares)
    .where(eq(schema.shares.tokenHash, await sha256Hex(token)));
  const row = rows[0];
  if (!row) return null;
  return withCiphertext ? row : { ...row, ciphertextBase64: "" };
}

function shareStatus(row: ShareRow): "ok" | "expired" | "exhausted" {
  if (row.expiresAt.getTime() <= Date.now()) return "expired";
  if (row.downloadCount >= row.maxDownloads) return "exhausted";
  return "ok";
}

async function deleteShare(ctx: Ctx, id: number) {
  await ctx.db<typeof schema>().delete(schema.shares).where(eq(schema.shares.id, id));
}

async function cleanupShares(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      id: schema.shares.id,
      expiresAt: schema.shares.expiresAt,
      downloadCount: schema.shares.downloadCount,
      maxDownloads: schema.shares.maxDownloads,
    })
    .from(schema.shares);
  let deleted = 0;
  for (const row of rows) {
    if (row.expiresAt.getTime() <= Date.now() || row.downloadCount >= row.maxDownloads) {
      await deleteShare(ctx, row.id);
      deleted += 1;
    }
  }
  return deleted;
}
