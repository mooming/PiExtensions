# auto-compact

Keeps the session context lean by triggering compaction automatically — you never have to
think about it.

## How it works

Both triggers are evaluated at `agent_settled`, the only safe point: the agent is idle and
no retry, compaction, or queued continuation is pending. Compaction never interrupts a run.

| Trigger | Fires when | Cooldown |
| --- | --- | --- |
| 🔴 **Threshold** | context tokens ≥ `thresholdTokens` (e.g. 400,000) | bypasses it — unless the last compaction failed or was cancelled, in which case it backs off until the cooldown elapses (Pi's built-in overflow compaction remains the emergency net) |
| 🟡 **Routine** | a run completed without being aborted (option a: *every* completed run counts) — and context ≥ 96k tokens (well above Pi's ~20k `keepRecentTokens` tail, so there is substantial material to summarize) | must have elapsed |

Set `routineEnabled: false` in the config to keep only the threshold guard.

A **cooldown** (`minIntervalMinutes`) prevents too-frequent compactions. It is refreshed by
*any* compaction — this extension, a manual `/compact`, or Pi's built-in threshold/overflow
compaction — so sources never stack up. Failed compactions refresh it too, preventing tight
failure loops.

```
agent_settled ──► aborted / in flight / pending messages? ──yes──► skip
                     │no
                     ▼
        usage unknown (tokens == null)? ──yes──► skip
                     │no
                     ▼
        tokens ≥ threshold? ──yes──► compact 🔴 (bypasses cooldown unless last compaction failed or was cancelled)
                     │no
                     ▼
        tokens ≥ 96k and cooldown elapsed? ──yes──► compact 🟡 (routine)
                     │no
                     ▼
                    skip
```

## Configuration

Optional file `~/.pi/agent/auto-compact.json` (missing/invalid file → defaults; each field
falls back independently):

```json
{
  "enabled": true,
  "thresholdTokens": 400000,
  "minIntervalMinutes": 10,
  "routineEnabled": true
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch (toggled by `/auto-compact on\|off`) |
| `thresholdTokens` | `400000` | Hard guard; compact as soon as usage reaches it |
| `minIntervalMinutes` | `10` | Minimum minutes between routine compactions; `0` disables rate limiting |
| `routineEnabled` | `true` | `false` keeps only the threshold guard — no routine compaction after completed runs |

## Command

```
/auto-compact          settings menu — toggle on/off and edit parameters interactively
/auto-compact on       enable and persist
/auto-compact off      disable and persist
```

The menu (interactive sessions; in print mode it simply does not open) shows the current
value on each line together with a one-line description, and loops after every change, so
several values can be edited in one command. `ESC` exits, and cancelling an edit leaves
the value untouched:

```
Enabled: on — master switch
Threshold: 400,000 tokens — compact at this size
Min interval: 10 min — cooldown between compactions
Routine: on — compact after completed runs
Show status — usage, cooldown, warnings
```

| Menu item | Action |
| --- | --- |
| `Enabled: on` | toggles the master switch, same as `/auto-compact on\|off` |
| `Threshold: … tokens` | prompts for a new whole number ≥ 1 |
| `Min interval: … min` | prompts for a new whole number ≥ 0 (`0` disables rate limiting) |
| `Routine: on` | toggles the routine trigger |
| `Show status` | the status line described below, then back to the menu |

Numeric edits are validated: anything that is not a whole number at or above the minimum
is rejected with a warning and re-asked; the prompt names what the value does, the current
value, and the minimum; empty input cancels the edit. Every menu change is written to the
config file immediately (unknown keys preserved; an unreadable previous file is backed up
to `auto-compact.json.bak` and rewritten). The menu re-reads the config file each time it
redraws, so edits made outside the session while the menu is open are shown, not clobbered.

The status (menu item `Show status`) shows the routine minimum (`routine ≥ 96,000 tokens`, or `routine: off`) so a
small session that never compacts is self-explanatory. It also warns when
`thresholdTokens` exceeds the current model's context window — in that case the threshold
can never trigger and only the routine trigger fires.

If the config file exists but cannot be parsed, the extension warns at session start,
falls back to defaults, and a later `/auto-compact on\|off` rewrites the file from
defaults plus that change — the unparsable file is kept as `auto-compact.json.bak`.

## Notes

- After a compaction, usage is unknown (`tokens == null`) until the next model response;
  the extension simply skips those checks.
- **`--print` mode limitation**: print mode is a one-shot (prompt → reply → exit) and its
  teardown aborts a compaction started at settle time. Auto-compact targets interactive
  sessions (TUI/RPC), where the process stays alive and compaction completes normally.
- Compaction summarizes context, so frequent routine compactions trade detail for leanness.
  Raise `minIntervalMinutes` (or use `/auto-compact off`) if you want more retention.
- Routine compaction skips contexts under 96k tokens (well above Pi's ~20k
  `keepRecentTokens` tail): routine cleanup only pays off when there is substantial
  material beyond the kept tail.
- Pi's built-in compaction (at `contextWindow − 16384` tokens) remains active as the last
  line of defense; this extension works *earlier* and at natural run boundaries.
