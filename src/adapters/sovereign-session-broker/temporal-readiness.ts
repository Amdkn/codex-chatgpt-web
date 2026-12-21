import type {
  BrowserObservation,
  ReconciliationResult,
  ReconciliationVerdict,
  SupportedWebService,
} from "./index";

export type AuthState = "AUTHENTICATED" | "AUTH_REQUIRED" | "UNKNOWN";
export type ComposerState = "READY" | "NOT_READY" | "SELECTOR_DRIFT";
export type SidebarState = "LOADING" | "READY" | "DEFERRED";
export type ConversationState =
  | "NEW_CONVERSATION"
  | "EXISTING_CONVERSATION"
  | "STREAMING";

export type CapabilityReadinessStatus =
  | "READY"
  | "NOT_READY"
  | "SELECTOR_DRIFT"
  | "AUTH_REQUIRED"
  | "EFFECT_UNKNOWN";

export interface SemanticComposerProbeResult {
  selector: string;
  present: boolean;
  isPrimary: boolean;
}

export interface CapabilityReadinessSnapshot {
  status: CapabilityReadinessStatus;
  executionAllowed: boolean;
  authState: AuthState;
  composerState: ComposerState;
  sidebarState: SidebarState;
  conversationState: ConversationState;
  primaryComposerMatched: boolean;
  semanticComposerMatched: boolean;
  selectorDriftDetected: boolean;
  resolvedComposerSelector: string | null;
  reason: string;
  attempts: number;
  elapsedMs: number;
  observedUrl: string;
  readyState: string;
  observation: BrowserObservation | null;
}

export interface CapabilityReadinessProbeOutput {
  observation: BrowserObservation | null;
  primaryComposerPresent?: boolean;
  semanticComposerMatches?: SemanticComposerProbeResult[];
  sidebarLoading?: boolean;
}

export interface CapabilityReadinessProbeInput
  extends CapabilityReadinessProbeOutput {
  service: SupportedWebService;
  expectedOrigin?: string;
  elapsedMs: number;
  hydrationBudgetMs: number;
  attempts?: number;
}

export interface WaitForCapabilityReadyOptions {
  service: SupportedWebService;
  expectedOrigin?: string;
  maxWaitMs?: number;
  hydrationBudgetMs?: number;
  backoffScheduleMs?: readonly number[];
  probe: (
    attempt: number,
    elapsedMs: number,
  ) => Promise<CapabilityReadinessProbeOutput>;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

export interface RetryGuardDecision {
  allowRetry: boolean;
  status: ReconciliationVerdict;
  reason: string;
}

export const DEFAULT_ADAPTIVE_BACKOFF_MS = [200, 400, 800, 1300, 1800] as const;

function originOfUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return "";
  }
}

function classifyConversationState(
  observation: BrowserObservation,
): ConversationState {
  if (observation.streaming_active || observation.stop_visible) {
    return "STREAMING";
  }
  const pathname = observation.pathname || "";
  const hasConversationPath =
    /^\/(c|chat|app|notebook)\/[^/]+/i.test(pathname);
  const hasTurns =
    (observation.turn_counts?.user ?? 0) > 0 ||
    (observation.turn_counts?.assistant ?? 0) > 0;
  return hasConversationPath || hasTurns
    ? "EXISTING_CONVERSATION"
    : "NEW_CONVERSATION";
}

function classifySidebarState(
  observation: BrowserObservation,
  explicitSidebarLoading?: boolean,
): SidebarState {
  if (explicitSidebarLoading === true || observation.sidebar_loading === true) {
    return "LOADING";
  }
  if (observation.ready_state !== "complete") {
    return "DEFERRED";
  }
  return "READY";
}

/**
 * Pure temporal readiness classifier separating:
 * - authState (AUTHENTICATED / AUTH_REQUIRED / UNKNOWN)
 * - composerState (READY / NOT_READY / SELECTOR_DRIFT)
 * - sidebarState (LOADING / READY / DEFERRED) — strictly non-blocking
 * - conversationState (NEW_CONVERSATION / EXISTING_CONVERSATION / STREAMING)
 */
export function evaluateCapabilityReadiness(
  input: CapabilityReadinessProbeInput,
): CapabilityReadinessSnapshot {
  const {
    observation,
    expectedOrigin,
    elapsedMs,
    hydrationBudgetMs,
    attempts = 1,
    primaryComposerPresent,
    semanticComposerMatches = [],
    sidebarLoading,
  } = input;

  if (!observation || observation.ok !== true) {
    return {
      status: "EFFECT_UNKNOWN",
      executionAllowed: false,
      authState: "UNKNOWN",
      composerState: "NOT_READY",
      sidebarState: "DEFERRED",
      conversationState: "NEW_CONVERSATION",
      primaryComposerMatched: false,
      semanticComposerMatched: false,
      selectorDriftDetected: false,
      resolvedComposerSelector: null,
      reason: observation?.error || "OBSERVATION_UNAVAILABLE",
      attempts,
      elapsedMs,
      observedUrl: observation?.url || "",
      readyState: observation?.ready_state || "unknown",
      observation,
    };
  }

  const sidebarState = classifySidebarState(observation, sidebarLoading);
  const conversationState = classifyConversationState(observation);

  if (observation.captcha_detected) {
    return {
      status: "EFFECT_UNKNOWN",
      executionAllowed: false,
      authState: "UNKNOWN",
      composerState: "NOT_READY",
      sidebarState,
      conversationState,
      primaryComposerMatched: false,
      semanticComposerMatched: false,
      selectorDriftDetected: false,
      resolvedComposerSelector: null,
      reason: "CAPTCHA_OR_HUMAN_CHECK_DETECTED",
      attempts,
      elapsedMs,
      observedUrl: observation.url,
      readyState: observation.ready_state,
      observation,
    };
  }

  if (expectedOrigin) {
    const expected = originOfUrl(expectedOrigin);
    const rawUrl = (observation.origin || observation.url || "").trim();
    const isTransientBlank =
      !rawUrl ||
      rawUrl === "about:blank" ||
      rawUrl.startsWith("about:blank");
    if (isTransientBlank && elapsedMs < hydrationBudgetMs) {
      return {
        status: "NOT_READY",
        executionAllowed: false,
        authState: "UNKNOWN",
        composerState: "NOT_READY",
        sidebarState: "DEFERRED",
        conversationState,
        primaryComposerMatched: false,
        semanticComposerMatched: false,
        selectorDriftDetected: false,
        resolvedComposerSelector: null,
        reason: "TRANSIENT_ORIGIN_LOADING",
        attempts,
        elapsedMs,
        observedUrl: observation.url || rawUrl,
        readyState: observation.ready_state,
        observation,
      };
    }
    const actual = originOfUrl(rawUrl);
    if (!actual || actual !== expected) {
      return {
        status: "EFFECT_UNKNOWN",
        executionAllowed: false,
        authState: "UNKNOWN",
        composerState: "NOT_READY",
        sidebarState,
        conversationState,
        primaryComposerMatched: false,
        semanticComposerMatched: false,
        selectorDriftDetected: false,
        resolvedComposerSelector: null,
        reason: `ORIGIN_MISMATCH:expected=${expected}:actual=${actual}`,
        attempts,
        elapsedMs,
        observedUrl: observation.url,
        readyState: observation.ready_state,
        observation,
      };
    }
  }

  const primaryMatch =
    semanticComposerMatches.find((m) => m.isPrimary && m.present) ?? null;
  const fallbackMatch =
    semanticComposerMatches.find((m) => !m.isPrimary && m.present) ?? null;

  const primaryComposerMatched =
    primaryComposerPresent !== undefined
      ? primaryComposerPresent
      : primaryMatch !== null
        ? true
        : Boolean(
            observation.primary_composer_present ??
              (semanticComposerMatches.length === 0 &&
                observation.composer_present),
          );

  const semanticComposerMatched = Boolean(
    fallbackMatch || observation.semantic_composer_present,
  );

  const authHint = (observation.auth_indicator || "").toLowerCase();
  let authState: AuthState = "UNKNOWN";
  if (authHint === "login_required" || authHint === "auth_required") {
    authState = "AUTH_REQUIRED";
  } else if (
    authHint === "authenticated" ||
    authHint === "authenticated_or_composer_ready" ||
    primaryComposerMatched ||
    semanticComposerMatched
  ) {
    authState = "AUTHENTICATED";
  }

  if (authState === "AUTH_REQUIRED") {
    return {
      status: "AUTH_REQUIRED",
      executionAllowed: false,
      authState: "AUTH_REQUIRED",
      composerState: "NOT_READY",
      sidebarState,
      conversationState,
      primaryComposerMatched: false,
      semanticComposerMatched: false,
      selectorDriftDetected: false,
      resolvedComposerSelector: null,
      reason: "LOGIN_REQUIRED",
      attempts,
      elapsedMs,
      observedUrl: observation.url,
      readyState: observation.ready_state,
      observation,
    };
  }

  // Primary composer ready — never blocked by a slow sidebar.
  if (authState === "AUTHENTICATED" && primaryComposerMatched) {
    return {
      status: "READY",
      executionAllowed: true,
      authState: "AUTHENTICATED",
      composerState: "READY",
      sidebarState,
      conversationState,
      primaryComposerMatched: true,
      semanticComposerMatched,
      selectorDriftDetected: false,
      resolvedComposerSelector:
        primaryMatch?.selector || observation.resolved_composer_selector || null,
      reason:
        sidebarState === "LOADING"
          ? "COMPOSER_READY_SIDEBAR_LOADING"
          : "COMPOSER_READY",
      attempts,
      elapsedMs,
      observedUrl: observation.url,
      readyState: observation.ready_state,
      observation,
    };
  }

  // Primary failed, semantic fallback matched — ready with drift recorded.
  if (authState === "AUTHENTICATED" && semanticComposerMatched) {
    return {
      status: "READY",
      executionAllowed: true,
      authState: "AUTHENTICATED",
      composerState: "READY",
      sidebarState,
      conversationState,
      primaryComposerMatched: false,
      semanticComposerMatched: true,
      selectorDriftDetected: true,
      resolvedComposerSelector:
        fallbackMatch?.selector ||
        observation.resolved_composer_selector ||
        null,
      reason:
        sidebarState === "LOADING"
          ? "COMPOSER_READY_SEMANTIC_FALLBACK_SIDEBAR_LOADING"
          : "COMPOSER_READY_SEMANTIC_FALLBACK_SELECTOR_DRIFT",
      attempts,
      elapsedMs,
      observedUrl: observation.url,
      readyState: observation.ready_state,
      observation,
    };
  }

  // Neither matched on a complete authenticated page past hydration budget -> SELECTOR_DRIFT.
  if (
    observation.ready_state === "complete" &&
    authState === "AUTHENTICATED" &&
    elapsedMs >= hydrationBudgetMs
  ) {
    return {
      status: "SELECTOR_DRIFT",
      executionAllowed: false,
      authState: "AUTHENTICATED",
      composerState: "SELECTOR_DRIFT",
      sidebarState,
      conversationState,
      primaryComposerMatched: false,
      semanticComposerMatched: false,
      selectorDriftDetected: true,
      resolvedComposerSelector: null,
      reason: "NO_COMPOSER_MATCHED_ON_COMPLETE_AUTHENTICATED_PAGE",
      attempts,
      elapsedMs,
      observedUrl: observation.url,
      readyState: observation.ready_state,
      observation,
    };
  }

  return {
    status: "NOT_READY",
    executionAllowed: false,
    authState,
    composerState: "NOT_READY",
    sidebarState,
    conversationState,
    primaryComposerMatched: false,
    semanticComposerMatched: false,
    selectorDriftDetected: false,
    resolvedComposerSelector: null,
    reason:
      sidebarState === "LOADING"
        ? "COMPOSER_HYDRATING_SIDEBAR_LOADING"
        : "COMPOSER_NOT_READY",
    attempts,
    elapsedMs,
    observedUrl: observation.url,
    readyState: observation.ready_state,
    observation,
  };
}

/**
 * Event-driven, adaptive, bounded readiness wait shared across web service adapters.
 * Never blocks on full sidebar/DOM stabilization once auth and composer are ready.
 */
export async function waitForCapabilityReady(
  options: WaitForCapabilityReadyOptions,
): Promise<CapabilityReadinessSnapshot> {
  const maxWaitMs = options.maxWaitMs ?? 15000;
  const hydrationBudgetMs = options.hydrationBudgetMs ?? 4000;
  const schedule = options.backoffScheduleMs ?? DEFAULT_ADAPTIVE_BACKOFF_MS;
  const sleepFn =
    options.sleepFn ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowFn = options.nowFn ?? (() => Date.now());

  const start = nowFn();
  let attempt = 0;
  let lastSnapshot: CapabilityReadinessSnapshot | null = null;

  while (true) {
    attempt += 1;
    const elapsedBefore = Math.max(0, nowFn() - start);
    const probeOutput = await options.probe(attempt, elapsedBefore);
    const elapsedAfter = Math.max(0, nowFn() - start);

    const snapshot = evaluateCapabilityReadiness({
      service: options.service,
      expectedOrigin: options.expectedOrigin,
      elapsedMs: elapsedAfter,
      hydrationBudgetMs,
      attempts: attempt,
      ...probeOutput,
    });
    lastSnapshot = snapshot;

    // Terminal states stop immediately.
    if (
      snapshot.status === "READY" ||
      snapshot.status === "AUTH_REQUIRED" ||
      snapshot.status === "EFFECT_UNKNOWN" ||
      snapshot.status === "SELECTOR_DRIFT"
    ) {
      return snapshot;
    }

    const remainingMs = maxWaitMs - elapsedAfter;
    if (remainingMs <= 0) {
      return lastSnapshot;
    }

    const delayIdx = Math.min(attempt - 1, schedule.length - 1);
    const delayMs = Math.min(schedule[delayIdx], remainingMs);
    await sleepFn(delayMs);
  }
}

/**
 * Hard retry guard after timeout or disconnect:
 * resubmission is forbidden unless reconciliation explicitly returned ABSENT_PROVEN.
 */
export function guardRetryBeforeResubmit(
  reconcileResult: ReconciliationResult,
): RetryGuardDecision {
  if (
    reconcileResult.status === "ABSENT_PROVEN" &&
    reconcileResult.allowResubmit === true
  ) {
    return {
      allowRetry: true,
      status: "ABSENT_PROVEN",
      reason: "RETRY_ALLOWED_ABSENT_PROVEN",
    };
  }
  return {
    allowRetry: false,
    status: reconcileResult.status,
    reason: `RETRY_BLOCKED_REQUIRES_ABSENT_PROVEN:${reconcileResult.status}:${reconcileResult.reason}`,
  };
}
