/*
 * What: turns agy's "quota reached" reply into a failed, rate-limited turn.
 *
 * Why: when an Antigravity quota runs out mid-turn, agy does not fail the ACP prompt. It
 * streams one agent message ("⚠ Individual quota reached. … Resets in 2h53m16s.") and ends
 * the prompt with `end_turn`, so bb records a completed turn and nothing retries it. The
 * shared ACP bridge has no error classification hook, so this module rewrites the bridge's
 * own `thread/delta` output on the host: the `turn.boundary` of such a turn becomes
 *   1. `provider.rateLimits`: a blocked subscription-window snapshot whose reset is the time
 *      agy reported, so BB's Provider Retry knows when to retry;
 *   2. `provider.error` with `errorInfo.category: "rate-limit"` (HTTP 429), the structured
 *      failure Provider Retry reacts to;
 *   3. the original boundary with `status: "failed"`, which puts the thread in `error`.
 * Provider Retry then queues "Please continue." shortly after the window opens, unless the
 * reset is farther away than its `maximumWait` setting (6 hours by default).
 *
 * Gotchas:
 * - Only the turn's LAST assistant message counts, and only when it starts with agy's ⚠
 *   marker and names a quota. An agent that writes about quotas in prose, or keeps working
 *   after the notice (any other item opening or closing, including a tool call that arrives
 *   already closed), leaves the turn untouched.
 * - Per-turn state exists only while an assistant message is the latest thing in the turn;
 *   the boundary and session end drop it, so idle threads hold no memory. Only a thread whose
 *   last turn was blocked stays remembered, until its next normal turn or `forgetThread`.
 * - A notice without a parsable "Resets in" still fails the turn as a rate limit, with an
 *   unknown reset; Provider Retry then records "not-resettable" instead of guessing.
 * - After a blocked snapshot, the next turn that completes normally publishes an allowed
 *   snapshot, so a later rate-limit failure never reads a stale reset time.
 */

export const ANTIGRAVITY_RATE_LIMIT_PROVIDER_ID = "antigravity-plus";
export const QUOTA_REACHED_PROVIDER_CODE = "quota_reached";

const QUOTA_WINDOW_KEY = "antigravity-quota";
const QUOTA_WINDOW_LABEL = "Antigravity quota";
/** agy's notices are one or two lines; anything longer is the agent talking. */
const MAX_NOTICE_LENGTH = 600;
const NOTICE_PATTERN = /^⚠️?\s*[^\n]*\bquota\b/i;
const QUOTA_EXHAUSTION_PATTERN = /\b(?:reached|exceeded|exhausted|limit|depleted|out\s+of\s+quota|ran\s+out)\b/i;
const RESETS_IN_PATTERN = /\bresets?\s+in\s+((?:\d+\s*(?:d|h|m|s)(?![a-z])(?:\s+(?=\d))?)+)(?!\s*\d)/i;
const DURATION_PART_PATTERN = /(\d+)\s*(d|h|m|s)(?![a-z])/gi;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const MAX_RESET_DURATION_MS = 365 * 86_400_000;
const MAX_BLOCKED_THREADS = 512;

export interface QuotaNotice {
  message: string;
  resetsAtMs: number | null;
}

/** agy's quota notice in an assistant message, or null when the message is anything else. */
export function parseQuotaNotice(text: string, nowMs: number): QuotaNotice | null {
  const message = text.trim();
  if (
    message.length === 0 ||
    message.length > MAX_NOTICE_LENGTH ||
    !NOTICE_PATTERN.test(message) ||
    !QUOTA_EXHAUSTION_PATTERN.test(message)
  ) {
    return null;
  }
  const resetsIn = RESETS_IN_PATTERN.exec(message)?.[1];
  let resetsAtMs: number | null = null;
  if (resetsIn !== undefined) {
    let durationMs = 0;
    for (const [, amount, unit] of resetsIn.matchAll(DURATION_PART_PATTERN)) {
      durationMs += Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
      if (!Number.isFinite(durationMs) || durationMs > MAX_RESET_DURATION_MS) {
        durationMs = Number.NaN;
        break;
      }
    }
    if (Number.isFinite(durationMs) && Number.isFinite(nowMs)) {
      const candidate = Math.max(0, Math.round(nowMs + durationMs));
      if (Number.isSafeInteger(candidate)) resetsAtMs = candidate;
    }
  }
  return { message, resetsAtMs };
}

function rateLimitState(status: "blocked" | "allowed", notice: QuotaNotice | null) {
  return {
    providerId: ANTIGRAVITY_RATE_LIMIT_PROVIDER_ID,
    status,
    kind: "subscription-window",
    windows: [{
      providerKey: QUOTA_WINDOW_KEY,
      label: QUOTA_WINDOW_LABEL,
      status,
      resetsAtMs: notice?.resetsAtMs ?? null,
    }],
    reachedReason: notice?.message ?? null,
    overageStatus: null,
    overageReason: null,
  };
}

interface ThreadState {
  /** Text of the turn's most recent assistant message, while nothing else has followed it. */
  lastMessage: string;
  streamOpen: boolean;
}

type Delta = { kind?: unknown; channel?: unknown; text?: unknown; status?: unknown; [key: string]: unknown };

export function createQuotaLimitTracker(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const threads = new Map<string, ThreadState>();
  const blockedThreads = new Set<string>();

  function rememberBlockedThread(threadId: string): void {
    blockedThreads.delete(threadId);
    blockedThreads.add(threadId);
    while (blockedThreads.size > MAX_BLOCKED_THREADS) {
      const oldest = blockedThreads.values().next().value;
      if (oldest === undefined) break;
      blockedThreads.delete(oldest);
    }
  }

  function stateFor(threadId: string): ThreadState {
    let state = threads.get(threadId);
    if (!state) {
      state = { lastMessage: "", streamOpen: false };
      threads.set(threadId, state);
    }
    return state;
  }

  /** Returns rewritten deltas, or the same array when nothing changed. */
  function processDeltas<T extends Delta>(threadId: string, deltas: readonly T[]): readonly (T | Delta)[] {
    let rewritten: (T | Delta)[] | undefined;
    for (const [index, delta] of deltas.entries()) {
      const replacement = processDelta(threadId, delta);
      if (replacement !== undefined) {
        rewritten ??= deltas.slice(0, index);
        rewritten.push(...replacement);
      } else {
        rewritten?.push(delta);
      }
    }
    return rewritten ?? deltas;
  }

  function processDelta(threadId: string, delta: Delta): Delta[] | undefined {
    switch (delta?.kind) {
      case "item.textDelta":
        if (delta.channel === "agentMessage" && typeof delta.text === "string") {
          const state = stateFor(threadId);
          if (!state.streamOpen) state.lastMessage = "";
          state.streamOpen = true;
          if (state.lastMessage.length <= MAX_NOTICE_LENGTH) state.lastMessage += delta.text;
        } else {
          threads.delete(threadId);
        }
        return undefined;
      case "item.textClose":
        if (delta.channel === "agentMessage") {
          const state = threads.get(threadId);
          if (typeof delta.text === "string" && !state?.streamOpen) {
            stateFor(threadId).lastMessage = delta.text;
          }
          if (state) state.streamOpen = false;
        }
        return undefined;
      case "item.open":
      case "item.close":
      case "turn.open":
      case "input.accepted":
      case "input.provider":
      case "session.reset":
      case "session.ended":
        threads.delete(threadId);
        return undefined;
      case "turn.boundary": {
        const lastMessage = threads.get(threadId)?.lastMessage ?? "";
        threads.delete(threadId);
        if (delta.status !== "completed") return undefined;
        const notice = parseQuotaNotice(lastMessage, now());
        if (notice === null) {
          if (!blockedThreads.delete(threadId)) return undefined;
          return [{ kind: "provider.rateLimits", rateLimits: rateLimitState("allowed", null) }, delta];
        }
        rememberBlockedThread(threadId);
        const providerTurnId = typeof delta.providerTurnId === "string" ? { providerTurnId: delta.providerTurnId } : {};
        return [
          { kind: "provider.rateLimits", rateLimits: rateLimitState("blocked", notice) },
          {
            kind: "provider.error",
            message: notice.message,
            errorInfo: { category: "rate-limit", providerCode: QUOTA_REACHED_PROVIDER_CODE, httpStatusCode: 429 },
            ...providerTurnId,
          },
          { ...delta, status: "failed", error: { message: notice.message } },
        ];
      }
      default:
        return undefined;
    }
  }

  return {
    processDeltas,
    /** Drops everything remembered for a discarded thread. */
    forgetThread(threadId: string) {
      threads.delete(threadId);
      blockedThreads.delete(threadId);
    },
    /** Number of threads holding any state; for diagnostics and tests. */
    trackedThreadCount() {
      return new Set([...threads.keys(), ...blockedThreads]).size;
    },
    dispose() {
      threads.clear();
      blockedThreads.clear();
    },
  };
}
