import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64, fileToBase64, setFailureNoticeText } from "@hatch/space-sdk/client";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  FolderPlus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

setFailureNoticeText(() => "操作失敗，請再試一次。");

const FIELDS = actionFields<typeof Actions>();

type Drive = ApiResponse<typeof api, "listDrive">;
type DriveItem = Drive["items"][number];
type View = "files" | "recent" | "trash";
type Sort = "name" | "date" | "size";

const MAX_FILE_BYTES = 25_000_000;

// Decimal units (GB = 10^9 bytes) everywhere, matching the disk figures
// reported by the external sync job; never mix GB with GiB.
function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1000)));
  const value = bytes / 1000 ** i;
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat("zh-Hant-TW", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

function kindLabel(item: DriveItem): string {
  if (item.kind === "folder") return "資料夾";
  const mime = item.mimeType ?? "";
  if (mime.startsWith("image/")) return "圖片";
  if (mime === "application/pdf") return "PDF 文件";
  if (mime.startsWith("audio/")) return "音訊";
  if (mime.startsWith("video/")) return "影片";
  if (mime.startsWith("text/")) return "文字檔";
  if (mime.includes("spreadsheet") || mime.includes("excel")) return "試算表";
  if (mime.includes("zip") || mime.includes("archive") || mime.includes("compressed"))
    return "壓縮檔";
  if (mime.includes("word") || mime.includes("document")) return "文件";
  return "檔案";
}

function ItemIcon({ item }: { item: DriveItem }) {
  const cls = "h-7 w-7 shrink-0 text-[var(--accent)]";
  const mime = item.mimeType ?? "";
  if (item.kind === "folder") return <Folder className={cls} aria-hidden="true" />;
  if (mime.startsWith("image/")) return <FileImage className={cls} aria-hidden="true" />;
  if (mime.startsWith("audio/")) return <FileAudio className={cls} aria-hidden="true" />;
  if (mime.startsWith("video/")) return <FileVideo className={cls} aria-hidden="true" />;
  if (mime.includes("spreadsheet") || mime.includes("excel"))
    return <FileSpreadsheet className={cls} aria-hidden="true" />;
  if (mime.includes("zip") || mime.includes("archive") || mime.includes("compressed"))
    return <FileArchive className={cls} aria-hidden="true" />;
  if (mime.startsWith("text/") || mime === "application/pdf" || mime.includes("document"))
    return <FileText className={cls} aria-hidden="true" />;
  return <FileIcon className={cls} aria-hidden="true" />;
}

const btnBase =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 text-base font-medium";
const btnPrimary = `${btnBase} bg-[var(--accent)] text-[var(--on-accent)] hover:bg-[var(--accent-hover)] disabled:opacity-60`;
const btnSecondary = `${btnBase} border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface-alt)] disabled:opacity-60`;
const btnSmall =
  "inline-flex min-h-11 items-center justify-center rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--surface-alt)] disabled:opacity-60";
const inputCls =
  "min-h-11 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)]";

type DialogState =
  | { type: "createFolder" }
  | { type: "rename"; item: DriveItem }
  | { type: "move"; item: DriveItem }
  | { type: "confirmTrash"; item: DriveItem }
  | { type: "confirmDelete"; item: DriveItem }
  | { type: "confirmEmptyTrash" }
  | { type: "preview"; item: DriveItem }
  | { type: "download"; item: DriveItem }
  | null;

type UploadEntry = { name: string; state: "uploading" | "done" | "failed"; note?: string };

function parseShareHash(): { token: string; params: URLSearchParams } | null {
  const hash = window.location.hash;
  if (!hash.startsWith("#/s/")) return null;
  const rest = hash.slice(4);
  const amp = rest.indexOf("&");
  const token = amp === -1 ? rest : rest.slice(0, amp);
  const params = new URLSearchParams(amp === -1 ? "" : rest.slice(amp + 1));
  return token ? { token, params } : null;
}

export function App() {
  const [shareLink] = useState(parseShareHash);
  if (shareLink) return <ShareDownloadPage token={shareLink.token} params={shareLink.params} />;
  return <DriveApp />;
}

function DriveApp() {
  const queryClient = useQueryClient();
  const [showGuestUpload, setShowGuestUpload] = useState(false);
  const [view, setView] = useState<View>("files");
  const [folderId, setFolderId] = useState<number | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort>("name");
  const [dialog, setDialog] = useState<DialogState>(null);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [uploads, setUploads] = useState<UploadEntry[]>([]);
  const [dragOver, setDragOver] = useState(false);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);
  const firstRender = useRef(true);

  const drive = useQuery({
    queryKey: ["drive", view, folderId, search, sort],
    queryFn: () => api.listDrive({ view, folderId, search, sort }),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["drive"] });

  const announce = (msg: string) => {
    setErrorMsg("");
    setStatusMsg("");
    // Re-set on next frame so repeated identical messages are re-announced.
    requestAnimationFrame(() => setStatusMsg(msg));
  };
  const fail = (msg: string) => {
    setStatusMsg("");
    setErrorMsg("");
    requestAnimationFrame(() => setErrorMsg(msg));
  };
  const errorText = (e: unknown, fallback: string) =>
    e instanceof Error && e.message ? e.message : fallback;

  // Move focus to the page heading when the view or folder changes,
  // so keyboard and screen-reader users land at the top of the new content.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [view, folderId, search]);

  const openDialog = (next: DialogState, invoker: HTMLElement | null) => {
    invokerRef.current = invoker;
    setDialog(next);
  };
  const closeDialog = () => {
    setDialog(null);
    invokerRef.current?.focus();
  };

  const uploadMutation = useMutation({
    mutationFn: (args: {
      parentId: number | null;
      name: string;
      mimeType: string;
      dataBase64: string;
    }) => api.uploadFile(args),
    onError: () => {},
    onSettled: invalidate,
  });

  async function handleFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    const parentId = view === "files" && !search ? folderId : null;
    setUploads(list.map((f) => ({ name: f.name, state: "uploading" as const })));
    announce(`開始上傳 ${list.length} 個檔案。`);
    let done = 0;
    const failures: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const file = list[i];
      if (!file) continue;
      try {
        if (file.size > MAX_FILE_BYTES) {
          throw new Error(`「${file.name}」超過單檔 25 MB 上限，沒有上傳。`);
        }
        const { dataBase64, mimeType } = await fileToBase64(file);
        const result = await uploadMutation.mutateAsync({
          parentId,
          name: file.name,
          mimeType: file.type || mimeType,
          dataBase64,
        });
        done += 1;
        setUploads((prev) =>
          prev.map((u, idx) =>
            idx === i ? { name: result.name, state: "done" as const } : u,
          ),
        );
      } catch (e) {
        const note = errorText(e, `「${file.name}」上傳失敗，請再試一次。`);
        failures.push(note);
        setUploads((prev) =>
          prev.map((u, idx) => (idx === i ? { ...u, state: "failed" as const, note } : u)),
        );
      }
    }
    if (failures.length === 0) {
      announce(`上傳完成：${done} 個檔案已存入雲端硬碟。`);
    } else if (done > 0) {
      fail(`上傳完成 ${done} 個，失敗 ${failures.length} 個。${failures.join(" ")}`);
    } else {
      fail(failures.join(" "));
    }
  }

  const onFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) void handleFiles(e.target.files);
    e.target.value = "";
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    void handleFiles(e.dataTransfer.files);
  };

  const syncMutation = useMutation({
    mutationFn: () => api.refreshSync({}),
    onSuccess: ({ sync }) => {
      if (sync.status === "ok") announce("同步檢查完成：所有檔案都在，狀態正常。");
      else if (sync.status === "missing")
        fail(`同步檢查發現 ${sync.missingCount} 個檔案的內容遺失，請查看檔案清單。`);
      else fail("同步檢查失敗，請稍後再試。");
    },
    onError: (e) => fail(errorText(e, "同步檢查失敗，請稍後再試。")),
    onSettled: invalidate,
  });

  const externalSyncMutation = useMutation({
    mutationFn: () => api.requestExternalSync({}),
    onSuccess: ({ started }) => {
      if (started)
        announce(
          "已開始同步到雲端電腦的 my-drive 資料夾。同步不是即時的，完成後這裡的最後同步時間和磁碟容量會更新。",
        );
      else fail("同步沒有開始，請稍後再試。檔案仍安全存在雲端硬碟裡。");
    },
    onError: (e) => fail(errorText(e, "同步沒有開始，請稍後再試。")),
  });

  const restoreMutation = useMutation({
    mutationFn: (item: DriveItem) => api.restoreItem({ id: item.id }),
    onSuccess: (result) =>
      announce(
        result.restoredToRoot
          ? `已還原「${result.name}」到我的雲端硬碟。`
          : `已還原「${result.name}」。`,
      ),
    onError: (e) => fail(errorText(e, "還原失敗，請再試一次。")),
    onSettled: invalidate,
  });

  const data = drive.data;

  // Files uploaded before external sync existed have no exportable content
  // copy; re-read their bytes here (owner browser can fetch the blob URL)
  // and backfill so the hourly sync can export them.
  const backfillAttempted = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (!data?.authorized) return;
    const targets = data.backfillTargets.filter(
      (i) => !backfillAttempted.current.has(i.id),
    );
    if (targets.length === 0) return;
    for (const t of targets) backfillAttempted.current.add(t.id);
    void (async () => {
      let done = 0;
      for (const item of targets) {
        try {
          const res = await fetch(item.downloadUrl);
          if (!res.ok) continue;
          const blob = await res.blob();
          const { dataBase64 } = await fileToBase64(blob);
          await api.backfillContent({ id: item.id, dataBase64 });
          done += 1;
        } catch {
          // Leave it; export will explain a re-upload is needed.
        }
      }
      if (done > 0) {
        announce(`已補齊 ${done} 個舊檔案的同步內容，下一次同步會把它們寫到 my-drive。`);
        void invalidate();
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const stats = data?.stats;
  const sync = data?.sync;
  const usedPercent =
    stats && stats.quotaBytes > 0
      ? Math.min(100, Math.round((stats.usedBytes / stats.quotaBytes) * 100))
      : 0;

  const currentFolderName =
    data && data.breadcrumb.length > 1
      ? (data.breadcrumb[data.breadcrumb.length - 1]?.name ?? "我的雲端硬碟")
      : "我的雲端硬碟";
  const pageTitle = search
    ? `搜尋「${search}」的結果`
    : view === "trash"
      ? "垃圾桶"
      : view === "recent"
        ? "最近的檔案"
        : currentFolderName;

  const goView = (next: View) => {
    setSearch("");
    setSearchInput("");
    if (next === "files") setFolderId(null);
    setView(next);
  };
  const openFolder = (id: number | null) => {
    setSearch("");
    setSearchInput("");
    setView("files");
    setFolderId(id);
  };
  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    setSearch(searchInput.trim());
  };

  const syncText = !sync
    ? ""
    : sync.status === "never"
      ? "尚未檢查同步狀態。每小時會自動檢查一次，也可以現在手動檢查。"
      : sync.status === "ok"
        ? `已同步。最後檢查：${sync.lastCheckedAt ? formatDate(sync.lastCheckedAt) : ""}，所有檔案都在。`
        : sync.status === "missing"
          ? `注意：最後檢查 ${sync.lastCheckedAt ? formatDate(sync.lastCheckedAt) : ""} 發現 ${sync.missingCount} 個檔案內容遺失。`
          : `最後檢查 ${sync.lastCheckedAt ? formatDate(sync.lastCheckedAt) : ""} 失敗，請再檢查一次。`;

  if (data && !data.authorized) {
    return (
      <div className="h-dvh-safe overflow-y-auto bg-[var(--bg)] text-[var(--text)]">
        <a href="#main" className="skip-link">
          跳至主要內容
        </a>
        <main id="main" className="mx-auto w-full max-w-4xl px-4 pt-safe pb-40">
          <h1 className="pt-6 text-2xl font-bold">加密檔案分享</h1>
          <p className="mt-4">
            免登入上傳檔案，產生分享連結給收件者下載。檔案在你的瀏覽器裡先加密才上傳，
            伺服器只存密文，看不到檔名和內容；解密金鑰只放在分享連結裡，不會送到伺服器。
            你也看不到其他人的檔案。分享空間總量 10 GB，檔案到期自動刪除。
          </p>
          <GuestUpload />
          <SourceCodeFooter />
        </main>
      </div>
    );
  }

  if (showGuestUpload) {
    return (
      <div className="h-dvh-safe overflow-y-auto bg-[var(--bg)] text-[var(--text)]">
        <a href="#main" className="skip-link">
          跳至主要內容
        </a>
        <main id="main" className="mx-auto w-full max-w-4xl px-4 pt-safe pb-40">
          <h1 className="pt-6 text-2xl font-bold">加密檔案分享</h1>
          <p className="mt-4">
            上傳檔案產生分享連結，收件者免登入即可下載。檔案在瀏覽器端加密，
            伺服器只存密文；訪客檔案與你的雲端硬碟分開存放，你在這裡也看不到訪客檔案清單。
          </p>
          <GuestUpload />
          <button
            type="button"
            className={`${btnSecondary} mt-6`}
            onClick={() => setShowGuestUpload(false)}
          >
            回到我的雲端硬碟
          </button>
          <SourceCodeFooter />
        </main>
      </div>
    );
  }

  return (
    <div className="h-dvh-safe overflow-y-auto bg-[var(--bg)] text-[var(--text)]">
      <a href="#main" className="skip-link">
        跳至主要內容
      </a>
      <div className="mx-auto w-full max-w-4xl px-4 pb-24">
        <header className="pt-safe">
          <nav aria-label="主要檢視" className="flex flex-wrap gap-2 py-4">
            {(
              [
                ["files", "我的檔案"],
                ["recent", "最近的檔案"],
                ["trash", `垃圾桶${stats && stats.trashCount > 0 ? `（${stats.trashCount}）` : ""}`],
              ] as [View, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-current={view === value && !search ? "page" : undefined}
                onClick={() => goView(value)}
                className={
                  view === value && !search
                    ? btnPrimary
                    : btnSecondary
                }
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              className={btnSecondary}
              onClick={() => setShowGuestUpload(true)}
            >
              加密分享上傳
            </button>
          </nav>

          <form role="search" onSubmit={submitSearch} className="flex flex-wrap items-end gap-2">
            <div className="min-w-56 flex-1">
              <label htmlFor="drive-search" className="mb-1 block font-medium">
                搜尋檔案或資料夾
              </label>
              <input
                id="drive-search"
                {...FIELDS.listDrive.search}
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="輸入名稱關鍵字"
                className={inputCls}
              />
            </div>
            <button type="submit" className={btnPrimary}>
              <Search className="h-5 w-5" aria-hidden="true" />
              搜尋
            </button>
            {search && (
              <button
                type="button"
                className={btnSecondary}
                onClick={() => {
                  setSearch("");
                  setSearchInput("");
                }}
              >
                清除搜尋
              </button>
            )}
          </form>
        </header>

        <main id="main" className="pb-10">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="pt-6 text-2xl font-bold break-words"
          >
            {pageTitle}
          </h1>
          <p className="mt-3 rounded-[var(--radius)] border border-[var(--warning-text)] bg-[var(--warning-surface)] px-4 py-3 font-medium">
            提醒：這個雲端硬碟僅供暫存，重要檔案須另外備份，不要只放在這裡。
          </p>

          {/* Live regions: every dynamic result is announced. */}
          <div role="status" aria-live="polite" className="sr-only">
            {statusMsg}
          </div>
          {errorMsg && (
            <p
              role="alert"
              className="mt-4 rounded-[var(--radius)] border border-[var(--danger)] bg-[var(--danger-surface)] px-4 py-3"
            >
              {errorMsg}
            </p>
          )}
          {statusMsg && (
            <p aria-hidden="true" className="mt-4 text-[var(--dim)]">
              {statusMsg}
            </p>
          )}

          <section aria-labelledby="storage-heading" className="mt-6">
            <h2 id="storage-heading" className="text-lg font-semibold">
              儲存空間與同步狀態
            </h2>
            {drive.isPending ? (
              <p className="mt-2">載入中，請稍候。</p>
            ) : drive.isError ? (
              <div className="mt-2">
                <p role="alert">載入失敗，請檢查連線後再試。</p>
                <button type="button" className={`${btnSecondary} mt-2`} onClick={() => drive.refetch()}>
                  重新載入
                </button>
              </div>
            ) : stats && sync ? (
              <div className="mt-2 space-y-2">
                <div
                  role="progressbar"
                  aria-label="儲存空間使用量"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={usedPercent}
                  aria-valuetext={`已使用 ${formatBytes(stats.usedBytes)}，共 ${formatBytes(stats.quotaBytes)}，使用率 ${usedPercent}%`}
                  className="h-4 w-full overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)]"
                >
                  <div
                    className="h-full bg-[var(--accent)]"
                    style={{ width: `${usedPercent}%` }}
                  />
                </div>
                <p>
                  雲端硬碟配額：已使用 {formatBytes(stats.usedBytes)} /{" "}
                  {formatBytes(stats.quotaBytes)}（{usedPercent}%），共 {stats.fileCount}{" "}
                  個檔案、{stats.folderCount} 個資料夾。單一檔案上限{" "}
                  {formatBytes(stats.maxFileBytes)}。
                </p>
                {data.disk.totalBytes != null &&
                data.disk.usedBytes != null &&
                data.disk.freeBytes != null ? (
                  <p>
                    雲端電腦磁碟：總容量 {formatBytes(data.disk.totalBytes)}，已使用{" "}
                    {formatBytes(data.disk.usedBytes)}，剩餘{" "}
                    {formatBytes(data.disk.freeBytes)}
                    {data.disk.reportedAt
                      ? `（${formatDate(data.disk.reportedAt)} 實際查詢）`
                      : ""}
                    。
                  </p>
                ) : (
                  <p>
                    雲端電腦磁碟容量尚未取得；下一次同步完成後，這裡會顯示實際查詢的總容量、已使用與剩餘空間。
                  </p>
                )}
                <p>
                  檔案會單向同步成雲端電腦 my-drive 資料夾裡的真實檔案，每小時自動同步一次，不是即時同步。
                  {data.disk.lastExternalSyncAt
                    ? `最後同步時間：${formatDate(data.disk.lastExternalSyncAt)}。`
                    : "尚未完成第一次同步。"}
                  在這裡刪除的檔案，同步時會移到 my-drive 的 .trash，不會直接永久刪除。
                </p>
                <p className={sync.status === "missing" || sync.status === "error" ? "font-medium text-[var(--warning-text)]" : undefined}>
                  {syncText}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={btnPrimary}
                    disabled={externalSyncMutation.isPending}
                    onClick={() => externalSyncMutation.mutate()}
                  >
                    <RefreshCw className="h-5 w-5" aria-hidden="true" />
                    {externalSyncMutation.isPending ? "正在開始同步" : "立即同步到 my-drive"}
                  </button>
                  <button
                    type="button"
                    className={btnSecondary}
                    disabled={syncMutation.isPending}
                    onClick={() => syncMutation.mutate()}
                  >
                    {syncMutation.isPending ? "檢查中，請稍候" : "檢查檔案完整性"}
                  </button>
                </div>
              </div>
            ) : null}
          </section>

          {view !== "trash" && (
            <section aria-labelledby="actions-heading" className="mt-8">
              <h2 id="actions-heading" className="text-lg font-semibold">
                新增內容
              </h2>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}
                className={`mt-2 rounded-[var(--radius)] border-2 border-dashed p-4 ${
                  dragOver
                    ? "border-[var(--accent)] bg-[var(--surface-alt)]"
                    : "border-[var(--border)] bg-[var(--surface)]"
                }`}
              >
                <p>
                  把檔案拖放到這裡上傳，或使用下面的按鈕選擇檔案。
                  {view === "files" && !search
                    ? `檔案會存入「${currentFolderName}」。`
                    : "檔案會存入「我的雲端硬碟」。"}
                  單一檔案上限 25 MB，可一次選多個。
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={btnPrimary}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="h-5 w-5" aria-hidden="true" />
                    上傳檔案
                  </button>
                  <button
                    type="button"
                    className={btnSecondary}
                    onClick={(e) => openDialog({ type: "createFolder" }, e.currentTarget)}
                  >
                    <FolderPlus className="h-5 w-5" aria-hidden="true" />
                    新增資料夾
                  </button>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  aria-label="選擇要上傳的檔案"
                  className="sr-only"
                  onChange={onFileInput}
                />
              </div>
              {uploads.length > 0 && (
                <div className="mt-3">
                  <h3 className="font-semibold">上傳進度</h3>
                  <ul className="mt-1 space-y-1">
                    {uploads.map((u, i) => (
                      <li key={`${u.name}-${i}`}>
                        {u.name}：
                        {u.state === "uploading"
                          ? "上傳中"
                          : u.state === "done"
                            ? "上傳完成"
                            : `上傳失敗。${u.note ?? ""}`}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}

          {view === "files" && !search && data && data.breadcrumb.length > 1 && (
            <nav aria-label="麵包屑" className="mt-8">
              <ol className="flex flex-wrap items-center gap-1">
                {data.breadcrumb.map((crumb, i) => {
                  const isLast = i === data.breadcrumb.length - 1;
                  return (
                    <li key={`${crumb.id ?? "root"}-${i}`} className="flex items-center gap-1">
                      {i > 0 && <span aria-hidden="true">/</span>}
                      {isLast ? (
                        <span aria-current="page" className="px-2 py-2 font-semibold">
                          {crumb.name}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="min-h-11 rounded-[var(--radius)] px-2 py-2 font-medium text-[var(--accent)] underline"
                          onClick={() => openFolder(crumb.id)}
                        >
                          {crumb.name}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ol>
            </nav>
          )}

          <section aria-labelledby="list-heading" className="mt-8">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <h2 id="list-heading" className="text-lg font-semibold">
                {search
                  ? `搜尋結果：${data?.items.length ?? 0} 個項目`
                  : view === "trash"
                    ? `垃圾桶中的項目：${data?.items.length ?? 0} 個`
                    : view === "recent"
                      ? `最近更新的檔案：${data?.items.length ?? 0} 個`
                      : `「${currentFolderName}」中的項目：${data?.items.length ?? 0} 個`}
              </h2>
              {view === "files" && (
                <div>
                  <label htmlFor="sort-select" className="mb-1 block font-medium">
                    排序方式
                  </label>
                  <select
                    id="sort-select"
                    value={sort}
                    onChange={(e) => setSort(e.target.value as Sort)}
                    className={inputCls}
                  >
                    <option value="name">名稱</option>
                    <option value="date">修改日期（新到舊）</option>
                    <option value="size">大小（大到小）</option>
                  </select>
                </div>
              )}
              {view === "trash" && data && data.items.length > 0 && (
                <button
                  type="button"
                  className={btnSecondary}
                  onClick={(e) => openDialog({ type: "confirmEmptyTrash" }, e.currentTarget)}
                >
                  <Trash2 className="h-5 w-5" aria-hidden="true" />
                  清空垃圾桶
                </button>
              )}
            </div>

            {drive.isPending ? (
              <p className="mt-4">載入中，請稍候。</p>
            ) : !data || data.items.length === 0 ? (
              <p className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-6">
                {search
                  ? `找不到名稱包含「${search}」的檔案或資料夾。請換個關鍵字，或清除搜尋查看全部檔案。`
                  : view === "trash"
                    ? "垃圾桶是空的。刪除的檔案會先移到這裡，還原或永久刪除前都會保留。"
                    : view === "recent"
                      ? "還沒有任何檔案。使用上面的「上傳檔案」按鈕加入第一個檔案。"
                      : "這個資料夾是空的。使用上面的「上傳檔案」或「新增資料夾」開始整理。"}
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                {data.items.map((item) => (
                  <li key={item.id} className="px-4 py-3">
                    <div className="flex items-start gap-3">
                      <ItemIcon item={item} />
                      <div className="min-w-0 flex-1">
                        {item.kind === "folder" && view !== "trash" ? (
                          <button
                            type="button"
                            onClick={() => openFolder(item.id)}
                            aria-label={`開啟資料夾「${item.name}」，內含 ${item.childCount} 個項目`}
                            className="min-h-11 text-left text-base font-semibold break-words text-[var(--accent)] underline"
                          >
                            {item.name}
                          </button>
                        ) : (
                          <p className="py-2 font-semibold break-words">{item.name}</p>
                        )}
                        <p className="text-sm text-[var(--dim)]">
                          {kindLabel(item)}
                          {item.kind === "folder"
                            ? `，內含 ${item.childCount} 個項目`
                            : `，${formatBytes(item.sizeBytes)}`}
                          ，修改於 {formatDate(item.updatedAt)}
                          {view === "trash" && item.trashedAt
                            ? `，刪除於 ${formatDate(item.trashedAt)}`
                            : ""}
                        </p>
                        {(search || view === "recent") && (
                          <p className="text-sm text-[var(--dim)]">位置：{item.path}</p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-2">
                          {view === "trash" ? (
                            <>
                              <button
                                type="button"
                                className={btnSmall}
                                disabled={restoreMutation.isPending}
                                onClick={() => restoreMutation.mutate(item)}
                                aria-label={`還原「${item.name}」`}
                              >
                                還原
                              </button>
                              <button
                                type="button"
                                className={btnSmall}
                                onClick={(e) =>
                                  openDialog({ type: "confirmDelete", item }, e.currentTarget)
                                }
                                aria-label={`永久刪除「${item.name}」`}
                              >
                                永久刪除
                              </button>
                            </>
                          ) : (
                            <>
                              {item.kind === "file" && (
                                <>
                                  <button
                                    type="button"
                                    className={btnSmall}
                                    onClick={(e) =>
                                      openDialog({ type: "preview", item }, e.currentTarget)
                                    }
                                    aria-label={`預覽「${item.name}」`}
                                  >
                                    預覽
                                  </button>
                                  <button
                                    type="button"
                                    className={btnSmall}
                                    onClick={(e) =>
                                      openDialog({ type: "download", item }, e.currentTarget)
                                    }
                                    aria-label={`下載「${item.name}」，${formatBytes(item.sizeBytes)}`}
                                  >
                                    下載
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                className={btnSmall}
                                onClick={(e) =>
                                  openDialog({ type: "rename", item }, e.currentTarget)
                                }
                                aria-label={`重新命名「${item.name}」`}
                              >
                                重新命名
                              </button>
                              <button
                                type="button"
                                className={btnSmall}
                                onClick={(e) =>
                                  openDialog({ type: "move", item }, e.currentTarget)
                                }
                                aria-label={`移動「${item.name}」到其他資料夾`}
                              >
                                移動
                              </button>
                              <button
                                type="button"
                                className={btnSmall}
                                onClick={(e) =>
                                  openDialog({ type: "confirmTrash", item }, e.currentTarget)
                                }
                                aria-label={`把「${item.name}」移到垃圾桶`}
                              >
                                移到垃圾桶
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </main>
      </div>

      {dialog && data && (
        <DriveDialog
          dialog={dialog}
          folders={data.folders}
          currentFolderId={view === "files" && !search ? folderId : null}
          currentFolderName={currentFolderName}
          onClose={closeDialog}
          announce={announce}
          invalidate={invalidate}
        />
      )}
    </div>
  );
}

function DriveDialog({
  dialog,
  folders,
  currentFolderId,
  currentFolderName,
  onClose,
  announce,
  invalidate,
}: {
  dialog: NonNullable<DialogState>;
  folders: Drive["folders"];
  currentFolderId: number | null;
  currentFolderName: string;
  onClose: () => void;
  announce: (msg: string) => void;
  invalidate: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(
    dialog.type === "rename" ? dialog.item.name : "",
  );
  const [nameError, setNameError] = useState("");
  const [moveTarget, setMoveTarget] = useState<string>(
    dialog.type === "move"
      ? dialog.item.parentId == null
        ? "root"
        : String(dialog.item.parentId)
      : "root",
  );
  const [dialogError, setDialogError] = useState("");
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [textError, setTextError] = useState("");
  const [showDownload, setShowDownload] = useState(false);

  useEffect(() => {
    const el = dialogRef.current;
    if (el && !el.open) el.showModal();
  }, []);

  const previewItem = dialog.type === "preview" ? dialog.item : null;
  useEffect(() => {
    if (!previewItem?.downloadUrl) return;
    const mime = previewItem.mimeType ?? "";
    if (!mime.startsWith("text/") && mime !== "application/json") return;
    let cancelled = false;
    fetch(previewItem.downloadUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error("fetch failed");
        const text = await res.text();
        if (!cancelled) setTextPreview(text.slice(0, 200_000));
      })
      .catch(() => {
        if (!cancelled) setTextError("文字內容載入失敗，請改用下載開啟這個檔案。");
      });
    return () => {
      cancelled = true;
    };
  }, [previewItem]);

  const close = () => dialogRef.current?.close();
  const focusListHeading = () => {
    const heading = document.getElementById("list-heading");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus();
  };
  const errText = (e: unknown, fallback: string) =>
    e instanceof Error && e.message ? e.message : fallback;

  const createFolder = useMutation({
    mutationFn: () => api.createFolder({ parentId: currentFolderId, name: name.trim() }),
    onSuccess: (result) => {
      close();
      announce(`已在「${currentFolderName}」建立資料夾「${result.name}」。`);
    },
    onError: (e) => setDialogError(errText(e, "建立資料夾失敗，請再試一次。")),
    onSettled: invalidate,
  });
  const rename = useMutation({
    mutationFn: () =>
      dialog.type === "rename"
        ? api.renameItem({ id: dialog.item.id, name: name.trim() })
        : Promise.reject(new Error("狀態錯誤")),
    onSuccess: (result) => {
      close();
      announce(`已重新命名為「${result.name}」。`);
    },
    onError: (e) => setDialogError(errText(e, "重新命名失敗，請再試一次。")),
    onSettled: invalidate,
  });
  const move = useMutation({
    mutationFn: () =>
      dialog.type === "move"
        ? api.moveItem({
            id: dialog.item.id,
            newParentId: moveTarget === "root" ? null : Number(moveTarget),
          })
        : Promise.reject(new Error("狀態錯誤")),
    onSuccess: (result) => {
      const target = folders.find(
        (f) => (f.id == null ? "root" : String(f.id)) === moveTarget,
      );
      close();
      announce(`已把「${result.name}」移到「${target?.path ?? "我的雲端硬碟"}」。`);
    },
    onError: (e) => setDialogError(errText(e, "移動失敗，請再試一次。")),
    onSettled: invalidate,
  });
  const trash = useMutation({
    mutationFn: () =>
      dialog.type === "confirmTrash"
        ? api.trashItem({ id: dialog.item.id })
        : Promise.reject(new Error("狀態錯誤")),
    onSuccess: (result) => {
      close();
      announce(
        result.affected > 1
          ? `已把「${result.name}」和裡面的 ${result.affected - 1} 個項目移到垃圾桶。`
          : `已把「${result.name}」移到垃圾桶。`,
      );
      requestAnimationFrame(focusListHeading);
    },
    onError: (e) => setDialogError(errText(e, "移到垃圾桶失敗，請再試一次。")),
    onSettled: invalidate,
  });
  const deleteForever = useMutation({
    mutationFn: () =>
      dialog.type === "confirmDelete"
        ? api.deleteForever({ id: dialog.item.id })
        : Promise.reject(new Error("狀態錯誤")),
    onSuccess: (result) => {
      close();
      announce(`已永久刪除「${result.name}」，無法復原。`);
      requestAnimationFrame(focusListHeading);
    },
    onError: (e) => setDialogError(errText(e, "永久刪除失敗，請再試一次。")),
    onSettled: invalidate,
  });
  const emptyTrash = useMutation({
    mutationFn: () => api.emptyTrash({}),
    onSuccess: (result) => {
      close();
      announce(
        `垃圾桶已清空，永久刪除了 ${result.deleted} 個項目，釋放 ${formatBytes(result.freedBytes)}。`,
      );
      requestAnimationFrame(focusListHeading);
    },
    onError: (e) => setDialogError(errText(e, "清空垃圾桶失敗，請再試一次。")),
    onSettled: invalidate,
  });

  const busy =
    createFolder.isPending ||
    rename.isPending ||
    move.isPending ||
    trash.isPending ||
    deleteForever.isPending ||
    emptyTrash.isPending;

  const submitName = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setNameError("請輸入名稱，不能空白。");
      return;
    }
    setNameError("");
    setDialogError("");
    if (dialog.type === "createFolder") createFolder.mutate();
    else if (dialog.type === "rename") rename.mutate();
  };

  let title = "";
  let body: ReactNode = null;

  if (dialog.type === "createFolder" || dialog.type === "rename") {
    title =
      dialog.type === "createFolder"
        ? `在「${currentFolderName}」新增資料夾`
        : `重新命名「${dialog.item.name}」`;
    body = (
      <form onSubmit={submitName} noValidate>
        <label htmlFor="dialog-name" className="mb-1 block font-medium">
          {dialog.type === "createFolder" ? "資料夾名稱" : "新名稱"}
        </label>
        <input
          id="dialog-name"
          {...FIELDS.createFolder.name}
          type="text"
          value={name}
          autoFocus
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? "dialog-name-error" : undefined}
          onChange={(e) => setName(e.target.value)}
          className={inputCls}
        />
        {nameError && (
          <p id="dialog-name-error" role="alert" className="mt-1 font-medium text-[var(--danger)]">
            {nameError}
          </p>
        )}
        <DialogButtons
          submitLabel={dialog.type === "createFolder" ? "建立資料夾" : "儲存新名稱"}
          busy={busy}
          onCancel={close}
        />
      </form>
    );
  } else if (dialog.type === "move") {
    title = `移動「${dialog.item.name}」`;
    body = (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setDialogError("");
          move.mutate();
        }}
      >
        <label htmlFor="dialog-move-target" className="mb-1 block font-medium">
          目的地資料夾
        </label>
        <select
          id="dialog-move-target"
          value={moveTarget}
          autoFocus
          onChange={(e) => setMoveTarget(e.target.value)}
          className={inputCls}
        >
          {folders
            .filter((f) => f.id !== dialog.item.id)
            .map((f) => (
              <option key={f.id ?? "root"} value={f.id == null ? "root" : String(f.id)}>
                {f.path}
              </option>
            ))}
        </select>
        <DialogButtons submitLabel="移動到這裡" busy={busy} onCancel={close} />
      </form>
    );
  } else if (
    dialog.type === "confirmTrash" ||
    dialog.type === "confirmDelete" ||
    dialog.type === "confirmEmptyTrash"
  ) {
    const isTrash = dialog.type === "confirmTrash";
    title =
      dialog.type === "confirmEmptyTrash"
        ? "清空垃圾桶"
        : isTrash
          ? `把「${dialog.item.name}」移到垃圾桶`
          : `永久刪除「${dialog.item.name}」`;
    body = (
      <div>
        <p>
          {dialog.type === "confirmEmptyTrash"
            ? "垃圾桶裡的所有檔案和資料夾都會被永久刪除，釋放的空間無法復原。確定要清空嗎？"
            : isTrash
              ? dialog.item.kind === "folder"
                ? `「${dialog.item.name}」和裡面的所有項目都會移到垃圾桶，之後可以還原。確定嗎？`
                : `「${dialog.item.name}」會移到垃圾桶，之後可以還原。確定嗎？`
              : `「${dialog.item.name}」會被永久刪除，無法復原。確定嗎？`}
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <button type="button" autoFocus className={btnSecondary} onClick={close} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className={`${btnBase} bg-[var(--danger)] text-[var(--on-danger)] disabled:opacity-60`}
            disabled={busy}
            onClick={() => {
              setDialogError("");
              if (dialog.type === "confirmTrash") trash.mutate();
              else if (dialog.type === "confirmDelete") deleteForever.mutate();
              else emptyTrash.mutate();
            }}
          >
            {busy
              ? "處理中，請稍候"
              : dialog.type === "confirmEmptyTrash"
                ? "確定清空垃圾桶"
                : isTrash
                  ? "確定移到垃圾桶"
                  : "確定永久刪除"}
          </button>
        </div>
      </div>
    );
  } else if (dialog.type === "preview") {
    const item = dialog.item;
    const mime = item.mimeType ?? "";
    title = `預覽「${item.name}」`;
    body = (
      <div>
        <p className="text-sm text-[var(--dim)]">
          {kindLabel(item)}，{formatBytes(item.sizeBytes)}，修改於 {formatDate(item.updatedAt)}，
          位置：{item.path}
        </p>
        <div className="mt-4">
          {!item.downloadUrl ? (
            <p role="alert">這個檔案的內容目前無法取得，請稍後再試，或使用同步檢查確認狀態。</p>
          ) : mime.startsWith("image/") ? (
            <img
              src={item.downloadUrl}
              alt={`圖片檔案「${item.name}」的預覽`}
              className="max-h-[60vh] w-full object-contain"
            />
          ) : mime === "application/pdf" ? (
            <PdfViewer
              src={item.downloadUrl}
              ariaLabel={`PDF 檔案「${item.name}」`}
              labels={{
                loading: "PDF 載入中，請稍候。",
                loadError: "PDF 載入失敗，請改用下載開啟。",
                pageError: "這一頁顯示失敗，請換頁或改用下載開啟。",
                previousPage: "上一頁",
                nextPage: "下一頁",
                pageIndicator: (page, total) => `第 ${page} 頁，共 ${total} 頁`,
                navigationAriaLabel: "PDF 頁面導覽",
                pageAriaLabel: (page, total) => `PDF 第 ${page} 頁，共 ${total} 頁`,
              }}
              className="max-h-[65vh] overflow-auto"
            />
          ) : mime.startsWith("audio/") ? (
            <audio controls src={item.downloadUrl} aria-label={`播放音訊「${item.name}」`} className="w-full" />
          ) : mime.startsWith("video/") ? (
            <video controls src={item.downloadUrl} aria-label={`播放影片「${item.name}」`} className="max-h-[60vh] w-full" />
          ) : mime.startsWith("text/") || mime === "application/json" ? (
            textError ? (
              <p role="alert">{textError}</p>
            ) : textPreview === null ? (
              <p>文字內容載入中，請稍候。</p>
            ) : (
              <pre className="max-h-[55vh] overflow-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 whitespace-pre-wrap break-words">
                {textPreview}
              </pre>
            )
          ) : (
            <p>這種檔案格式無法直接預覽，請下載後用其他程式開啟。</p>
          )}
        </div>
        {showDownload ? (
          <div>
            <DownloadPrep item={item} announce={announce} />
            <div className="mt-5">
              <button type="button" className={btnSecondary} onClick={close}>
                關閉預覽
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-5 flex flex-wrap gap-2">
            <button
              type="button"
              className={btnPrimary}
              onClick={() => setShowDownload(true)}
              aria-label={`下載「${item.name}」，${formatBytes(item.sizeBytes)}`}
            >
              下載這個檔案
            </button>
            <button type="button" autoFocus className={btnSecondary} onClick={close}>
              關閉預覽
            </button>
          </div>
        )}
      </div>
    );
  } else if (dialog.type === "download") {
    title = `下載「${dialog.item.name}」`;
    body = (
      <div>
        <DownloadPrep item={dialog.item} announce={announce} />
        <div className="mt-5">
          <button type="button" className={btnSecondary} onClick={close}>
            取消下載
          </button>
        </div>
      </div>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="dialog-title"
      onClose={onClose}
      className="w-[min(92vw,38rem)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 text-[var(--text)]"
    >
      <h2 id="dialog-title" className="text-xl font-bold break-words">
        {title}
      </h2>
      {dialogError && (
        <p
          role="alert"
          className="mt-3 rounded-[var(--radius)] border border-[var(--danger)] bg-[var(--danger-surface)] px-3 py-2"
        >
          {dialogError}
        </p>
      )}
      <div className="mt-4">{body}</div>
    </dialog>
  );
}

function DialogButtons({
  submitLabel,
  busy,
  onCancel,
}: {
  submitLabel: string;
  busy: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="mt-5 flex flex-wrap gap-2">
      <button type="submit" className={btnPrimary} disabled={busy}>
        {busy ? "處理中，請稍候" : submitLabel}
      </button>
      <button type="button" className={btnSecondary} onClick={onCancel} disabled={busy}>
        取消
      </button>
    </div>
  );
}

/**
 * Download preparation: fetch the bytes first and show progress, then let
 * the user click the real download button themselves. Never auto-click a
 * hidden link: the Muse in-app webview silently blocks that, which looks
 * like nothing happened.
 */
function DownloadPrep({
  item,
  announce,
}: {
  item: DriveItem;
  announce: (msg: string) => void;
}) {
  const [state, setState] = useState<"preparing" | "ready" | "failed">("preparing");
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [shareNote, setShareNote] = useState("");

  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;
    if (!item.downloadUrl) {
      setState("failed");
      return;
    }
    fetch(item.downloadUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error("fetch failed");
        const blob = await res.blob();
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
        setFile(
          new File([blob], item.name, {
            type: item.mimeType ?? blob.type ?? "application/octet-stream",
          }),
        );
        setState("ready");
        announce(`「${item.name}」已準備好，請點「下載檔案」按鈕。`);
      })
      .catch(() => {
        if (!cancelled) setState("failed");
      });
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
    // item identity is stable for the lifetime of the dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);

  const canShareFile =
    file !== null &&
    typeof navigator !== "undefined" &&
    "canShare" in navigator &&
    navigator.canShare({ files: [file] });

  const saveToDevice = async () => {
    if (!file) return;
    try {
      await navigator.share({ files: [file], title: item.name });
      setShareNote("已開啟系統儲存面板，請選擇儲存位置。");
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        setShareNote("已取消儲存。也可以改用「下載檔案」按鈕。");
      } else {
        setShareNote("系統儲存面板開啟失敗，請改用「下載檔案」按鈕。");
      }
    }
  };

  if (state === "preparing") {
    return (
      <div className="mt-4">
        <p role="status">正在準備「{item.name}」（{formatBytes(item.sizeBytes)}），請稍候。</p>
        <div
          role="progressbar"
          aria-label={`準備下載「${item.name}」`}
          aria-valuetext="準備中"
          className="mt-2 h-4 w-full overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)]"
        >
          <div className="h-full w-1/2 animate-pulse bg-[var(--accent)]" />
        </div>
      </div>
    );
  }
  if (state === "failed" || !objectUrl) {
    return (
      <div className="mt-4">
        <p role="alert">
          「{item.name}」準備失敗，可能是連線問題。你可以關閉後再試一次
          {item.downloadUrl ? "，或直接點下面的連結開啟檔案" : ""}。
        </p>
        {item.downloadUrl && (
          <a
            href={item.downloadUrl}
            download={item.name}
            className={`${btnPrimary} mt-3`}
            aria-label={`直接下載「${item.name}」`}
          >
            直接下載檔案
          </a>
        )}
      </div>
    );
  }
  return (
    <div className="mt-4">
      <p role="status">
        「{item.name}」（{formatBytes(item.sizeBytes)}）已準備好。請親手點下面的按鈕下載。
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <a
          href={objectUrl}
          download={item.name}
          autoFocus
          className={btnPrimary}
          aria-label={`下載檔案「${item.name}」`}
        >
          下載檔案
        </a>
        {canShareFile && (
          <button
            type="button"
            className={btnSecondary}
            onClick={() => void saveToDevice()}
            aria-label={`儲存「${item.name}」到裝置`}
          >
            儲存到裝置
          </button>
        )}
      </div>
      {shareNote && (
        <p role="status" className="mt-2">
          {shareNote}
        </p>
      )}
    </div>
  );
}


function SourceCodeFooter() {
  return (
    <footer className="mt-10 border-t border-[var(--border)] pt-4">
      <p>
        本服務原始碼（GPL-2.0）GitHub repo：{" "}
        <a
          href="https://github.com/keyang556/muse-cloud-drive"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-[var(--accent)] underline"
        >
          GitHub：keyang556/muse-cloud-drive
        </a>
        ，可自行驗證檔案在瀏覽器端加密、伺服器只存密文。
      </p>
    </footer>
  );
}

// ---- End-to-end encrypted guest shares (WebCrypto, AES-256-GCM) ----
// Plaintext package: 4-byte big-endian metadata length + metadata JSON
// ({name, mime}) + file bytes, so the filename is encrypted too.
// The file key travels only in the link fragment; with a password it is
// wrapped by a PBKDF2-derived key and the password never leaves the device.

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlToBytes(text: string): Uint8Array {
  const b64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const PBKDF2_ITERATIONS = 310_000;

async function deriveWrappingKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function encryptShare(
  file: File,
  password: string,
): Promise<{ ciphertextBase64: string; fragment: string; manageProofHash: string }> {
  const fileKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  const meta = new TextEncoder().encode(
    JSON.stringify({ name: file.name, mime: file.type || "application/octet-stream" }),
  );
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const plain = new Uint8Array(4 + meta.length + fileBytes.length);
  new DataView(plain.buffer).setUint32(0, meta.length);
  plain.set(meta, 4);
  plain.set(fileBytes, 4 + meta.length);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, fileKey, plain as BufferSource),
  );
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv);
  packed.set(cipher, iv.length);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", fileKey));
  let fragment: string;
  if (password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const wrapIv = crypto.getRandomValues(new Uint8Array(12));
    const kek = await deriveWrappingKey(password, salt);
    const wrapped = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapIv as BufferSource }, kek, rawKey as BufferSource),
    );
    fragment = `w=${bytesToBase64Url(wrapped)}&s=${bytesToBase64Url(salt)}&wi=${bytesToBase64Url(wrapIv)}`;
  } else {
    fragment = `k=${bytesToBase64Url(rawKey)}`;
  }
  const proof = await sha256HexOf(rawKey);
  const manageProofHash = await sha256HexOf(new TextEncoder().encode(proof));
  return { ciphertextBase64: bytesToBase64(packed), fragment, manageProofHash };
}

async function unwrapFileKey(
  params: URLSearchParams,
  password: string,
): Promise<{ key: CryptoKey; proof: string }> {
  let rawKey: Uint8Array;
  const wrapped = params.get("w");
  if (wrapped) {
    const salt = base64UrlToBytes(params.get("s") ?? "");
    const wrapIv = base64UrlToBytes(params.get("wi") ?? "");
    const kek = await deriveWrappingKey(password, salt);
    // Throws when the password is wrong, before any download is consumed.
    rawKey = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: wrapIv as BufferSource },
        kek,
        base64UrlToBytes(wrapped) as BufferSource,
      ),
    );
  } else {
    rawKey = base64UrlToBytes(params.get("k") ?? "");
  }
  const key = await crypto.subtle.importKey("raw", rawKey as BufferSource, "AES-GCM", false, [
    "decrypt",
  ]);
  return { key, proof: await sha256HexOf(rawKey) };
}

async function decryptShare(
  ciphertextBase64: string,
  key: CryptoKey,
): Promise<{ name: string; mime: string; bytes: Uint8Array }> {
  const packed = base64ToBytes(ciphertextBase64);
  const iv = packed.subarray(0, 12);
  const cipher = packed.subarray(12);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, cipher as BufferSource),
  );
  const metaLength = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
  const meta = JSON.parse(
    new TextDecoder().decode(plain.subarray(4, 4 + metaLength)),
  ) as { name: string; mime: string };
  return { name: meta.name, mime: meta.mime, bytes: plain.subarray(4 + metaLength) };
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  describedBy,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  describedBy?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          type={visible ? "text" : "password"}
          value={value}
          autoComplete={autoComplete}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          className={inputCls}
        />
        <button
          type="button"
          className={btnSecondary}
          aria-pressed={visible}
          aria-label={visible ? `隱藏${label}` : `顯示${label}`}
          onClick={() => setVisible((v) => !v)}
        >
          {visible ? "隱藏" : "顯示"}
        </button>
      </div>
    </div>
  );
}

function GuestUpload() {
  const [file, setFile] = useState<File | null>(null);
  const [expiresDays, setExpiresDays] = useState<1 | 7 | 30>(7);
  const [maxDownloads, setMaxDownloads] = useState<1 | 5 | 10>(5);
  const [password, setPassword] = useState("");
  const [state, setState] = useState<"idle" | "working" | "done">("idle");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [link, setLink] = useState("");
  const [linkInfo, setLinkInfo] = useState("");
  const linkRef = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (!file) {
      setError("請先選擇要分享的檔案。");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError(`「${file.name}」超過單檔 25 MB 上限，沒有上傳。`);
      return;
    }
    setState("working");
    setStatus(`正在加密「${file.name}」，請稍候。`);
    try {
      const { ciphertextBase64, fragment, manageProofHash } = await encryptShare(file, password);
      setStatus("加密完成，正在上傳密文，請稍候。");
      const result = await api.createShare({
        ciphertextBase64,
        expiresDays,
        maxDownloads,
        hasPassword: password.length > 0,
        manageProofHash,
      });
      const base = window.location.href.split("#")[0];
      setLink(`${base}#/s/${result.token}&${fragment}`);
      setLinkInfo(
        `連結有效至 ${formatDate(result.expiresAt)}，最多下載 ${result.maxDownloads} 次，到期或次數用完自動刪除。`,
      );
      setState("done");
      setStatus(
        password
          ? "分享連結已產生。請把連結和密碼分開傳給收件者，密碼不要和連結放在同一則訊息。"
          : "分享連結已產生。連結裡含有解密金鑰，拿到連結的人就能下載，請只傳給收件者。",
      );
      requestAnimationFrame(() => linkRef.current?.select());
    } catch (err) {
      setState("idle");
      setStatus("");
      setError(err instanceof Error && err.message ? err.message : "上傳失敗，請再試一次。");
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setStatus("分享連結已複製到剪貼簿。");
    } catch {
      linkRef.current?.select();
      setStatus("無法自動複製，連結已選取，請手動複製。");
    }
  };

  return (
    <section aria-labelledby="guest-upload-heading" className="mt-4">
      <h2 id="guest-upload-heading" className="text-lg font-semibold">
        上傳檔案產生分享連結
      </h2>
      <form onSubmit={submit} className="mt-3 space-y-3">
        <div>
          <label htmlFor="share-file" className="mb-1 block font-medium">
            選擇檔案（單檔上限 25 MB）
          </label>
          <input
            id="share-file"
            type="file"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className={inputCls}
          />
          {file && (
            <p className="mt-1 text-sm text-[var(--dim)]">
              已選擇「{file.name}」，{formatBytes(file.size)}。檔名會一併加密，伺服器看不到。
            </p>
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="share-expiry" className="mb-1 block font-medium">
              有效期限
            </label>
            <select
              id="share-expiry"
              value={expiresDays}
              onChange={(e) => setExpiresDays(Number(e.target.value) as 1 | 7 | 30)}
              className={inputCls}
            >
              <option value={1}>1 天</option>
              <option value={7}>7 天</option>
              <option value={30}>30 天</option>
            </select>
          </div>
          <div>
            <label htmlFor="share-downloads" className="mb-1 block font-medium">
              最多下載次數
            </label>
            <select
              id="share-downloads"
              value={maxDownloads}
              onChange={(e) => setMaxDownloads(Number(e.target.value) as 1 | 5 | 10)}
              className={inputCls}
            >
              <option value={1}>1 次</option>
              <option value={5}>5 次</option>
              <option value={10}>10 次</option>
            </select>
          </div>
        </div>
        <PasswordField
          id="share-password"
          label="下載密碼（可選）"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          describedBy="share-password-hint"
        />
        <p id="share-password-hint" className="text-sm text-[var(--dim)]">
          設定後，收件者必須輸入密碼才能解密。密碼只在瀏覽器裡使用，不會送到伺服器；
          請把密碼和連結分開傳送。留空則拿到連結的人就能下載。
        </p>
        {error && (
          <p
            role="alert"
            className="rounded-[var(--radius)] border border-[var(--danger)] bg-[var(--danger-surface)] px-4 py-3"
          >
            {error}
          </p>
        )}
        <div role="status" aria-live="polite">
          {status && <p>{status}</p>}
          {state === "working" && (
            <div
              role="progressbar"
              aria-label="加密與上傳進度"
              aria-valuetext="處理中"
              className="mt-2 h-4 w-full overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)]"
            >
              <div className="h-full w-1/2 animate-pulse bg-[var(--accent)]" />
            </div>
          )}
        </div>
        <button type="submit" className={btnPrimary} disabled={state === "working"}>
          {state === "working" ? "加密上傳中，請稍候" : "加密並產生分享連結"}
        </button>
      </form>
      {state === "done" && link && (
        <div className="mt-6">
          <label htmlFor="share-link" className="mb-1 block font-medium">
            分享連結（含有解密金鑰，請妥善保管）
          </label>
          <div className="flex flex-wrap gap-2">
            <input
              id="share-link"
              ref={linkRef}
              type="text"
              readOnly
              value={link}
              className={`${inputCls} min-w-64 flex-1`}
            />
            <button type="button" className={btnPrimary} onClick={() => void copyLink()}>
              複製連結
            </button>
          </div>
          <p className="mt-2">{linkInfo}</p>
        </div>
      )}
    </section>
  );
}

function ShareDownloadPage({ token, params }: { token: string; params: URLSearchParams }) {
  const needsPassword = params.has("w");
  const [password, setPassword] = useState("");
  const [state, setState] = useState<
    "loading" | "ready" | "actions" | "working" | "done" | "gone" | "deleted"
  >("loading");
  const [info, setInfo] = useState<ApiResponse<typeof api, "getShareInfo"> | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [download, setDownload] = useState<{ name: string; url: string; size: number } | null>(
    null,
  );
  const [unlocked, setUnlocked] = useState<{ key: CryptoKey; proof: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [extendDays, setExtendDays] = useState<1 | 7 | 30>(7);
  const [busyAction, setBusyAction] = useState("");

  useEffect(() => {
    let cancelled = false;
    api
      .getShareInfo({ token })
      .then(async (result) => {
        if (cancelled) return;
        setInfo(result);
        if (result.status !== "ok") {
          setState("gone");
          return;
        }
        if (!needsPassword) {
          try {
            setUnlocked(await unwrapFileKey(params, ""));
            if (!cancelled) setState("actions");
          } catch {
            if (!cancelled) {
              setState("gone");
              setError("這個分享連結不完整，缺少解密金鑰。請向傳送者重新索取完整連結。");
            }
          }
        } else {
          setState("ready");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState("gone");
          setError("無法確認這個分享連結，請檢查連線後重新整理。");
        }
      });
    return () => {
      cancelled = true;
    };
    // params identity is stable for the page lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const goneText =
    info?.status === "expired"
      ? "這個分享連結已到期，檔案已被刪除。"
      : info?.status === "exhausted"
        ? "這個分享連結的下載次數已用完，檔案已被刪除。"
        : "找不到這個分享連結，可能已到期、次數用完，或連結不完整。請向傳送者確認。";

  const verifyPassword = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (!password) {
      setError("請輸入下載密碼。");
      return;
    }
    setBusyAction("verify");
    setStatus("正在確認密碼，請稍候。");
    try {
      const result = await unwrapFileKey(params, password);
      setUnlocked(result);
      setState("actions");
      setStatus("密碼正確。你可以選擇下載、刪除，或延長儲存期限。");
    } catch {
      setStatus("");
      setError("密碼不正確，無法解密。請確認密碼後再試，下載次數沒有被扣除。");
    } finally {
      setBusyAction("");
    }
  };

  const startDownload = async () => {
    if (!unlocked) return;
    setError("");
    setState("working");
    setStatus("正在下載並解密，請稍候。");
    try {
      const result = await api.downloadShare({ token });
      if (result.status !== "ok" || !result.ciphertextBase64) {
        setState("gone");
        setInfo((prev) => (prev ? { ...prev, status: result.status } : prev));
        return;
      }
      const decrypted = await decryptShare(result.ciphertextBase64, unlocked.key);
      const blob = new Blob([decrypted.bytes as BlobPart], { type: decrypted.mime });
      setDownload({
        name: decrypted.name,
        url: URL.createObjectURL(blob),
        size: decrypted.bytes.length,
      });
      setState("done");
      setStatus(
        `解密完成：「${decrypted.name}」（${formatBytes(decrypted.bytes.length)}）。請點「下載檔案」按鈕儲存。` +
          (result.downloadsRemaining != null
            ? `這個連結還可以下載 ${result.downloadsRemaining} 次。`
            : ""),
      );
    } catch {
      setState("actions");
      setStatus("");
      setError("下載或解密失敗，請再試一次。若連結已損壞，請向傳送者重新索取。");
    }
  };

  const doDelete = async () => {
    if (!unlocked) return;
    setError("");
    setBusyAction("delete");
    try {
      await api.deleteShare({ token, proof: unlocked.proof });
      setState("deleted");
      setStatus("分享已刪除，連結立即失效，檔案已從伺服器移除。");
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "刪除失敗，請再試一次。");
    } finally {
      setBusyAction("");
      setConfirmDelete(false);
    }
  };

  const doExtend = async () => {
    if (!unlocked) return;
    setError("");
    setBusyAction("extend");
    setStatus("正在確認主機空間並延長期限，請稍候。");
    try {
      const result = await api.extendShare({ token, proof: unlocked.proof, extendDays });
      setInfo((prev) => (prev ? { ...prev, expiresAt: result.expiresAt } : prev));
      setStatus(`儲存期限已延長 ${extendDays} 天，新的到期時間是 ${formatDate(result.expiresAt)}。`);
    } catch (err) {
      setStatus("");
      setError(err instanceof Error && err.message ? err.message : "延長失敗，請再試一次。");
    } finally {
      setBusyAction("");
    }
  };

  return (
    <div className="h-dvh-safe overflow-y-auto bg-[var(--bg)] text-[var(--text)]">
      <a href="#main" className="skip-link">
        跳至主要內容
      </a>
      <main id="main" className="mx-auto w-full max-w-4xl px-4 pt-safe pb-40">
        <h1 className="pt-6 text-2xl font-bold">下載分享檔案</h1>
        <p className="mt-3">
          有人透過加密連結分享了一個檔案給你。檔案在你的瀏覽器裡解密，
          伺服器看不到檔名和內容。
        </p>
        {error && (
          <p
            role="alert"
            className="mt-4 rounded-[var(--radius)] border border-[var(--danger)] bg-[var(--danger-surface)] px-4 py-3"
          >
            {error}
          </p>
        )}
        <div role="status" aria-live="polite" className="mt-4">
          {status && <p>{status}</p>}
        </div>
        {state === "loading" && <p className="mt-4">正在確認分享連結，請稍候。</p>}
        {state === "gone" && <p className="mt-4">{goneText}</p>}
        {state === "deleted" && <p className="mt-4">這個分享已刪除，連結不再有效。</p>}
        {info && state !== "gone" && state !== "deleted" && state !== "loading" && (
          <p className="mt-4">
            檔案大小約 {info.sizeBytes != null ? formatBytes(info.sizeBytes) : "未知"}，
            連結有效至 {info.expiresAt ? formatDate(info.expiresAt) : "未知"}，
            還可以下載 {info.downloadsRemaining ?? 0} 次。
            {needsPassword ? "這個檔案有密碼保護。" : ""}
          </p>
        )}
        {state === "ready" && (
          <form onSubmit={verifyPassword} className="mt-4 space-y-4">
            <PasswordField
              id="download-password"
              label="下載密碼"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
            />
            <button type="submit" className={btnPrimary} disabled={busyAction === "verify"}>
              {busyAction === "verify" ? "確認中，請稍候" : "確認密碼"}
            </button>
          </form>
        )}
        {(state === "actions" || state === "working") && (
          <section aria-labelledby="share-actions-heading" className="mt-6">
            <h2 id="share-actions-heading" className="text-lg font-semibold">
              選擇動作
            </h2>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                className={btnPrimary}
                disabled={state === "working"}
                onClick={() => void startDownload()}
              >
                {state === "working" ? "下載解密中，請稍候" : "下載檔案"}
              </button>
              {info?.canManage && !confirmDelete && (
                <button
                  type="button"
                  className={btnSecondary}
                  disabled={busyAction !== ""}
                  onClick={() => setConfirmDelete(true)}
                >
                  刪除這個分享
                </button>
              )}
            </div>
            {info?.canManage && confirmDelete && (
              <div className="mt-4 rounded-[var(--radius)] border border-[var(--danger)] bg-[var(--danger-surface)] px-4 py-3">
                <p>確定要刪除這個分享嗎？刪除後連結立即失效，檔案無法復原。</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    autoFocus
                    className={btnSecondary}
                    disabled={busyAction !== ""}
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={`${btnBase} bg-[var(--danger)] text-[var(--on-danger)] disabled:opacity-60`}
                    disabled={busyAction !== ""}
                    onClick={() => void doDelete()}
                  >
                    {busyAction === "delete" ? "刪除中，請稍候" : "確定刪除"}
                  </button>
                </div>
              </div>
            )}
            {info?.canManage && (
              <form
                className="mt-6"
                onSubmit={(e) => {
                  e.preventDefault();
                  void doExtend();
                }}
              >
                <label htmlFor="extend-days" className="mb-1 block font-medium">
                  延長儲存期限（主機空間足夠時）
                </label>
                <div className="flex flex-wrap gap-2">
                  <select
                    id="extend-days"
                    value={extendDays}
                    onChange={(e) => setExtendDays(Number(e.target.value) as 1 | 7 | 30)}
                    className={`${inputCls} w-auto`}
                  >
                    <option value={1}>延長 1 天</option>
                    <option value={7}>延長 7 天</option>
                    <option value={30}>延長 30 天</option>
                  </select>
                  <button type="submit" className={btnSecondary} disabled={busyAction !== ""}>
                    {busyAction === "extend" ? "延長中，請稍候" : "延長期限"}
                  </button>
                </div>
                <p className="mt-2 text-sm text-[var(--dim)]">
                  從目前到期時間往後延，最長到 90 天；主機空間不足時會說明原因，不會延長。
                </p>
              </form>
            )}
            {info && !info.canManage && (
              <p className="mt-4 text-sm text-[var(--dim)]">
                這個分享是舊版連結，不支援刪除與延長期限，只能下載。
              </p>
            )}
          </section>
        )}
        {state === "done" && download && (
          <div className="mt-4">
            <a
              href={download.url}
              download={download.name}
              autoFocus
              className={btnPrimary}
              aria-label={`下載檔案「${download.name}」，${formatBytes(download.size)}`}
            >
              下載檔案「{download.name}」
            </a>
          </div>
        )}
        <SourceCodeFooter />
      </main>
    </div>
  );
}
