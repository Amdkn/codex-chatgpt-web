import { createHash } from "node:crypto";

export type SessionMode = "elephant" | "goldfish" | "sandbox";
export type SupportedWebService = "chatgpt" | "gemini" | "claude" | "notebooklm";

export interface TargetIdentity {
  profile: string;
  service: SupportedWebService;
  origin: string;
  conversationId?: string | null;
  conversationPathPrefix?: string;
  tabId: number;
  windowId: number;
}

export interface BrowserObservation {
  ok: boolean;
  url: string;
  origin: string;
  pathname: string;
  title: string;
  ready_state: string;
  service?: string;
  auth_indicator?: string;
  composer_present?: boolean;
  send_enabled?: boolean;
  stop_visible?: boolean;
  streaming_active?: boolean;
  captcha_detected?: boolean;
  sidebar_loading?: boolean;
  primary_composer_present?: boolean;
  semantic_composer_present?: boolean;
  resolved_composer_selector?: string | null;
  custom_present?: boolean;
  custom_text?: string | null;
  turn_counts: { user: number; assistant: number };
  last_user_text: string;
  last_user_hash: string;
  last_assistant_text: string;
  last_assistant_hash: string;
  dom_revision_hash: string;
  tab_id?: number;
  window_id?: number;
  error?: string;
}

export interface PreSubmitCheckpoint {
  operationId: string;
  missionId: string;
  conversationKey: string;
  service: SupportedWebService;
  identity: TargetIdentity;
  promptText: string;
  promptHash: string;
  preUserCount: number;
  preAssistantCount: number;
  preLastAssistantHash: string;
  recordedAt: string;
}

export type ReconciliationVerdict =
  | "CONFIRMED"
  | "ABSENT_PROVEN"
  | "PARTIAL"
  | "EFFECT_UNKNOWN";

export interface ReconciliationResult {
  status: ReconciliationVerdict;
  reason: string;
  promptObserved: boolean;
  assistantTurnAdvanced: boolean;
  streamingActive: boolean;
  assistantText?: string;
  assistantHash?: string;
  allowResubmit: boolean;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function normalizeOrigin(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return "";
  }
}

export function assertIdentityMatch(
  expected: TargetIdentity,
  actual: { tabId?: number; windowId?: number; url?: string; profile?: string },
): void {
  if (expected.profile && actual.profile && expected.profile !== actual.profile) {
    throw new Error(`IDENTITY_PROFILE_MISMATCH: expected=${expected.profile} actual=${actual.profile}`);
  }
  if (actual.tabId !== undefined && Number(actual.tabId) !== Number(expected.tabId)) {
    throw new Error(`IDENTITY_TAB_MISMATCH: expected=${expected.tabId} actual=${actual.tabId}`);
  }
  if (actual.windowId !== undefined && Number(actual.windowId) !== Number(expected.windowId)) {
    throw new Error(`IDENTITY_WINDOW_MISMATCH: expected=${expected.windowId} actual=${actual.windowId}`);
  }
  const actualOrigin = normalizeOrigin(actual.url || "");
  const expectedOrigin = normalizeOrigin(expected.origin);
  if (!actualOrigin || actualOrigin !== expectedOrigin) {
    throw new Error(`IDENTITY_ORIGIN_MISMATCH: expected=${expectedOrigin} actual=${actualOrigin}`);
  }
  if (expected.conversationPathPrefix) {
    const actualPath = new URL(actual.url!).pathname;
    if (!actualPath.startsWith(expected.conversationPathPrefix)) {
      throw new Error(`IDENTITY_CONVERSATION_MISMATCH: expectedPrefix=${expected.conversationPathPrefix} actual=${actualPath}`);
    }
  }
}

/**
 * Reconciles an uncertain turn submission against a fresh DOM observation.
 *
 * Mandate rule (Saga D):
 * - Presence of the prompt text alone NEVER proves completion.
 * - CONFIRMED requires a new non-empty assistant turn after preSubmit with streaming finished.
 * - ABSENT_PROVEN requires verified identity, unchanged counts, and no active streaming.
 * - Only ABSENT_PROVEN permits resubmission. EFFECT_UNKNOWN and PARTIAL block resubmission.
 */
export function reconcileTurnEffect(
  checkpoint: PreSubmitCheckpoint,
  observation: BrowserObservation | null,
): ReconciliationResult {
  if (!observation || observation.ok !== true) {
    return {
      status: "EFFECT_UNKNOWN",
      reason: observation?.error || "OBSERVATION_UNAVAILABLE",
      promptObserved: false,
      assistantTurnAdvanced: false,
      streamingActive: false,
      allowResubmit: false,
    };
  }

  try {
    assertIdentityMatch(checkpoint.identity, {
      tabId: observation.tab_id,
      windowId: observation.window_id,
      url: observation.url,
    });
  } catch (err) {
    return {
      status: "EFFECT_UNKNOWN",
      reason: err instanceof Error ? err.message : String(err),
      promptObserved: false,
      assistantTurnAdvanced: false,
      streamingActive: Boolean(observation.streaming_active),
      allowResubmit: false,
    };
  }

  const promptNorm = checkpoint.promptText.trim();
  const observedUserNorm = (observation.last_user_text || "").trim();
  const promptObserved = Boolean(
    (promptNorm && observedUserNorm.includes(promptNorm.slice(0, Math.min(80, promptNorm.length))))
      || observation.last_user_hash === checkpoint.promptHash
      || observation.turn_counts.user > checkpoint.preUserCount,
  );
  const assistantCountAdvanced = observation.turn_counts.assistant > checkpoint.preAssistantCount;
  const assistantHashChanged = Boolean(
    observation.last_assistant_hash
      && observation.last_assistant_hash !== checkpoint.preLastAssistantHash
      && observation.last_assistant_text.trim().length > 0,
  );
  const assistantTurnAdvanced = assistantCountAdvanced || assistantHashChanged;
  const streamingActive = Boolean(observation.streaming_active || observation.stop_visible);

  if (promptObserved && assistantTurnAdvanced && !streamingActive && observation.last_assistant_text.trim().length > 0) {
    return {
      status: "CONFIRMED",
      reason: "NEW_STABLE_ASSISTANT_TURN_OBSERVED",
      promptObserved: true,
      assistantTurnAdvanced: true,
      streamingActive: false,
      assistantText: observation.last_assistant_text.trim(),
      assistantHash: observation.last_assistant_hash,
      allowResubmit: false,
    };
  }

  if (promptObserved && streamingActive) {
    return {
      status: "PARTIAL",
      reason: "GENERATION_STILL_IN_FLIGHT",
      promptObserved: true,
      assistantTurnAdvanced,
      streamingActive: true,
      assistantText: observation.last_assistant_text.trim() || undefined,
      assistantHash: observation.last_assistant_hash,
      allowResubmit: false,
    };
  }

  if (promptObserved && !assistantTurnAdvanced && !streamingActive) {
    return {
      status: "EFFECT_UNKNOWN",
      reason: "PROMPT_PRESENT_WITHOUT_CONFIRMED_ASSISTANT_RESPONSE",
      promptObserved: true,
      assistantTurnAdvanced: false,
      streamingActive: false,
      allowResubmit: false,
    };
  }

  if (
    !promptObserved
    && observation.turn_counts.user === checkpoint.preUserCount
    && observation.turn_counts.assistant === checkpoint.preAssistantCount
    && !streamingActive
  ) {
    return {
      status: "ABSENT_PROVEN",
      reason: "VERIFIED_IDENTITY_NO_TURN_CHANGE",
      promptObserved: false,
      assistantTurnAdvanced: false,
      streamingActive: false,
      allowResubmit: true,
    };
  }

  return {
    status: "EFFECT_UNKNOWN",
    reason: "AMBIGUOUS_CONVERSATION_STATE",
    promptObserved,
    assistantTurnAdvanced,
    streamingActive,
    allowResubmit: false,
  };
}

export interface WebServiceAdapter {
  readonly service: SupportedWebService;
  readonly origin: string;
  readonly newChatUrl: string;
  readonly composerSelectors: readonly string[];
  readonly sendSelectors: readonly string[];
}

export const WEB_SERVICE_ADAPTERS: Record<SupportedWebService, WebServiceAdapter> = {
  chatgpt: {
    service: "chatgpt",
    origin: "https://chatgpt.com",
    newChatUrl: "https://chatgpt.com/",
    composerSelectors: [
      'form [contenteditable="true"][role="textbox"]',
      'div.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"][data-lexical-editor="true"]',
      "#prompt-textarea",
    ],
    sendSelectors: ['button[data-testid="send-button"]', 'form button[type="submit"]', 'button[aria-label*="Send"]', 'button[aria-label*="Envoyer"]'],
  },
  gemini: {
    service: "gemini",
    origin: "https://gemini.google.com",
    newChatUrl: "https://gemini.google.com/app",
    composerSelectors: ['rich-textarea [contenteditable="true"]', '.ql-editor[contenteditable="true"]', "textarea"],
    sendSelectors: ['button[aria-label*="Send"]', 'button[aria-label*="Envoyer"]', "button.send-button"],
  },
  claude: {
    service: "claude",
    origin: "https://claude.ai",
    newChatUrl: "https://claude.ai/new",
    composerSelectors: ['div[contenteditable="true"].ProseMirror', '[data-testid="chat-input"]', '[contenteditable="true"]'],
    sendSelectors: ['button[aria-label*="Send"]', 'button[aria-label*="Envoyer"]'],
  },
  notebooklm: {
    service: "notebooklm",
    origin: "https://notebooklm.google.com",
    newChatUrl: "https://notebooklm.google.com/",
    composerSelectors: ["textarea", '[contenteditable="true"]'],
    sendSelectors: ['button[aria-label*="Submit"]', 'button[aria-label*="Send"]', 'button[type="submit"]'],
  },
};

export interface AmfM1TransportOptions {
  sessionBaseUrl: string;
  fetchFn?: typeof fetch;
}

export class AmfM1BrowserClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: AmfM1TransportOptions) {
    this.baseUrl = opts.sessionBaseUrl.replace(/\/+$/, "");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async health(): Promise<Record<string, unknown>> {
    const res = await this.fetchFn(`${this.baseUrl}/health`);
    if (!res.ok) throw new Error(`AMF M1 health HTTP ${res.status}`);
    return await res.json() as Record<string, unknown>;
  }

  async listTabs(): Promise<{ fresh: boolean; tabs: Array<{ id: number; windowId?: number; url: string; title: string; active: boolean }> }> {
    const res = await this.fetchFn(`${this.baseUrl}/browser/tabs`);
    if (!res.ok) throw new Error(`AMF M1 tabs HTTP ${res.status}`);
    return await res.json() as { fresh: boolean; tabs: Array<{ id: number; windowId?: number; url: string; title: string; active: boolean }> };
  }

  async execute(op: {
    operation_id: string;
    capability: "browser.tabs.read" | "browser.tabs.open" | "browser.dom.observe" | "browser.dom.action";
    action: string;
    payload: Record<string, unknown>;
    precondition?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const fingerprint = sha256Hex(JSON.stringify({
      capability: op.capability,
      action: op.action,
      payload: op.payload,
      precondition: op.precondition ?? {},
    }));
    const res = await this.fetchFn(`${this.baseUrl}/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: "aspace.machine.operation.v1",
        operation_id: op.operation_id,
        capability: op.capability,
        action: op.action,
        authority: { risk_class: op.capability === "browser.dom.action" ? "consequential" : "read", scopes: ["elephant"] },
        fingerprint,
        precondition: op.precondition ?? {},
        replay: "return_receipt",
        payload: op.payload,
      }),
    });
    return await res.json() as Record<string, unknown>;
  }
}

export function createPreSubmitCheckpoint(params: {
  operationId: string;
  missionId: string;
  conversationKey: string;
  service: SupportedWebService;
  identity: TargetIdentity;
  promptText: string;
  observation: BrowserObservation;
}): PreSubmitCheckpoint {
  return {
    operationId: params.operationId,
    missionId: params.missionId,
    conversationKey: params.conversationKey,
    service: params.service,
    identity: params.identity,
    promptText: params.promptText,
    promptHash: sha256Hex(params.promptText.trim()),
    preUserCount: params.observation.turn_counts.user,
    preAssistantCount: params.observation.turn_counts.assistant,
    preLastAssistantHash: params.observation.last_assistant_hash,
    recordedAt: new Date().toISOString(),
  };
}

export * from "./temporal-readiness";
