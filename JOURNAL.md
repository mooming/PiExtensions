# JOURNAL

## 2026-07-11 — SYSTEM.md 전체 워크플로우 리팩토링

### 변경 전
- 기존 프로토콜 11개 항목 + 별도 Review Process
- 오타 수정 3건, 번호 중복 수정 완료

### 변경 후 구조
```
Fundamental Thinking
  ├─ 과학적 사고, 알고리즘 비용 평가
  ├─ 추가 전 필수 필요성 검토
  └─ 코드 간결성 강제

Execution Protocol
  Phase 1: Goal Definition       (Step 1~2) — 요청 분석 + 목표 보완
  Phase 2: Planning              (Step 3~5) — PLAND.md 작성 + 검증 기획 + 승인 (+ UI HTML 프로토타입)
  Phase 3: Execution & Verification (Step 6~9) — 실행 → 검증 → 분석 → 수정 (루프 10회/15분)
  Phase 4: Reporting             (Step 10~11) — 보고 + 다음 단계
  Critical: 코드 간결성 + 전처리기 기반 조건부 로깅

Review Process
  ├─ Code 변경 시: 4-agent 리뷰 (Goal Inspector, Architect, Validator, Joker) → 만장일치 필요
  └─ Code 변경 없을 시: light self-review (체크리스트 기반)

File Management
  ├─ PLAND.md:  계획 (Step 3 작성, 변경 시만 수정)
  ├─ JOURNAL.md: 의사결정 로그 (매 단계 업데이트, *why* 기록)
  └─ Git: 코드 변경 시 필수 (의미 단위 커밋)
```

### 주요 개선점
1. PLAND.md/JOURNAL.md 역할 분리 (계획 vs 의사결정 로그)
2. 코드 작업 여부に関係없이 검증 필수 (테스트 또는 체크리스트)
3. 코드 작업 여부に関게없이 리뷰 필수 (4-agent 또는 self-review)
4. 반복 루프 10회/15분 (이전 3회)
5. 코드 추가 시 필요성 검토 단계 추가
6. 코드 간결성 유지 강제
7. 분석(Step 8)과 수정(Step 9) 단계 분리
8. **구조적 사고 강제** — 사고, 계획, 문서, 보고서, 프로그램 설계 모두 구조적으로. 구조 설계 자체도 불필요한 부분 없이 간결하게.
9. **리뷰 4인체제** — Goal Inspector(결과) + Architect(구조) + Validator(구현) + Joker(유저 관점 혁신). 조커는 상시 활성화.
10. **전처리기 기반 조건부 로깅** — 그래픽 프로그램 상세 로그 필수, #ifdef/#endif로 한번에 전환. 검증 후 로그 제거하지 않고 조건부로 전환.
11. **UI 디자인 HTML 프로토타입** — UI 포함 작업 시 코드 작성 전 브라우저 실행 가능한 HTML 프로토타입 작성 및 사용자 승인.

## 2026-08-30 — New extension: auto-continue

### Goal
When the agent halts with **"Response was truncated before completion."**, auto-submit the
user prompt `Continue if you hasn't completed your planned tasks yet.` on the user's behalf,
resuming the task until complete (truncation ≠ user input).

### Decision log
| Decision | Rationale |
| --- | --- |
| Signal: `assistantMessage.stopReason === "length"` | Source-verified: this is the exact condition that renders the truncation string (assistant-message.js). |
| Hook: `agent_settled` | Fires after SDK's own overflow/compact recovery finishes → no double-continuation; single clean decision point. |
| Mechanism: `pi.sendUserMessage(prompt, { deliverAs: "followUp" })` | Runs a turn to completion; its own `agent_settled` continues the chain. Conditional prompt wording makes it safe when the turn already finished. |
| Cap `maxAutoContinuations` default **256** | Re-entrant `agent_settled` would otherwise loop forever on a perpetually-truncating model. Configurable via `~/.pi/agent/auto-continue.json`. |
| Detection: most recent assistant `stopReason` in branch | Skips user/tool/custom entries; handles assistant(length)+toolResult ordering correctly. |

### Verification
- Runtime logic tested (7/7 cases) against the real `SessionEntry`/`AgentMessage` shapes via
  Node native type-stripping (no compiler installed in this repo).
- Type bindings verified by inspection against installed `@earendil-works/pi-coding-agent` `.d.ts`:
  `SessionEntry` export, `SessionMessageEntry.type === "message"`, `AgentMessage.role` discriminant,
  `sendUserMessage`/`notify`/`agent_settled` signatures.

## 2026-09-15 — model-selector: last selected model was not kept across restarts

### Goal
`/select-model` must survive a Pi restart, as it did before Pi 0.84.3.

### Root cause (bisected, not inferred)
| Evidence | Result |
| --- | --- |
| `setModel` in npm **0.84.2** | `async setModel(model)` → `setDefaultModelAndProvider(...)` **unconditionally** → worked. |
| `setModel` in npm **0.84.3** | `async setModel(model, options = {})` → the write moved inside `if (options.persist)`. |
| Extension-facing action | **Identical in both**: `setModel: async (model) => { await this.setModel(model) }` — passes no `options`, so `persist` is always `undefined`. |
| `ExtensionAPI.setModel` | `(model: Model<any>) => Promise<boolean)` — no options parameter; `ExtensionAPI` has no settings surface at all. |
| Pi changelog 0.84.3 (2026-08-24) | "Fixed `/model` and `/thinking` selections being persisted globally unless explicitly saved with Ctrl+S" — the UI gained Ctrl+S; extensions silently lost persistence. |
| `settings.json` mtime | Sep 6 — unchanged through Sep 15 use; `defaultModel` frozen at a model the server no longer serves. |
| Live `/v1/models` | Serves only `example-org/Example-Model-NVFP4`, so the stale default made `findInitialModel` step 3 fail **silently** (`restoreModelFromSession` warns; `findInitialModel` does not) → fallback to `anthropic/claude-opus-4-8`. |

**None of the five commits under review caused this** — they were diagnostics churn plus `maxTokens`
derivation. The regression lives in the dependency, which is why `git log` on this repo could never
have shown it. The first diagnosis misattributed causality for exactly that reason; the user's
"it used to work" was the missing premise.

### Decision log
| Decision | Rationale |
| --- | --- |
| Write `defaultProvider`/`defaultModel` into `settings.json` rather than keep private state | Restores the *exact* pre-0.84.3 behaviour and lets Pi resolve the model itself, so the right model is active from the first frame — no extra `model_change` transcript entry, no visible switch. |
| Rejected: own state file + re-apply on `session_start` | Zero coupling to Pi's file and immune to a repeat of this class of change, but costs a visible model switch plus an extra session entry on every start. Kept as a documented fallback design. |
| Re-read immediately before writing; touch only those 2 keys | Pi locks the file with `proper-lockfile`, which is **not resolvable from an extension** (verified `MODULE_NOT_FOUND`). Read-modify-write scoped to two keys is the strongest available mitigation; a collision needs a simultaneous Ctrl+S in `/model`. |
| Never overwrite on parse failure / non-object / EACCES | A damaged config must produce a message, not data loss. Verified by test, including read-only (`0o444`). |
| Return failure reasons instead of `console.warn` | `main.js:502-504` deliberately skips `takeOverStdout()` in interactive mode, so console output draws over the TUI — the exact problem commit 5a33a9f fixed. `notify` is both user-facing and render-safe. Added **zero** new console calls. |
| Paths via `getAgentDir()` | Pi's resolver is a public export (`index.js:4`) and its loader aliases the package for extensions (`loader.js:48`), so the import works with no `node_modules`. Same file path on all three OSes and honours `PI_CODING_AGENT_DIR`, which the hardcoded `os.homedir()` path silently ignored. |
| `AbortSignal.timeout()` instead of `fetch(…, { timeout })` | Proved by experiment on Node v26 (the bundle is `#!/usr/bin/env node`) that `timeout` in `RequestInit` is ignored — a stalled endpoint never settled. Startup hung indefinitely, twice, because Pi awaits the extension factory. |

### Verification
15/15 assertions driving the **real** extension under a stubbed `ExtensionAPI` + a live
`/v1/models` server, via Node native type-stripping (no compiler in this repo; same approach as
`auto-continue`). Covered: settings.json absent → created; unrelated keys (`theme`, `packages`,
nested `terminal`) survive; stale default replaced; `setModel()` false → **no write** + error
notify; corrupt JSON / `[1,2]` / read-only → left byte-identical + reason reported; empty file →
recovered; provider list resolved from `getAgentDir()`; stalled endpoint bounded at **~10 s**
(2 × 5 s for primary + fallback) instead of hanging.

Additional checks run afterwards:
* Real `pi --mode rpc` + `get_state` against a sandboxed agent dir proved the persisted default is
  what drives startup resolution — and reproduced the original symptom as an A/B control: a stale
  `defaultModel` resolves to `anthropic/claude-opus-4-8`, the saved one to `my-vllm/…`.
* Real `pi` startup against the user's **live** `settings.json` resolved the saved model.
* **User-confirmed interactively**: `/select-model` now keeps the last selected model across
  restarts, which closes the one path the stubbed suite could not exercise.

### Known limitations / follow-ups
* Windows and Linux are **code-path reasoning, not executed tests**; only macOS + Node v26 verified.
  A three-OS CI matrix would be the only way to claim coverage.
* Not fixed (out of scope, deliberately): custom context length is still session-only; `8110a51`
  left `maxTokens === contextWindow` when the server reports no `max_model_len` (zero output
  headroom); `findInitialModel`'s silent fallback still hides provider-side model changes.
* Pre-existing TUI risk left as-is: `console.log`/`console.warn` at `index.ts:198,201` run at
  startup in interactive mode, same hazard described above.

## 2026-09-16 — SYSTEM.md: added the "Plain Naming" rule

### Goal
The user reported that acronyms and invented code names cause critical misreading and slow
reading. The requested change was to *add a statement* to `.pi/SYSTEM.md` forbidding them — not
to rewrite the shorthand already present in that file.

### Decision log
| Decision | Rationale |
| --- | --- |
| One new row in the Core Principles table plus two guidance bullets | The file's existing design is "table = the law, bullets = how to apply it". Adding to both keeps the rule enforceable without inventing a new section or touching the four-phase protocol. |
| Rule wording covers "things, roles, steps, or diagram nodes" | Those are the four places this repository actually generated unreadable shorthand: a review role named after a card-game character, single-letter flowchart identifiers, lettered steps. Naming the places beats naming the abstract concept. |
| "Write it in full the first time, declare the short phrase, then use only that phrase" | A blanket ban on abbreviations is unusable for genuinely long names, so the rule needs a legal path rather than an absolute prohibition. |
| Exact identifiers kept verbatim as the single exception | File paths, commands, configuration keys, code symbols and log level names must be reproducible character-for-character. Spelling them out would leave the agent unable to act on the instruction — a worse failure than the one being fixed. |
| Rejected: rewriting the shorthand already in SYSTEM.md | The user's follow-up narrowed scope, and that file is the live project system prompt — every rename inside it silently changes agent behaviour. Left as an explicit follow-up below. |

### Verification
- Alignment checked by script over all 12 framed tables: every block's rows share one display
  width, except the pre-existing "Key Results" block (79 vs 81 columns, caused by the
  warning-sign emoji counting as two). The same defect exists at the previous commit, so it was
  not introduced here.
- `git diff`: 4 insertions, 0 deletions — no other line touched. Carriage-return bytes: 0 before
  and after (the editing tool matched an adjacent line fuzzily; confirmed it changed nothing).

### Amendment, same day — established short forms are legal
The user rejected the blanket reading: `UI`, `GUI`, `HTML` are not invented shorthand but the names
practitioners actually use worldwide, so they must stay.

| Change | Reason |
| --- | --- |
| Table row reworded to "No **invented** acronyms or code names" | The unqualified ban would have forbidden the exact terms the user considers ordinary vocabulary. "Invented" is the operative word, and the 58-column limit forced the loss of "out" from "write terms out in full" — meaning is unchanged. |
| Exception bullet rewritten to state two exceptions, naming `UI`, `GUI`, `HTML` as worked examples | "Widely known" is unfalsifiable for a model reading the rule; "does that field's own documentation and code use the short form" is checkable against that field's literature. The longer expansion existing somewhere is explicitly ruled out as a reason to expand. |
| Left the first guidance bullet untouched | It already read "Never invent shorthand", so it was consistent with the narrowed rule before this amendment — editing it again would be churn. |

### Follow-up decision — the review role named Joker stays
The user rejected renaming the fourth review role: the card-game name is intuitive, so it stays.

| Item | Decision and reason |
| --- | --- |
| `Joker` | Unchanged. The ban is scoped to *private* code names — names that only make sense to whoever coined them. `Joker` carries a publicly readable connotation (the seat that argues the user's side and pushes for the unexpected improvement), so no memorised mapping is needed and the rule is not violated. Renaming a review role would also move the review's behaviour, a second reason not to touch it. |
| My earlier report flagging `Joker` as a violation | Retracted as a false positive. I tested the name against "is it a literal description of the job" instead of against the rule's actual test, which is "does the reader need a mapping held in memory". That misapplied test is the reason this row exists — without it, the next pass would flag the same name again. |
| Criterion for this file's own vocabulary | A name's etymology is irrelevant to the rule; only whether it self-explains to the reader matters. So `Joker`, `Goal Inspector`, `Architect`, `Validator` all stand, while the flowchart node letters `A` through `F` remain genuine violations — pure symbols whose meaning exists only in the diagram that defines them. |

### Verification of the flowchart identifier rename
Checked that the rename changes names and nothing else, by resolving each arrow endpoint through
the declaration map first (the way the diagram language itself resolves them) and comparing the
resulting arrow sets: 6 arrows before, 6 after, both endpoint texts and both branch labels
identical, box set identical, single-character identifiers reduced from six to zero.

## 2026-09-16 — SYSTEM.html: bilingual readable version of the system prompt

### Goal
`.pi/SYSTEM.md` is read by the agent as plain text; a human opening it sees box-drawing tables and
a diagram that never renders. The user asked for an HTML version in the project root with an
English / Korean switch, and the diagrams drawn as SVG.

### Decision log
| Decision | Reason |
| --- | --- |
| Both languages carried in the document as sibling pairs, switched by one `data-lang` attribute on the root element | No rendering step and no content duplication in a second file: one document, one truth, and the switch is a single attribute write. Every English element has an adjacent Korean twin, which a checker enforces. |
| Initial language taken from stored choice, else from the browser language | The reader should not have to pick every time; the choice persists across visits. |
| Diagrams hand-drawn as inline SVG instead of loading a diagram library from the network | The file must open with no network and no build step. A library would also redraw the diagram from the same text the reader is already reading, adding nothing. |
| Flowchart identifiers named with words (`ExecutePlan`, `Verify` …) inside the SVG markup | Follows the naming rule added earlier the same day: the markup a reader inspects should not need a symbol table. |
| English side reworded where the source has a slip ("ask to users", contractions, slashed pairs like "tests/checklists") | The page is the readable rendering of the prompt, not a byte-for-byte transcription. Every deviation is listed to the user rather than left silent. |
| Kept the source's short criteria column *and* its detailed criteria list for the reviewers | A first pass collapsed both into one column and dropped phrases such as "improvements, pain points"; the completeness checker caught it, so the table now mirrors the source structure. |

### Verification
No browser is installed in this environment, so nothing was verified by eye. Checks that did run:
* Markup balance parsed with a real hyper text markup parser: no unclosed or crossed tags (one was found and fixed — the report-format section).
* Language pairing: 160 English elements, 160 Korean elements, 160 adjacent pairs.
* Self-containment: no network address, no script or style source, no import anywhere in the file.
* Diagram geometry: every label's width estimated per character class (Korean syllables at one em,
  Latin at about half) with font size inherited through groups, then checked against its own box,
  against the canvas, and against every other label. Two overflows found and shortened; no overlap
  remains in either language.
* Style sheet: balanced braces, no malformed declaration, and every class used in markup is styled.
* Content coverage against `.pi/SYSTEM.md`: all 124 content lines, with diagram syntax excluded,
  reduce to deliberate rewordings only — no dropped content.
* Toggle script: syntax-checked with Node; both button identifiers it queries exist.

### Known limitations
* Layout is verified by measurement, not by a rendered screenshot. Font metrics differ per machine,
  so a reader on an unusual font set could see a tight label.
* The page is a snapshot: it does not regenerate itself when `.pi/SYSTEM.md` changes.
* The source file's logging example has an unclosed code fence, which the source still has; the page
  shows the snippet correctly regardless.

### Amendment — the page now opens in English
The user asked for English to be the default. Replaced the browser-language guess with a fixed
English start; a language the reader clicks is still remembered for the next visit.

| Point | Detail |
| --- | --- |
| What changed | The initial language is English unless the reader previously clicked a button. The earlier browser-language heuristic is gone, so a Korean browser no longer opens the page in Korean. |
| Deliberate remaining exception | An explicit click is honoured on later visits. If the reader clicked Korean once, the page still opens in Korean by design — this is a remembered choice, not a default. |
| Verification | Behaviour tested in Node against a stubbed browser: five cases — Korean browser / English browser / no browser language reported / Korean remembered / nonsense stored. All open in the expected language, exactly one toggle button is lit, and clicking Korean switches and stores. The markup already declares English, so nothing flashes in Korean before the script runs. |
| Harness note | Two of the first five reported failures were the test's own bugs: it read the language and button state *after* its synthetic click, so the click had already overwritten them. Snapshots at open time fixed the readings; the page never regressed. |

## 2026-09-16 — four-role review of the change set, before pushing
Ran the review panel the project's own protocol requires. Goal Inspector, Architect and Validator
each ran as an independent agent against the diff; the Joker seat could not run as an agent (first a
context-length failure, then an authentication failure on the substitute model), so that seat was
filled by the author — its findings carry less independence and are labelled as such.

### Defects found and fixed
| Lens | Finding | Fix |
| --- | --- | --- |
| Validator | Style sheet targeted `nav.toc` while the markup is `<nav><ul class="toc">`, so the contents row never received its rules and would have printed as a bulleted vertical list | Selectors retargeted to `ul.toc` and `.toc a`, including the print rule |
| Architect, Validator | Heading "Detailed criteria for the four reviewers" emitted after the bullets it names, leaving an empty section | Heading moved above its list |
| Validator | Each phase card's border was drawn inside its own clipping region, so the outer half of the stroke and the corner joins were cut | Border drawn last, outside the clip; the clip now only shapes the coloured header band |
| Validator | Diagram accessible names were hard-coded English `aria-label`, so a Korean reader with assistive technology heard English | Both diagrams now named through their bilingual captions via `aria-labelledby`; the verification diagram gained a caption |
| Validator, Architect | Style sheet carried `.note`, `.rule`, and three colour variables nothing used | Removed; the status cells now carry a real tint, so status is not colour-only-on-emoji |
| Architect | The ten-loops-or-fifteen-minutes limit, stated once in the source, appeared four times in the page | Reduced to two: the phase card that shows the loop, and the source-faithful table caption |
| Validator | "When code was changed" narrowed the source's "When Changes Were Made" | Widened to "When something was changed" |
| Validator | Legend label overran its box by about three pixels | Legend row wording shortened, box widened by six |
| Goal Inspector | The file-management table rows for the prompt pair, and promoting "Speak like a deep thinker…" to a bullet, were additions nobody asked for — the user had narrowed request one to "add a statement" | Both reverted in the plain text and in the page, so the pair stayed in step while scope stayed where the user put it |
| Goal Inspector | `AGENTS.md` stated the fidelity clause twice | One clause remains |
| Author's own check | The fix that demoted the bullet left a duplicate list close | Removed; markup walk clean |

### Findings accepted rather than fixed
| Lens | Finding | Why left |
| --- | --- | --- |
| Architect | The naming rule occupies roughly fifteen percent of the prompt's words while the other five principle rows carry no bullets at all | True imbalance. Shortening means dropping either the verbatim-identifier exception or the legality test for short forms, both of which the user asked for in this session. Left long on purpose; offered as a separate decision |
| Architect | The class token `i18n` on 320 elements carries no style rule | It marks a paired element for the reader and for the pairing checker, which switches on `en` and `ko` |
| Architect, Validator | Diagram key, captions and section navigation have no counterpart in the plain text | The synchronization rule now says explicitly that reader affordances the plain text cannot hold live in the page alone |
| Joker (author-filled) | Nothing detects drift: a future edit to the plain text that forgets the page is invisible | Needs a checker script, which is a new artifact. Proposed to the user rather than added unasked |

### Process deviations disclosed
* No `.Plans/PLAN_*.md` was written for either task, although the protocol's step three calls for one.
  `JOURNAL.md` carries the decisions and reasons; the plan files were skipped.
* Diagram layout is verified by measurement, not by a rendered screenshot: no browser is installed
  here. Font metrics vary by machine, so a label could sit tighter than measured.

## 2026-09-24 — model-selector: thinking 능력 하드코딩 제거, 서버에서 실측

### Goal
The user asked whether the extension sets `thinking` appropriately per model. It did not:
`fetchProviderModels` returned `reasoning: false` for every model, so Pi offered only `off`
(`getSupportedThinkingLevels` short-circuits on `!model.reasoning`, `pi-ai/dist/models.js:551`) while
the server was thinking anyway. The user then asked for the answer to be obtained through
`/select-model`, and chose measurement-plus-fallback over presets or manual entry.

### Measurements that decided the design
All taken against the user's live servers during this session, not from documentation.

| Measurement | Result | Consequence |
| --- | --- | --- |
| `GET /v1/models` field list — vLLM | `id, object, created, owned_by, root, parent, max_model_len, permission` | No reasoning information. Capability cannot be read. |
| `GET /v1/models` field list — Ollama | `id, object, created, owned_by` | Same, and not even `max_model_len`. |
| vLLM accepted `reasoning_effort` | `none`, `low`, `medium`, `xhigh`; **HTTP 400** for `minimal`, `high`, `max` — `Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.` | `reasoning: true` alone would fail *every* request: `settings.json` has `defaultThinkingLevel: high`, which is one of the rejected spellings. |
| Ollama accepted `reasoning_effort` | all seven, no 400 | Vocabulary is per-server, so it cannot be a constant. |
| No control field sent | 123–3559 characters of reasoning returned | `reasoning: false` does not switch thinking off; it just stops Pi from asking. |
| `reasoning_effort: "none"` | 0 characters of reasoning | A real off exists on this server, so off is worth claiming. |
| Top-level `enable_thinking: false` | ignored, thinking continued | Pi's `compat.thinkingFormat: "qwen"` would not work here — which is why the fix is the level map, not a compat setting. |
| `chat_template_kwargs.enable_thinking: false` | honoured, thinking suppressed | Noted for completeness; Pi's `qwen-chat-template` format would also send `preserve_thinking: true`. |
| `low` 2799 / `medium` 1682 / `xhigh` 3618 characters, identical prompt | levels do not order monotonically | Effort names are nominal on this server. No calibration applied — out of scope and unfixable from the client. |
| Ollama `POST /api/show` | `capabilities: ["completion","vision","tools","thinking"]` | Thinking *and* vision are discoverable for Ollama. Deliberately out of scope; recorded as a proposal. |
| `GET /server_info` on vLLM | 404 (`/version` answers) | No introspection endpoint to fall back on. |

### Decision log
| Decision | Reason |
| --- | --- |
| Measure by request, instead of inferring from the model id or keeping `false` | A name-based guess is unverifiable, and the hardcoded `false` was measured to be wrong in both directions. |
| Ask inside `/select-model`, with **Measure against the server** as the first option | The user's explicit choice. Also keeps capability where the model is already being chosen. |
| `thinkingLevelMap` is always stored and written together with `reasoning` | The 400 measurement: the flag without the map breaks every request, so the pair is the smallest unit that cannot fail. |
| Unknown level rounds **up** to the nearest accepted value | Pi's own `clampThinkingLevel` searches upward first (`models.js:563-578`). Rounding down would also silently do less than the user selected. |
| `off` set to `null` unless the server has a value that truly disables thinking | Registering an `off` that stops nothing is the exact defect this change replaces; Pi then drops the level from the list, which is the truth. |
| An unreadable server yields a fallback question, never a guess | A coarse vocabulary harms nothing; a wrong one fails every request. Asymmetric cost. |
| Stored in `model-capabilities.json`, beside `vision` | Consistent with the 2026-09-17 decision. `models.json` is Pi-validated, and one wrong key there costs every provider. |
| `saveCapability` merges, and its read-back guard checks the keys actually written | Two prompts now write one entry. The old guard compared `vision` only, so a write that dropped the thinking map — or the vision answer — was reported as saved. |
| Probe lives in `thinking-probe.ts`, importing nothing from Pi | So it can be run directly (`node --experimental-strip-types`) against live servers. Importing `index.ts` pulls the Pi package in, which is the thing the test should not need. |

### Verification
| Check | Method | Result |
| --- | --- | --- |
| V1 live probe, both servers | `node --experimental-strip-types` on the real probe module | vLLM produced `{off:none, minimal:low, low:low, medium:medium, high:xhigh, xhigh:xhigh, max:xhigh}` — identical to the map built by hand from raw measurements earlier in the session. Ollama produced the identity map. 4.8 s and 26.3 s. |
| V2 classification rules | 13 cases on synthetic responses (partial vocabulary, missing off value, all rejected, dead baseline, transport throw, URL shapes) | All pass |
| V3 loads the way Pi loads | `createJiti` with Pi's own alias set and `moduleCache: false` (`loader.js:416-427`) | `index.ts` and its `./thinking-probe.ts` import resolve; `/select-model` registers |
| V4 whole command path | Scripted `ExtensionAPI` + a throwaway `PI_CODING_AGENT_DIR`, three runs: measure / keep / text-only | Capability file and Pi registration carry flag + map; `settings.json` gains only `defaultProvider`/`defaultModel`, other keys intact; `[thinking]` tag appears after measuring; "Keep current answer" re-probes nothing |
| V5 no mapped value is rejected | The probe's own accepted list is the map's source | 400 appears only for values excluded from the map |
| Type check | `tsc 5.9 --strict` against Pi's shipped `.d.ts` | 0 errors; `HEAD` had 6 (below) |

### Defects found by the type check and fixed in passing
| Defect at HEAD | Fix | Effect today |
| --- | --- | --- |
| `ctx.ui.input(title, { placeholder: "…" })` at four call sites — the second parameter is a string (`types.d.ts:74`) | Pass the string | None visible: Pi's `ExtensionInputComponent` names the parameter `_placeholder` and discards it. Latent, and it becomes real the moment Pi honours it. |
| `err.message` in a `catch` under strict mode | `(err as Error).message` | Type-only |
| `modelsData.map(m => …)` implicit any | `(m: any)` | Type-only |

### Known limitations
* Measurement reads **vocabulary**, not calibration. It cannot say whether this server's `medium`
  thinks more than its `low`, and measured lengths do not order monotonically.
* A server that thinks by default and exposes no disabling value measures `reasoning: false`, and
  thinking there stays uncontrollable. The notification states it rather than hiding it.
* First selection of a model costs eight short requests — about 26 s against a cold local model.
* `[vision]` and `[thinking]` tags are read from Pi's registry, so a model whose capability changed
  server-side shows the old tag until the provider is re-registered.
* Two servers were tested: remote vLLM (Qwen3.8) and local Ollama. llama.cpp and LM Studio paths are
  untested — they are the reason the fallback dialog exists rather than a silent default.
* No real Pi session was launched: the command ran against a scripted `ExtensionAPI`. The TUI's
  rendering of the new prompts, and Pi's persistence of a per-model thinking level, are unobserved.

### Process note
`.Plans/PLAN_model-selector-thinking.md` was written before implementation, unlike the two entries
above that disclosed skipping it.

### Follow-up — `/measure-thinking-levels`, and why re-measuring is a command
The user asked whether a stored measurement is needed at all, then proposed asking to re-measure when
the model or effort setting changes, and finally settled on a dedicated command. Naming was theirs:
`/measure-thinking-levels` over the earlier `/measure_reasoning_effort` suggestion.

| Question examined | Finding |
| --- | --- |
| Does Pi report the thinking level being *changed*? | `pi.on("thinking_level_select")` exists, but `AgentSession.setThinkingLevel` emits only when `effectiveLevel !== previousLevel` (`agent-session.js:1364-1378`). On a model registered without reasoning the only available level is `off`, so the level never changes and **the event never fires** — the exact situation a re-measure prompt would be needed for is the one it cannot observe. |
| Does Pi report the model being changed? | Yes: `model_select` with `source: "set" | "cycle" | "restore"` (`agent-session.js:1238-1244`), and dialogs are available where `ctx.hasUI`. So a prompt on model switch is *possible* — declined in favour of the command, and available later if wanted. |
| Can a stale map be detected from the response? | Partially. `after_provider_response` carries `status` and `headers` only (`types.d.ts:533-537`) — no body, so a 400 cannot be confirmed as "Unexpected reasoning effort" without guessing among unrelated 400 causes. Not used. |
| Decision | `/measure-thinking-levels`: measures the current model, saves, re-registers, and re-binds the session. Explicit, zero extra requests when nothing is wrong, no dialog that can misfire at startup or during a session restore. |

Why re-binding the session matters: the session holds the `Model` object it was handed, so updating
Pi's registry alone does not change what the next request sends. The command therefore re-reads the
live registry entry and calls `setModel` on it — the same reason `/select-model` does. It deliberately
does **not** write `defaultProvider`/`defaultModel`, because re-measuring is not choosing a model.

Both measurement paths now share `measureThinkingCapability`, so the probe and its fallback dialog
cannot drift; verified by driving the new command in the scripted harness (measure → false → measure
again), including that an unmanaged provider is refused rather than probed blind. Type check still
clean.

### Follow-up — OpenAI-compatible API only, by decision
While answering whether audio input is possible, Ollama's native endpoints turned out to declare
per-model capabilities, which is exactly the information this extension asks and probes for. The user
chose to keep the OpenAI-compatible surface only and continue with `/measure-thinking-levels`.

| Measured | Result |
| --- | --- |
| `GET /v1/models` — vLLM | `id, object, created, owned_by, root, parent, max_model_len, permission`. No capability field of any kind. |
| `GET /v1/models/<id>` — vLLM | HTTP 404: the OpenAI retrieval endpoint is not implemented. |
| `GET /v1/models`, `GET /v1/models/<id>` — Ollama | `id, object, created, owned_by`. Nothing about modality or reasoning. |
| `GET /api/tags` — Ollama native | Per-model `capabilities`: `qwen3.8:27b-mlx` = completion/vision/tools/thinking, `gemma4:12b-mlx` = completion/vision/**audio**/tools/thinking, `ornith-1.5:9b` = tools/thinking/completion/vision. One request covers every model. |
| Audio through the current model | `input_audio` content part -> HTTP 400 `At most 0 audio(s) may be provided in one prompt.` The deployment has no audio encoder. |
| Audio through Pi | Input modalities are `text | image` only (`model-config.js:146` and `:158`); no audio content type exists in Pi's message types. Unreachable regardless of what a server declares. |

| Decision | Reason |
| --- | --- |
| Do not read `/api/tags` or `/api/show` | Recognising Ollama means special-casing base URLs or adding a provider flag. That is where a generic OpenAI-compatible selector stops being generic, and the benefit -- skipping a one-time question and a one-time eight-request probe -- does not pay for it. |
| Keep probing as the single mechanism | One code path answers the same question on vLLM, Ollama, llama.cpp, LM Studio and anything else that speaks the API, instead of a table of server quirks. |
| Recorded anyway | The measured capability lists are the clearest available statement of what those servers know about their own models, and they confirm the probe is right: the two Ollama models that declare `thinking` accept all seven `reasoning_effort` values. |
| Audio needs no decision here | It is out of reach at the Pi layer, so no capability plumbing would help even if the model had an encoder. |

### Follow-up — the measurement reported nothing on screen, and why
The user ran `/measure-thinking-levels` and saw no log and no notification. Reading Pi's TUI showed two
separate causes, both in how Pi renders extension output.

| Pi behaviour | Code | Effect on this extension |
| --- | --- | --- |
| `ui.notify(msg, "info")` calls `showStatus`, which **replaces one dim status line in place** | `interactive-mode.js:2878-2886` | The two info notifications this extension emitted overwrote each other; only the last existed, in dim colour. The measured level map was therefore invisible. |
| `ui.notify(msg, "warning" / "error")` **appends** a persistent line | `interactive-mode.js:3525-3528` | Warnings survive; successes do not. Explains why the fallback path was visible and the happy path was not. |
| `setWorkingMessage` updates the text only if a working indicator is already active, and `setWorkingVisible(true)` shows it only when `session.isStreaming` | `interactive-mode.js:1663-1673`, `1905-1910` | A command handler is not a streaming turn, so the "Measuring..." working message was dead code that could never render. |

| Decision | Reason |
| --- | --- |
| Say everything in **one** info line per command | Two info lines are one line in practice. The composed line carries the mapping, the values the server rejects, whether the server thinks by default, and the pointer to `/thinking`. |
| Emit a status line **before** probing | Replaces the unrenderable spinner. It is then replaced by the result, which is the "Measuring... then result" sequence the user asked for. |
| Group levels that share a server value (`minimal/low=low`, `high/xhigh/max=xhigh`) | Everything has to fit one wrapped dim line; grouping cut the mapping roughly in half without losing a level. |
| Keep warnings appended, successes in the status line | Matches how Pi renders them rather than fighting it. |
| Remove the `setWorkingMessage` calls rather than guard them | Proven unable to render outside a streaming turn; keeping a call that cannot draw anything is decoration. |

Verified by extending the scripted harness: the pre-probe line appears first and names the request
count, the final line contains the grouped mapping and the `/thinking` pointer, the grouped form matches
`off=none minimal/low=low medium=medium high/xhigh/max=xhigh` exactly, and no working-indicator call is
made at all. Type check still clean.

## 2026-09-27 — SYSTEM.md: three-sentence reporting rule, prose boxes removed
The user supplied a reporting guide — reports must stay compact, ideally three sentences,
structured Cause / Progress / Conclusion, because long prose is not human-readable — and
asked for it in an appropriate place, in corrected English. The draft conflicted with the
existing Report Format Template (five sections, "up to 10 sentences" of prose), so the
conflict had to be resolved first.

| Decision | Reason |
| --- | --- |
| Three sentences govern prose; the five-section template stays | User's chosen option. Section 1 Executive Summary carries the whole prose: one Cause, one Progress, one Conclusion sentence. Sections 2, 3, 5 keep their slots but carry no prose — the three sentences already say them. |
| Tables, diagrams, code stay exempt from the limit | They are data displays, not prose; the Visual Communication principle and the Key Results metrics table remain fully usable. |
| Rule recorded in three places: Core Principles row, step 10, Report Format Template | It constrains the report at every point a report is specified; one isolated mention would be easy to miss while filling the template. |
| Box-drawing borders removed from non-table content | User: border lines on prose are noise. Report Format Template sections now use headings and bullet points; Key Results became a real Markdown table. Box-drawn genuine tables elsewhere in the file are kept, with widths script-verified. |
| English of the draft corrected | "Cause, Progress, Concolusion will be ideal structure" → Cause / Progress / Conclusion, one sentence each; the reason (long prose is unreadable) kept as the rule's justification. |
| SYSTEM.html updated in the same commit | AGENTS.md synchronization rule: same content, English and Korean — core-principles row, step 10 row, report-format intro and cards. |

Verified by script: every box block uniform width, zero borders left inside the report
template, HTML tag balance clean, rule text present in both files.

---

## 2026-10-09 — SYSTEM.md English pass; reporting budget moved from a three-sentence total to per-section limits

The user rewrote the front matter and the Core Principles of `.pi/SYSTEM.md` in plainer
prose and asked for an English review, then for the readable page and a commit.
Fifteen items were corrected: three typos (`sicentifically`, `comprensive`,
`self-documentd`), six grammar faults (missing articles, "Focus on what are asked",
"make sure goals with user's confirmation"), and six wordings an agent could parse
two ways. Two more rules arrived from the user while the work was in flight.

| Decision | Reason |
| --- | --- |
| Front matter split into checking one's own work (internal, every step) and asking the user (only while the goal is unclear or information is missing) | User's chosen option. One sentence had covered both, so "keep self-questioning" could be read as "keep asking the user" during execution and verification, which later phases forbid. |
| Duplicate lead-in line deleted; the three requirement bullets kept as full sentences | "Your work must be" repeated bullet 1 word for word, and could not introduce bullets whose subjects are the plan and the code. |
| Core Principles table, the "Additional guidance" list, and the **Plain Naming** rule removed from `SYSTEM.html` as well | The user's edit deleted them from `.pi/SYSTEM.md`, and AGENTS.md requires the same content in both files. This reverses the 2026-09-16 decision recorded above, so it is noted here rather than left silent. |
| Reporting prose is capped per section, with no total cap: Motivation 2, Progress 1, Conclusion 2, Problem Context brief, Recommendations 3 | User's chosen option. Their edit had set per-section limits while the rule paragraph and step 10 still forbade three sentences in total; an agent cannot obey both. The tighter alternative was offered and declined. |
| Report field renamed Cause to Motivation everywhere | The user renamed it in the template. Step 10, the rule paragraph, and both HTML cards still said "cause". |
| Heading claim "the only place report prose appears" dropped from section 1 | Sections 2 and 5 now carry prose, which made the claim false. |
| The two user rules added mid-task — reviewing the user's English, and commit message size — were corrected and mirrored to HTML too | Committing them in Markdown only would have left the page out of sync on the very day the sync was the task. |
| Parity is checked by token stream, not by string equality | AGENTS.md allows the readable page to tidy a sentence. Nine prose lines differ in wording by design; each was read side by side and confirmed to carry the same rule. |
| Step 10's box-drawing row rewritten with computed padding; all seven box blocks re-measured | A hand-aligned ASCII table breaks as soon as its text length changes. |
| Left as found: the unclosed ```c fence, `## UI Design` outranking `### Logging Strategy`, and the HTML heading "User interface design with HyperText Markup Language" | None of them is an English fault and none is this task. The last is a leftover of the removed Plain Naming rule — flagged, not changed. |

Verified by script: typos and removed rules absent from both files, 114 English spans
matched by 114 Korean spans with none empty, tag balance clean, no network references,
13 of 13 table cells and 44 of 53 prose lines verbatim, the 9 residuals reviewed
manually as paraphrases.

---

## 2026-10-14 — SYSTEM.md English pass: definite errors and non-idiomatic wording

### Goal
The user had rewritten the front matter of the Report Format Template in `.pi/SYSTEM.md` —
the triage paragraph, the twenty-line ceiling, "five sentences" to "five lines" — without
touching `SYSTEM.html`, and asked first for an English review, then for the definite errors
and the non-idiomatic wording to be fixed. The ambiguity items stayed as found.

### Decision log

| Decision | Reason |
| --- | --- |
| "the requrest" → request; "follow the below instruction" → "follow the instructions below"; "is not simple to answer with the quick and simple report" → "cannot be answered with a quick, simple report" | The three real faults in the new passage: a typo, *below* placed before its noun, and a subject that cannot be "simple to answer with" a report. |
| "within 12 sentences" → "of no more than 12 sentences" | *Within* counts an interval, not a ceiling; it reads as a literal transfer of 〜이내. |
| "while the goal is still unclear" → "whenever the goal is unclear" | *While* names a duration, so the condition reads as a time window that must eventually close. Korean line changed from "모자라는 동안에는" to "모자랄 때마다" to match. |
| "One special thing" → "One additional instruction" | The old phrase was a bare fragment with no heading role, and the bullet under it is an instruction, not a thing. |
| Comma splices in the Architect and Validator criteria joined with a semicolon | Two finite verbs joined by a comma alone. The HTML already used a semicolon, so this also closes a parity gap rather than inventing a style. |
| Closed the ```c fence under Logging Strategy | The fence was never closed, so it swallowed the "Log levels" bullet and the rest of the section whenever the Markdown rendered. Reverses the 2026-10-09 "left as found" decision, at the user's request. |
| `## UI Design with HTML` demoted to `###`; `## File Management Structure` left at `##` | The page puts UI design at `<h3>` under §05 Special requirements and File management in its own numbered §06, so matching the page fixes the Markdown's own outranking-heading fault without inventing a third structure. Reverses the other half of the same "left as found" decision. |
| Triage paragraph and the twenty-line ceiling added to `SYSTEM.html` §07 | The user's uncommitted edit added them to the Markdown only. AGENTS.md requires the same content in both files in the same commit, so mirroring is part of this task, not an extra. |
| "it creates another heavy job" mirrored faithfully, not improved | It is on the ambiguity list the user chose not to fix, so the page carries the rule as written rather than a quieter paraphrase of it. |
| Committed the user's uncommitted lines alongside the fixes | The typo fix sits inside their new sentence, so the two cannot be split into separate commits. |

### Verification
Verified by script (17 checks, all passing): the seven faulted strings absent from the
Markdown; code fences balanced; UI Design and Logging Strategy both at level 3 under
Special Requirements; both semicolon joins present; 115 English spans matched by 115
Korean spans with none empty; tag balance clean; no network references; each new phrase
present in the page; the four touched rules present in both files.

### Amendment, same day — the quick-report ceiling moved from sentences to lines
The user then set the quick report to "no more than twelve lines" rather than twelve
sentences. Both ceilings now count lines and twelve sits below twenty, so the two limits are
at least comparable. The same shift had already been made in the Markdown for commit
messages — "five sentences" to "five lines" — but `SYSTEM.html` still said five sentences in
both languages. That desync was the first pass's miss: its script re-checked only the rules it
had touched, so an untouched line changed by the user's own edit slipped through. The page is
now corrected, and the script extracts every number-plus-unit pair from both files and
compares them as sets, so a future change to one unit has to fail a check.

| Decision | Reason |
| --- | --- |
| Numeral spelled out as *twelve*, not 12 | Matches "twenty lines" two paragraphs below; the prompt already writes its ceilings in words. |
| Verification rewritten to compare number-plus-unit pairs across both files | The miss was a coverage gap, not a typo. Checking the limits as a set makes any unit change in either file a failure until the other follows. |
| Korean numeral pattern dropped `` | A word boundary silently never matches inside multi-character Korean numerals — 다섯, 열두, 스무 — so the first run reported a mismatch that belonged to the regex, not to the files. |

### Left for a later decision
- Six wordings an agent can read two ways: the twelve-line and twenty-line ceilings now share
  a unit but not a scope, so nothing says whether the twenty-line total also caps the quick
  report; "Conclusion" carries two different limits (2 sentences in the summary,
  3 in section 5); "10 iterations or 15 minutes" has no *whichever comes first*; the commit
  body limit does not say whether the title counts; "overscope" is not standard English.
- The review role named **Joker**. Its focus is the user's perspective, so *User Advocate*
  or *Devil's Advocate* says what it does; *joker* reads as a playing card or a prankster.

## 2026-10-14 — SYSTEM.html: the UI design heading stops spelling out HTML

The user asked to mirror a SYSTEM.md change into `SYSTEM.html` and commit. No uncommitted
Markdown change existed — `git status` was clean at `9941001`, which had already carried the
"twelve lines" edit into both files. A parity audit over all 141 Markdown content units found
the tree already in sync, except for the one defect the previous entry had parked under
*Left for a later decision*: the §05 heading read "User interface design with HyperText Markup
Language" while `.pi/SYSTEM.md` says `### UI Design with HTML`.

| Decision | Reason |
| --- | --- |
| Audited instead of trusting the last commit message | `9941001` claimed parity, but its own journal entry says the check covered only the number-plus-unit pairs it had touched. A claim of verification is not verification. |
| Fixed the heading only, not the prose under it | A heading is a navigational label and should name its section the way the Markdown names it; a sentence may be spelled out for readability and still carry the same content, which is what AGENTS.md permits. |
| English follows the page's sentence case — *UI design with HTML* | The page already lowercases heading words ("Logging strategy", "File management structure") where the Markdown uses title case. Content matches, casing follows the page's own convention. |
| Korean heading left as is | `HTML로 하는 화면 설계` already used the acronym, so only the English had drifted; the fix also ends the English/Korean disagreement inside one heading. |

### Verification
Checked by script, all passing: `HyperText` absent from the page; the new heading present and
equivalent to `.pi/SYSTEM.md:136`; 152 English spans still matched by 152 Korean spans, none
empty; tags balanced; no network references; every number-plus-unit pair still equal across the
two files; the 141-unit audit rerun with no new gap.

### A defect found on the way, left alone
`JOURNAL.md` line 493 holds a literal backspace byte (0x08) inside a code span, where the text
meant to show a `\b` regex token. It renders as an empty span. Left alone here to keep this
commit to one change; it needs a separate pass over the journal's code spans.

## 2026-11-04 — New extension: auto-compact

### Goal
Compact the session context automatically instead of waiting for Pi's built-in
last-resort compaction (`contextWindow − 16384` tokens).

### Design decisions (and why)
- **Both triggers evaluated at `agent_settled`** — the event fires only when the run fully
  settled (no retry/compaction/queued continuation pending), so compaction can never
  interrupt work. Pi's own threshold compaction can fire mid-run; ours does not.
- **User chose option (a) for "meaningful"**: every completed, non-aborted run counts.
  Consequence: routine compaction fires after nearly every run; the cooldown paces it.
- **Threshold (e.g. 400k) bypasses the cooldown** — it is a safety guard and must not be
  starved by the rate limiter. Routine trigger is the only one the cooldown gates.
- **Cooldown refreshed by ANY compaction source** (`session_compact` /
  `session_compact_failed`): ours, manual `/compact`, Pi built-in. Failed compactions also
  refresh it, preventing tight failure loops.
- **`tokens == null` skip** — usage is unknown right after a compaction, before the next
  response; checking then would be meaningless.
- **Config `~/.pi/agent/auto-compact.json`, per-field validation** — same convention as
  `auto-continue.json`; one bad field falls back without disabling the others.
- **`/auto-compact on|off` persists** by patching the JSON (unknown keys preserved).
- **Threshold > contextWindow warning** in status — a threshold above the model's window
  can never fire; visible instead of silent.

### Files
`.pi/extensions/auto-compact/index.ts`, `.pi/extensions/auto-compact/README.md`,
root `README.md` entry, `.Plans/PLAN_auto-compact.md`.

### Verification (2026-11-04, continued)
- **Typecheck**: `tsc --strict` against installed pi 1.8.0 types — PASS (one fix: command
  handler must be `async`).
- **Load + skip path** (print mode, tiny session): extension loads, run completes, no
  compact attempt — correct (session < 20k routine minimum).
- **Trigger wiring** (probe extension logging lifecycle events, temp config
  `thresholdTokens: 1`): `agent_settled` fired with valid usage → `ctx.compact()` called →
  `session_before_compact`/`session_compact_failed` events observed. Two findings:
  1. Pi refuses to compact when a single turn exceeds `keepRecentTokens` (no valid cut
     point) → "Nothing to compact" — benign, handled, cooldown refreshed.
  2. `--print` mode teardown aborts a settle-time compaction (`aborted=true`) ~3ms after
     settle. Built-in compaction survives print mode only because it fires mid-run.
     → Documented as a print-mode limitation; TUI/RPC are unaffected.
- Full success path (summary call → compaction entry) is Pi's own `compact()` machinery —
  the same path a manual `/compact` uses in the TUI; every extension-owned link proven
  above. Residue cleaned (temp config, probe, fillers, test sessions).

### PR review loop (2026-11-04) — PR #2
- **Round 1**: Validator — stuck `compactInFlight` (stale-ctx sync throw / swallowed
  events) → try/catch + 5-min watchdog. Architect — deduped config read (`readRawConfig`).
  First watchdog attempt **hung print mode** (pending timer keeps the event loop alive) —
  fixed with `.unref()`; verified live (`process exiting` 3ms after settle again).
- **Round 2**: Validator — user abort reaches `onError` as "Compaction cancelled";
  reporting it as a failure was misleading → info "Auto-compact cancelled."
- **Round 3**: clean — unanimous pass (Goal Inspector / Architect / Validator / Joker).
- Also fixed: first commit had a mangled auto-detected git identity; amended to the
  repo's author and set repo-local `user.name`/`user.email`.

### Routine 최소 토큰 20k → 96k (2026-11-05) — 사용자 요청
- `ROUTINE_MIN_TOKENS` 기본값을 96k로 상향: routine 정리는 "요약할 만큼 충분한" 큰
  세션에서만 동작. threshold 트리거는 영향 없음. index.ts 문서 + README 3곳 동기 수정.
- 검증: `tsc --strict` 통과. 23.8k·90.7k 세션 모두 스킵 (구 코드 20k였다면 발동했을
  구간 → 상수 실적용 증명). 발동 배선은 1라운드 probe로 이미 증명됨.
- 관찰: 테스트 모델(128k 창)의 실질 overflow 라인은 ~99k. 96k+ 밴드가 좁아 fire-side
  직접 관측은 불가 — overflow의 성공/실패 모두 쿨다운을 갱신해 settle 시점 routine을
  억제하는 것을 라이브로 확인 (소스 간 중복 방지, 설계대로). 128k 창 모델에서는 routine
  트리거가 [96k, ~99k)에서만 발동; 큰 창(200k+) 모델에서 본래 의미대로 동작.
- 부수 발견: 단일 메시지가 keepRecentTokens(20k)를 초과하면 compaction 자체가 불가능
  (Pi 한계, "Nothing to compact") — 확장이 제어할 영역 아님.

### PR review loop (2026-12-09) — Round 1, four-role subagent review
- Goal Inspector / Architect / Validator / Joker를 병렬 실행 → 13건 발견, 중복 제거 후
  **10건을 PR #2에 인라인 코멘트로 게시** (review 6271245072). 전건 자체 검토 후 수용.
- **코드 수정 (index.ts)**:
  1. Generation counter + `settle()` 헬퍼 — 이전 compaction의 콜백이 새 in-flight 플래그를
     지우는 경쟁 제거, 4개 경로의 중복 정리/알림 로직 단일화.
  2. 취소 판별 `/cancel/i` → `/^compaction cancelled$/i` — Pi 소스(agent-session.js:2400)에서
     실제 메시지가 정확히 "Compaction cancelled"임을 확인.
  3. Threshold 트리거 실패 백오프 — 마지막 compaction이 실패했으면 쿨다운 경과까지 대기
     (지속 실패 시 매 실행마다 경고 토스트가 뜨는 스팸 루프 차단).
  4. `routineEnabled` (기본 true) — threshold만 유지하고 routine을 끄는 탈출구 추가.
  5. `loadRawConfig()`가 ENOENT와 파싱 실패를 구분; 파싱 실패 시 session_start에서 1회 경고.
  6. `updateConfig`가 파싱 실패 사실을 반환 → 토글 시 "defaults로 재작성" 경고.
  7. 토글 순서 변경: 파일 쓰기 성공 후에만 인메모리 config 변경 (쓰기 실패 시 불일치 방지).
  8. `/auto-compact` 상태에 `routine ≥ 96,000 tokens` (또는 `routine: off`) 표시 + 쿨다운
     표기 형식 통일 ("cooldown: N min remaining" / "cooldown: ready").
- **문서 동기화**: PLAN 20_000→96_000 (코드·README·JOURNAL과 불일치였던 유일한 파일),
  루트 README에 "≥ 96k tokens" 명시, 확장 README에 routineEnabled·백오프·상태 출력 반영.
- 잔여 위험 (문서화): session_compact(_failed) 이벤트에는 generation 정보가 없어
  noteCompaction은 무조건 플래그를 해제 — Pi가 compaction을 직렬화하는 전제 하에
  최악의 경우도 중복 compact() 시도 한 번. 콜백 경로는 generation으로 완전 차단됨.
- 검증: `tsc --strict` 통과 (0 errors). 라운드 2 리뷰는 다음 커밋 후 실행.

### PR review loop (2026-12-09) — Round 2, fix 검증 + 신규 패스
- 라운드 1의 8개 코드/문서 수정 전부 올바르게 적용됨을 4개 리뷰어가 확인.
- 신규 발견 9건 (major 0): **8건 수용·수정, 1건(info) 설계상 수용**.
  1. [minor·버그] 설정 파일이 JSON `null`/배열이면 `readConfig`가 TypeError로 크래시 —
     `loadRawConfig`가 non-object를 파싱 실패로 분류하도록 수정.
  2. [nit] `settle()`이 watchdog을 정리하지 않음 — `clearTimeout` 추가로 수명 대칭화.
  3. [minor] 상태 출력에 실패 백오프 미표시 — "threshold: backed off..." 라인 추가.
  4. [minor] 파싱 불가 설정을 토글로 덮어쓸 때 백업 없음 — `auto-compact.json.bak` 사본 생성.
  5-8. [문서] PLAN 의사코드 조건 2곳·config 예시 routineEnabled 누락·크기 추정(~150→~250),
       루트 README 쿨다운 예외 명시, 확장 README 상태 항목에 backoff 추가.
  9. [info] `noteCompaction`의 무조건 플래그 해제 — 세션 이벤트에 generation 정보가 없어
     검사 불가능. 라운드 1 JOURNAL에 문서화된 잔여 위험 그대로. 코드 변경 없음.
- 검증: `tsc --strict` 통과, JSON null 파싱 분류 로직 node 스모크 테스트 통과.

### PR review loop (2026-12-09) — Round 3, 수렴 확인
- 라운드 2의 8개 수정 전부 올바름을 확인. 신규 발견 **4건** (minor 1, nit 2, info 1) —
  10 → 8 → 4로 감소. Architect는 0건.
  1. [minor] 백오프 상태 라인이 쿨다운 경과 후에도 남아 "cooldown: ready"와 모순 →
     `lastCompactFailed: boolean`을 `lastCompactBlockReason: string | null`로 교체.
     쿨다운 중이면 "backed off while the cooldown runs", 경과했으면 "retrying on next run".
  2. [info] 사용자가 취소한 compaction이 "failed"로 기록됨 → 보수적 백오프 동작은 유지하되
     `event.aborted`로 원인을 구분 ("cancelled" vs "failed")해 상태 문구가 정확해짐.
  3. [nit] 토글 재작성 경고에 .bak 백업 미표기 → "(old file kept as auto-compact.json.bak)" 추가.
  4. [nit] README 플로우차트의 threshold 분기가 무조건적 쿨다운 bypass로 표시 → 예외 명시.
- 부수 동기화 (셀프 리뷰에서 선제 파악): README unparsable 문단에 .bak 기재, PLAN Risks 행에
  96k 최소치 반영.
- 검증: `tsc --strict` 통과 (0 errors).

### PR review loop (2026-12-09) — Round 4, nit만 3건
- 라운드 3의 4개 수정 전부 올바름 확인. 신규 발견 5건 → 중복 제거 **3건, 전부 nit**
  (Validator 0건). 추세 10 → 8 → 4 → 3.
  1. [nit] 문구 정밀화: threshold 백오프가 "failed"뿐 아니라 "cancelled"에도 적용됨을
     확장 README 트리거 표·플로우차트·루트 README·index.ts 헤더 4곳에 명시.
  2. [nit] `lastCompactBlockReason`을 `"failed" | "cancelled" | null` 리터럴 유니언으로
     타입 강화 (오타를 컴파일 에러로 전환).
  3. [nit] PLAN 의사코드가 옛 변수명 lastCompactFailed 참조 + 명령 설명에 상태 항목 누락 →
     동기화.
- 검증: `tsc --strict` 통과 (0 errors).

### PR review loop (2026-12-09) — Round 5, nit 1건
- 라운드 4의 3개 수정 전부 올바름 확인. 신규 발견 **1건 (nit)** — Inspector·Architect·
  Validator 모두 0건. 추세 10 → 8 → 4 → 3 → 1.
- [nit] 쿨다운 경과 + threshold 미달 상태에서 "retrying on next run"이 코드가 보장하지
  않는 동작을 약속 → "will retry once tokens reach the threshold"로 문구 정확화.
- 검증: `tsc --strict` 통과 (0 errors). 라운드 6에서 0건 수렴 확인 예정.

### SYSTEM.md 신규 규칙 2건 검토 및 수정 (2026-12-12)
- 커밋 전 검토에서 발견 4건: HTML 미동기화(blocker), 약어 규칙의 자기모순(warning),
  전부 대문자 표기 불일치(minor), "out of scope changes" 하이픈 누락(minor).
- 사용자 지정으로 3건 수정: (1) SYSTEM.html에 규칙 2건 추가 — 영문+국문 span,
  (3) 문장형 표기로 통일 "Never use acronyms." / "Do not make... changes.",
  (4) "out-of-scope changes"로 교정 + 마침표 보완.
- 약어 규칙의 범위 명시(#2)는 사용자 판단으로 의도적으로 보류 — SYSTEM.md의
  GUI/UI/HTML 용어와 충돌 여지가 남아 있어 후속 결정 필요.
- 검증: 양 파일 모두 규칙 2건 존재 확인(grep), HTML은 기존 li 패턴과 동일하게 삽입.

---

## 2026-12-13 — New extension: auto-router (redesigned twice from "dual-provider")

### Goal evolution (user decisions, in order)
1. Subagents run on the second provider → superseded.
2. Auto-route by task and each model's strength/capability → main session and subagent
   sessions re-route automatically as work progresses.
3. Difficulty ↔ power: difficult jobs → the bigger model, simple jobs → the lighter one.
4. Triage by the **current model** (not always the heavy one), because the current model
   already knows the conversation context; triage request carries a capped recent-context
   extract.
5. Rubric fixed by the user: root test = ambiguous → heavy, clear/well-defined → light;
   worked examples; scope as tie-breaker; unknown scope defaults to heavy; coding
   standards heavy vs code linter light with the interpretation boundary rule.

### Decision log
| Decision | Reason |
| --- | --- |
| Route the main session from `before_agent_start` via `pi.setModel()` | Verified in Pi 1.8.0: session-scoped, recorded in history, effective for the run about to start. No spawn/turn hook exists that could route earlier. |
| Mid-run re-routing through a `request-route` tool, not turn-level classification | Turn hooks carry no job content; the model itself knows best when the job outgrows it. Cap (default 4/run) bounds ping-pong and prompt-cache misses. |
| Triage = one direct HTTP chat request to the active model (`openai-completions` only) | No public one-shot completion API exists in ExtensionAPI; the thinking-probe precedent. Non-OpenAI APIs fall back to the heuristic instead of failing. |
| Heuristic fallback on triage failure, defaulting heavy | Routing must never block a run; the costly misroute is heavy work on the weak model, so unknown leans heavy — same default as the rubric's tie-breaker. |
| Capability overrides (vision, 75% context pressure) run before any model call | Deterministic, free, and they beat a wrong triage answer by construction. |
| Delegate children: `pi --mode json -p --no-session --model <routed>` + `PI_AUTO_ROUTER_CHILD=1` env | Same invocation pattern as the official subagent example; the env guard keeps children from registering delegate/request-route and from routing, so recursion is impossible rather than merely discouraged. |
| Failover retries a child only when it produced zero assistant turns | A child that already ran tools may have made file edits; a blind retry duplicates side effects. |
| `maxTokens: 8`, `temperature: 0`, one-word answer, regex parse | Smallest possible triage response; unreadable answers fall back. |
| Config in `~/.pi/agent/auto-router.json` with read-back guard | Own namespace (never models.json, which Pi validates); read-back confirms writes, the pattern used by model-selector's settings writes. |
| Reuse `model-capabilities.json` and the registry for vision/context, never re-probe | The model-selector extension already owns measurement; duplicating it would create two sources of truth. |

### Verification
- `tsc 5.9 --strict` against Pi 1.8.0's shipped `.d.ts` (paths mapping in a scratch
  tsconfig): 0 errors.
- Scripted harness (27 assertions, all passing): loads the real extension through jiti
  with Pi's own alias map; stub triage HTTP server; fake `pi` child binary; stubbed
  ExtensionAPI. Covers: both routing directions, no-op stays, vision override without a
  triage call, context override without a triage call, heuristic fallback (light and
  heavy), recent-context extract reaching the triage request, delegate child spawned with
  the routed `--model`, child output and usage recording, failover to the other tier with
  a note, switch cap refusing the second mid-run switch, toggle persistence and off = no
  routing, recursion guard (no tools, no routing in child), `/router-setup` persistence,
  parallel delegation (2 children, 2/2 succeeded).
- Two defects found and fixed during verification: tool registration was only guarded
  inside `execute()` (children declared tools they cannot act on) → moved to
  registration-time guard; a harness bug (stale triage answer) initially masked the cap
  test.

### Known limitations
- One triage request per prompt and per delegated task goes to the active model; a
  prompt-cache miss on every switch.
- Triage requires the active model to speak `openai-completions`; other APIs fall back
  to the heuristic.
- Residual risk: a light model can under-classify a ramping job; mitigated by the
  asymmetric triage question, `request-route`, and failover, not eliminated.
- No live end-to-end run yet: live check with both real servers is left to the user.

### Review round (four-role panel, four independent agents)
Goal Inspector: all five confirmed requirements delivered and traceable; flagged plan/code
drift (config shape, capability source, failover scope, parallel/agent delegation not in
the plan). Architect: structure sound; 3 majors (parallel delegation dropped the agent
system prompt; runWithFailover re-resolved tiers per child; override paths switched
without a same-model guard, wasting cap slots). Validator: no blockers; 2 majors (a hung
child could hang delegation forever — no watchdog; a failing parallel worker discarded
the remaining tasks), plus minors (final partial stdout line dropped, cap parse, sync
appendUsage confirmed, handler-level try/catch). Joker: ranked UX friction; top item
(triage via the local model) contradicts the user's explicit current-model-triage
decision and is left to the user; items 2-4 accepted.

| Review finding | Fix applied |
| --- | --- |
| Parallel delegation dropped the `agent` system prompt | `systemPromptFile` passed in the parallel worker options |
| `runWithFailover` re-resolved tiers per child (up to 8 registry lookups) | `tiers` threaded in as a parameter |
| No-op switches consumed cap slots (images/context overrides) | `sameModel` guard before every override switch |
| Hung child hung delegation forever | Watchdog: `childTimeoutMs` (default 10 min, floor 1 s), SIGTERM → SIGKILL escalation, reported as a failed run with a note |
| A failing parallel worker discarded remaining tasks | Worker body wrapped; a synthetic failed `ChildRun` lands in its slot |
| Final partial stdout line dropped | `processLine(buffer)` on close (shared with the streaming path) |
| `maxSwitchesPerRun: "abc"` silently disabled the cap | `Number(...) \|\| DEFAULT` |
| Registry/config rejection = unhandled rejection | `before_agent_start`, `request-route`, and `delegate` bodies wrapped; routing degrades to "no routing" with a warning |
| Degraded triage invisible (Joker) | Heuristic decisions show in the status line's `last:` note and in switch reasons |
| Switch reasons evaporate (Joker) | Status line carries `last: <tier> · <model> · <why>` |
| No escape hatch from a wrong route (Joker) | `/router heavy`, `/router light`, `/router auto` pin, persisted |
| pickModel double label + duplicate-label mis-pick | Label map built once |
| `/router` fake-model cast | Plain strings from config |
| Dead `isChild()` branches in tool bodies | Removed (registration-time guard covers it) |
| Plan drift (config shape, capability source, failover scope, delegation features) | Plan updated to match the implementation |

Post-fix verification: `tsc --strict` clean; harness extended to 32 assertions (added:
tier pin routing without triage, pin removal, hung-child watchdog SIGTERM + combined
failover error), all passing.

### Live verification and follow-up changes (user session)
Live one-shot runs against the real servers exposed two triage defects the stub
harness masked: (1) reasoning models (GLM-5.3) spend the token budget thinking,
leaving content null with max_tokens 8 — raised to 512 and the `reasoning` field
is parsed as a fallback, last heavy/light occurrence wins; (2) triageCurrent
passed the full chat-completions URL as baseUrl and classifyWithModel appended
/v1/chat/completions a second time (HTTP 404). The contract is now "endpoint
returns the base, classifier appends the path"; the harness stub rejects any
path but /v1/chat/completions so this class of bug cannot pass silently again.
Added opt-in tracing: PI_AUTO_ROUTER_DEBUG=1 logs tiers, endpoint, verdict, and
switch attempts to stderr — routing decisions are now observable in live runs.
Live results: light job -> triaged light, switched to Qwen, answered by Qwen;
heavy job -> triaged heavy, no wasted switch (same-model guard); delegate child
routed to the light tier and relayed its result.

User follow-ups: commands renamed /router -> /auto-route (and /router-setup ->
/auto-route-setup) per user preference; `enabled` is now tri-state — absent
means on by default when two or more models are registered (user decision,
"two or more models -> on by default"), explicit true/false always wins.
Harness extended to 36 assertions (auto-on, auto-off with one model, explicit
false wins); tsc clean. User enabled the router manually (enabled: true),
which keeps winning over the default.

### Handoff, compaction offer, and routing announcements (user session)
Three user requests, one design constraint discovered in the Pi source: extension
ctx.compact() begins with `await this.abort()`, so compaction can never run at the
moment of a switch without killing the active run — any switch-time context work
must be deferred to agent_end (session idle).
1. Handoff on switch (chosen over full compaction after an options review):
   after the turn ends, the outgoing model writes a short handoff (goal, decisions,
   state, next step) via a plain chat-completions call; the next before_agent_start
   injects it as a custom message (result.message is the sanctioned injection point;
   ctx.sessionManager is read-only and custom entries don't reach the model anyway).
2. Compaction offer: at agent_end, when context exceeds 60% (configurable) of the
   SMALLER tier model's window, the router asks via ui.confirm and compacts on
   acceptance. Hysteresis: one ask per excursion above the threshold.
3. Announcements: every routing outcome now notifies "auto-router: <model> (<tier>)
   runs this job · <why>", and the status line gained a persistent "running <model>".
New config: announceRouting (default on), handoffOnSwitch (default on),
compactAskThreshold (default 0.6). classifier.ts gained a generic complete()
reused by triage. Harness at 47 assertions (multi-handler dispatch fixed in the
fake pi; live ctx.model getter modeled); tsc clean; live one-shot run generated
a real 782-char handoff.

## 2026-12-20 — model-selector: maxTokens decoupled from context window

### Problem
Server 400 on otherwise ordinary prompts: `maximum context length is 563200 … requested
523467 output tokens and your prompt contains at least 39734 input tokens, for a total of
at least 563201`. Arithmetic: 563200 − 523467 = 39733, i.e. Pi requested output equal to
the whole window minus its (one-token-off) prompt estimate. Root cause was
`registerProvider` in `model-selector/index.ts`, which registered
`maxTokens: m.context_window` — the defect already flagged in the 2026-09-16 entry
("zero output headroom") and deferred. Auto-router only exposed it: it routes to the
563200-token heavy model, so the failure surfaced on heavy-tier runs. Triage/handoff
requests (max_tokens 512/400) were never implicated.

### Fix
- `resolveMaxTokens(contextWindow)`: output cap = min(65536, contextWindow − 4096),
  half the window when the window is ≤ 4096. Applied at registration and re-derived
  when `/select-model` sets a custom context length (previously only `contextWindow`
  was mutated, leaving the registered cap in place).
- README documents the cap and why `maxTokens === contextWindow` is wrong.

### Verification
Stubbed-ExtensionAPI harness (Node type-stripping, stubbed `@earendil-works/pi-coding-agent`
alias + stubbed `/v1/models` fetch) driving the real extension: window 563200 →
maxTokens 65536; window 20000 → 15904; window 3000 → 1500; no `max_model_len` →
window 262144, maxTokens 65536. All satisfy maxTokens < contextWindow.
Live-server end-to-end not run: requires `/reload` in a running Pi session.

## 2026-12-20 — auto-compact: settings menu on bare `/auto-compact`

### Goal
The user asked for `/auto-compact` (no argument) to open a settings dialog where on/off and
the parameters can be changed interactively, and chose the simple menu style over a custom
form component.

### Decision log
| Decision | Reason |
| --- | --- |
| `ctx.ui.select` / `ctx.ui.input` composition, not a `ctx.ui.custom` overlay component | The user's choice. Three public dialog primitives already cover every field; a custom overlay would re-implement rendering for no extra capability. |
| Menu item labels carry the current value (`Enabled: on`, `Threshold: 400,000 tokens`) | The label is the read-back: after each change the loop redraws the menu, so the user sees the edit land without a separate status step. |
| Menu loops after every change; `ESC` on the menu exits, cancelling an edit returns to it | Several values in one command; a cancelled edit must never half-apply, which falls out of "undefined → no patch". |
| Numeric edits validated as whole numbers (`thresholdTokens` ≥ 1, `minIntervalMinutes` ≥ 0) | Same bounds the per-field config validator already enforces (`readConfig`), so the file can never hold a value the loader would silently discard. |
| Status demoted from "bare command output" to a menu item (`Show status`) | The bare command now opens the menu per the user's request; the status text itself is unchanged, only reachable through the menu too. |
| Shared `applyPatch` for on/off, toggles and edits | The old inline write-then-assign sequence existed once per branch; extracting it keeps the write-first ordering (file succeeds before in-session config changes) in one place. |
| `editWholeNumber` prompts with the current value and minimum in the title | Pi's input component discards the placeholder (verified 2026-09-24), so the title is the only place the user can see what to type. |

### Verification
Type check: `tsc 5.9 --strict` against the installed Pi `.d.ts` — 0 errors.
Harness (Node native type-stripping, stubbed `ExtensionAPI`/`ctx.ui`, throwaway `HOME` so
the config file is isolated), 19/19: menu labels carry current values; Enabled toggle
writes the file and notifies both ways; threshold edit valid, invalid-re-ask (3 warnings
then save), and cancelled-unchanged; min interval accepts 0, rejects −1; routine toggle
both ways; `/auto-compact on|off` unchanged; unknown config keys preserved; the next menu
render reflects the in-session edits.
Not covered: a real TUI session (the dialog rendering itself is Pi's, exercised every
`/select-model` use) and print mode (menus are unusable there by design; documented).

### Follow-up, same day — one-line descriptions in the menu labels
The user could not tell what "Routine" does and asked for per-item explanations, short and
concise (their wording). The installed `ExtensionUIDialogOptions` carries no per-item
description field (`types.d.ts:41-51`), so the choice was label text, a Help item, or an
explain-then-confirm step; the user chose labels.

| Decision | Reason |
| --- | --- |
| One short clause appended to each label with an em dash (`Routine: on — compact after completed runs`) | The user's choice; the selector renders option strings as plain text lines with no truncation (`extension-selector.js:57-64`), so a clause of a few words renders whole. |
| Dispatch still matches on the label prefix (`startsWith("Enabled:")`) | The description can be reworded later without breaking which branch runs. |
| Edit prompts also name what the value does (`compact when the context reaches this`) | The prompt is the only text visible while typing; the title already carries the current value and minimum, so this completes it. |
| Descriptions in English, matching the extension's existing notify texts | The extension's whole UI surface is English; mixing languages in one dialog reads worse than either alone. |

Verification: tsc --strict 0 errors; harness grown to 20 checks, all passing — the two
label-render assertions and the new prompt-wording assertion added.

## 2026-12-20 — auto-router: settings menu on bare `/auto-route`, `/auto-route-setup` removed

### Goal
The user asked for the same settings-menu treatment as auto-compact, and to remove
`/auto-route-setup` ("setp" in their message was a typo for setup) by moving model picking
into the menu.

### Decision log
| Decision | Reason |
| --- | --- |
| Menu reloads the config each loop iteration | Every other command in this extension calls `loadConfig()` per use; reloading keeps the labels honest without caching a second config copy in the handler. |
| `Enabled` label shows `(auto)` while the field is absent | That is a real state (on when 2+ models registered); toggling writes the explicit opposite of the effective state, so the toggle always does what the label implies. |
| Model picking reuses `pickModel` (provider select, then model select) | Unchanged from the removed setup command; the capability tags in the labels (`[thinking]`, `ctx:…`) are what the harness had to match. |
| Same-model warning moved into the menu picks | The setup command warned after saving both tiers; per-pick warning catches the conflict the moment it is created. |
| `on`/`off` subcommands added; bare command no longer toggles | Mirrors auto-compact: menu is the interactive path, subcommands are the quick path. |
| Stale `/router-setup` and `/router` references fixed in passing | They pointed at commands that never existed under those names (grep found the delegate tool text, the pin message, and the unconfigured guard). The guard's bare-command branch is gone: an unconfigured router now opens the menu, which is the fix path. |
| Root README lines for auto-compact and auto-router updated | The auto-compact line still claimed the bare command toggles — a stale statement left over from the previous task. |

### Verification
Type check: `tsc 5.9 --strict --allowImportingTsExtensions` against the installed Pi
`.d.ts` (typebox and pi-ai symlinked from Pi's own `node_modules`) — 0 errors.
Harness (Node native type-stripping, stubbed `ExtensionAPI`/`ctx.ui`, throwaway
`PI_CODING_AGENT_DIR`), 20/20: setup command gone; menu labels with an unconfigured router;
bare ESC writes no config; heavy and light picks persist with capability-tagged labels;
same-model pick warns; enabled toggle writes an explicit value and drops `(auto)`; pin
submenu sets and clears `pinned`; status item notifies the real status text; all five
subcommands persist as before; a cancelled provider pick changes nothing.
Not covered: a live TUI session (rendering is Pi's own selector component, exercised by
`/select-model` daily).

## 2026-12-20 — four-role review of the settings-menu change set, fixes applied

### Review run
The panel ran as four independent agents over `a71a206..HEAD` (auto-compact menu, label
descriptions, auto-router menu). Goal Inspector: all confirmed goals delivered, no scope
creep. Architect: structurally sound, the extractions reduced duplication. Validator:
re-ran tsc (0 errors) and both harnesses (20/20 each); no defects. Joker: seven user-side
suggestions. The user then asked to re-examine every finding and fix the sound ones.

### Findings re-examined, then fixed
| Finding | Re-examination | Action |
| --- | --- | --- |
| Validator: empty input writes 0 — `Number("")` is 0, so an empty Min-interval edit silently disabled rate limiting | Verified in node: `Number("") === 0`, and 0 passes the `min: 0` gate | `editWholeNumber` now treats empty input as cancelled. |
| Validator/Joker: no-UI mode silent no-op — print mode's no-op UI context resolves `select` to `undefined` (verified in `runner.js:134`), so the menu exits with zero feedback | Confirmed against Pi source | Both menus guard on `ctx.hasUI` and fall back to a notify pointing at the subcommands/config file. |
| Joker: ESC not discoverable | Pi's selector footer already renders the configured cancel key hint (`extension-selector.js:42-46`); the dialog self-documents | Not needed; rejected. |
| Joker: advanced auto-router knobs undiscoverable | Real: five config fields appear nowhere in the menu | Menu gained a non-editing `Advanced settings` item that names the file and the option keys. |
| Joker: "paces routine compaction" uses jargon before its definition | Real, and the wording also blurred behavior (the threshold trigger bypasses the cooldown) | Reworded to "cooldown between compactions", which matches the status line's own vocabulary. |
| Joker: `/auto-route-setup` muscle memory broken | Real one-time confusion | A redirect stub now opens the `/auto-route` menu. |
| Joker: auto-compact menu could clobber external config edits | Real asymmetry: auto-router reloads per loop, auto-compact did not | auto-compact now reloads the config each menu redraw too. |
| Architect: reworded label silently falls into the `else` = status branch | Real fragility | `Show status` matched exactly against a named constant in both menus; unknown labels now do nothing instead of showing status. |
| Goal Inspector: README typo `(auto-route-setup)` missing the slash | Cosmetic | Fixed, and the sentence now describes the stub. |
| Goal Inspector: config example showed `"pinned": null` but the code deletes the key | Real mismatch | Example updated; prose states the key is removed, never null. |
| Validator: `pickModel` labels lack the provider, so same-id models from two providers collide in `byLabel` | Realistic edge | Label now `provider/id tags`. |
| Joker: "400k"-style input rejected | Agreed with Joker's "later" | Not fixed; the prompt states the whole-number requirement. |
| Architect: `updateStatus` called on unchanged state in two spots | Harmless no-ops; consolidating would churn `switchTo`'s contract | Left as-is, recorded here. |

### Verification
tsc --strict: 0 errors for both extensions. Harnesses: auto-compact 23/23 (new: empty
input cancels, no-UI fallback), auto-router 22/22 (new: setup stub opens the menu,
Advanced item names file and keys, provider-prefixed model labels). README consistency
grep clean: no stale `paces routine`, `"pinned": null`, slash-less setup mention, or
`/router-setup` references in any living doc.

## 2026-12-20 — /auto-route-setup stub removed entirely

After live use the user asked for the redirect stub to go too: the menu is the only
entry point now. Removed the stub registration, dropped the README table row and the
"stub reopens the menu" sentence, and reverted the harness check to "fully removed"
(21/21). tsc --strict: 0 errors.
