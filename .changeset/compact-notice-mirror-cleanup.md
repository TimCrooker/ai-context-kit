---
"@timothycrooker/ai-context-core": patch
---

Polish the compact kit notice and harden skill mirror upgrades:

- Replace the em dash in the `kitNotice: "compact"` header line with a period. Projects using the compact notice will see a one-line diff on their next `ai-context build`.
- Keep a newly created skill symlink in place when removing the backup of the copy mirror it replaced fails (for example `EBUSY` from a locked file), instead of falling back to a copy.
- Report a leftover `.aictx-bak-*` backup as a warning. It no longer fails `verify` as an unmanaged file or crashes `build --remove-orphans`, and every `ai-context build` retries removing it. Only backups and temp links the kit provably created are removed, and no command reads the contents of a leftover backup.
