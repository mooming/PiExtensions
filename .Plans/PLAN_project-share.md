# Plan: project-share extension

Status: **draft — awaiting user confirmation of scope**

## 1. Goal
Let a user share a project's coding-agent setup with a teammate, so the teammate's Pi
coding agent behaves identically on the same repository — one command to export, one to
import.

**Assumed interpretation (not yet confirmed):** "project" = the agent context for a repo
(`.pi/SYSTEM.md`, enabled extensions, `models.json`-style settings, `.Plans/`, `JOURNAL.md`).
Alternatives considered and set aside: sharing whole workspaces, or live multi-user sessions —
much larger scope, different product.

## 2. Design sketch

### 2.1 What is shared
| Item | Source | Included by default |
| --- | --- | --- |
| Project system prompt | `.pi/SYSTEM.md` | yes |
| Extension list + config | `.pi/extensions/` config, `models.json` references | yes |
| Plans and journal | `.Plans/`, `JOURNAL.md` | optional flag |
| Secrets / API keys | `~/.pi/agent/*` | **never** — export refuses keys by pattern |

### 2.2 Mechanism
- `project-share export` → writes `project-share.bundle.json` (self-describing, reviewable
  in a diff — teammates see exactly what changed). Committed to git or sent directly.
- `project-share import` → validates the bundle, shows a summary, applies on confirmation.
- Shared content is git-friendly by design: no binary blobs, stable key ordering.

### 2.3 Interface
- Two slash commands in Pi (`/share-export`, `/share-import`) and/or an exported tool the
  agent can call when a user asks it to "set up like my teammate".
- No new daemon, no network service — file-based only for v1.

## 3. Steps
1. Confirm scope with the user (this plan).
2. Verify ExtensionAPI surface needed: slash command registration, file access, config read
   (evidence from `docs/extensions.md` and existing extensions).
3. Implement `index.ts` with export/import, plus secret-exclusion check.
4. Manual verification: export in this repo, import into a scratch copy, diff behavior.
5. `README.md` in the extension folder; JOURNAL entry.

## 4. Risks
| Risk | Mitigation |
| --- | --- |
| Secrets leaking into bundles | deny-list pattern check before writing; import shows a warning |
| Divergent Pi versions between teammates | bundle records the `@earendil-works/pi-coding-agent` version it was made with |
| Scope creep toward live sync | v1 is file-based only; live sync explicitly out of scope |
