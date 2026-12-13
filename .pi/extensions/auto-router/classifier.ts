/**
 * Difficulty triage for the auto-router.
 *
 * One short request to the currently active model decides whether the next job is
 * "heavy" (route to the big model) or "light" (route to the small model). When the
 * model cannot be reached or answers unreadably, a text-only heuristic decides
 * instead — routing must never block a run.
 *
 * Imports nothing from Pi, so this module can run standalone under
 * `node --experimental-strip-types` against a live server.
 */

export type Tier = "heavy" | "light";

/** The user's job definitions, sent verbatim in every triage request and tool description. */
export const RUBRIC = [
  "Root test: ambiguous jobs are HEAVY; clear, well-defined jobs are LIGHT.",
  "Heavy examples: system design; feature design; analysing goals; debugging;",
  "investigating root causes in the codebase; coding standards (defining, reviewing, or reasoning about them).",
  "Light examples: running a code linter and applying its mechanical findings; simple null-guard errors;",
  "simple replacements; simple version-control operations; debugging simple code (within about 100 lines).",
  "Tie-breaker: ambiguity decides, then scope. A job whose cause, requirements, or expected result is not",
  "fully known is heavy; a job with a known fault and bounded scope is light. Unknown scope defaults to heavy.",
  "A lint finding that needs interpretation is heavy; an unambiguous mechanical fix is light.",
].join("\n");

/** Per-request bound on the triage round-trip; a stalled server must not stall routing. */
export const TRIAGE_TIMEOUT_MS = 20_000;

export interface TriageInput {
  /** Chat-completions base URL, e.g. "http://host:8000/v1" (with or without the /v1 suffix). */
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  /** The incoming user prompt (or the job description from the request-route tool). */
  prompt: string;
  /** Short recent-conversation extract; may be empty. */
  context: string;
  timeoutMs?: number;
}

export interface CompleteInput {
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  system: string;
  prompt: string;
  context?: string;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface TriageVerdict {
  tier: Tier;
  /** "model" = the active model decided; "heuristic" = text-only fallback decided. */
  source: "model" | "heuristic";
  /** One-line explanation carried into notifications. */
  reason: string;
}

/** Build the chat-completions endpoint from a base URL that may or may not end in /v1. */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

/**
 * One plain chat-completions call. Throws on transport errors, non-200 answers,
 * and responses without usable text. The joined content/reasoning text is returned
 * because reasoning models may leave content null.
 */
export async function complete(input: CompleteInput): Promise<string> {
  const response = await fetch(chatCompletionsUrl(input.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: input.modelId,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.context ? `${input.prompt}\n\n${input.context}` : input.prompt },
      ],
      temperature: 0,
      max_tokens: input.maxTokens ?? 512,
      stream: false,
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? TRIAGE_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 120)}`);
  }
  const payload = await response.json() as { choices?: { message?: { content?: string | null; reasoning?: string | null } }[] };
  const message = payload.choices?.[0]?.message ?? {};
  const text = [message.content, message.reasoning].filter(Boolean).join(" ").trim();
  if (!text) throw new Error("empty response");
  return text;
}

/**
 * Ask the model to triage. Throws on transport errors, non-200 answers, and
 * responses that contain neither word — the caller falls back to the heuristic.
 */
export async function classifyWithModel(input: TriageInput): Promise<Tier> {
  const text = await complete({
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    modelId: input.modelId,
    system:
      "You triage coding jobs for model routing. You are NOT answering or executing "
      + "the job; you are only classifying how hard it is. Apply this rubric:\n"
      + RUBRIC
      + "\nYour entire reply must be exactly one word: heavy or light. Any other answer is wrong.",
    prompt:
      `New job (classify this; do not answer it):\n${input.prompt}\n\n`
      + "Could the bigger, more powerful model do this job meaningfully better? "
      + "Reply with exactly one word: heavy or light.",
    context: `Recent conversation (context):\n${input.context || "(none)"}`,
    maxTokens: 512,
    timeoutMs: input.timeoutMs,
  });
  // The last occurrence wins: reasoning often mentions both words before concluding.
  const matches = [...text.matchAll(/\b(heavy|light)\b/gi)];
  const last = matches[matches.length - 1];
  if (!last) throw new Error(`unreadable triage answer: ${text.slice(0, 80)}`);
  return last[1].toLowerCase() as Tier;
}

/**
 * Text-only fallback for when the triage model is unreachable or unreadable.
 * Cheap signals only; anything not recognisably light defaults to heavy, because
 * the costly misroute is heavy work on the weak model.
 */
export function heuristicTier(prompt: string): Tier {
  if (prompt.length > 1500) return "heavy";
  if ((prompt.match(/```/g) ?? []).length >= 6) return "heavy"; // 3+ code fences

  const heavySignals = [
    /\bdesign\b/i, /\barchitect/i, /\brefactor/i, /\broot cause/i, /\binvestigat/i,
    /\banalys|analyz/i, /\bwhy\b/i, /\bstandard/i, /\bambiguous/i, /\bdebug/i,
  ];
  const lightSignals = [
    /\blint/i, /\bformat/i, /\bcommit\b|\bpush\b|\bpull\b|\brebase\b|\bmerge\b|\bstash\b/i,
    /\bnull[- ]?guard/i, /\btypo/i, /\bsimple\b|\btrivial\b|\bquick\b/i, /\brename\b|\breplac/i,
  ];
  const heavyHits = heavySignals.filter((p) => p.test(prompt)).length;
  const lightHits = lightSignals.filter((p) => p.test(prompt)).length;
  if (heavyHits === 0 && lightHits > 0 && prompt.length < 400) return "light";
  return "heavy";
}

/** Triage with fallback: never throws, always returns a verdict. */
export async function triage(input: TriageInput): Promise<TriageVerdict> {
  try {
    const tier = await classifyWithModel(input);
    return { tier, source: "model", reason: `active model (${input.modelId}) triaged` };
  } catch (e) {
    return {
      tier: heuristicTier(input.prompt),
      source: "heuristic",
      reason: `triage request failed (${(e as Error).message}); heuristic decided`,
    };
  }
}
