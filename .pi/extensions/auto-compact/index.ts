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
 *    A safety guard: fires immediately, bypassing the cooldown — unless the most recent
 *    compaction failed or was cancelled, in which case it backs off until the cooldown
 *    elapses (retrying every settled run would only spam warnings; Pi's built-in
 *    overflow compaction remains the emergency net).
 * 2. Meaningful-run trigger — every completed, non-aborted run counts as meaningful
 *    (disable with `routineEnabled: false` for threshold-only behavior).
 *    A proactive cleanup: fires when the cooldown has elapsed and the context is large
 *    enough to be worth summarizing (well above Pi's ~20k "keep recent" tail, so
 *    routine cleanup only runs on substantial contexts).
 *
 * A cooldown prevents too-frequent compactions. It gates the routine trigger — and, after
 * a failed compaction, the threshold trigger too — and is refreshed by ANY compaction
 * (this extension, manual /compact, or Pi's built-in threshold/overflow compaction), so
 * the sources never stack up on each other.
 */

/** Config file location (all values optional; missing/invalid file falls back to defaults). */
const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "auto-compact.json");

interface AutoCompactConfig {
  enabled: boolean;
  /** Compact as soon as context tokens reach this count. */
  thresholdTokens: number;
  /** Minimum minutes between routine compactions; 0 disables rate limiting. */
  minIntervalMinutes: number;
  /** Set to false to keep only the threshold safety guard (no routine compaction). */
  routineEnabled: boolean;
}

const DEFAULTS: AutoCompactConfig = {
  enabled: true,
  thresholdTokens: 400_000,
  minIntervalMinutes: 10,
  routineEnabled: true,
};

/**
 * Read the raw config file. `data` is {} when the file is missing (ENOENT) or
 * unparsable; `parseError` distinguishes the two so callers can warn about a discarded
 * file instead of silently falling back to defaults.
 */
function loadRawConfig(): { data: Record<string, unknown>; parseError: string | null } {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { data: {}, parseError: null };
    }
    return { data: {}, parseError: error instanceof Error ? error.message : String(error) };
  }
  // A valid JSON document that is not an object (null, array, string) would crash the
  // field accesses below — treat it as an unparsable config.
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { data: {}, parseError: "config is not a JSON object" };
  }
  return { data: data as Record<string, unknown>, parseError: null };
}

/** Read optional overrides from the config file, validating field by field. */
function readConfig(): AutoCompactConfig {
  const parsed = loadRawConfig().data;

  const num = (value: unknown, fallback: number, min: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= min ? value : fallback;

  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULTS.enabled,
    thresholdTokens: num(parsed.thresholdTokens, DEFAULTS.thresholdTokens, 1),
    minIntervalMinutes: num(parsed.minIntervalMinutes, DEFAULTS.minIntervalMinutes, 0),
    routineEnabled: typeof parsed.routineEnabled === "boolean" ? parsed.routineEnabled : DEFAULTS.routineEnabled,
  };
}

/**
 * Merge a patch into the config file, preserving unknown keys (whenever the existing
 * file parses). Returns the parse error when the previous file could not be read, so
 * callers can warn that it was rewritten from defaults plus the patch.
 */
function updateConfig(patch: Partial<AutoCompactConfig>): string | null {
  const { data, parseError } = loadRawConfig();
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  if (parseError) {
    // Preserve the unreadable file before overwriting it, so the user loses nothing.
    try {
      fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + ".bak");
    } catch {
      // Best effort: if even the backup fails, the rewrite warning still fires.
    }
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...data, ...patch }, null, 2) + "\n");
  return parseError;
}

/**
 * Below this many tokens a routine compaction is skipped: Pi keeps the most recent
 * ~20k tokens verbatim (`keepRecentTokens` default 20000), so summarization only pays
 * off with substantial material beyond that tail. 96k keeps routine cleanup to large
 * sessions; the threshold trigger is unaffected — at e.g. 400k this never applies.
 */
const ROUTINE_MIN_TOKENS = 96_000;

const fmtTokens = (tokens: number) => `${Math.round(tokens).toLocaleString("en-US")} tokens`;

/** Minutes still remaining in the cooldown, or 0 when it has elapsed. */
function cooldownMinutesRemaining(lastCompactAt: number, minIntervalMinutes: number): number {
  const remainingMs = lastCompactAt + minIntervalMinutes * 60_000 - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 60_000) : 0;
}

/**
 * Parse a whole-number setting from user input, re-asking until valid or cancelled.
 * Empty input counts as cancelled — `Number("")` is 0, which would otherwise silently
 * save 0 (e.g. disabling the min-interval rate limit). Returns undefined when cancelled.
 */
async function editWholeNumber(
  ctx: ExtensionContext,
  title: string,
  current: number,
  min: number,
): Promise<number | undefined> {
  while (true) {
    const raw = await ctx.ui.input(`${title} (current: ${current.toLocaleString("en-US")}, minimum: ${min})`);
    if (raw === undefined || raw.trim() === "") return undefined;
    const value = Number(raw.trim());
    if (!Number.isInteger(value) || value < min) {
      ctx.ui.notify(`Auto-compact: "${raw.trim()}" is not a whole number ≥ ${min}.`, "warning");
      continue;
    }
    return value;
  }
}

export default async function (pi: ExtensionAPI) {
  let config = readConfig();
  /** When the last compaction of any source finished; 0 = none this session. */
  let lastCompactAt = 0;
  /** Why the most recent compaction attempt (any source) did not succeed — "failed" or
   *  "cancelled" — or null when it succeeded; backs off the threshold trigger too. */
  let lastCompactBlockReason: "failed" | "cancelled" | null = null;
  let compactInFlight = false;
  let compactWatchdog: ReturnType<typeof setTimeout> | undefined;
  /** Bumped on every triggerCompact, so a stale attempt can never clear a newer in-flight flag. */
  let compactGeneration = 0;

  // Any compaction — ours, manual /compact, or Pi's built-in — refreshes the cooldown.
  // Failures count too: retrying a just-failed compaction would only loop.
  const noteCompaction = (blockReason: "failed" | "cancelled" | null) => {
    lastCompactAt = Date.now();
    lastCompactBlockReason = blockReason;
    compactInFlight = false;
  };
  pi.on("session_compact", () => noteCompaction(null));
  pi.on("session_compact_failed", (event) => noteCompaction(event.aborted ? "cancelled" : "failed"));

  // A config file that exists but cannot be parsed silently falls back to defaults —
  // surface that once per session, before a toggle could overwrite the file unnoticed.
  pi.on("session_start", (_event, ctx) => {
    const { parseError } = loadRawConfig();
    if (parseError) {
      ctx.ui.notify(`Auto-compact: ~/.pi/agent/auto-compact.json is invalid (${parseError}) — using defaults.`, "warning");
    }
  });

  function triggerCompact(ctx: ExtensionContext, reason: string, tokens: number) {
    // Cancel the previous watchdog so it cannot clear a newer in-flight flag.
    clearTimeout(compactWatchdog);
    const generation = ++compactGeneration;
    compactInFlight = true;
    ctx.ui.notify(`Auto-compact: ${reason} (${fmtTokens(tokens)}) — compacting…`, "info");
    // Single exit for every path that ends this compaction attempt. The generation
    // check keeps a stale attempt (an older compaction finishing after a newer one
    // started) from clearing the newer in-flight flag.
    const settle = (message?: string, type: "info" | "warning" = "info") => {
      if (generation !== compactGeneration) return;
      clearTimeout(compactWatchdog);
      compactInFlight = false;
      if (message) ctx.ui.notify(message, type);
    };
    try {
      ctx.compact({
        onComplete: () => settle(),
        onError: (error) => {
          // A user abort surfaces as the exact error "Compaction cancelled"; report
          // it as a cancellation, not a failure.
          if (/^compaction cancelled$/i.test(error.message)) {
            settle("Auto-compact cancelled.");
          } else {
            settle(`Auto-compact failed: ${error.message}`, "warning");
          }
        },
      });
    } catch (error) {
      // A stale ctx throws synchronously, before any callback or event could fire.
      settle(`Auto-compact failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
      return;
    }
    // Watchdog: if neither a compaction event nor a callback ever arrives (e.g. the
    // session was replaced mid-compaction), the flag would silently disable this
    // extension for the rest of the session. Real compactions finish well within this.
    // unref() so the timer never keeps the process alive (print mode would hang).
    compactWatchdog = setTimeout(() => settle(), 5 * 60_000);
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
    if (thresholdHit && (!lastCompactBlockReason || cooldownElapsed)) {
      // Safety guard. Bypasses the cooldown — but not after a failed or cancelled
      // compaction: retrying on every settled run would only spam warnings, so a
      // failure (or a user cancel, conservatively) backs this trigger off until the
      // cooldown elapses. Pi's built-in overflow compaction remains the emergency
      // net in the meantime.
      triggerCompact(ctx, "threshold reached", usage.tokens);
    } else if (config.routineEnabled && cooldownElapsed && usage.tokens >= ROUTINE_MIN_TOKENS) {
      triggerCompact(ctx, "run completed", usage.tokens);
    }
  });

  pi.registerCommand("auto-compact", {
    description: "Open the settings menu; toggle quickly with 'on' or 'off'",
    handler: async (args, ctx) => {
      const arg = args?.trim().toLowerCase();

      /** Persist a patch, keep the in-session config in step, and report the result. */
      const applyPatch = (patch: Partial<AutoCompactConfig>): boolean => {
        // Write first: only after the file write succeeded does the in-session config
        // change, so a failed write never leaves the session and the file divergent.
        let parseError: string | null;
        try {
          parseError = updateConfig(patch);
        } catch (error) {
          ctx.ui.notify(
            `Auto-compact: could not save config — ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
          return false;
        }
        config = { ...config, ...patch };
        if (parseError) {
          ctx.ui.notify(
            `Auto-compact: config file was unreadable (${parseError}) — rewritten from defaults with this change (old file kept as auto-compact.json.bak).`,
            "warning",
          );
        }
        return true;
      };

      if (arg === "on" || arg === "off") {
        const enabled = arg === "on";
        if (applyPatch({ enabled })) {
          ctx.ui.notify(`Auto-compact ${enabled ? "enabled" : "disabled"}.`, "info");
        }
        return;
      }

      const showStatus = () => {
        const usage = ctx.getContextUsage();
        const state = config.enabled ? "enabled" : "DISABLED";
        const status =
          usage && usage.tokens !== null
            ? `${fmtTokens(usage.tokens)} in context · threshold ${fmtTokens(config.thresholdTokens)}`
            : `threshold ${fmtTokens(config.thresholdTokens)} · usage unknown`;
        const routineText = config.routineEnabled
          ? `routine ≥ ${fmtTokens(ROUTINE_MIN_TOKENS)}`
          : "routine: off";
        const cooldown = cooldownMinutesRemaining(lastCompactAt, config.minIntervalMinutes);
        const cooldownText = cooldown > 0 ? `cooldown: ${cooldown} min remaining` : "cooldown: ready";
        const backoffText =
          config.enabled && lastCompactBlockReason
            ? cooldown > 0
              ? `threshold: backed off while the cooldown runs (last compaction ${lastCompactBlockReason})`
              : `threshold: will retry once tokens reach the threshold (last compaction ${lastCompactBlockReason})`
            : undefined;
        const windowWarning =
          usage && usage.contextWindow > 0 && config.thresholdTokens > usage.contextWindow
            ? `⚠️ threshold exceeds the ${fmtTokens(usage.contextWindow)} context window — it will never trigger`
            : undefined;

        ctx.ui.notify(
          [`Auto-compact: ${state} — ${status}`, routineText, cooldownText, backoffText, windowWarning]
            .filter((line) => line !== undefined)
            .join("\n"),
          config.enabled ? "info" : "warning",
        );
      };

      // No argument: interactive settings menu. Reloads the config each loop so the
      // labels reflect the file as it is now (edits made elsewhere while the menu is
      // open are never clobbered); a cancelled dialog (undefined) just returns to the
      // menu, and ESC on the menu itself exits. Each label carries a one-line
      // description so the meaning needs no guessing; matching stays on the label
      // prefix, so the wording of the description never breaks dispatch. The status
      // item is matched exactly, so a reworded label can never silently fall into it.
      const STATUS_ITEM = "Show status — usage, cooldown, warnings";
      if (!ctx.hasUI) {
        ctx.ui.notify("The settings menu needs an interactive session; use /auto-compact on|off or edit ~/.pi/agent/auto-compact.json.", "info");
        return;
      }
      while (true) {
        config = readConfig();
        const choice = await ctx.ui.select("Auto-compact settings", [
          `Enabled: ${config.enabled ? "on" : "off"} — master switch`,
          `Threshold: ${fmtTokens(config.thresholdTokens)} — compact at this size`,
          `Min interval: ${config.minIntervalMinutes} min — cooldown between compactions`,
          `Routine: ${config.routineEnabled ? "on" : "off"} — compact after completed runs`,
          STATUS_ITEM,
        ]);
        if (choice === undefined) return;
        if (choice === STATUS_ITEM) {
          showStatus();
        } else if (choice.startsWith("Enabled:")) {
          if (applyPatch({ enabled: !config.enabled })) {
            ctx.ui.notify(`Auto-compact ${config.enabled ? "enabled" : "disabled"}.`, "info");
          }
        } else if (choice.startsWith("Threshold:")) {
          const value = await editWholeNumber(
            ctx,
            "New threshold in tokens (compact when the context reaches this)",
            config.thresholdTokens,
            1,
          );
          if (value !== undefined) applyPatch({ thresholdTokens: value });
        } else if (choice.startsWith("Min interval:")) {
          const value = await editWholeNumber(
            ctx,
            "New minimum interval in minutes (minimum gap between routine compactions)",
            config.minIntervalMinutes,
            0,
          );
          if (value !== undefined) applyPatch({ minIntervalMinutes: value });
        } else if (choice.startsWith("Routine:")) {
          if (applyPatch({ routineEnabled: !config.routineEnabled })) {
            ctx.ui.notify(
              `Routine compaction ${config.routineEnabled ? "enabled" : "disabled"} — ${config.routineEnabled ? "threshold guard plus cleanup after completed runs" : "threshold guard only"}.`,
              "info",
            );
          }
        }
      }
    },
  });
}
