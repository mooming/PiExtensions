# auto-router

Route each job to the right model automatically. The main session and every delegated
subagent session are re-routed as work progresses: difficult jobs go to the high-power
model, simple jobs to the lighter model.

## How it works

```
user prompt ──▶ before_agent_start
                 ├─ capability overrides (images, context size) — no model call
                 └─ triage request to the CURRENT model, carrying a short
                    recent-conversation extract → "heavy" or "light"
                        │
                        ▼  pi.setModel() for this run (recorded in session history)
        ┌───────────────────────────┐
        ▼                           ▼
  heavy model (big)           light model (small)
  difficult jobs              simple jobs
        ▲                           ▲
        └──── request-route tool ───┘
  mid-run: the model calls it when the job outgrows or undershoots the active
  model; the switch takes effect on the next turn, capped per run
```

Subagents (the `delegate` tool) are child `pi` processes pinned to the routed model;
the same triage decides which tier each task gets.

## Triage rubric

Sent verbatim in every triage request and in both tools' descriptions:

- **Root test**: ambiguous jobs are heavy; clear, well-defined jobs are light.
- **Heavy examples**: system design; feature design; analysing goals; debugging;
  investigating root causes in the codebase; coding standards (defining, reviewing, or
  reasoning about them).
- **Light examples**: running a code linter and applying its mechanical findings; simple
  null-guard errors; simple replacements; simple version-control operations; debugging
  simple code (within about 100 lines).
- **Tie-breaker**: ambiguity decides, then scope. Unknown scope defaults to heavy.
- A lint finding that needs interpretation is heavy; an unambiguous mechanical fix is light.

## Commands

| Command | Effect |
| --- | --- |
| `/auto-route` | Settings menu — enable/disable, pick the heavy and light models, pin a tier; every change persists to `~/.pi/agent/auto-router.json` |
| `/auto-route on` · `off` | Explicit enable/disable (persisted) |
| `/auto-route heavy` · `light` | Pin every run to one tier — no triage request, no automatic switching, until `/auto-route auto` |
| `/auto-route auto` | Remove the pin; back to automatic routing |
| `/auto-route-setup` | Removed — a stub opens the `/auto-route` menu instead |

The menu needs an interactive session; in print mode it does not open. It shows the
current value on each line together with a one-line description, and loops after every
change, so several values can be edited in one command. `ESC` exits, and cancelling a
model pick leaves the setting untouched:

```
Enabled: on (auto) — route jobs between the two tiers
Heavy model: anav96/glm-big — runs difficult jobs
Light model: localhost/qwen-small — runs simple jobs
Pin: automatic — pin one tier or leave automatic
Advanced settings — edit ~/.pi/agent/auto-router.json (see README)
Show status — active model, tiers, last route
```

`Enabled` shows `(auto)` while the config file carries no explicit value: the router is
then on as soon as two or more models are registered. Toggling writes an explicit value.
Saving a tier whose model equals the other tier warns that routing could never switch.
`/auto-route-setup` was removed: model picking lives in the menu, and a stub reopens the
menu so old muscle memory still works. The remaining knobs (`maxSwitchesPerRun`,
`childTimeoutMs`, `handoffOnSwitch`, `announceRouting`, `compactAskThreshold`) stay in the
config file — the menu's `Advanced settings` item points there.

## Tools

| Tool | Effect |
| --- | --- |
| `delegate` | Run a task (or parallel `tasks`, max 8) in a child `pi` process on the routed model. Optional `agent` names a markdown system prompt in `.pi/agents/` or `~/.pi/agent/agents/`. |
| `request-route` | Ask the router to re-evaluate the active model for the job you describe. |

## Safety behaviour

- **Capability overrides win**: prompts with images route to the vision-capable model;
  prompts exceeding ~75% of the light model's context window route to the big model —
  both without a triage request.
- **Heuristic fallback**: if the triage request fails (server down, unreadable answer,
  non-OpenAI-compatible active model), a text-only heuristic decides; never blocks a run.
- **Failover**: a delegate child that fails before doing anything (zero assistant turns)
  is retried once on the other tier's model. Children that already ran are not retried —
  a retry could duplicate file edits.
- **Switch cap**: at most 4 model switches per run (configurable `maxSwitchesPerRun`),
  against ping-pong and prompt-cache churn.
- **Child watchdog**: a delegate child that hangs (provider socket stall, deadlock) is
  SIGTERMed after `childTimeoutMs` (default 10 minutes, floor 1 second) and reported as
  a failed run, so delegation can never hang forever.
- **Auditable status line**: the footer shows the router state, an optional pin, and the
  reason for the most recent routing decision — the router is inspectable, not magic.
- **Recursion guard**: delegate children run with `PI_AUTO_ROUTER_CHILD=1`; the extension
  registers no tools and no routing inside them.
- **Usage accounting**: delegate runs are recorded with `pi.appendUsage({ kind: "delegate" })`
  so session totals include subagent tokens.

## Known costs and limits

- One short triage request per prompt and per delegated task, sent to the active model.
- Every switch is a prompt-cache miss on the new model.
- Triage works only when the active model speaks the OpenAI chat-completions API
  (`openai-completions`); other APIs fall back to the heuristic.
- Residual risk: a light model can under-classify a ramping job and stay light. The
  asymmetric triage question ("could the bigger model do this meaningfully better?"),
  the `request-route` tool, and failover mitigate but do not eliminate this.
- If the routed provider for the main session is down, Pi surfaces the request error;
  the router itself does not pre-flight the provider.

## Configuration file

`~/.pi/agent/auto-router.json` (written by the `/auto-route` menu and subcommands):

```json
{
  "enabled": true,
  "heavy": { "provider": "anav96", "model": "glm-big" },
  "light": { "provider": "localhost", "model": "qwen-small" },
  "maxSwitchesPerRun": 4,
  "childTimeoutMs": 600000
}
```

`enabled` is optional: when absent, the router is **on by default as soon as two or
more models are registered**, and off with fewer. An explicit `true` or `false`
always wins. `pinned` is written by `/auto-route heavy` / `/auto-route light` and
cleared by `/auto-route auto` (the key is removed, never set to null).

Further options:

| Field | Default | Meaning |
| --- | --- | --- |
| `announceRouting` | `true` | Announce which model runs each job: `auto-router: <model> (<tier>) runs this job · <why>` |
| `handoffOnSwitch` | `true` | After a switch, the outgoing model writes a short handoff (goal, decisions, state, next step), injected at the start of the next run |
| `compactAskThreshold` | `0.6` | When context exceeds this share of the **smaller** tier model's window, the router asks whether to run compaction (once per excursion; `0` disables) |
| `childTimeoutMs` | `600000` | Watchdog cap on one delegate child |
| `maxSwitchesPerRun` | `4` | Model switches allowed within one run |

The status line (footer) always shows the live state:
`router: on · running <model> · heavy <model> · light <model> · pinned <tier> · last: <tier> · <why>`.`

Models registered in `models.json` are read once when the extension loads; editing
`models.json` mid-session requires a `/reload` for triage endpoints to follow.
