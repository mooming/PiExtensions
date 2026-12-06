import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Auto-Compact Extension
 *
 * Keeps the session context lean by triggering compaction automatically. Two triggers,
 * both evaluated at `agent_settled` — the only safe point, when the agent is idle and no
 * retry, compaction, or queued continuation is pending:
 *
 * 1. Threshold trigger — context tokens reached `thresholdTokens` (e.g. 400k).
 *    A safety guard: fires immediately, bypassing the cooldown.
 * 2. Meaningful-run trigger — every completed, non-aborted run counts as meaningful.
 *    A proactive cleanup: fires when the cooldown has elapsed and the context is large
 *    enough for compaction to be meaningful (Pi keeps the most recent ~20k tokens
 *    regardless, so smaller contexts have nothing to summarize).
 *
 * A cooldown prevents too-frequent compactions. It applies to the routine trigger and is
 * refreshed by ANY compaction (this extension, manual /compact, or Pi's built-in
 * threshold/overflow compaction), so the sources never stack up on each other.
 */

/** Config file location (all values optional; missing/invalid file falls back to defaults). */
const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "auto-compact.json");

interface AutoCompactConfig {
  enabled: boolean;
  /** Compact as soon as context tokens reach this count. */
  thresholdTokens: number;
  /** Minimum minutes between routine compactions; 0 disables rate limiting. */
  minIntervalMinutes: number;
}

const DEFAULTS: AutoCompactConfig = {
  enabled: true,
  thresholdTokens: 400_000,
  minIntervalMinutes: 10,
};

/** Read the raw config file, or an empty object when missing/invalid. */
function readRawConfig(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Read optional overrides from the config file, validating field by field. */
function readConfig(): AutoCompactConfig {
  const parsed = readRawConfig();

  const num = (value: unknown, fallback: number, min: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= min ? value : fallback;

  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULTS.enabled,
    thresholdTokens: num(parsed.thresholdTokens, DEFAULTS.thresholdTokens, 1),
    minIntervalMinutes: num(parsed.minIntervalMinutes, DEFAULTS.minIntervalMinutes, 0),
  };
}

/** Merge a patch into the config file, preserving unknown keys. */
function updateConfig(patch: Partial<AutoCompactConfig>): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...readRawConfig(), ...patch }, null, 2) + "\n");
}

/**
 * Below this many tokens a routine compaction is pointless: the whole context fits in
 * Pi's "keep recent" tail (default `keepRecentTokens: 20000`), so there is nothing left
 * to summarize and `compact()` would fail with "Nothing to compact (session too small)".
 * The threshold trigger is unaffected — at e.g. 400k this never applies.
 */
const ROUTINE_MIN_TOKENS = 20_000;

const fmtTokens = (tokens: number) => `${Math.round(tokens).toLocaleString("en-US")} tokens`;

/** Minutes still remaining in the cooldown, or 0 when it has elapsed. */
function cooldownMinutesRemaining(lastCompactAt: number, minIntervalMinutes: number): number {
  const remainingMs = lastCompactAt + minIntervalMinutes * 60_000 - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 60_000) : 0;
}

export default async function (pi: ExtensionAPI) {
  let config = readConfig();
  /** When the last compaction of any source finished; 0 = none this session. */
  let lastCompactAt = 0;
  let compactInFlight = false;
  let compactWatchdog: ReturnType<typeof setTimeout> | undefined;

  // Any compaction — ours, manual /compact, or Pi's built-in — refreshes the cooldown.
  // Failures count too: retrying a just-failed compaction would only loop.
  const noteCompaction = () => {
    lastCompactAt = Date.now();
    compactInFlight = false;
  };
  pi.on("session_compact", noteCompaction);
  pi.on("session_compact_failed", noteCompaction);

  function triggerCompact(ctx: ExtensionContext, reason: string, tokens: number) {
    // Cancel the previous watchdog so it cannot clear a newer in-flight flag.
    clearTimeout(compactWatchdog);
    compactInFlight = true;
    ctx.ui.notify(`Auto-compact: ${reason} (${fmtTokens(tokens)}) — compacting…`, "info");
    try {
      ctx.compact({
        onComplete: () => {
          compactInFlight = false;
        },
        onError: (error) => {
          compactInFlight = false;
          // A user abort surfaces as an error; report it as a cancellation, not a failure.
          if (/cancel/i.test(error.message)) {
            ctx.ui.notify("Auto-compact cancelled.", "info");
          } else {
            ctx.ui.notify(`Auto-compact failed: ${error.message}`, "warning");
          }
        },
      });
    } catch (error) {
      // A stale ctx throws synchronously, before any callback or event could fire.
      compactInFlight = false;
      ctx.ui.notify(`Auto-compact failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
      return;
    }
    // Watchdog: if neither a compaction event nor a callback ever arrives (e.g. the
    // session was replaced mid-compaction), the flag would silently disable this
    // extension for the rest of the session. Real compactions finish well within this.
    // unref() so the timer never keeps the process alive (print mode would hang).
    compactWatchdog = setTimeout(() => {
      compactInFlight = false;
    }, 5 * 60_000);
    compactWatchdog.unref();
  }

  pi.on("agent_settled", (event, ctx) => {
    if (!config.enabled || event.aborted || compactInFlight || ctx.hasPendingMessages()) {
      return;
    }
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null) {
      return;
    }

    const thresholdHit = usage.tokens >= config.thresholdTokens;
    const cooldownElapsed = cooldownMinutesRemaining(lastCompactAt, config.minIntervalMinutes) === 0;
    if (thresholdHit) {
      triggerCompact(ctx, "threshold reached", usage.tokens);
    } else if (cooldownElapsed && usage.tokens >= ROUTINE_MIN_TOKENS) {
      triggerCompact(ctx, "run completed", usage.tokens);
    }
  });

  pi.registerCommand("auto-compact", {
    description: "Show auto-compact status; toggle with 'on' or 'off'",
    handler: async (args, ctx) => {
      const arg = args?.trim().toLowerCase();
      if (arg === "on" || arg === "off") {
        const enabled = arg === "on";
        config = { ...config, enabled };
        updateConfig({ enabled });
        ctx.ui.notify(`Auto-compact ${enabled ? "enabled" : "disabled"}.`, "info");
        return;
      }

      const usage = ctx.getContextUsage();
      const state = config.enabled ? "enabled" : "DISABLED";
      const status =
        usage && usage.tokens !== null
          ? `${fmtTokens(usage.tokens)} in context · threshold ${fmtTokens(config.thresholdTokens)}`
          : `threshold ${fmtTokens(config.thresholdTokens)} · usage unknown`;
      const cooldown = cooldownMinutesRemaining(lastCompactAt, config.minIntervalMinutes);
      const cooldownText =
        cooldown > 0 ? `cooldown ${cooldown} min remaining` : "cooldown: ready";
      const windowWarning =
        usage && usage.contextWindow > 0 && config.thresholdTokens > usage.contextWindow
          ? `⚠️ threshold exceeds the ${fmtTokens(usage.contextWindow)} context window — it will never trigger`
          : undefined;

      ctx.ui.notify(
        [`Auto-compact: ${state} — ${status}`, cooldownText, windowWarning]
          .filter((line) => line !== undefined)
          .join("\n"),
        config.enabled ? "info" : "warning",
      );
    },
  });
}
