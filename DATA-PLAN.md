# Data Plan

User files are stored in the Space's own persistent storage (blobs + DB) and
populated only by the owner through the UI.

Design/spec sources (build-time only, not fetched at runtime):
- Article specified by the user: https://free.com.tw/meta-muse-cloud-drive/
  (Pseric, updated 2026-12-22). The builder could not fetch it directly
  (domain policy); requirements were supplied via finished deep research
  notes summarizing the article: hourly one-way external sync to
  `~/workspace/my-drive` (trash goes to `my-drive/.trash`, manual files in
  my-drive are never touched or shown), real disk capacity reported by the
  external sync job (never hard-coded, GB/GiB not mixed), download dialog
  with preparation progress then a user-clicked download button (no
  programmatic click on a hidden link), fixed "temporary storage only,
  back up important files elsewhere" notice, 25 MB per-file limit,
  owner-only, no public URLs or sharing, no other connected services.
- Accessibility contract specified by the user:
  https://github.com/Community-Access/accessibility-agents (WCAG 2.2 AA).
  AGENTS.md and skills/accessibility-lead/SKILL.md were read via the GitHub
  connector: semantic HTML before ARIA, one H1, no skipped heading levels,
  full keyboard operability, 4.5:1 text / 3:1 UI contrast, no color-only
  information, focus managed on dynamic content and deletion, dialogs trap
  and return focus, dynamic updates announced, no emoji.

Runtime data flows added for the article architecture:
- `exportManifest` / `exportFileContent` (owner-only): the external sync
  job reads file paths, sizes and base64 content. One-way only.
- `reportDiskUsage` (owner-only): the external sync job reports real disk
  total/used/free bytes (from `df -B1`) and sync completion time.
- `requestExternalSync` (owner-only): homepage button spawns an agent task
  performing the same one-way sync immediately.
- Hourly schedules: `refreshSync` space action (integrity check) and an
  agent job performing the external sync to `~/workspace/my-drive`.
