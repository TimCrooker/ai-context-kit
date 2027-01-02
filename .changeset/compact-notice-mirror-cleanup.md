---
"@timothycrooker/ai-context-core": patch
---

Polish the compact kit notice and harden skill mirror upgrades:

- Replace the em dash in the `kitNotice: "compact"` header line with a period. Projects using the compact notice will see a one-line diff on their next `ai-context build`.
- Keep a newly created skill symlink in place when removing the backup of the copy mirror it replaced fails, instead of falling back to a copy.
