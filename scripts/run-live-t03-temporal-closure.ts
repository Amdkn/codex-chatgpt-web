import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  AmfM1BrowserClient,
  createPreSubmitCheckpoint,
  guardRetryBeforeResubmit,
  reconcileTurnEffect,
  sha256Hex,
  waitForCapabilityReady,
  WEB_SERVICE_ADAPTERS,
  type BrowserObservation,
  type SemanticComposerProbeResult,
  type TargetIdentity,
} from "../src/adapters/sovereign-session-broker";

const PROTECTED_TAB_IDS = new Set<number>([537114649]);
const TARGET_TAB_ID = 537114724;
const TARGET_WINDOW_ID = 537114412;

if (PROTECTED_TAB_IDS.has(TARGET_TAB_ID)) {
  throw new Error(`REFUSED: target tab ${TARGET_TAB_ID} is protected`);
}

const rt = JSON.parse(
  readFileSync(join(homedir(), ".aspace", "dc", "run", "runtime.json"), "utf8"),
);
const client = new AmfM1BrowserClient({
  sessionBaseUrl: `http://127.0.0.1:${rt.ports.session}`,
});
const receiptPath = join(
  homedir(),
  ".aspace",
  "shf-runtime",
  "receipts",
  "t03_t05_live_web_broker.json",
);
const prev = JSON.parse(readFileSync(receiptPath, "utf8"));

const ts = Math.floor(Date.now() / 1000);
const nonce = `${ts.toString(36).toUpperCase().slice(-5)}T3`;
const turn1Nonce = `SHF_V6_CHATGPT_OK_${nonce}`;
const turn2Nonce = `PERSISTED_SHF_V6_CHATGPT_OK_${nonce}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let opCounter = 0;
const nextOp = (tag: string) => `shf-t03-${tag}-${ts}-${++opCounter}`;

async function obs(
  tabId: number,
  tag: string,
  selector?: string,
): Promise<BrowserObservation> {
  const payload: Record<string, unknown> = {
    tab_id: tabId,
    timeout_seconds: 15,
  };
  if (selector) payload.selector = selector;
  const r = await client.execute({
    operation_id: nextOp(tag),
    capability: "browser.dom.observe",
    action: "browser.dom.observe",
    payload,
    precondition: {
      expected_origin: "https://chatgpt.com",
      expected_window_id: TARGET_WINDOW_ID,
    },
  });
  return (r.result || {
    ok: false,
    error: String(r.error || r.state || "observe_failed"),
  }) as BrowserObservation;
}

async function selectorInfo(
  tabId: number,
  tag: string,
  selector: string,
): Promise<{ present: boolean; text: string; obs: BrowserObservation }> {
  const o = await obs(tabId, tag, selector);
  const present =
    o.ok && (o.custom_present === true || typeof o.custom_text === "string");
  return {
    present,
    text: typeof o.custom_text === "string" ? o.custom_text : "",
    obs: o,
  };
}

async function probeChatGptReadiness(tabId: number) {
  const base = await obs(tabId, "ready-base");
  if (!base.ok) return { observation: base };

  const primaryProbe = await selectorInfo(tabId, "ready-pri", "#prompt-textarea");
  const semanticSelectors = [
    'form [contenteditable="true"][role="textbox"]',
    'div.ProseMirror[contenteditable="true"]',
    '[contenteditable="true"][data-lexical-editor="true"]',
  ];
  const matches: SemanticComposerProbeResult[] = [
    {
      selector: "#prompt-textarea",
      isPrimary: true,
      present: primaryProbe.present,
    },
  ];
  let anySemantic = false;
  for (let i = 0; i < semanticSelectors.length; i++) {
    const sel = semanticSelectors[i];
    const p = await selectorInfo(tabId, `ready-sem${i}`, sel);
    matches.push({ selector: sel, isPrimary: false, present: p.present });
    if (p.present) {
      anySemantic = true;
      break;
    }
  }
  const sidebarProbe = await selectorInfo(
    tabId,
    "ready-sb",
    'nav [aria-busy="true"], nav [data-testid*="skeleton"], nav .animate-pulse',
  );
  const navAuthProbe = await selectorInfo(
    tabId,
    "ready-nav",
    'nav a[href^="/c/"], button[data-testid*="profile"], nav',
  );
  const authIndicator =
    base.auth_indicator === "login_required" && !navAuthProbe.present
      ? "login_required"
      : navAuthProbe.present || primaryProbe.present || anySemantic
        ? "authenticated"
        : base.auth_indicator || "unknown";

  return {
    observation: {
      ...base,
      auth_indicator: authIndicator,
      sidebar_loading: sidebarProbe.present || Boolean(base.sidebar_loading),
      composer_present: primaryProbe.present || anySemantic,
    },
    primaryComposerPresent: primaryProbe.present,
    semanticComposerMatches: matches,
    sidebarLoading: sidebarProbe.present || Boolean(base.sidebar_loading),
  };
}

async function waitForSendButton(tabId: number): Promise<string | null> {
  const candidates = [
    'button[data-testid="send-button"]',
    'form button[type="submit"]',
    'button[aria-label*="Send"]',
    'button[aria-label*="Envoyer"]',
  ];
  const schedule = [200, 350, 500, 750, 1000, 1200];
  for (let attempt = 0; attempt < schedule.length; attempt++) {
    for (let i = 0; i < candidates.length; i++) {
      const sel = candidates[i];
      const info = await selectorInfo(tabId, `send-a${attempt}-s${i}`, sel);
      if (info.present) return sel;
    }
    await sleep(schedule[attempt]);
  }
  return null;
}

async function submitTwoPhase(
  tabId: number,
  composerSelector: string,
  prompt: string,
  label: string,
) {
  const insOpId = nextOp(`${label}-insert`);
  const ins = await client.execute({
    operation_id: insOpId,
    capability: "browser.dom.action",
    action: "browser.dom.action",
    payload: {
      tab_id: tabId,
      kind: "insert_input",
      selector: composerSelector,
      text: prompt,
      timeout_seconds: 15,
    },
    precondition: {
      expected_origin: "https://chatgpt.com",
      expected_window_id: TARGET_WINDOW_ID,
    },
  });
  const insRes = ins.result as { ok?: boolean; after?: string; error?: string } | undefined;
  console.log(`[t03:${label}] insert_input:`, ins.state, {
    ok: insRes?.ok,
    afterLen: (insRes?.after || "").length,
    error: insRes?.error,
  });
  if (ins.state !== "SUCCEEDED" || insRes?.ok === false) {
    return { ok: false, method: "insert_failed", digest: String(ins.effect_digest || ""), error: insRes?.error || String(ins.state) };
  }

  const sendSel = await waitForSendButton(tabId);
  if (sendSel) {
    const clk = await client.execute({
      operation_id: nextOp(`${label}-sendclick`),
      capability: "browser.dom.action",
      action: "browser.dom.action",
      payload: {
        tab_id: tabId,
        kind: "click",
        selector: sendSel,
        timeout_seconds: 15,
      },
      precondition: {
        expected_origin: "https://chatgpt.com",
        expected_window_id: TARGET_WINDOW_ID,
      },
    });
    const clkRes = clk.result as { ok?: boolean; error?: string } | undefined;
    console.log(`[t03:${label}] send click (${sendSel}):`, clk.state, clkRes?.ok, clkRes?.error || "");
    if (clk.state === "SUCCEEDED" && clkRes?.ok !== false) {
      return { ok: true, method: `button_click:${sendSel}`, digest: String(clk.effect_digest || ""), error: null };
    }
    return { ok: false, method: `button_click_failed:${sendSel}`, digest: String(clk.effect_digest || ""), error: clkRes?.error || String(clk.state) };
  }

  // Only press Enter if no send button appeared and composer is confirmed filled.
  const ent = await client.execute({
    operation_id: nextOp(`${label}-enter`),
    capability: "browser.dom.action",
    action: "browser.dom.action",
    payload: {
      tab_id: tabId,
      kind: "press_enter",
      selector: composerSelector,
      timeout_seconds: 15,
    },
    precondition: {
      expected_origin: "https://chatgpt.com",
      expected_window_id: TARGET_WINDOW_ID,
    },
  });
  const entRes = ent.result as { ok?: boolean; error?: string } | undefined;
  console.log(`[t03:${label}] press_enter:`, ent.state, entRes?.ok, entRes?.error || "");
  if (ent.state === "SUCCEEDED" && entRes?.ok !== false) {
    return { ok: true, method: "press_enter", digest: String(ent.effect_digest || ""), error: null };
  }
  return { ok: false, method: "enter_failed", digest: String(ent.effect_digest || ""), error: entRes?.error || String(ent.state) };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

async function waitForStableReply(
  tabId: number,
  label: string,
  expectedNonce: string,
  cp: ReturnType<typeof createPreSubmitCheckpoint>,
  turnArticleSelector: string,
) {
  let lastDigest = "";
  let stableHits = 0;
  let lastUrl = "";
  let lastReply = "";
  let lastStatus = "EFFECT_UNKNOWN";
  let lastRec = null;

  for (let i = 1; i <= 35; i++) {
    await sleep(i <= 4 ? 1000 : 1600);
    const o = await obs(tabId, `${label}-poll${i}`);
    if (o.ok && o.url) lastUrl = o.url;

    const stopProbe = await selectorInfo(
      tabId,
      `${label}-stop${i}`,
      'button[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="Arrêter"]',
    );
    const streaming = Boolean(o.streaming_active || o.stop_visible || stopProbe.present);

    // Check legacy assistant turn first; fallback to explicit 2026 article turn selectors.
    let assistantText = (o.last_assistant_text || "").trim();
    let source = "last_assistant_text";
    if (!assistantText) {
      const artProbe = await selectorInfo(tabId, `${label}-art${i}`, turnArticleSelector);
      if (artProbe.present && artProbe.text.trim()) {
        assistantText = artProbe.text.trim();
        source = turnArticleSelector;
      } else {
        const lastTurnProbe = await selectorInfo(
          tabId,
          `${label}-lastturn${i}`,
          '[data-testid^="conversation-turn-"]:last-of-type, article:last-of-type',
        );
        if (lastTurnProbe.present && lastTurnProbe.text.trim()) {
          assistantText = lastTurnProbe.text.trim();
          source = "last_turn_article";
        }
      }
    }

    // If main shows >= 2 occurrences (prompt + reply) or assistantText directly has the nonce (and isn't the prompt)
    const promptContainsNonce = cp.promptText.includes(expectedNonce);
    const directAssistantHasNonce =
      assistantText.includes(expectedNonce) &&
      !assistantText.includes("Reply with the exact") &&
      !assistantText.includes("Now reply with");

    let mainOccurrences = 0;
    if (!directAssistantHasNonce && !streaming && i >= 3) {
      const mainProbe = await selectorInfo(tabId, `${label}-main${i}`, "main");
      if (mainProbe.present) {
        mainOccurrences = countOccurrences(mainProbe.text, expectedNonce);
      }
    }

    const obsForRec: BrowserObservation = {
      ...o,
      streaming_active: streaming,
      stop_visible: streaming,
      last_assistant_text: directAssistantHasNonce ? assistantText : o.last_assistant_text,
      last_assistant_hash: directAssistantHasNonce ? sha256Hex(assistantText) : o.last_assistant_hash,
      turn_counts: {
        user: Math.max(o.turn_counts?.user ?? 0, mainOccurrences >= 1 ? cp.preUserCount + 1 : 0),
        assistant: Math.max(
          o.turn_counts?.assistant ?? 0,
          directAssistantHasNonce || (promptContainsNonce && mainOccurrences >= 2)
            ? cp.preAssistantCount + 1
            : 0,
        ),
      },
    };
    const rec = reconcileTurnEffect(cp, obsForRec);
    lastRec = rec;
    lastStatus = rec.status;

    const replyConfirmed =
      !streaming &&
      (directAssistantHasNonce || (promptContainsNonce && mainOccurrences >= 2));

    if (i === 1 || i % 4 === 0 || replyConfirmed) {
      console.log(`[t03:${label}] poll ${i}: url=${lastUrl} streaming=${streaming} source=${source} assistantLen=${assistantText.length} mainOcc=${mainOccurrences} rec=${rec.status}`);
    }

    if (replyConfirmed) {
      const evidenceText = directAssistantHasNonce ? assistantText : expectedNonce;
      const digest = sha256Hex(`${lastUrl}|${evidenceText}`);
      lastReply = evidenceText;
      stableHits = digest === lastDigest ? stableHits + 1 : 1;
      lastDigest = digest;
      if (stableHits >= 2) {
        return {
          ok: true,
          url: lastUrl,
          reply: lastReply.slice(0, 400),
          replyDigest: sha256Hex(lastReply),
          source: directAssistantHasNonce ? source : "main_occurrence_verified",
          reconcileStatus: "CONFIRMED",
          stableHits,
        };
      }
    } else {
      stableHits = 0;
    }
  }

  return {
    ok: false,
    url: lastUrl,
    reply: lastReply.slice(0, 400),
    replyDigest: lastReply ? sha256Hex(lastReply) : "",
    source: "timeout",
    reconcileStatus: lastStatus,
    retryGuard: lastRec ? guardRetryBeforeResubmit(lastRec) : null,
  };
}

function extractConversationId(url: string): string | null {
  const m = url.match(/\/c\/([0-9a-f-]{8,})/i);
  return m ? m[1] : null;
}

async function main() {
  console.log("=== T03 ChatGPT LIVE — Temporal Awareness Closure ===");
  console.log("Target tab:", TARGET_TAB_ID, "window:", TARGET_WINDOW_ID, "nonce:", nonce);
  console.log("ChatGPT adapter selectors:", WEB_SERVICE_ADAPTERS.chatgpt.composerSelectors);

  // Step 1: Verify target tab exists and check pre-existing turns (reconciliation before write).
  const tabsResp = await client.listTabs();
  const targetTab = tabsResp.tabs.find((t) => Number(t.id) === TARGET_TAB_ID);
  if (!targetTab) throw new Error(`TARGET_TAB_${TARGET_TAB_ID}_NOT_FOUND`);
  console.log("Initial tab:", targetTab);

  // Step 2: Temporal readiness check via waitForCapabilityReady.
  const readiness = await waitForCapabilityReady({
    service: "chatgpt",
    expectedOrigin: "https://chatgpt.com",
    maxWaitMs: 12000,
    hydrationBudgetMs: 4000,
    probe: async () => await probeChatGptReadiness(TARGET_TAB_ID),
  });
  console.log("waitForCapabilityReady:", {
    status: readiness.status,
    executionAllowed: readiness.executionAllowed,
    authState: readiness.authState,
    composerState: readiness.composerState,
    sidebarState: readiness.sidebarState,
    conversationState: readiness.conversationState,
    primaryComposerMatched: readiness.primaryComposerMatched,
    semanticComposerMatched: readiness.semanticComposerMatched,
    selectorDriftDetected: readiness.selectorDriftDetected,
    resolvedComposerSelector: readiness.resolvedComposerSelector,
    attempts: readiness.attempts,
    elapsedMs: readiness.elapsedMs,
    reason: readiness.reason,
  });

  if (!readiness.executionAllowed || !readiness.resolvedComposerSelector || !readiness.observation) {
    throw new Error(`T03_NOT_READY:${readiness.status}:${readiness.reason}`);
  }

  // Verify 0 pre-existing turns (legacy + 2026 grouped selectors) -> ABSENT_PROVEN.
  const userTurnProbe = await selectorInfo(
    TARGET_TAB_ID,
    "pre-u",
    '[data-message-author-role="user"], [data-turn-key] [data-user-message-bubble]',
  );
  const asstTurnProbe = await selectorInfo(
    TARGET_TAB_ID,
    "pre-a",
    '[data-message-author-role="assistant"], [data-turn-key] [data-conversation-role="assistant"]',
  );
  const preObs = readiness.observation;
  const preEmpty =
    (preObs.turn_counts?.user ?? 0) === 0 &&
    (preObs.turn_counts?.assistant ?? 0) === 0 &&
    !userTurnProbe.present &&
    !asstTurnProbe.present;
  console.log("Pre-submit state ABSENT_PROVEN:", preEmpty, {
    legacyUser: preObs.turn_counts?.user,
    legacyAsst: preObs.turn_counts?.assistant,
    groupedUserPresent: userTurnProbe.present,
    groupedAsstPresent: asstTurnProbe.present,
  });
  if (!preEmpty) {
    throw new Error("T03_ABORT_TAB_NOT_EMPTY_RECONCILE_FIRST");
  }

  const identity: TargetIdentity = {
    profile: "A0-Default-Elephant",
    service: "chatgpt",
    origin: "https://chatgpt.com",
    tabId: TARGET_TAB_ID,
    windowId: TARGET_WINDOW_ID,
  };

  // Step 3: Turn 1
  const prompt1 = `Reply with the exact token ${turn1Nonce} and nothing else.`;
  const cp1 = createPreSubmitCheckpoint({
    operationId: nextOp("t1-cp"),
    missionId: "GENESIS-SHF-001",
    conversationKey: `chatgpt:${TARGET_TAB_ID}`,
    service: "chatgpt",
    identity,
    promptText: prompt1,
    observation: preObs,
  });
  const sub1 = await submitTwoPhase(TARGET_TAB_ID, readiness.resolvedComposerSelector, prompt1, "t1");
  if (!sub1.ok) throw new Error(`T03_T1_SUBMIT_FAILED:${sub1.method}:${sub1.error}`);

  const t1 = await waitForStableReply(
    TARGET_TAB_ID,
    "t1",
    turn1Nonce,
    cp1,
    '[data-testid="conversation-turn-2"], article[data-testid="conversation-turn-2"]',
  );
  console.log("[t03:T1 RESULT]:", t1);
  if (!t1.ok) throw new Error(`T03_T1_NOT_CONFIRMED:${t1.reconcileStatus}`);

  // Wait briefly for canonical /c/<uuid> URL if still transitioning.
  let convUrl = t1.url;
  let convId = extractConversationId(convUrl);
  for (let i = 0; i < 6 && !convId; i++) {
    await sleep(800);
    const uObs = await obs(TARGET_TAB_ID, `url-chk${i}`);
    if (uObs.ok && uObs.url) {
      convUrl = uObs.url;
      convId = extractConversationId(convUrl);
    }
  }
  console.log("[t03] Canonical conversation:", { convUrl, convId });

  // Step 4: Turn 2 (same conversation)
  const pre2Obs = await obs(TARGET_TAB_ID, "pre2");
  const readiness2 = await waitForCapabilityReady({
    service: "chatgpt",
    expectedOrigin: "https://chatgpt.com",
    maxWaitMs: 8000,
    hydrationBudgetMs: 3000,
    probe: async () => await probeChatGptReadiness(TARGET_TAB_ID),
  });
  const composer2 = readiness2.resolvedComposerSelector || readiness.resolvedComposerSelector;

  const prompt2 = `Now reply with ${turn2Nonce} to confirm turn 2.`;
  const cp2 = createPreSubmitCheckpoint({
    operationId: nextOp("t2-cp"),
    missionId: "GENESIS-SHF-001",
    conversationKey: convId ? `chatgpt:/c/${convId}` : `chatgpt:${TARGET_TAB_ID}`,
    service: "chatgpt",
    identity: {
      ...identity,
      conversationId: convId,
      conversationPathPrefix: convId ? `/c/${convId}` : undefined,
    },
    promptText: prompt2,
    observation: {
      ...pre2Obs,
      turn_counts: {
        user: Math.max(pre2Obs.turn_counts?.user ?? 0, 1),
        assistant: Math.max(pre2Obs.turn_counts?.assistant ?? 0, 1),
      },
    },
  });
  const sub2 = await submitTwoPhase(TARGET_TAB_ID, composer2, prompt2, "t2");
  if (!sub2.ok) throw new Error(`T03_T2_SUBMIT_FAILED:${sub2.method}:${sub2.error}`);

  const t2 = await waitForStableReply(
    TARGET_TAB_ID,
    "t2",
    turn2Nonce,
    cp2,
    '[data-testid="conversation-turn-4"], article[data-testid="conversation-turn-4"]',
  );
  console.log("[t03:T2 RESULT]:", t2);
  if (!t2.ok) throw new Error(`T03_T2_NOT_CONFIRMED:${t2.reconcileStatus}`);

  convUrl = t2.url || convUrl;
  convId = extractConversationId(convUrl) || convId;
  if (!convId) {
    throw new Error(`T03_NO_CANONICAL_CONVERSATION_ID:url=${convUrl}`);
  }
  const canonicalUrl = `https://chatgpt.com/c/${convId}`;

  // Step 5: Cold reload persistence check in a fresh read-only tab (no React cache).
  const openCold = await client.execute({
    operation_id: nextOp("cold-reload-open"),
    capability: "browser.tabs.open",
    action: "browser.tabs.open",
    payload: { url: canonicalUrl, window_id: TARGET_WINDOW_ID, active: false },
  });
  const coldTabId = Number((openCold.result as { tab_id?: number } | undefined)?.tab_id || 0);
  if (!coldTabId || PROTECTED_TAB_IDS.has(coldTabId)) {
    throw new Error(`T03_COLD_RELOAD_TAB_FAILED:${coldTabId}`);
  }
  console.log("[t03] Opened cold reload verification tab:", coldTabId, canonicalUrl);

  const coldReady = await waitForCapabilityReady({
    service: "chatgpt",
    expectedOrigin: "https://chatgpt.com",
    maxWaitMs: 20000,
    hydrationBudgetMs: 6000,
    probe: async () => await probeChatGptReadiness(coldTabId),
  });
  console.log("[t03] coldReady:", {
    status: coldReady.status,
    url: coldReady.observedUrl,
    sidebarState: coldReady.sidebarState,
    composer: coldReady.resolvedComposerSelector,
  });

  // Poll briefly for conversation history DOM inside cold-reloaded tab.
  let reloadHasBoth = false;
  let reloadUrl = coldReady.observedUrl;
  let t1OccCold = 0;
  let t2OccCold = 0;
  for (let i = 1; i <= 12; i++) {
    const mainCold = await selectorInfo(coldTabId, `cold-main${i}`, "main");
    reloadUrl = mainCold.obs.url || reloadUrl;
    if (mainCold.present) {
      t1OccCold = countOccurrences(mainCold.text, turn1Nonce);
      t2OccCold = countOccurrences(mainCold.text, turn2Nonce);
      // >= 2 each proves both prompt AND persisted assistant reply survived cold HTTP reload
      if (t1OccCold >= 2 && t2OccCold >= 2 && reloadUrl.includes(`/c/${convId}`)) {
        reloadHasBoth = true;
        break;
      }
    }
    await sleep(1200);
  }
  console.log("[t03] Cold reload verification:", {
    coldTabId,
    reloadUrl,
    t1OccCold,
    t2OccCold,
    reloadHasBoth,
  });
  if (!reloadHasBoth) {
    throw new Error(`T03_COLD_RELOAD_PERSISTENCE_FAILED:t1=${t1OccCold},t2=${t2OccCold},url=${reloadUrl}`);
  }

  // Step 6: Persist T03 PASS while keeping T04 (Gemini) & T05 (Claude) untouched.
  const chatgptEvidence = {
    service: "chatgpt",
    status: "PASS",
    mode: "LIVE",
    challenge_nonce: turn1Nonce,
    turn2_challenge_nonce: turn2Nonce,
    tab_id: TARGET_TAB_ID,
    window_id: TARGET_WINDOW_ID,
    conversation_id: convId,
    conversation_url: canonicalUrl,
    temporal_readiness: {
      status: readiness.status,
      auth_state: readiness.authState,
      composer_state: readiness.composerState,
      sidebar_state: readiness.sidebarState,
      primary_composer_matched: readiness.primaryComposerMatched,
      semantic_composer_matched: readiness.semanticComposerMatched,
      selector_drift_detected: readiness.selectorDriftDetected,
      resolved_composer_selector: readiness.resolvedComposerSelector,
      attempts: readiness.attempts,
      elapsed_ms: readiness.elapsedMs,
    },
    turn1_submit_method: sub1.method,
    turn1_response: t1.reply,
    turn1_receipt_digest: sub1.digest,
    turn1_reply_digest: t1.replyDigest,
    turn1_verification_source: t1.source,
    turn2_submit_method: sub2.method,
    turn2_response: t2.reply,
    turn2_receipt_digest: sub2.digest,
    turn2_reply_digest: t2.replyDigest,
    turn2_verification_source: t2.source,
    cold_reload_verification: {
      tab_id: coldTabId,
      url: reloadUrl,
      turn1_occurrences: t1OccCold,
      turn2_occurrences: t2OccCold,
      verified: reloadHasBoth,
    },
    persistence_verified: true,
    reconcile_status: "CONFIRMED",
    recorded_at: new Date().toISOString(),
  };
  const evidenceSha = sha256Hex(JSON.stringify(chatgptEvidence));
  prev.services.chatgpt = {
    ...chatgptEvidence,
    evidence_sha256: evidenceSha,
  };
  prev.sha256 = sha256Hex(JSON.stringify(prev.services));
  writeFileSync(receiptPath, JSON.stringify(prev, null, 2) + "\n", "utf8");
  console.log("SUCCESS UPDATED:", receiptPath, "chatgpt=PASS", "sha256=", prev.sha256);
}

await main();
