# auto-compact

Keeps the session context lean by triggering compaction automatically — you never have to
think about it.

## How it works

Both triggers are evaluated at `agent_settled`, the only safe point: the agent is idle and
no retry, compaction, or queued continuation is pending. Compaction never interrupts a run.

| Trigger | Fires when | Cooldown |
| --- | --- | --- |
| 🔴 **Threshold** | context tokens ≥ `thresholdTokens` (e.g. 400,000) | bypasses it |
| 🟡 **Meaningful run** | a run completed without being aborted (option a: *every* completed run counts) — and context ≥ 96k tokens (well above Pi's ~20k `keepRecentTokens` tail, so there is substantial material to summarize) | must have elapsed |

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
        tokens ≥ threshold? ──yes──► compact 🔴 (bypasses cooldown)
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
  "minIntervalMinutes": 10
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch (toggled by `/auto-compact on\|off`) |
| `thresholdTokens` | `400000` | Hard guard; compact as soon as usage reaches it |
| `minIntervalMinutes` | `10` | Minimum minutes between routine compactions; `0` disables rate limiting |

## Command

```
/auto-compact          status: enabled?, usage vs threshold, cooldown, window warning
/auto-compact on       enable and persist
/auto-compact off      disable and persist
```

The status warns when `thresholdTokens` exceeds the current model's context window — in
that case the threshold can never trigger and only the routine trigger fires.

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
