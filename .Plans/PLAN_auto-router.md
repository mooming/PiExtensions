# Plan: auto-router extension (redesigned from dual-provider)

## 1. Goal (confirmed by the user, three statements)
1. Two or more providers/models are available (e.g. remote GLM, local Qwen).
2. Routing is **automatic**, based on the task and each model's capability and power:
   difficult jobs go to the high-power (bigger) model, simple jobs to the lighter model.
3. Both the **main session** and **subagent sessions** re-route automatically as work
   progresses and encounters heavy or light jobs.

## 2. Mechanisms (verified in Pi source)
| Need | Mechanism | Evidence |
| --- | --- | --- |
| Re-route the main session | `pi.setModel(model)` — session-scoped, recorded in session history, takes effect on the next turn | `docs/extensions.md` `pi.setModel()` |
| See each new prompt before the run | `before_agent_start` (event.prompt) | docs, Agent Events |
| Re-route mid-run as jobs change | a registered tool the main model calls; `setModel` inside a tool affects the next turn | turn flow: tool execution → next turn request |
| Route subagent sessions | delegate tool spawns child `pi --mode json -p --no-session --model <routed>` | official `subagent` example |
| Per-model capabilities | `model-capabilities.json` (vision, reasoning) already measured by the model-selector extension; context window from `models.json` / registry | model-selector source, JOURNAL 2026-09-24 |

## 3. Design

### 3.1 Model profiles
Each routed model gets a profile, stored in `~/.pi/agent/auto-router.json`:
```json
{
  "enabled": true,
  "heavy": { "provider": "anav96", "model": "GLM-…" },
  "light": { "provider": "localhost", "model": "Qwen…A3B" },
  "maxSwitchesPerRun": 4
}
```
- `tier` is the power label the router matches difficulty against — set once in
  `/router-setup`, editable by hand.
- Capabilities (vision, reasoning) and context window are read from the model registry
  (which the model-selector extension registers with the stored, measured capabilities of
  `model-capabilities.json`). No re-measurement; no duplicate probing code.

### 3.2 Difficulty classification (decision: the current model triages)
- The **currently active model** classifies the next job via a direct HTTP chat request
  (small prompt, one short answer: `heavy` or `light`). Chosen over heavy-always-triage:
  the hard judgment calls happen exactly when the strong model is active, only the active
  server must be reachable, and a light task pays no remote round-trip.
- The triage question is asked **asymmetrically** — "could the bigger model do this
  meaningfully better?" — so upward transitions are judged honestly; a light model
  answering "light" about its own next job is the easy case.
- The triage rubric comes from the user's job definitions (section 3.2.1) and is sent
  verbatim in every triage request and in the `request-route` tool description, so the
  per-prompt triage and the mid-run tool apply the same criteria.
- The triage request **carries a short extract of recent conversation** alongside the
  prompt, so the active model triages with the context it already has from doing the
  work — not a cold guess about one line of text. The extract is capped (roughly the
  last few entries, a few hundred tokens) so triage stays cheap.

#### 3.2.1 Job rubric (user-defined, sent verbatim to the triage model)

**Root test, applied first:**

| Tier | Test |
| --- | --- |
| Heavy | Ambiguous jobs |
| Light | Clear, well-defined jobs |

**Worked examples, anchored on when the root test is unclear:**

| Tier | Jobs |
| --- | --- |
| Heavy | System design; feature design; analysing goals; debugging; investigating root causes in the codebase; coding standards (defining, reviewing, or reasoning about them) |
| Light | Running a code linter and applying its mechanical findings; simple null-guard errors; simple replacements; simple version-control operations; debugging simple code (within about 100 lines) |

Boundary rule between the two adjacent jobs: a lint finding that needs interpretation —
whether a rule itself is right, or it conflicts with a standard — is coding-standards
work and heavy; an unambiguous mechanical fix is light.

Tie-breaker for jobs not in the lists, or listed on both sides (debugging appears in
both): **ambiguity decides, then scope** — a job whose cause, requirements, or expected
result is not fully known is heavy; a job with a known fault and bounded scope is light.
Unknown scope defaults to heavy (the costly misroute is heavy work
on the weak model, not light work on the big model).
- Rationale for automatic routing at all: routing must add near-zero latency and cost,
  and a wrong guess only moves work between two models the user already runs.
- **Hard capability overrides beat the difficulty answer**: a task that needs images
  routes to the vision-capable model even if classified light; a prompt that cannot
  fit the light model's context window routes to the bigger one.
- Classifier unreachable or unreadable → heuristic fallback (length, code fences,
  multi-file signals); still never blocks the run.
- `before_agent_start` handler: classify `event.prompt` → `pi.setModel()` for the run.

### 3.3 Mid-run re-routing ("as they progress")
- Tool `request-route` (`model-only` exposure): the main model calls it when it sees
  the current job outgrow or undershoot the active model — e.g. a heavy refactor after
  light edits. It re-classifies the job description the model passes in and switches.
- Switches per run are capped (default 4) to stop ping-pong; the cap is configurable.

### 3.4 Subagent routing
- Tool `delegate`: spawns child `pi --mode json -p --no-session --model <routed>`.
- The same classifier runs on the task text; the context-pressure override applies
  (children cannot carry images, so the vision override does not apply to them).
- Optional `agent` names a markdown system prompt in `.pi/agents/` or
  `~/.pi/agent/agents/`, passed to the child via `--append-system-prompt`.
- Optional `tasks` runs up to 8 children in parallel, each routed independently.
- Child environment gets `PI_AUTO_ROUTER_CHILD=1`; the extension skips tool
  registration under it, so children cannot spawn grandchildren.
- Child failure (provider down) returns stderr as an error result, so the main agent
  can retry or absorb the work.

### 3.5 User controls and safety
| Control | Behaviour |
| --- | --- |
| `/router-setup` | pick models per tier, persist profiles |
| `/router` | toggle auto-routing on/off for the session (manual model choice is respected while off) |
| Failover | a delegated child that fails before doing anything (zero assistant turns) is retried once on the other tier's model, notified; children that already ran are not retried. The main session is not pre-flighted — Pi surfaces provider errors itself |
| Status line | `route: heavy anav96/GLM` style footer status, kept current on every switch |
| Usage | child runs recorded via `pi.appendUsage({ kind: "delegate" })`; switches noted in session history by Pi itself |

### 3.6 Known costs (disclosed, not hidden)
- One short classification request per prompt and per delegation, sent to the active
  model.
- Residual risk, accepted by design: a light model can under-classify a ramping job and
  stay light. Mitigations: the asymmetric triage question, the mid-run `request-route`
  tool with a promote-when-uncertain guideline, and provider-failure failover. A
  silently weak answer from an under-classified heavy job cannot be fully eliminated
  client-side; the heavy-always-triage alternative does not remove it either.
- Every switch is a prompt-cache miss on the new model; the cap bounds the churn.
- "Power" beyond the two tiers (fine-grained rankings) is out of scope: tiers are the
  granularity the user asked for.

## 4. Files
| File | Purpose |
| --- | --- |
| `.pi/extensions/auto-router/index.ts` | Implementation |
| `.pi/extensions/auto-router/classifier.ts` | Difficulty classifier + heuristic fallback (import-free of Pi, testable standalone) |
| `.pi/extensions/auto-router/README.md` | Features and usage |
| `.Plans/PLAN_auto-router.md` | This plan |
| `JOURNAL.md`, root `README.md` | Decision log, extension list |

## 5. Verification
1. `tsc --strict` against Pi's shipped `.d.ts` (established method in this repo).
2. Scripted harness: stubbed `ExtensionAPI` + fake classifier server + fake `pi` on
   `PATH` emitting JSON lines. Cases: light→light model, heavy→heavy model, vision
   override, context-window override, classifier down → heuristic, classifier down →
   failover, mid-run tool route, switch cap, recursion guard, profile persistence
   read-back, toggle off → no switching.
3. Live check by the user with both real servers running.
