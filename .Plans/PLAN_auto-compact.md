# PLAN — `auto-compact` extension

## Goal
Continuously keep session context lean by triggering compaction automatically:

| # | Feature | Rule | Gate |
|---|---------|------|------|
| 1 | Threshold trigger | `usage.tokens ≥ thresholdTokens` (default 400,000) | bypasses cooldown (safety guard) |
| 2 | Meaningful-run trigger (option **a**) | every completed, non-aborted agent run | cooldown (`minIntervalMinutes`) |
| 3 | Anti-frequency guard | no routine compact within `minIntervalMinutes` of the last compaction | any compaction source refreshes cooldown |

## Evaluation point
`agent_settled` — fired only after a run fully settles (no retry/compaction/queued continuation pending). Never compact mid-run.

## Decision logic (at `agent_settled`)
```
skip if: !enabled || event.aborted || compactInFlight || hasPendingMessages()
skip if: usage == null || usage.tokens == null
thresholdHit    = tokens >= thresholdTokens
cooldownElapsed = now - lastCompactAt >= minIntervalMinutes * 60_000
thresholdHit && (!lastCompactBlockReason || cooldownElapsed) → compact (🔴 bypasses cooldown unless last compaction failed or cancelled)
else routineEnabled && cooldownElapsed && tokens >= 96_000 → compact (🟡 routine, after completed run)
else                                        → skip
```

(96_000 = well above Pi's default `keepRecentTokens` of 20_000: summarization only pays
off with substantial material beyond the kept tail, so routine cleanup runs on large
sessions only. `routineEnabled: false` turns the routine trigger off entirely, keeping
only the threshold guard.)

## Cooldown bookkeeping
`lastCompactAt` updated on `session_compact` AND `session_compact_failed` — covers all
sources (ours, manual `/compact`, Pi built-in threshold/overflow). Failed compactions also
refresh the cooldown (prevents tight failure loops). `compactInFlight` set before
`ctx.compact()`, cleared by `onComplete`/`onError` and both session events.

## Config — `~/.pi/agent/auto-compact.json` (per-field validation, like auto-continue)
```json
{ "enabled": true, "thresholdTokens": 400000, "minIntervalMinutes": 10, "routineEnabled": true }
```
Defaults: enabled=true, thresholdTokens=400000, minIntervalMinutes=10 (0 = no rate limit),
routineEnabled=true.

## Command — `/auto-compact`
- bare → status line: enabled, tokens vs threshold, routine minimum (or off), cooldown remaining, threshold backoff/retry after a failed or cancelled compaction, warning if threshold > contextWindow
- `on` / `off` → toggle + persist (preserves unknown config keys)

## Files
- `.pi/extensions/auto-compact/index.ts` — implementation (~250 lines)
- `.pi/extensions/auto-compact/README.md` — features, config, trigger table, install
- `README.md` (root) — add to extension list
- `JOURNAL.md` — decision log entry

## Steps
1. Write `index.ts` per design above.
2. Write extension `README.md`; update root `README.md` + `JOURNAL.md`.
3. Typecheck with `npx tsc --noEmit` against installed pi 1.8.0 types.
4. Smoke-test load via Pi (print mode if possible).
5. Commit.

## Verification
- tsc passes with zero errors.
- Pi loads extension without errors (extension log / no crash).
- Logic review checklist: guards order, null tokens, cooldown across sources, toggle persistence.

## Risks
| Risk | Mitigation |
|---|---|
| `tokens == null` right after compaction | skip until next valid usage |
| threshold > model context window (never fires) | visible warning in `/auto-compact` status |
| compact() fails repeatedly | failure refreshes cooldown; notify warning |
| option (a) compacts even mid-size contexts | routine trigger skips contexts < 96k; cooldown paces it; `routineEnabled: false` escape hatch |
