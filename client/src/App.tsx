import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64, setFailureNoticeText } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

setFailureNoticeText(() => "操作失敗，請再試一次。");

const MAX_FILE_BYTES = 25_000_000;

// Decimal units (GB = 10^9 bytes) everywhere, matching the disk figures
// reported by the scheduled job; never mix GB with GiB.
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

const btnBase =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 text-base font-medium";
const btnPrimary = `${btnBase} bg-[var(--accent)] text-[var(--on-accent)] hover:bg-[var(--accent-hover)] disabled:opacity-60`;
const btnSecondary = `${btnBase} border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface-alt)] disabled:opacity-60`;
const inputCls =
  "min-h-11 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)]";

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
  return <GuestHome />;
}

function GuestHome() {
  const queryClient = useQueryClient();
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
          你也看不到其他人的檔案。
        </p>
        <UsageSection />
        <GuestUpload
          onCreated={() => void queryClient.invalidateQueries({ queryKey: ["usage"] })}
        />
        <SourceCodeFooter />
      </main>
    </div>
  );
}

// Space usage, kept on the guest page so visitors can see the current
// state. Two different scopes, labelled separately and never mixed:
// the guest share pool (this service's quota) and the whole host disk
// (real figures measured by the scheduled job, with the report time).
function UsageSection() {
  const usage = useQuery({
    queryKey: ["usage"],
    queryFn: () => api.getUsage({}),
  });
  const data = usage.data;
  const usedPercent =
    data && data.guestQuotaBytes > 0
      ? (data.guestUsedBytes / data.guestQuotaBytes) * 100
      : 0;
  const usedPercentText =
    usedPercent > 0 && usedPercent < 0.1
      ? "不到 0.1%"
      : `${usedPercent.toFixed(1)}%`;
  return (
    <section aria-labelledby="usage-heading" className="mt-6">
      <h2 id="usage-heading" className="text-lg font-semibold">
        空間用量
      </h2>
      {usage.isPending ? (
        <p className="mt-2">用量載入中，請稍候。</p>
      ) : usage.isError || !data ? (
        <div className="mt-2">
          <p role="alert">用量載入失敗，請檢查連線後再試。</p>
          <button
            type="button"
            className={`${btnSecondary} mt-2`}
            onClick={() => void usage.refetch()}
          >
            重新載入用量
          </button>
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <div
            role="progressbar"
            aria-label="分享空間使用量"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(usedPercent)}
            aria-valuetext={`分享空間已使用 ${formatBytes(data.guestUsedBytes)}，總量 ${formatBytes(data.guestQuotaBytes)}，使用率 ${usedPercentText}，剩餘 ${formatBytes(data.guestRemainingBytes)}`}
            className="h-4 w-full overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)]"
          >
            <div
              className="h-full bg-[var(--accent)]"
              style={{ width: `${Math.min(100, usedPercent)}%` }}
            />
          </div>
          <p>
            分享空間（本服務的訪客配額）：總量 {formatBytes(data.guestQuotaBytes)}，
            已使用 {formatBytes(data.guestUsedBytes)}（{usedPercentText}），
            剩餘 {formatBytes(data.guestRemainingBytes)}。
            目前有 {data.activeShareCount} 個有效分享，單一檔案上限{" "}
            {formatBytes(data.maxFileBytes)}，檔案到期或下載次數用完自動刪除。
          </p>
          {data.disk.totalBytes != null &&
          data.disk.usedBytes != null &&
          data.disk.freeBytes != null ? (
            <p>
              主機磁碟（整台雲端電腦，不是分享空間）：總容量{" "}
              {formatBytes(data.disk.totalBytes)}，已使用{" "}
              {formatBytes(data.disk.usedBytes)}，可用{" "}
              {formatBytes(data.disk.freeBytes)}
              {data.disk.reportedAt
                ? `（${formatDate(data.disk.reportedAt)} 實際查詢）`
                : ""}
              。
            </p>
          ) : (
            <p>
              主機磁碟（整台雲端電腦，不是分享空間）：容量尚未取得，
              下一次定期查詢後會顯示實際總容量、已使用與可用空間。
            </p>
          )}
        </div>
      )}
    </section>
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

function GuestUpload({ onCreated }: { onCreated?: () => void }) {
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
      onCreated?.();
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
