# PLAN — `auto-compact` settings menu

## Goal
`/auto-compact` without arguments opens an interactive settings menu (approved: simple menu
style using `ctx.ui.select` / `ctx.ui.input` / `ctx.ui.notify`), where the user toggles
on/off and edits parameters; every change persists to `~/.pi/agent/auto-compact.json`.

## Menu design
```
Auto-compact settings            (ctx.ui.select; ESC = cancel → exit loop)
  Enabled: on                    → toggle, persist
  Threshold: 400,000 tokens      → ctx.ui.input loop, validate integer ≥ 1
  Min interval: 10 min           → ctx.ui.input loop, validate integer ≥ 0
  Routine: on                    → toggle, persist
  Show status                    → existing status message, return to menu
```
- Menu loops after each change so several values can be edited in one command.
- Cancelled input (undefined) changes nothing and returns to the menu.
- `/auto-compact on|off` behavior unchanged.

## Refactor
- Extract the bare-command status body into `showStatus(ctx)` (menu item 5 reuses it).
- Extract a shared `applyPatch(ctx, patch)`: writes config, warns on unreadable previous
  file, updates in-session `config`, notifies — used by on/off, toggles, and edits.

## Files
- `.pi/extensions/auto-compact/index.ts` — menu implementation + refactor
- `.pi/extensions/auto-compact/README.md` — command section update
- `JOURNAL.md` — decision log

## Steps
1. Implement menu, `applyPatch`, `showStatus`, number-edit loop.
2. Update README command section.
3. Typecheck (`tsc --strict` against Pi's shipped .d.ts).
4. Harness test: stubbed ExtensionAPI/ctx.ui + throwaway `HOME`, Node native
   type-stripping (same approach as model-selector verification) — menu flow, validation,
   persistence, unknown-key preservation.
5. Commit.

## Verification
- tsc passes with zero errors.
- Harness assertions all pass (menu render, each edit path, cancel paths, on/off).
- `enabled` toggle via menu equals `/auto-compact on|off` result (same file write).

## Risks
| Risk | Mitigation |
|---|---|
| `select`/`input` unavailable or refusing in print mode | They return `undefined`/reject → menu exits or notify; on/off path still text-only |
| Invalid numeric input loops forever | Only re-asks on invalid while user keeps typing; ESC exits |
| In-session `config` stale after edit | `applyPatch` reassigns the same `config` variable the closure reads |
