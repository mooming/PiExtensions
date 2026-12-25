/**
 * auto-router: route each job to the right model automatically.
 *
 * The main session and every delegated subagent session are re-routed as work
 * progresses: the currently active model triages each new job (heavy or light,
 * with a recent-conversation extract for context), capability overrides win over
 * the triage answer, and the session switches via pi.setModel(). Subagents are
 * child `pi` processes pinned to the routed model. See README.md and
 * .Plans/PLAN_auto-router.md.
 */

import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import { chatCompletionsUrl, complete, heuristicTier, RUBRIC, TRIAGE_TIMEOUT_MS, triage, type TriageVerdict, type Tier } from "./classifier.ts";

/** Parallel delegate tasks hard cap (matches the official subagent example). */
const MAX_PARALLEL_TASKS = 8;
/** Concurrent child processes during parallel delegation. */
const CHILD_CONCURRENCY = 4;
/** Default cap on model switches within one run (anti ping-pong). */
const DEFAULT_MAX_SWITCHES = 4;
/** Default wall-clock cap on one delegate child process. */
const DEFAULT_CHILD_TIMEOUT_MS = 600_000;
/** Rough token estimate divisor for prompt-size checks. */
const CHARS_PER_TOKEN = 4;
/** Share of the light model's context window above which a job is forced heavy. */
const CONTEXT_PRESSURE = 0.75;
/** Recursion guard: set in delegate children so they cannot delegate again. */
const CHILD_ENV_FLAG = "PI_AUTO_ROUTER_CHILD";
/** Default share of the smaller tier window above which compaction is offered. */
const DEFAULT_COMPACT_ASK_THRESHOLD = 0.6;
/** Context-extract size for the handoff summary (larger than the triage extract). */
const HANDOFF_CONTEXT_CHARS = 6000;
/** customType of the injected handoff message. */
const HANDOFF_CUSTOM_TYPE = "auto-router-handoff";

type ChatModel = Model<any>;

const isChild = () => process.env[CHILD_ENV_FLAG] === "1";

// ---------------------------------------------------------------------------
// Configuration: ~/.pi/agent/auto-router.json
// ---------------------------------------------------------------------------

interface ModelRef { provider: string; model: string }

interface RouterConfig {
  /** Absent = automatic: the router is on when two or more models are registered. */
  enabled?: boolean;
  heavy?: ModelRef;
  light?: ModelRef;
  maxSwitchesPerRun?: number;
  /** Pin every run to one tier: "heavy" or "light"; absent = automatic. */
  pinned?: "heavy" | "light";
  /** Wall-clock cap on one delegate child; the watchdog SIGTERMs then SIGKILLs. */
  childTimeoutMs?: number;
  /** Write a handoff summary after any model switch (default true). */
  handoffOnSwitch?: boolean;
  /** Announce which model runs each job (default true). */
  announceRouting?: boolean;
  /** Offer compaction above this share of the smaller tier window; 0 disables. Default 0.6. */
  compactAskThreshold?: number;
}

const configPath = () => path.join(getAgentDir(), "auto-router.json");

function loadConfig(): RouterConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ...parsed } as RouterConfig;
    }
  } catch { /* absent or corrupt starts from defaults */ }
  return {};
}

/** Read-modify-write of a file only this extension writes; read-back confirms the landing. */
function saveConfig(config: RouterConfig): string | null {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n", "utf-8");
    const readBack = JSON.parse(fs.readFileSync(configPath(), "utf-8"));
    return JSON.stringify(readBack) === JSON.stringify(config) ? null : `${configPath()} was not updated`;
  } catch (e) {
    return `could not write ${configPath()}: ${(e as Error).message}`;
  }
}

// ---------------------------------------------------------------------------
// models.json provider definitions and the model-selector capability store
// ---------------------------------------------------------------------------

interface ProviderDef { id: string; baseUrl: string; apiKey?: string }

function loadProviderDefs(): Map<string, ProviderDef> {
  const defs = new Map<string, ProviderDef>();
  for (const candidate of [path.join(getAgentDir(), "models.json"), path.resolve(process.cwd(), "models.json")]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8"));
      const entries: [string, any][] = Array.isArray(parsed)
        ? parsed.map((d: any) => [d.id, d])
        : Object.entries(parsed?.providers ?? {});
      for (const [id, def] of entries) {
        if (def?.baseUrl) defs.set(id, { id, baseUrl: def.baseUrl, apiKey: def.apiKey });
      }
      if (defs.size > 0) break;
    } catch { /* try the next path */ }
  }
  return defs;
}

/** providerId -> modelId -> { vision, reasoning }, as measured by the model-selector extension. */
function loadCapabilities(): Record<string, Record<string, { vision?: boolean; reasoning?: boolean }>> {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "model-capabilities.json"), "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

const hasVision = (model: ChatModel) => Array.isArray(model.input) && model.input.includes("image");

const sameModel = (a: ChatModel | undefined, b: ChatModel | undefined) =>
  Boolean(a && b && a.provider === b.provider && a.id === b.id);

function messageText(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
  }
  return "";
}

/**
 * Short extract of recent conversation so the active model triages with the context
 * it already has from doing the work — capped to keep the triage request cheap.
 */
function recentContextExtract(ctx: ExtensionContext, maxChars = 1600): string {
  try {
    const parts: string[] = [];
    let total = 0;
    const entries = ctx.sessionManager.getBranch();
    for (let i = entries.length - 1; i >= 0 && total < maxChars; i--) {
      const entry = entries[i] as any;
      if (entry?.type !== "message") continue;
      const message = entry.message;
      if (message?.role !== "user" && message?.role !== "assistant") continue;
      const text = messageText(message).trim();
      if (!text) continue;
      const cut = text.length > 400 ? `${text.slice(0, 400)}…` : text;
      parts.unshift(`${message.role}: ${cut}`);
      total += cut.length + message.role.length + 2;
    }
    return parts.join("\n");
  } catch { return ""; }
}

/** Base URL for a registry model, resolved through models.json when possible. The classifier appends the path. */
function triageEndpoint(model: ChatModel, providerDefs: Map<string, ProviderDef>): { baseUrl: string; apiKey?: string } | null {
  if (model.api !== "openai-completions") return null;
  const def = providerDefs.get(model.provider);
  const baseUrl = def?.baseUrl ?? model.baseUrl;
  return baseUrl ? { baseUrl, apiKey: def?.apiKey } : null;
}

// ---------------------------------------------------------------------------
// Child process runner (delegate) — child `pi` in JSON mode
// ---------------------------------------------------------------------------

interface ChildUsage {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  cost: number; turns: number; totalTokens: number;
}

interface ChildRun {
  text: string;
  usage: ChildUsage;
  stderr: string;
  exitCode: number | null;
  termSignal: string | null;
  spawnError?: string;
  /** Provider/model that actually ran, after possible failover. */
  usedModel: ChatModel;
}

const newUsage = (): ChildUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, totalTokens: 0 });

/** Same invocation logic as the official subagent example: prefer the running script, fall back to `pi`. */
function piInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript !== undefined
    && (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: "pi", args };
}

async function runChild(model: ChatModel, task: string, options: {
  cwd: string; systemPromptFile?: string; signal?: AbortSignal; timeoutMs?: number;
}): Promise<ChildRun> {
  const args = ["--mode", "json", "-p", "--no-session", "--model", `${model.provider}/${model.id}`];
  if (options.systemPromptFile) args.push("--append-system-prompt", options.systemPromptFile);
  args.push(`Task: ${task}`);

  const run: ChildRun = { text: "", usage: newUsage(), stderr: "", exitCode: null, termSignal: null, usedModel: model };
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS;
  let timedOut = false;

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>(
    (resolve) => {
      let buffer = "";
      let settled = false;
      let closed = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
        if (settled) return;
        settled = true;
        closed = true;
        if (killTimer) clearTimeout(killTimer);
        if (watchdog) clearTimeout(watchdog);
        options.signal?.removeEventListener("abort", abortProcess);
        resolve(result);
      };
      const abortProcess = () => {
        if (closed || child.exitCode !== null || child.signalCode !== null) return;
        if (!child.kill("SIGTERM")) return;
        killTimer = setTimeout(() => { if (!closed) child.kill("SIGKILL"); }, 5000);
      };
      // Watchdog: a child that never exits (provider socket stall, deadlock) must not
      // hang delegation forever. SIGTERM, then SIGKILL via abortProcess's escalation.
      const watchdog = setTimeout(() => { timedOut = true; abortProcess(); }, timeoutMs);

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(piInvocation(args).command, piInvocation(args).args, {
          cwd: options.cwd,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, [CHILD_ENV_FLAG]: "1" },
        });
      } catch (error) {
        finish({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
        return;
      }

      const processLine = (line: string) => {
        if (!line.trim()) return;
        let event: any;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.type !== "message_end" || event.message?.role !== "assistant") return;
        const usage = event.message.usage ?? {};
        run.usage.turns++;
        run.usage.input += usage.input ?? 0;
        run.usage.output += usage.output ?? 0;
        run.usage.cacheRead += usage.cacheRead ?? 0;
        run.usage.cacheWrite += usage.cacheWrite ?? 0;
        run.usage.cost += usage.cost?.total ?? 0;
        run.usage.totalTokens = usage.totalTokens ?? run.usage.totalTokens;
        const text = messageText(event.message);
        if (text.trim()) run.text = text;
      };

      child.stdout?.on("data", (data) => {
        const lines = data.toString().split("\n");
        lines[0] = buffer + lines[0];
        buffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      });
      child.stderr?.on("data", (data) => { run.stderr += data.toString(); });
      child.on("close", () => {
        // The final line may lack a trailing newline and still sit in `buffer` —
        // discarding it would drop the last message_end (final text, usage).
        processLine(buffer);
        finish({ code: child.exitCode, signal: child.signalCode });
      });
      child.on("error", (error) => finish({ code: null, signal: null, spawnError: error }));

      options.signal?.addEventListener("abort", abortProcess, { once: true });
      if (options.signal?.aborted) abortProcess();
    },
  );

  run.exitCode = outcome.code;
  run.termSignal = outcome.signal;
  if (outcome.spawnError) run.spawnError = outcome.spawnError.message;
  else if (timedOut) run.spawnError = `child timed out after ${timeoutMs}ms`;
  return run;
}

const childFailed = (run: ChildRun) => Boolean(run.spawnError || run.termSignal || (run.exitCode !== null && run.exitCode !== 0));
/** A child that produced no assistant turns did nothing yet — safe to retry on the other tier. */
const childDidNothing = (run: ChildRun) => run.usage.turns === 0;

function usageSummary(usage: ChildUsage): string {
  const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  return `${usage.turns} turn${usage.turns === 1 ? "" : "s"}, ↑${k(usage.input)} ↓${k(usage.output)} tokens`;
}

function childResultText(run: ChildRun, routedTier: string, note?: string): string {
  const header = `[subagent ${modelLabel(run.usedModel)} · ${routedTier} tier · ${usageSummary(run.usage)}]`;
  if (childFailed(run)) {
    const evidence = [run.spawnError, run.termSignal ? `terminated by signal ${run.termSignal}` : null,
      run.exitCode !== null && run.exitCode !== 0 ? `exit code ${run.exitCode}` : null, run.stderr.trim()]
      .filter(Boolean).join(" | ") || "(no output)";
    return `${header}${note ? ` ${note}` : ""}\nSubagent failed: ${evidence}`;
  }
  return `${header}${note ? ` ${note}` : ""}\n${run.text || "(no output)"}`;
}

const modelLabel = (model: ChatModel) => `${model.provider}/${model.id}`;

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  const providerDefs = loadProviderDefs();
  /** ChatModel switches made within the current run; reset by before_agent_start. */
  let switchesThisRun = 0;
  /** Why the session last ended up on its model; shown in the status line for auditability. */
  let lastRouteNote: string | null = null;
  /** Set when a switch happened this run; consumed at agent_end to generate the handoff. */
  let handoffPending = false;
  /** In-flight handoff generation; consumed (and injected) by the next before_agent_start. */
  let handoffPromise: Promise<string | null> | null = null;
  /** Hysteresis for the compaction offer: ask once per excursion above the threshold. */
  let usageAboveThreshold = false;

  /** Opt-in trace: PI_AUTO_ROUTER_DEBUG=1 writes routing decisions to stderr. */
  const debug = (msg: string): void => {
    if (process.env.PI_AUTO_ROUTER_DEBUG === "1") process.stderr.write(`[auto-router] ${msg}\n`);
  };

  async function resolveRef(ref: ModelRef | undefined, ctx: ExtensionContext): Promise<ChatModel | undefined> {
    if (!ref) return undefined;
    const available = await ctx.modelRegistry.getAvailable();
    return available.find((m) => m.provider === ref.provider && m.id === ref.model);
  }

  /** Effective on/off: an explicit config value wins; absent means on when 2+ models are registered. */
  async function effectiveEnabled(ctx: ExtensionContext, config = loadConfig()): Promise<boolean> {
    if (config.enabled !== undefined) return config.enabled;
    return (await ctx.modelRegistry.getAvailable()).length >= 2;
  }

  async function statusText(ctx: ExtensionContext, config = loadConfig()): Promise<string> {
    if (!(await effectiveEnabled(ctx, config))) return "router: off";
    const tier = (ref?: ModelRef) => (ref ? `${ref.provider}/${ref.model}` : "unconfigured");
    return `router: on${config.enabled === undefined ? " (auto)" : ""} · running ${ctx.model ? modelLabel(ctx.model) : "none"} · heavy ${tier(config.heavy)} · light ${tier(config.light)}`
      + (config.pinned ? ` · pinned ${config.pinned}` : "")
      + (lastRouteNote ? ` · last: ${lastRouteNote}` : "");
  }

  async function updateStatus(ctx: ExtensionContext, config = loadConfig()): Promise<void> {
    ctx.ui.setStatus("router", await statusText(ctx, config));
  }

  function notify(ctx: ExtensionContext, message: string, kind: "info" | "warning" | "error" = "info"): void {
    if (ctx.hasUI) ctx.ui.notify(message, kind);
  }

  /** Switch the session model, honouring the per-run cap. Returns the switch reason on success. */
  async function switchTo(model: ChatModel, tier: Tier, why: string, ctx: ExtensionContext, config = loadConfig()): Promise<string | null> {
    const cap = Math.max(0, Number(config.maxSwitchesPerRun) || DEFAULT_MAX_SWITCHES);
    if (switchesThisRun >= cap) {
      notify(ctx, `auto-router: switch cap (${cap}) reached for this run; staying on ${modelLabel(model)}`, "warning");
      return null;
    }
    const applied = await pi.setModel(model);
    debug(`switchTo ${model.provider}/${model.id}: applied=${applied}`);
    if (!applied) {
      notify(ctx, `auto-router: could not activate ${modelLabel(model)} (no auth configured)`, "error");
      return null;
    }
    switchesThisRun++;
    lastRouteNote = `${tier} tier · ${modelLabel(model)} · ${why}`;
    if (config.handoffOnSwitch !== false) handoffPending = true;
    await updateStatus(ctx, config);
    return lastRouteNote;
  }

  /** After a switch, have the outgoing model write a short, precise handoff. Never blocks: errors yield null. */
  async function generateHandoff(ctx: ExtensionContext): Promise<string | null> {
    try {
      const model = ctx.model;
      if (!model) return null;
      const endpoint = triageEndpoint(model, providerDefs);
      if (!endpoint) return null;
      const text = await complete({
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        modelId: model.id,
        system:
          "You are handing this task to another model. Write a short, precise handoff. State: "
          + "(1) the current goal exactly — what is being done and what counts as done; "
          + "(2) key decisions and constraints; (3) the exact state of work: completed, in progress, next step; "
          + "(4) files, commands, or branches involved. Be terse and factual; no preamble; no questions.",
        prompt: "Write the handoff for the conversation below.",
        context: recentContextExtract(ctx, HANDOFF_CONTEXT_CHARS),
        maxTokens: 400,
        timeoutMs: TRIAGE_TIMEOUT_MS,
      });
      debug(`handoff generated (${text.length} chars)`);
      return text;
    } catch (e) {
      debug(`handoff generation failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** Consume the pending handoff, if any, for injection at the start of the next run. */
  async function takeHandoff(): Promise<string | null> {
    if (!handoffPromise) return null;
    const pending = handoffPromise;
    handoffPromise = null;
    const text = await pending;
    return text ? `Handoff from the previous model:\n\n${text}\n\n(Continue the task described above precisely.)` : null;
  }

  /** Offer compaction once per excursion above the threshold share of the smaller tier window. */
  async function maybeAskCompaction(ctx: ExtensionContext): Promise<void> {
    const config = loadConfig();
    if (!(await effectiveEnabled(ctx, config))) return;
    const threshold = Number(config.compactAskThreshold ?? DEFAULT_COMPACT_ASK_THRESHOLD);
    if (!(threshold > 0)) return;
    const tiers = await resolveTiers(ctx);
    if (!tiers) return;
    const limit = Math.min(tiers.heavy.contextWindow, tiers.light.contextWindow);
    if (!(limit > 0)) return;
    const usage = ctx.getContextUsage();
    if (!usage?.tokens) return;
    const above = usage.tokens > limit * threshold;
    if (!above) { usageAboveThreshold = false; return; }
    if (usageAboveThreshold) return; // already offered during this excursion
    usageAboveThreshold = true;
    const pct = Math.round((usage.tokens / limit) * 100);
    const ok = await ctx.ui.confirm(
      "auto-router",
      `Context is at ${pct}% of the smaller model's window (${Math.round(limit / 1000)}k tokens). Compaction is recommended. Run it now?`,
    );
    if (ok) {
      ctx.compact({ onError: (e) => notify(ctx, `auto-router: compaction failed: ${e.message}`, "warning") });
    }
  }

  /** Triage a job through the currently active model; heuristic when that is impossible. */
  async function triageCurrent(job: string, context: string, ctx: ExtensionContext): Promise<TriageVerdict> {
    const current = ctx.model;
    if (!current) return { tier: heuristicTier(job), source: "heuristic", reason: "no active model; heuristic decided" };
    const endpoint = triageEndpoint(current, providerDefs);
    if (!endpoint) {
      return { tier: heuristicTier(job), source: "heuristic", reason: `current model (${modelLabel(current)}) is not an OpenAI-compatible endpoint; heuristic decided` };
    }
    debug(`triage endpoint: ${endpoint.baseUrl} model=${current.id}`);
    return triage({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, modelId: current.id, prompt: job, context, timeoutMs: TRIAGE_TIMEOUT_MS });
  }

  /** Resolve both tier models from the registry; null when the router cannot act. */
  /** Per-run announcement of which model handles the job (opt-out via announceRouting). */
  function announce(ctx: ExtensionContext, config: RouterConfig, model: ChatModel, tier: string, detail: string): void {
    if (config.announceRouting === false) return;
    notify(ctx, `auto-router: ${modelLabel(model)} (${tier}) runs this job · ${detail}`, "info");
  }

  async function resolveTiers(ctx: ExtensionContext): Promise<{ heavy: ChatModel; light: ChatModel; config: RouterConfig } | null> {
    const config = loadConfig();
    if (!(await effectiveEnabled(ctx, config))) return null;
    const heavy = await resolveRef(config.heavy, ctx);
    const light = await resolveRef(config.light, ctx);
    if (!heavy || !light) return null;
    return { heavy, light, config };
  }

  // -- Main-session routing -------------------------------------------------

  // Injects a pending handoff (written by the outgoing model after a switch) at run start.
  // A separate handler, registered first, because the routing handler has early returns.
  pi.on("before_agent_start", async () => {
    try {
      const handoff = await takeHandoff();
      if (handoff) return { message: { customType: HANDOFF_CUSTOM_TYPE, content: handoff, display: true } };
    } catch (e) {
      debug(`handoff injection failed: ${(e as Error).message}`);
    }
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    switchesThisRun = 0;
    if (isChild() || event.messageType !== "user") return;
    try {
      const tiers = await resolveTiers(ctx);
      debug(`before_agent_start: tiers=${tiers ? "resolved" : "null"}, current=${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none"}`);
      if (!tiers) return;
      const { config } = tiers;
      if (sameModel(tiers.heavy, tiers.light)) return; // both tiers one model: nothing to route

      // A pin from /auto-route heavy|light overrides everything, no triage request.
      if (config.pinned) {
        const target = config.pinned === "heavy" ? tiers.heavy : tiers.light;
        const wasActive = sameModel(ctx.model, target);
        if (!wasActive) await switchTo(target, config.pinned, "pinned with /auto-route", ctx, config);
        announce(ctx, config, target, config.pinned, wasActive ? "pinned, already active" : "switched");
        return;
      }

      // Capability overrides first: deterministic, no model call needed. The
      // same-model guard keeps a no-op switch from consuming a cap slot.
      const images = "images" in event ? (event.images ?? []) : [];
      if (images.length > 0 && !hasVision(tiers.light) && hasVision(tiers.heavy)) {
        const wasActive = sameModel(ctx.model, tiers.heavy);
        if (!wasActive) await switchTo(tiers.heavy, "heavy", "prompt carries images and the light model cannot see", ctx, config);
        announce(ctx, config, tiers.heavy, "heavy", wasActive ? "images override, already active" : "switched (images override)");
        return;
      }
      const context = recentContextExtract(ctx);
      const estimate = estimateTokens(event.prompt + context);
      if (tiers.light.contextWindow > 0 && estimate > tiers.light.contextWindow * CONTEXT_PRESSURE) {
        const wasActive = sameModel(ctx.model, tiers.heavy);
        if (!wasActive) await switchTo(tiers.heavy, "heavy", "prompt exceeds the light model's context window", ctx, config);
        announce(ctx, config, tiers.heavy, "heavy", wasActive ? "large prompt, already active" : "switched (large prompt)");
        return;
      }

      const verdict = await triageCurrent(event.prompt, context, ctx);
      debug(`triage: tier=${verdict.tier} source=${verdict.source} reason=${verdict.reason}`);
      const target = verdict.tier === "heavy" ? tiers.heavy : tiers.light;
      if (sameModel(ctx.model, target)) {
        lastRouteNote = `${verdict.tier} · ${modelLabel(target)} already active${verdict.source === "heuristic" ? " · heuristic fallback" : ""}`;
        await updateStatus(ctx, config);
        announce(ctx, config, target, verdict.tier, verdict.source === "heuristic" ? "already active (heuristic fallback)" : "already active");
        return;
      }
      const reason = await switchTo(target, verdict.tier, verdict.reason, ctx, config);
      if (reason) announce(ctx, config, target, verdict.tier, `switched (${verdict.reason})`);
    } catch (e) {
      // Registry or config failures must degrade to "no routing", never an unhandled rejection.
      debug(`before_agent_start failed: ${(e as Error).stack ?? e}`);
      notify(ctx, `auto-router: routing skipped for this run (${(e as Error).message})`, "warning");
    }
  });

  // -- Mid-run re-routing ----------------------------------------------------

  // Children must not declare these tools: they cannot act on them.
  if (!isChild()) pi.registerTool({
    name: "request-route",
    label: "Request route",
    description:
      "Ask the router to re-evaluate the active model for a job. Call this when the job you are working on, "
      + "or about to start, clearly does not match the active model's power. The switch takes effect on your "
      + "next turn. Rubric:\n" + RUBRIC,
    parameters: Type.Object({
      job: Type.String({ description: "One-sentence description of the job you are doing or about to do" }),
    }),
    promptGuidelines: [
      "When a job turns out clearly heavier or lighter than the active model — or your attempts start failing "
      + "because the model is too weak — call request-route with a one-sentence job description.",
    ],
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const tiers = await resolveTiers(ctx);
        if (!tiers) return { content: [{ type: "text", text: "auto-router is off or unconfigured; no routing change was made." }], details: {} };
        if (sameModel(tiers.heavy, tiers.light)) {
          return { content: [{ type: "text", text: "Both tiers point at the same model; no routing change is possible." }], details: {} };
        }
        const verdict = await triageCurrent(params.job, recentContextExtract(ctx), ctx);
        const target = verdict.tier === "heavy" ? tiers.heavy : tiers.light;
        if (sameModel(ctx.model, target)) {
          return { content: [{ type: "text", text: `Router agrees: this job is ${verdict.tier}, and ${modelLabel(target)} is already active. No switch.` }], details: {} };
        }
        const reason = await switchTo(target, verdict.tier, verdict.reason, ctx, tiers.config);
        return {
          content: [{ type: "text", text: reason
            ? `Switched to ${modelLabel(target)} for the ${verdict.tier} tier. It takes effect on your next turn.`
            : "The switch was refused (switch cap or missing auth); stay on the active model." }],
          details: {},
        };
      } catch (e) {
        return { content: [{ type: "text", text: `Routing failed, staying on the active model: ${(e as Error).message}` }], details: {} };
      }
    },
  });

  // -- Delegation (subagents on the routed model) ----------------------------

  const findAgentFile = (name: string, cwd: string): string | undefined => {
    for (const dir of [path.join(cwd, ".pi", "agents"), path.join(getAgentDir(), "agents")]) {
      const candidate = path.join(dir, `${name}.md`);
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  };

  async function routeChildTask(task: string, ctx: ExtensionContext, tiers: { heavy: ChatModel; light: ChatModel }): Promise<{ model: ChatModel; tier: Tier }> {
    const context = recentContextExtract(ctx);
    if (tiers.light.contextWindow > 0 && estimateTokens(task + context) > tiers.light.contextWindow * CONTEXT_PRESSURE) {
      return { model: tiers.heavy, tier: "heavy" };
    }
    const verdict = await triageCurrent(task, context, ctx);
    return { model: verdict.tier === "heavy" ? tiers.heavy : tiers.light, tier: verdict.tier };
  }

  /** Run one child; on a first-attempt provider failure that did nothing, retry on the other tier. */
  async function runWithFailover(routed: { model: ChatModel; tier: Tier }, task: string, tiers: { heavy: ChatModel; light: ChatModel }, options: { cwd: string; systemPromptFile?: string; signal?: AbortSignal; timeoutMs: number }): Promise<ChildRun> {
    const first = await runChild(routed.model, task, options);
    if (!childFailed(first) || !childDidNothing(first)) return first;
    const other = routed.tier === "heavy" ? tiers.light : tiers.heavy;
    const retry = await runChild(other, task, options);
    if (!childFailed(retry)) {
      return { ...retry, usedModel: other };
    }
    return { ...first, stderr: `${first.stderr}\n(failover to ${modelLabel(other)} also failed: ${retry.stderr.trim() || retry.spawnError || "unknown error"})` };
  }

  const DelegateTaskItem = Type.Object({
    task: Type.String({ description: "Task to delegate" }),
    cwd: Type.Optional(Type.String({ description: "Working directory for this subagent" })),
  });

  if (!isChild()) pi.registerTool({
    name: "delegate",
    label: "Delegate",
    description:
      "Delegate a task to a subagent that runs in its own Pi process with an isolated context, on a model the "
      + "auto-router picks for the task's difficulty. Use for self-contained subtasks: research, investigation, "
      + "bulk edits, checks. Provide `task` for one subagent or `tasks` for parallel subagents (max "
      + `${MAX_PARALLEL_TASKS}). Optional \`agent\` names a markdown system prompt in .pi/agents/ or `
      + "~/.pi/agent/agents/. Rubric used for routing:\n" + RUBRIC,
    parameters: Type.Object({
      task: Type.Optional(Type.String({ description: "Task to delegate (single mode)" })),
      tasks: Type.Optional(Type.Array(DelegateTaskItem, { description: "Parallel subagent tasks (max " + MAX_PARALLEL_TASKS + ")" })),
      agent: Type.Optional(Type.String({ description: "Optional agent name whose markdown file becomes the subagent's system prompt" })),
      cwd: Type.Optional(Type.String({ description: "Working directory for the subagent (single mode)" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const tiers = await resolveTiers(ctx);
        if (!tiers) {
          return { content: [{ type: "text", text: "auto-router is off or unconfigured, so delegation is unavailable. Ask the user to open /auto-route to configure it." }], details: {} };
        }
        const timeoutMs = Math.max(1000, Number(tiers.config.childTimeoutMs) || DEFAULT_CHILD_TIMEOUT_MS);

      const systemPromptFile = params.agent ? findAgentFile(params.agent, ctx.cwd) : undefined;
      if (params.agent && !systemPromptFile) {
        return { content: [{ type: "text", text: `Unknown agent "${params.agent}": no .pi/agents/${params.agent}.md or ~/.pi/agent/agents/${params.agent}.md.` }], details: {} };
      }

      const record = (run: ChildRun) => {
        try {
          pi.appendUsage({
            kind: "delegate",
            provider: run.usedModel.provider,
            model: run.usedModel.id,
            usage: {
              input: run.usage.input, output: run.usage.output,
              cacheRead: run.usage.cacheRead, cacheWrite: run.usage.cacheWrite,
              totalTokens: run.usage.totalTokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: run.usage.cost },
            },
            note: "auto-router delegate",
          });
        } catch { /* usage bookkeeping must never fail delegation */ }
      };

      if (params.tasks?.length) {
        if (params.tasks.length > MAX_PARALLEL_TASKS) {
          return { content: [{ type: "text", text: `Too many parallel tasks (${params.tasks.length}); the maximum is ${MAX_PARALLEL_TASKS}.` }], details: {} };
        }
        const tasks = params.tasks;
        const routed = await Promise.all(tasks.map((t) => routeChildTask(t.task, ctx, tiers)));
        const results: ChildRun[] = new Array(tasks.length);
        let next = 0;
        const workers = Array.from({ length: Math.min(CHILD_CONCURRENCY, tasks.length) }, async () => {
          while (next < tasks.length) {
            const index = next++;
            try {
              const run = await runWithFailover(routed[index], tasks[index].task, tiers, {
                cwd: path.resolve(ctx.cwd, tasks[index].cwd ?? "."),
                systemPromptFile,
                signal,
                timeoutMs,
              });
              results[index] = run;
            } catch (e) {
              // One failing worker must not discard the remaining tasks.
              results[index] = { text: "", usage: newUsage(), stderr: String((e as Error).message ?? e), exitCode: null, termSignal: null, spawnError: `worker failed: ${(e as Error).message ?? e}`, usedModel: routed[index].model };
            }
            record(results[index]);
          }
        });
        await Promise.all(workers);

        const succeeded = results.filter((r) => !childFailed(r)).length;
        const sections = results.map((run, i) => `### Task ${i + 1} (${modelLabel(run.usedModel)}, ${routed[i].tier} tier)\n\n${childResultText(run, routed[i].tier)}`);
        return { content: [{ type: "text", text: `Parallel: ${succeeded}/${results.length} succeeded\n\n${sections.join("\n\n---\n\n")}` }], details: {} };
      }

      if (params.task) {
        const routed = await routeChildTask(params.task, ctx, tiers);
        const run = await runWithFailover(routed, params.task, tiers, {
          cwd: path.resolve(ctx.cwd, params.cwd ?? "."),
          systemPromptFile,
          signal,
          timeoutMs,
        });
        record(run);
        const failoverNote = sameModel(run.usedModel, routed.model) ? undefined : `(failed on ${modelLabel(routed.model)}; retried on ${modelLabel(run.usedModel)})`;
        return { content: [{ type: "text", text: childResultText(run, routed.tier, failoverNote) }], details: {} };
      }

        return { content: [{ type: "text", text: "Provide `task` or `tasks`." }], details: {} };
      } catch (e) {
        return { content: [{ type: "text", text: `Delegation failed: ${(e as Error).message}` }], details: {} };
      }
    },
  });

  // -- Commands ---------------------------------------------------------------

  async function pickModel(title: string, ctx: ExtensionCommandContext): Promise<ChatModel | undefined> {
    const available = await ctx.modelRegistry.getAvailable();
    const providers = [...new Set(available.map((m) => m.provider))];
    if (providers.length === 0) {
      ctx.ui.notify("No models are registered; nothing to pick from.", "error");
      return undefined;
    }
    const provider = await ctx.ui.select(`${title} — provider`, providers);
    if (!provider) return undefined;
    const candidates = available.filter((m) => m.provider === provider);
    const caps = loadCapabilities();
    const label = (m: ChatModel) => {
      const known = caps[m.provider]?.[m.id] ?? {};
      const tags = [known.vision ? "[vision]" : "", m.reasoning ? "[thinking]" : "", `ctx:${m.contextWindow}`].filter(Boolean).join(" ");
      // The provider is part of the label: two providers can ship the same model id,
      // and byLabel is keyed on this string — without it one would be unpickable.
      return `${m.provider}/${m.id} ${tags}`;
    };
    const byLabel = new Map(candidates.map((m) => [label(m), m]));
    const chosen = await ctx.ui.select(`${title} — model`, [...byLabel.keys()]);
    if (!chosen) return undefined;
    return byLabel.get(chosen);
  }

  const autoRouteHandler = async (args: string | undefined, ctx: ExtensionCommandContext) => {
      const arg = (args ?? "").trim().toLowerCase();

      /** Save and report a failure; true when the file landed. */
      const saveAndReport = (config: RouterConfig): boolean => {
        const saveError = saveConfig(config);
        if (saveError) ctx.ui.notify(saveError, "warning");
        return !saveError;
      };

      /** Warn when both tiers end up on one model — routing could never switch. */
      const warnSameModel = (config: RouterConfig): void => {
        if (config.heavy && config.light
          && config.heavy.provider === config.light.provider && config.heavy.model === config.light.model) {
          ctx.ui.notify(`Both tiers point at ${config.heavy.provider}/${config.heavy.model} — routing will never switch. Pick two different models.`, "warning");
        }
      };

      if (arg === "on" || arg === "off") {
        const config = loadConfig();
        config.enabled = arg === "on";
        if (saveAndReport(config)) {
          ctx.ui.notify(config.enabled
            ? `auto-router on. Heavy: ${config.heavy ? `${config.heavy.provider}/${config.heavy.model}` : "unconfigured"} · Light: ${config.light ? `${config.light.provider}/${config.light.model}` : "unconfigured"}`
            : "auto-router off; the active model stays until you change it.", "info");
        }
        await updateStatus(ctx, config);
        return;
      }

      if (arg === "heavy" || arg === "light" || arg === "auto") {
        const config = loadConfig();
        if (!config.heavy || !config.light) {
          ctx.ui.notify("Router is not configured yet; open /auto-route and pick the heavy and light models.", "warning");
          return;
        }
        if (arg === "auto") {
          delete config.pinned;
          if (saveAndReport(config)) ctx.ui.notify("Pin removed; automatic routing by triage.", "info");
        } else {
          config.pinned = arg;
          if (saveAndReport(config)) {
            const model = arg === "heavy" ? config.heavy : config.light;
            ctx.ui.notify(`Pinned to the ${arg} tier; every run uses ${model!.provider}/${model!.model} until /auto-route auto.`, "info");
          }
        }
        await updateStatus(ctx, config);
        return;
      }

      // No argument: interactive settings menu. Reloads the config each loop so the
      // labels reflect the file as it is now; a cancelled pick (undefined) changes
      // nothing and returns to the menu; ESC on the menu itself exits. Matching stays
      // on the label prefix, so the wording of the description never breaks dispatch;
      // the status item is matched exactly, so a reworded label can never silently
      // fall into it.
      const tierLabel = (ref?: ModelRef) => (ref ? `${ref.provider}/${ref.model}` : "unconfigured");
      const STATUS_ITEM = "Show status — active model, tiers, last route";
      if (!ctx.hasUI) {
        ctx.ui.notify("The settings menu needs an interactive session; edit ~/.pi/agent/auto-router.json or use /auto-route on|off|heavy|light|auto.", "info");
        return;
      }
      while (true) {
        const config = loadConfig();
        const enabled = await effectiveEnabled(ctx, config);
        const choice = await ctx.ui.select("Auto-router settings", [
          `Enabled: ${enabled ? "on" : "off"}${config.enabled === undefined ? " (auto)" : ""} — route jobs between the two tiers`,
          `Heavy model: ${tierLabel(config.heavy)} — runs difficult jobs`,
          `Light model: ${tierLabel(config.light)} — runs simple jobs`,
          `Pin: ${config.pinned ?? "automatic"} — pin one tier or leave automatic`,
          "Advanced settings — edit ~/.pi/agent/auto-router.json (see README)",
          STATUS_ITEM,
        ]);
        if (choice === undefined) return;
        if (choice === STATUS_ITEM) {
          ctx.ui.notify(await statusText(ctx, config), "info");
        } else if (choice.startsWith("Enabled:")) {
          config.enabled = !enabled;
          if (saveAndReport(config)) {
            ctx.ui.notify(`auto-router ${config.enabled ? "on" : "off"}.`, "info");
            await updateStatus(ctx, config);
          }
        } else if (choice.startsWith("Heavy model:")) {
          const heavy = await pickModel("HEAVY tier (difficult jobs)", ctx);
          if (heavy) {
            config.heavy = { provider: heavy.provider, model: heavy.id };
            if (saveAndReport(config)) {
              ctx.ui.notify(`Heavy tier set to ${modelLabel(heavy)}.`, "info");
              warnSameModel(config);
              await updateStatus(ctx, config);
            }
          }
        } else if (choice.startsWith("Light model:")) {
          const light = await pickModel("LIGHT tier (simple jobs)", ctx);
          if (light) {
            config.light = { provider: light.provider, model: light.id };
            if (saveAndReport(config)) {
              ctx.ui.notify(`Light tier set to ${modelLabel(light)}.`, "info");
              warnSameModel(config);
              await updateStatus(ctx, config);
            }
          }
        } else if (choice.startsWith("Pin:")) {
          const pin = await ctx.ui.select("Pin a tier", [
            "automatic — triage decides each run",
            "heavy — always the heavy model",
            "light — always the light model",
          ]);
          if (pin?.startsWith("automatic")) {
            delete config.pinned;
            if (saveAndReport(config)) ctx.ui.notify("Pin removed; automatic routing by triage.", "info");
          } else if (pin?.startsWith("heavy")) {
            config.pinned = "heavy";
            if (saveAndReport(config)) ctx.ui.notify(`Pinned to the heavy tier; every run uses ${tierLabel(config.heavy)} until /auto-route auto.`, "info");
          } else if (pin?.startsWith("light")) {
            config.pinned = "light";
            if (saveAndReport(config)) ctx.ui.notify(`Pinned to the light tier; every run uses ${tierLabel(config.light)} until /auto-route auto.`, "info");
          }
          await updateStatus(ctx, config);
        } else if (choice.startsWith("Advanced settings")) {
          ctx.ui.notify(
            `Advanced options (maxSwitchesPerRun, childTimeoutMs, handoffOnSwitch, announceRouting, compactAskThreshold) live in ${configPath()} — see the extension README.`,
            "info",
          );
        }
      }
  };

  pi.registerCommand("auto-route", {
    description: "Open the router settings menu; quick toggles: /auto-route on|off, pin with /auto-route heavy|light|auto",
    handler: autoRouteHandler,
  });

  // The setup command was folded into the menu; a stub keeps old muscle memory working.
  pi.registerCommand("auto-route-setup", {
    description: "(removed) — opens the /auto-route settings menu",
    handler: (args, ctx) => autoRouteHandler("", ctx),
  });

  // -- Status -----------------------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    await updateStatus(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    await updateStatus(ctx);
  });

  // -- Post-run: handoff generation and the compaction offer -----------------

  pi.on("agent_end", async (_event, ctx) => {
    try {
      if (isChild()) return;
      if (handoffPending) {
        handoffPending = false;
        handoffPromise = generateHandoff(ctx);
      }
      await maybeAskCompaction(ctx);
    } catch (e) {
      debug(`agent_end failed: ${(e as Error).stack ?? e}`);
    }
  });
}
