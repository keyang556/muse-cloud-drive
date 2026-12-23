import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import * as schema from "./schema";

// Decimal units throughout (GB = 10^9 bytes) so disk figures reported by
// the external sync job and the app quota never mix GB with GiB.
export const QUOTA_BYTES = 1_000_000_000; // 1 GB
export const MAX_FILE_BYTES = 25_000_000; // 25 MB per file

type ItemRow = Omit<typeof schema.items.$inferSelect, "contentBase64">;

const itemSchema = z.object({
  id: z.number(),
  parentId: z.number().nullable(),
  kind: z.enum(["folder", "file"]),
  name: z.string(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  trashedAt: z.string().nullable(),
  path: z.string(),
  childCount: z.number(),
  downloadUrl: z.string().nullable(),
  needsBackfill: z.boolean(),
});

const statsSchema = z.object({
  usedBytes: z.number(),
  quotaBytes: z.number(),
  maxFileBytes: z.number(),
  fileCount: z.number(),
  folderCount: z.number(),
  trashCount: z.number(),
});

const syncSchema = z.object({
  status: z.enum(["never", "ok", "missing", "error"]),
  lastCheckedAt: z.string().nullable(),
  missingCount: z.number(),
});

const diskSchema = z.object({
  totalBytes: z.number().nullable(),
  usedBytes: z.number().nullable(),
  freeBytes: z.number().nullable(),
  reportedAt: z.string().nullable(),
  lastExternalSyncAt: z.string().nullable(),
});

const nameSchema = z
  .string()
  .trim()
  .min(1, "請輸入名稱。")
  .max(255, "名稱最多 255 個字元。");

function assertOwner(ctx: Ctx) {
  // Private drive: require a verified owner. Signed-out guests have no
  // viewer and are rejected; the owner's scheduled refresh runs as the
  // owner's delegate and carries isOwner.
  if (!ctx.viewer?.isOwner) {
    throw new Error("這是私人雲端硬碟，只有擁有者可以存取。");
  }
}

async function loadAll(ctx: Ctx): Promise<ItemRow[]> {
  // Exclude contentBase64: listing must not drag every file's bytes along.
  return ctx
    .db<typeof schema>()
    .select({
      id: schema.items.id,
      parentId: schema.items.parentId,
      kind: schema.items.kind,
      name: schema.items.name,
      blobKey: schema.items.blobKey,
      mimeType: schema.items.mimeType,
      sizeBytes: schema.items.sizeBytes,
      createdAt: schema.items.createdAt,
      updatedAt: schema.items.updatedAt,
      trashedAt: schema.items.trashedAt,
    })
    .from(schema.items);
}

function descendantsOf(all: ItemRow[], rootId: number): ItemRow[] {
  const out: ItemRow[] = [];
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const row of all) {
      if (row.parentId === current) {
        out.push(row);
        queue.push(row.id);
      }
    }
  }
  return out;
}

function pathOf(all: ItemRow[], row: ItemRow): string {
  const byId = new Map(all.map((r) => [r.id, r]));
  const parts: string[] = [];
  let cursor: ItemRow | undefined = row.parentId != null ? byId.get(row.parentId) : undefined;
  const guard = new Set<number>();
  while (cursor && !guard.has(cursor.id)) {
    guard.add(cursor.id);
    parts.unshift(cursor.name);
    cursor = cursor.parentId != null ? byId.get(cursor.parentId) : undefined;
  }
  return parts.length > 0 ? `我的雲端硬碟 / ${parts.join(" / ")}` : "我的雲端硬碟";
}

function uniqueName(all: ItemRow[], parentId: number | null, name: string, excludeId?: number): string {
  const siblings = new Set(
    all
      .filter((r) => r.parentId === parentId && !r.trashedAt && r.id !== excludeId)
      .map((r) => r.name.toLowerCase()),
  );
  if (!siblings.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${base} (${n})${ext}`;
    if (!siblings.has(candidate.toLowerCase())) return candidate;
  }
}

function computeStats(all: ItemRow[]) {
  const files = all.filter((r) => r.kind === "file");
  return {
    usedBytes: files.reduce((sum, r) => sum + r.sizeBytes, 0),
    quotaBytes: QUOTA_BYTES,
    maxFileBytes: MAX_FILE_BYTES,
    fileCount: files.filter((r) => !r.trashedAt).length,
    folderCount: all.filter((r) => r.kind === "folder" && !r.trashedAt).length,
    trashCount: all.filter((r) => r.trashedAt).length,
  };
}

function relativePath(all: ItemRow[], row: ItemRow): string {
  const byId = new Map(all.map((r) => [r.id, r]));
  const parts = [row.name];
  let cursor: ItemRow | undefined =
    row.parentId != null ? byId.get(row.parentId) : undefined;
  const guard = new Set<number>();
  while (cursor && !guard.has(cursor.id)) {
    guard.add(cursor.id);
    parts.unshift(cursor.name);
    cursor = cursor.parentId != null ? byId.get(cursor.parentId) : undefined;
  }
  return parts.join("/");
}

async function readDisk(ctx: Ctx) {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.syncState)
    .where(eq(schema.syncState.id, 1));
  const row = rows[0];
  return {
    totalBytes: row?.diskTotalBytes ?? null,
    usedBytes: row?.diskUsedBytes ?? null,
    freeBytes: row?.diskFreeBytes ?? null,
    reportedAt: row?.diskReportedAt ? row.diskReportedAt.toISOString() : null,
    lastExternalSyncAt: row?.lastExternalSyncAt
      ? row.lastExternalSyncAt.toISOString()
      : null,
  };
}

async function readSync(ctx: Ctx) {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.syncState)
    .where(eq(schema.syncState.id, 1));
  const row = rows[0];
  if (!row) return { status: "never" as const, lastCheckedAt: null, missingCount: 0 };
  return {
    status: row.status,
    lastCheckedAt: row.lastCheckedAt ? row.lastCheckedAt.toISOString() : null,
    missingCount: row.missingCount,
  };
}

async function toItem(
  ctx: Ctx,
  all: ItemRow[],
  row: ItemRow,
  missingContentIds: Set<number> = new Set(),
) {
  let downloadUrl: string | null = null;
  if (row.kind === "file" && row.blobKey && !row.trashedAt) {
    downloadUrl = await ctx.blobs.getUrl(row.blobKey).catch(() => null);
  }
  return {
    id: row.id,
    parentId: row.parentId,
    kind: row.kind,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    trashedAt: row.trashedAt ? row.trashedAt.toISOString() : null,
    path: pathOf(all, row),
    childCount:
      row.kind === "folder"
        ? all.filter((r) => r.parentId === row.id && !r.trashedAt).length
        : 0,
    downloadUrl,
    needsBackfill: row.kind === "file" && missingContentIds.has(row.id),
  };
}

function sortRows(rows: ItemRow[], sort: "name" | "date" | "size", foldersFirst: boolean) {
  const sorted = [...rows].sort((a, b) => {
    if (foldersFirst && a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    if (sort === "date") return b.updatedAt.getTime() - a.updatedAt.getTime();
    if (sort === "size") return b.sizeBytes - a.sizeBytes;
    return a.name.localeCompare(b.name, "zh-Hant");
  });
  return sorted;
}

export const Actions = {
  listDrive: defineAction({
    description:
      "Lists folders and files for a view (folder, recent, trash or search) with breadcrumb, storage usage and sync status.",
    request: z.object({
      view: z.enum(["files", "recent", "trash"]).default("files"),
      folderId: z.number().int().positive().nullable().default(null),
      search: z.string().trim().max(200).default(""),
      sort: z.enum(["name", "date", "size"]).default("name"),
    }),
    response: z.object({
      authorized: z.boolean(),
      items: z.array(itemSchema),
      breadcrumb: z.array(z.object({ id: z.number().nullable(), name: z.string() })),
      folders: z.array(z.object({ id: z.number().nullable(), name: z.string(), path: z.string() })),
      stats: statsSchema,
      sync: syncSchema,
      disk: diskSchema,
      backfillTargets: z.array(
        z.object({ id: z.number(), name: z.string(), downloadUrl: z.string() }),
      ),
    }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) {
        // Guests and collaborators get a clear permission state and no data.
        return {
          authorized: false,
          items: [],
          breadcrumb: [{ id: null, name: "我的雲端硬碟" }],
          folders: [],
          stats: {
            usedBytes: 0,
            quotaBytes: QUOTA_BYTES,
            maxFileBytes: MAX_FILE_BYTES,
            fileCount: 0,
            folderCount: 0,
            trashCount: 0,
          },
          sync: { status: "never" as const, lastCheckedAt: null, missingCount: 0 },
          disk: {
            totalBytes: null,
            usedBytes: null,
            freeBytes: null,
            reportedAt: null,
            lastExternalSyncAt: null,
          },
          backfillTargets: [],
        };
      }
      const all = await loadAll(ctx);
      const byId = new Map(all.map((r) => [r.id, r]));

      let rows: ItemRow[];
      if (args.search) {
        const q = args.search.toLowerCase();
        rows = sortRows(
          all.filter((r) => !r.trashedAt && r.name.toLowerCase().includes(q)),
          args.sort,
          true,
        );
      } else if (args.view === "trash") {
        rows = sortRows(
          all.filter((r) => {
            if (!r.trashedAt) return false;
            const parent = r.parentId != null ? byId.get(r.parentId) : undefined;
            return !parent?.trashedAt;
          }),
          "date",
          false,
        );
      } else if (args.view === "recent") {
        rows = sortRows(
          all.filter((r) => !r.trashedAt && r.kind === "file"),
          "date",
          false,
        ).slice(0, 50);
      } else {
        rows = sortRows(
          all.filter((r) => !r.trashedAt && r.parentId === args.folderId),
          args.sort,
          true,
        );
      }

      const breadcrumb: { id: number | null; name: string }[] = [
        { id: null, name: "我的雲端硬碟" },
      ];
      if (args.view === "files" && args.folderId != null) {
        const chain: ItemRow[] = [];
        let cursor = byId.get(args.folderId);
        const guard = new Set<number>();
        while (cursor && !guard.has(cursor.id)) {
          guard.add(cursor.id);
          chain.unshift(cursor);
          cursor = cursor.parentId != null ? byId.get(cursor.parentId) : undefined;
        }
        for (const row of chain) breadcrumb.push({ id: row.id, name: row.name });
      }

      const folders = [
        { id: null, name: "我的雲端硬碟", path: "我的雲端硬碟" },
        ...all
          .filter((r) => r.kind === "folder" && !r.trashedAt)
          .sort((a, b) => pathOf(all, a).localeCompare(pathOf(all, b), "zh-Hant"))
          .map((r) => ({
            id: r.id as number | null,
            name: r.name,
            path: `${pathOf(all, r)} / ${r.name}`,
          })),
      ];

      const missingRows = await ctx
        .db<typeof schema>()
        .select({
          id: schema.items.id,
          hasContent: sql<number>`case when ${schema.items.contentBase64} is null then 0 else 1 end`,
        })
        .from(schema.items);
      const missingContentIds = new Set(
        missingRows.filter((r) => r.hasContent === 0).map((r) => r.id),
      );
      return {
        authorized: true,
        items: await Promise.all(
          rows.map((row) => toItem(ctx, all, row, missingContentIds)),
        ),
        breadcrumb,
        folders,
        stats: computeStats(all),
        sync: await readSync(ctx),
        disk: await readDisk(ctx),
        backfillTargets: (
          await Promise.all(
            all
              .filter(
                (r) =>
                  r.kind === "file" &&
                  !r.trashedAt &&
                  r.blobKey &&
                  missingContentIds.has(r.id),
              )
              .map(async (r) => ({
                id: r.id,
                name: r.name,
                downloadUrl: await ctx.blobs
                  .getUrl(r.blobKey as string)
                  .catch(() => ""),
              })),
          )
        ).filter((t) => t.downloadUrl),
      };
    },
  }),

  createFolder: defineAction({
    description: "Creates a folder inside the given parent folder (or the root).",
    request: z.object({
      parentId: z.number().int().positive().nullable().default(null),
      name: nameSchema,
    }),
    response: z.object({ id: z.number(), name: z.string() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      if (args.parentId != null) {
        const parent = all.find((r) => r.id === args.parentId);
        if (!parent || parent.kind !== "folder" || parent.trashedAt) {
          throw new Error("找不到要建立資料夾的位置，請重新整理後再試。");
        }
      }
      const name = uniqueName(all, args.parentId, args.name);
      const [inserted] = await ctx
        .db<typeof schema>()
        .insert(schema.items)
        .values({ parentId: args.parentId, kind: "folder", name })
        .returning();
      if (!inserted) throw new Error("建立資料夾失敗，請再試一次。");
      ctx.invalidateQueries();
      return { id: inserted.id, name: inserted.name };
    },
  }),

  uploadFile: defineAction({
    description:
      "Uploads one file (base64) into a folder, enforcing the per-file and total storage limits.",
    request: z.object({
      parentId: z.number().int().positive().nullable().default(null),
      name: nameSchema,
      mimeType: z.string().trim().max(255).default(""),
      dataBase64: z.string().min(1).max(36_000_000),
    }),
    response: z.object({ id: z.number(), name: z.string(), sizeBytes: z.number() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      if (args.parentId != null) {
        const parent = all.find((r) => r.id === args.parentId);
        if (!parent || parent.kind !== "folder" || parent.trashedAt) {
          throw new Error("找不到要上傳到的資料夾，請重新整理後再試。");
        }
      }
      let bytes: Uint8Array;
      try {
        const binary = atob(args.dataBase64);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      } catch {
        throw new Error(`「${args.name}」讀取失敗，請重新選擇檔案。`);
      }
      if (bytes.byteLength > MAX_FILE_BYTES) {
        throw new Error(`「${args.name}」超過單檔 25 MB 上限，沒有上傳。`);
      }
      const stats = computeStats(all);
      if (stats.usedBytes + bytes.byteLength > QUOTA_BYTES) {
        throw new Error(`儲存空間不足，「${args.name}」沒有上傳。請先刪除或清空垃圾桶釋放空間。`);
      }
      const name = uniqueName(all, args.parentId, args.name);
      const blobKey = `files/${crypto.randomUUID()}`;
      const mimeType = args.mimeType || "application/octet-stream";
      await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
      const [inserted] = await ctx
        .db<typeof schema>()
        .insert(schema.items)
        .values({
          parentId: args.parentId,
          kind: "file",
          name,
          blobKey,
          contentBase64: args.dataBase64,
          mimeType,
          sizeBytes: bytes.byteLength,
        })
        .returning();
      if (!inserted) {
        await ctx.blobs.delete(blobKey).catch(() => undefined);
        throw new Error(`「${args.name}」上傳失敗，請再試一次。`);
      }
      ctx.invalidateQueries();
      return { id: inserted.id, name: inserted.name, sizeBytes: inserted.sizeBytes };
    },
  }),

  renameItem: defineAction({
    description: "Renames a file or folder.",
    request: z.object({ id: z.number().int().positive(), name: nameSchema }),
    response: z.object({ id: z.number(), name: z.string() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row) throw new Error("找不到這個項目，可能已被刪除。");
      const name = uniqueName(all, row.parentId, args.name, row.id);
      await ctx
        .db<typeof schema>()
        .update(schema.items)
        .set({ name, updatedAt: new Date() })
        .where(eq(schema.items.id, row.id));
      ctx.invalidateQueries();
      return { id: row.id, name };
    },
  }),

  moveItem: defineAction({
    description: "Moves a file or folder into another folder (or the root).",
    request: z.object({
      id: z.number().int().positive(),
      newParentId: z.number().int().positive().nullable(),
    }),
    response: z.object({ id: z.number(), name: z.string() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row || row.trashedAt) throw new Error("找不到這個項目，可能已被刪除。");
      if (args.newParentId != null) {
        const target = all.find((r) => r.id === args.newParentId);
        if (!target || target.kind !== "folder" || target.trashedAt) {
          throw new Error("找不到目的地資料夾，請重新選擇。");
        }
        if (target.id === row.id || descendantsOf(all, row.id).some((d) => d.id === target.id)) {
          throw new Error("不能把資料夾移到它自己或它的子資料夾裡面。");
        }
      }
      const name = uniqueName(all, args.newParentId, row.name, row.id);
      await ctx
        .db<typeof schema>()
        .update(schema.items)
        .set({ parentId: args.newParentId, name, updatedAt: new Date() })
        .where(eq(schema.items.id, row.id));
      ctx.invalidateQueries();
      return { id: row.id, name };
    },
  }),

  trashItem: defineAction({
    description: "Moves a file or folder (with everything inside it) to the trash.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ id: z.number(), name: z.string(), affected: z.number() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row || row.trashedAt) throw new Error("找不到這個項目，可能已被刪除。");
      const targets = [row, ...descendantsOf(all, row.id)].filter((r) => !r.trashedAt);
      const now = new Date();
      const db = ctx.db<typeof schema>();
      for (const target of targets) {
        await db
          .update(schema.items)
          .set({ trashedAt: now, updatedAt: now })
          .where(eq(schema.items.id, target.id));
      }
      ctx.invalidateQueries();
      return { id: row.id, name: row.name, affected: targets.length };
    },
  }),

  restoreItem: defineAction({
    description: "Restores a trashed file or folder, to the root if its parent is gone.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ id: z.number(), name: z.string(), restoredToRoot: z.boolean() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row || !row.trashedAt) throw new Error("垃圾桶裡找不到這個項目。");
      const parent = row.parentId != null ? all.find((r) => r.id === row.parentId) : undefined;
      const restoredToRoot = row.parentId != null && (!parent || Boolean(parent.trashedAt));
      const targets = [row, ...descendantsOf(all, row.id)].filter((r) => r.trashedAt);
      const db = ctx.db<typeof schema>();
      const now = new Date();
      for (const target of targets) {
        await db
          .update(schema.items)
          .set({
            trashedAt: null,
            updatedAt: now,
            ...(target.id === row.id && restoredToRoot ? { parentId: null } : {}),
          })
          .where(eq(schema.items.id, target.id));
      }
      ctx.invalidateQueries();
      return { id: row.id, name: row.name, restoredToRoot };
    },
  }),

  deleteForever: defineAction({
    description: "Permanently deletes a trashed file or folder and its stored bytes.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ id: z.number(), name: z.string(), affected: z.number() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row || !row.trashedAt) throw new Error("垃圾桶裡找不到這個項目。");
      const targets = [row, ...descendantsOf(all, row.id)];
      for (const target of targets) {
        if (target.blobKey) await ctx.blobs.delete(target.blobKey).catch(() => undefined);
      }
      const db = ctx.db<typeof schema>();
      for (const target of targets) {
        await db.delete(schema.items).where(eq(schema.items.id, target.id));
      }
      ctx.invalidateQueries();
      return { id: row.id, name: row.name, affected: targets.length };
    },
  }),

  emptyTrash: defineAction({
    description: "Permanently deletes everything in the trash and frees its storage.",
    request: z.object({}),
    response: z.object({ deleted: z.number(), freedBytes: z.number() }),
    async handler(ctx) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const targets = all.filter((r) => r.trashedAt);
      let freedBytes = 0;
      for (const target of targets) {
        freedBytes += target.sizeBytes;
        if (target.blobKey) await ctx.blobs.delete(target.blobKey).catch(() => undefined);
      }
      const db = ctx.db<typeof schema>();
      for (const target of targets) {
        await db.delete(schema.items).where(eq(schema.items.id, target.id));
      }
      ctx.invalidateQueries();
      return { deleted: targets.length, freedBytes };
    },
  }),

  refreshSync: defineAction({
    description:
      "Reconciles stored files against blob storage and records sync status, totals and any missing files. Runs hourly and on demand.",
    request: z.object({}),
    response: z.object({ sync: syncSchema, stats: statsSchema }),
    async handler(ctx) {
      assertOwner(ctx);
      await cleanupShares(ctx);
      const all = await loadAll(ctx);
      const stats = computeStats(all);
      let missingCount = 0;
      let status: "ok" | "missing" | "error" = "ok";
      try {
        for (const row of all) {
          if (row.kind !== "file") continue;
          if (!row.blobKey) {
            missingCount += 1;
            continue;
          }
          const head = await ctx.blobs.head(row.blobKey);
          if (!head) missingCount += 1;
        }
        if (missingCount > 0) status = "missing";
      } catch {
        status = "error";
      }
      const now = new Date();
      const values = {
        id: 1,
        status,
        lastCheckedAt: now,
        missingCount,
        totalBytes: stats.usedBytes,
        fileCount: stats.fileCount,
        folderCount: stats.folderCount,
      };
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.syncState)
        .where(eq(schema.syncState.id, 1));
      if (existing[0]) {
        await db.update(schema.syncState).set(values).where(eq(schema.syncState.id, 1));
      } else {
        await db.insert(schema.syncState).values(values);
      }
      ctx.invalidateQueries();
      return {
        sync: { status, lastCheckedAt: now.toISOString(), missingCount },
        stats,
      };
    },
  }),
  exportManifest: defineAction({
    description:
      "For the owner's external sync job: lists every non-trashed file with its full relative path, size and update time, plus the paths of trashed files. One-way read; never writes back.",
    request: z.object({}),
    response: z.object({
      files: z.array(
        z.object({
          id: z.number(),
          path: z.string(),
          sizeBytes: z.number(),
          updatedAt: z.string(),
        }),
      ),
      trashedPaths: z.array(z.string()),
    }),
    async handler(ctx) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      return {
        files: all
          .filter((r) => r.kind === "file" && !r.trashedAt)
          .map((r) => ({
            id: r.id,
            path: relativePath(all, r),
            sizeBytes: r.sizeBytes,
            updatedAt: r.updatedAt.toISOString(),
          })),
        trashedPaths: all
          .filter((r) => r.kind === "file" && r.trashedAt)
          .map((r) => relativePath(all, r)),
      };
    },
  }),

  exportFileContent: defineAction({
    description:
      "For the owner's external sync job: returns one non-trashed file's content as base64 with its relative path.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      id: z.number(),
      path: z.string(),
      sizeBytes: z.number(),
      dataBase64: z.string(),
    }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row || row.kind !== "file" || row.trashedAt || !row.blobKey) {
        throw new Error("找不到這個檔案，可能已被刪除。");
      }
      const contentRows = await ctx
        .db<typeof schema>()
        .select({ contentBase64: schema.items.contentBase64 })
        .from(schema.items)
        .where(eq(schema.items.id, row.id));
      const dataBase64 = contentRows[0]?.contentBase64;
      if (!dataBase64) {
        throw new Error(
          `「${row.name}」是在同步匯出功能上線前上傳的，沒有可匯出的內容副本，請重新上傳這個檔案後再同步。`,
        );
      }
      return {
        id: row.id,
        path: relativePath(all, row),
        sizeBytes: row.sizeBytes,
        dataBase64,
      };
    },
  }),

  reportDiskUsage: defineAction({
    description:
      "For the owner's external sync job: records the real disk total/used/free bytes it measured on the cloud computer and marks the external sync as completed now.",
    request: z.object({
      totalBytes: z.number().int().nonnegative(),
      usedBytes: z.number().int().nonnegative(),
      freeBytes: z.number().int().nonnegative(),
      // False when any file failed to sync: disk numbers still update,
      // but the last-sync time must not claim a completed sync.
      syncComplete: z.boolean().default(true),
    }),
    response: z.object({ disk: diskSchema }),
    async handler(ctx, args) {
      assertOwner(ctx);
      if (args.usedBytes > args.totalBytes || args.freeBytes > args.totalBytes) {
        throw new Error("磁碟數字不一致，沒有記錄。");
      }
      const now = new Date();
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.syncState)
        .where(eq(schema.syncState.id, 1));
      const values = {
        diskTotalBytes: args.totalBytes,
        diskUsedBytes: args.usedBytes,
        diskFreeBytes: args.freeBytes,
        diskReportedAt: now,
        ...(args.syncComplete ? { lastExternalSyncAt: now } : {}),
      };
      if (existing[0]) {
        await db.update(schema.syncState).set(values).where(eq(schema.syncState.id, 1));
      } else {
        await db.insert(schema.syncState).values({ id: 1, ...values });
      }
      ctx.invalidateQueries();
      return { disk: await readDisk(ctx) };
    },
  }),

  requestExternalSync: defineAction({
    description:
      "Starts an immediate one-way sync of the drive to ~/workspace/my-drive on the cloud computer, outside the hourly schedule.",
    request: z.object({}),
    response: z.object({ started: z.boolean() }),
    async handler(ctx) {
      assertOwner(ctx);
      const result = await ctx.agent.spawnTask(EXTERNAL_SYNC_TASK, {
        dedupeKey: "yun-duan-ying-die-external-sync",
      });
      return { started: result.ok };
    },
  }),
  backfillContent: defineAction({
    description:
      "Owner-only: stores the exportable content copy for a file uploaded before external sync existed, after the owner's browser re-reads its bytes.",
    request: z.object({
      id: z.number().int().positive(),
      dataBase64: z.string().min(1).max(36_000_000),
    }),
    response: z.object({ id: z.number(), name: z.string() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const all = await loadAll(ctx);
      const row = all.find((r) => r.id === args.id);
      if (!row || row.kind !== "file") throw new Error("找不到這個檔案。");
      const decodedSize = Math.floor((args.dataBase64.length * 3) / 4);
      if (Math.abs(decodedSize - row.sizeBytes) > 2) {
        throw new Error(`「${row.name}」內容大小不一致，沒有回填。`);
      }
      await ctx
        .db<typeof schema>()
        .update(schema.items)
        .set({ contentBase64: args.dataBase64 })
        .where(eq(schema.items.id, row.id));
      ctx.invalidateQueries();
      return { id: row.id, name: row.name };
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
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ sizeBytes: schema.shares.sizeBytes })
        .from(schema.shares);
      const used = existing.reduce((sum, r) => sum + r.sizeBytes, 0);
      if (used + sizeBytes > GUEST_QUOTA_BYTES) {
        throw new Error("訪客分享空間已滿，請稍後再試，或縮小檔案。");
      }
      const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
      const token = base64Url(tokenBytes);
      const expiresAt = new Date(Date.now() + args.expiresDays * 24 * 60 * 60 * 1000);
      await db.insert(schema.shares).values({
        tokenHash: await sha256Hex(token),
        ciphertextBase64: args.ciphertextBase64,
        sizeBytes,
        hasPassword: args.hasPassword ? 1 : 0,
        manageProofHash: args.manageProofHash,
        maxDownloads: args.maxDownloads,
        expiresAt,
      });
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
      const db = ctx.db<typeof schema>();
      const shares = await db
        .select({ sizeBytes: schema.shares.sizeBytes })
        .from(schema.shares);
      const used = shares.reduce((sum, r) => sum + r.sizeBytes, 0);
      const disk = await readDisk(ctx);
      if (
        used > GUEST_QUOTA_BYTES ||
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
      await db
        .update(schema.shares)
        .set({ expiresAt })
        .where(eq(schema.shares.id, row.id));
      return { expiresAt: expiresAt.toISOString() };
    },
  }),
} satisfies ActionsModule;

async function verifyManageProof(row: ShareRow, proof: string): Promise<boolean> {
  if (!row.manageProofHash) return false;
  return (await sha256Hex(proof)) === row.manageProofHash;
}

// 10 GB guest pool: the cloud computer disk is ~161 GB with hosting
// included in the plan, shares expire within 30 days and are cleaned up
// hourly, so this stays well clear of disk or billing trouble while
// giving guests far more room than the original 500 MB.
export const GUEST_QUOTA_BYTES = 10_000_000_000;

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

async function cleanupShares(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      id: schema.shares.id,
      expiresAt: schema.shares.expiresAt,
      downloadCount: schema.shares.downloadCount,
      maxDownloads: schema.shares.maxDownloads,
    })
    .from(schema.shares);
  for (const row of rows) {
    if (row.expiresAt.getTime() <= Date.now() || row.downloadCount >= row.maxDownloads) {
      await deleteShare(ctx, row.id);
    }
  }
}

export const EXTERNAL_SYNC_TASK = `把 Muse Space「雲端硬碟」(slug: yun-duan-ying-die) 的檔案單向同步到雲端電腦的 ~/workspace/my-drive，並回報真實磁碟容量。嚴格遵守：只讀 Space、只寫 ~/workspace/my-drive，不得碰其他資料夾；不得把 my-drive 的內容回寫 Space；使用者手動放入 my-drive 的檔案不得更動、刪除或搬移。

步驟：
1. 用 artifact.invoke_action 呼叫 slug "yun-duan-ying-die" 的 exportManifest action（args {}），取得 files（id、path、sizeBytes、updatedAt）與 trashedPaths。
2. 確保 ~/workspace/my-drive 存在。對每個 file：目標路徑 ~/workspace/my-drive/<path>。若目標已存在且大小等於 sizeBytes，跳過；否則呼叫 exportFileContent（args {"id": <id>}）取得 dataBase64，解碼寫入目標（建立需要的子資料夾），寫入後核對大小等於 sizeBytes。path 可能含中文與子資料夾，逐段安全處理，不要讓路徑跳出 my-drive。
3. 對 trashedPaths 中每個路徑：若 ~/workspace/my-drive/<path> 存在，搬移到 ~/workspace/my-drive/.trash/<path>（建立子資料夾；目的地已存在時加時間戳後綴，不要覆蓋）。不要永久刪除任何檔案。
4. 在雲端電腦執行 df -B1 對 ~/workspace 所在檔案系統，取得總容量、已使用、可用位元組數。
5. 用 artifact.invoke_action 呼叫 reportDiskUsage（args {"totalBytes":..., "usedBytes":..., "freeBytes":..., "syncComplete": true/false}）回報。只要有任何檔案同步失敗，syncComplete 必須是 false，不得讓介面顯示同步完成。
6. 不要傳送聊天訊息給使用者；完成後簡短回報同步了幾個檔案、搬移幾個到 .trash、磁碟數字即可。`;
