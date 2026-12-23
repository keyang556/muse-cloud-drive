# Muse 加密檔案分享

訪客端對端加密檔案分享（類似 Firefox Send），作為
[Muse](https://muse.ai) Space 執行。介面為台灣繁體中文，依
[Community-Access/accessibility-agents](https://github.com/Community-Access/accessibility-agents)
的 WCAG 2.2 AA 契約建置（語意化 HTML、鍵盤全程可操作、焦點管理、
狀態播報、對比度、無 emoji）。

**實際 hosted 連結（公開網站）：**
<https://muse.ai/s/yun-duan-ying-die-mxl7j38xjnxjxe8/K_RmLHOHQMHMUDdbB2z40TP3cwT5vJUVqbch1lviTOE>

本 repo 是部署中 app 的原始碼快照，去除了所有個人資料，讓使用者可以
自行驗證下面的隱私宣稱。app 更新時會重新匯出並推送新快照；
repo 內的 GitHub Action（`.github/workflows/verify.yml`）在每次推送時
掃描個資與密鑰、檢查加密程式路徑存在。

> 註：本服務原本附帶的個人雲端硬碟已完全移除，現在只有訪客加密分享。
> 本快照的 `drizzle/` migration 為最終 schema（`shares` + `host_state`）
> 的壓縮版；線上 Space 是經由後續 migration 刪除舊的擁有者硬碟資料表
> 到達相同狀態。

## 功能

### 訪客加密分享（類似 Firefox Send）

- 免登入上傳（單檔 25 MB、訪客總量 10 GB），產生分享連結；
  有效期限 1／7／30 天（預設 7），下載次數 1／5／10 次（預設 5），
  到期或次數用完自動刪除（每小時排程清理，上傳與查詢時也會清理）。
- **端對端加密**：瀏覽器端 WebCrypto AES-256-GCM 隨機金鑰加密後才上傳，
  檔名等 metadata 一併加密（見 `client/src/App.tsx` 的 `encryptShare`）；
  伺服器只存密文與最少 metadata（大小、期限、次數、是否有密碼），
  見 `server/src/actions.ts` 的 `createShare` 與 `server/src/schema.ts`
  的 `shares` 表。解密金鑰只放在分享連結 fragment（`#` 之後），
  不送伺服器。
- **可選密碼**：PBKDF2（SHA-256、310,000 次）衍生包裝金鑰加密檔案金鑰；
  密碼不送伺服器，錯誤密碼在扣除下載次數前就被偵測並播報。
  輸入正確密碼後可選擇動作：下載、刪除這個分享、延長儲存期限
  （延長 1／7／30 天、總期限上限 90 天；主機空間不足時拒絕並說明）。
  管理權限以檔案金鑰衍生的證明驗證，密碼與金鑰都不送伺服器。
- **訪客隔離**：沒有列出分享清單的介面或 endpoint；token 為 256-bit
  隨機、伺服器只存 SHA-256 雜湊；下載頁只顯示該連結檔案的大小、
  期限與剩餘次數；公開頁面不含擁有者姓名、email 或任何檔案資訊，
  並設定 `noindex`。

### 空間用量顯示

訪客首頁保留空間用量區，讓訪客知道目前狀況，兩個口徑分開標示、
不混淆：

- **分享空間（本服務的訪客配額）**：總量 10 GB、已使用、剩餘與
  使用率，以實際存在的分享密文大小計算（`getUsage` action），
  並顯示目前有效分享數與單檔上限。進度條有正確的 `progressbar`
  語意與 aria 數值，文字同時完整說明，不只靠圖形或顏色。
- **主機磁碟（整台雲端電腦，不是分享空間）**：總容量、已使用與
  可用空間，由排程工作在雲端電腦上以 `df -B1` 實際查詢後經
  `reportDiskUsage` 回報（僅擁有者身分可回報），畫面標示查詢時間；
  數字從不寫死。單位全程十進位（GB = 10^9 bytes）。

## 驗證方式

1. 讀 `client/src/App.tsx` 的 `encryptShare` / `unwrapFileKey` /
   `decryptShare`：確認加密在瀏覽器發生、金鑰只進 fragment。
2. 讀 `server/src/actions.ts` 的 `createShare` / `getShareInfo` /
   `downloadShare` / `getUsage`：確認伺服器只收密文、無列出分享的
   action、token 只存雜湊、到期與次數耗盡會刪除、用量只回彙總。
3. 讀 `server/src/schema.ts`：只有 `shares` 與 `host_state` 兩張表，
   `shares` 沒有檔名、金鑰或密碼欄位，也沒有任何擁有者檔案資料表。
4. 用瀏覽器開發者工具觀察上傳請求：body 只有密文 base64、期限、
   次數與是否有密碼。

## 執行環境

這是 Muse Space 的原始碼（React client + TypeScript server actions +
Drizzle/SQLite migrations），依賴 Muse runtime 提供的
`@hatch/space-sdk`，無法在一般環境直接 `npm install` 執行；
`package.json` 中的 SDK 路徑由 Muse 託管環境提供。

## 授權

GPL-2.0，見 [LICENSE](LICENSE)。
