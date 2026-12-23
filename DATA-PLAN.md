# Data Plan

Guest end-to-end-encrypted shares only. The server stores ciphertext and
minimal metadata (size, expiry, download counts, has-password flag, token
hash, manage-proof hash); filename, key and password never reach it.
No owner drive, no owner files, no other connected services.

Design/spec sources (build-time only, not fetched at runtime):
- Accessibility contract specified by the user:
  https://github.com/Community-Access/accessibility-agents (WCAG 2.2 AA):
  semantic HTML before ARIA, one H1, no skipped heading levels, full
  keyboard operability, 4.5:1 text / 3:1 UI contrast, no color-only
  information, focus managed on dynamic content, dynamic updates
  announced, no emoji.

Runtime data flows:
- `createShare` / `getShareInfo` / `downloadShare` / `deleteShare` /
  `extendShare` (public, token-gated): ciphertext only, no listing.
- `getUsage` (public): aggregate share-pool usage from actual share rows
  plus real host disk figures; no per-share or personal data.
- `reportDiskUsage` (owner-only): a scheduled job measures the host disk
  with `df -B1` and reports total/used/free bytes for the guest page.
- `cleanupExpiredShares`: hourly schedule deletes expired or
  download-exhausted shares.
