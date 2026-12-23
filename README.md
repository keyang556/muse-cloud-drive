# Muse Cloud Drive

個人雲端硬碟與訪客端對端加密檔案分享，作為 [Muse](https://muse.ai)
Space 執行。介面為台灣繁體中文，依
[Community-Access/accessibility-agents](https://github.com/Community-Access/accessibility-agents)
的 WCAG 2.2 AA 契約建置（語意化 HTML、鍵盤全程可操作、焦點管理、
狀態播報、對比度、無 emoji）。

本 repo 是部署中 app 的原始碼快照，去除了所有個人資料，讓使用者可以
自行驗證下面的隱私宣稱。app 更新時會由同步工作推送新快照。

## 功能

### 擁有者雲端硬碟（僅 verified owner 可存取）

- 上傳（按鈕或拖放、單檔上限 25 MB、配額 1 GB）、巢狀資料夾與麵包屑、
  搜尋、排序、預覽（圖片／PDF／音訊／影片／文字）、下載
  （先顯示準備進度，再由使用者親手點下載）、重新命名、移動、
  垃圾桶還原與永久刪除。
- 檔案先存入 Space 持久儲存，每小時由外部工作單向同步成雲端電腦
  `~/workspace/my-drive` 內的真實檔案（保留資料夾結構，刪除的移到
  `.trash`，手動放入的檔案不更動也不顯示），首頁顯示實際查詢的
  磁碟總容量／已使用／剩餘與最後同步時間，並固定提醒僅供暫存。

### 訪客加密分享（類似 Firefox Send）

- 免登入上傳（單檔 25 MB、訪客總量 10 GB），產生分享連結；
  有效期限 1／7／30 天（預設 7），下載次數 1／5／10 次（預設 5），
  到期或次數用完自動刪除。
- **端對端加密**：瀏覽器端 WebCrypto AES-256-GCM 隨機金鑰加密後才上傳，
  檔名等 metadata 一併加密（見 `client/src/App.tsx` 的 `encryptShare`）；
  伺服器只存密文與最少 metadata（大小、期限、次數、是否有密碼），
  見 `server/src/actions.ts` 的 `createShare` 與 `server/src/schema.ts`
  的 `shares` 表。解密金鑰只放在分享連結 fragment（`#` 之後），
  不送伺服器。
- **可選密碼**：PBKDF2（SHA-256、310,000 次）衍生包裝金鑰加密檔案金鑰；
  密碼不送伺服器，錯誤密碼在扣除下載次數前就被偵測並播報。
- **訪客隔離**：沒有列出分享清單的介面或 endpoint；token 為 256-bit
  隨機、伺服器只存 SHA-256 雜湊；下載頁只顯示該連結檔案的大小、
  期限與剩餘次數；公開頁面不含擁有者姓名、email 或任何檔案資訊，
  並設定 `noindex`。

## 驗證方式

1. 讀 `client/src/App.tsx` 的 `encryptShare` / `unwrapFileKey` /
   `decryptShare`：確認加密在瀏覽器發生、金鑰只進 fragment。
2. 讀 `server/src/actions.ts` 的 `createShare` / `getShareInfo` /
   `downloadShare`：確認伺服器只收密文、無列出分享的 action、
   token 只存雜湊、到期與次數耗盡會刪除。
3. 讀 `server/src/schema.ts`：`shares` 表沒有檔名、金鑰或密碼欄位。
4. 用瀏覽器開發者工具觀察上傳請求：body 只有密文 base64、期限、
   次數與是否有密碼。

## 執行環境

這是 Muse Space 的原始碼（React client + TypeScript server actions +
Drizzle/SQLite migrations），依賴 Muse runtime 提供的
`@hatch/space-sdk`，無法在一般環境直接 `npm install` 執行；
`package.json` 中的 SDK 路徑由 Muse 託管環境提供。

## 授權

GPL-2.0，見 [LICENSE](LICENSE)。
