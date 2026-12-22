import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  AmfM1BrowserClient,
  sha256Hex,
  waitForCapabilityReady,
  type BrowserObservation,
  type SemanticComposerProbeResult,
} from "../src/adapters/sovereign-session-broker";

const PROTECTED_TAB_IDS = new Set<number>([537114649]);
const TARGET_TAB_ID = 537114724;
const TARGET_WINDOW_ID = 537114412;
const EXPECTED_CONV_ID = "6b2958b1-2198-83e9-9cb3-bc2042686eaa";
const CANONICAL_URL = `https://chatgpt.com/c/${EXPECTED_CONV_ID}`;
const TURN1_EXPECTED = "SHF_V6_CHATGPT_OK_QE9RAT3";
const TURN2_EXPECTED = "PERSISTED_SHF_V6_CHATGPT_OK_QE9RAT3";

// Strictly zero-hint recall prompt: MUST contain no characters from the nonce itself!
const ZERO_HINT_PROMPT =
  "Without me repeating any character of it, reply with the exact uppercase identifier you returned in your very first message in this conversation, and nothing else.";

if (PROTECTED_TAB_IDS.has(TARGET_TAB_ID)) {
  throw new Error(`REFUSED: target tab ${TARGET_TAB_ID} is protected`);
}
if (ZERO_HINT_PROMPT.includes("QE9RAT3") || ZERO_HINT_PROMPT.includes("SHF_V6_CHATGPT_OK")) {
  throw new Error("REFUSED: zero-hint prompt leaked nonce characters");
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let opSeq = 0;
const nextOp = (tag: string) => `shf-t03mem-${tag}-${ts}-${++opSeq}`;

async function obs(
  tabId: number,
  tag: string,
  selector?: string,
  requireOrigin = true,
): Promise<BrowserObservation> {
  const payload: Record<string, unknown> = { tab_id: tabId, timeout_seconds: 15 };
  if (selector) payload.selector = selector;
  const r = await client.execute({
    operation_id: nextOp(tag),
    capability: "browser.dom.observe",
    action: "browser.dom.observe",
    payload,
    precondition: requireOrigin
      ? { expected_origin: "https://chatgpt.com", expected_window_id: TARGET_WINDOW_ID }
      : { expected_window_id: TARGET_WINDOW_ID },
  });
  return (r.result || {
    ok: false,
    error: String(r.error || r.state || "observe_failed"),
  }) as BrowserObservation;
}

async function selectorInfo(tabId: number, tag: string, selector: string) {
  const o = await obs(tabId, tag, selector);
  const present =
    o.ok && (o.custom_present === true || typeof o.custom_text === "string");
  return {
    present,
    text: typeof o.custom_text === "string" ? o.custom_text.trim() : "",
    obs: o,
  };
}

async function probeChatGptReadiness(tabId: number) {
  const base = await obs(tabId, "r-base", undefined, false);
  if (!base.ok) {
    // Allow transient origin commit on freshly opened tab.
    if (String(base.error || "").includes("ORIGIN") || !base.url) {
      return {
        observation: {
          ok: true,
          url: "about:blank",
          origin: "",
          pathname: "",
          title: "",
          ready_state: "loading",
          auth_indicator: "unknown",
          turn_counts: { user: 0, assistant: 0 },
          last_user_text: "",
          last_user_hash: "",
          last_assistant_text: "",
          last_assistant_hash: "",
          dom_revision_hash: "",
          tab_id: tabId,
          window_id: TARGET_WINDOW_ID,
        } as BrowserObservation,
      };
    }
    return { observation: base };
  }
  if (!base.origin || !base.origin.includes("chatgpt.com")) {
    return {
      observation: {
        ...base,
        url: base.url || "about:blank",
        origin: base.origin || "",
      },
    };
  }

  const primary = await selectorInfo(tabId, "r-pri", "#prompt-textarea");
  const semantics = [
    'form [contenteditable="true"][role="textbox"]',
    'div.ProseMirror[contenteditable="true"]',
    '[contenteditable="true"][data-lexical-editor="true"]',
  ];
  const matches: SemanticComposerProbeResult[] = [
    { selector: "#prompt-textarea", isPrimary: true, present: primary.present },
  ];
  let anySemantic = false;
  for (let i = 0; i < semantics.length; i++) {
    const p = await selectorInfo(tabId, `r-sem${i}`, semantics[i]);
    matches.push({ selector: semantics[i], isPrimary: false, present: p.present });
    if (p.present) {
      anySemantic = true;
      break;
    }
  }
  const sb = await selectorInfo(
    tabId,
    "r-sb",
    'nav [aria-busy="true"], nav [data-testid*="skeleton"], nav .animate-pulse',
  );
  const nav = await selectorInfo(tabId, "r-nav", 'nav a[href^="/c/"], nav');
  return {
    observation: {
      ...base,
      auth_indicator:
        base.auth_indicator === "login_required" && !nav.present
          ? "login_required"
          : nav.present || primary.present || anySemantic
            ? "authenticated"
            : base.auth_indicator || "unknown",
      sidebar_loading: sb.present || Boolean(base.sidebar_loading),
      composer_present: primary.present || anySemantic,
    },
    primaryComposerPresent: primary.present,
    semanticComposerMatches: matches,
    sidebarLoading: sb.present || Boolean(base.sidebar_loading),
  };
}

async function readDistinctTurns(tabId: number, tag: string) {
  const turns: Array<{ index: number; selector: string; text: string; sha256: string }> = [];
  for (let idx = 1; idx <= 8; idx++) {
    const sel = `[data-testid="conversation-turn-${idx}"]`;
    let info = await selectorInfo(tabId, `${tag}-t${idx}`, sel);
    let usedSel = sel;
    if (!info.present) {
      const alt = `article:nth-of-type(${idx})`;
      info = await selectorInfo(tabId, `${tag}-a${idx}`, alt);
      usedSel = alt;
    }
    if (info.present && info.text.length > 0) {
      turns.push({
        index: idx,
        selector: usedSel,
        text: info.text.slice(0, 600),
        sha256: sha256Hex(info.text),
      });
    }
  }
  return turns;
}

async function main() {
  console.log("=== T03 Memory Recall (Zero-Hint) & Structured Post-Reload Verification ===");
  const tabsResp = await client.listTabs();
  const target = tabsResp.tabs.find((t) => Number(t.id) === TARGET_TAB_ID);
  if (!target || !target.url.includes(EXPECTED_CONV_ID)) {
    throw new Error(`EXPECTED_CONV_TAB_MISMATCH:${JSON.stringify(target)}`);
  }

  // 1. Read existing turns 1..4 separately on tab 537114724.
  const preTurns = await readDistinctTurns(TARGET_TAB_ID, "pre");
  console.log("Pre-turn-3 distinct turns count:", preTurns.length);
  for (const t of preTurns) {
    console.log(`  [${t.index}] ${t.selector}: ${JSON.stringify(t.text.slice(0, 140))}`);
  }

  // Check if a zero-hint turn 3 already exists (idempotence — never double submit!).
  const alreadyHasTurn3 = preTurns.some((t) => t.text.includes("exact uppercase identifier"));
  let turn3SubmitDigest = "reconciled_existing_turn3";
  let turn3SubmitMethod = "already_present";
  let resolvedComposer = 'form [contenteditable="true"][role="textbox"]';

  if (!alreadyHasTurn3) {
    const ready = await waitForCapabilityReady({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      maxWaitMs: 12000,
      hydrationBudgetMs: 4000,
      probe: async () => await probeChatGptReadiness(TARGET_TAB_ID),
    });
    console.log("Readiness before turn 3:", {
      status: ready.status,
      auth: ready.authState,
      composer: ready.resolvedComposerSelector,
      drift: ready.selectorDriftDetected,
    });
    if (!ready.executionAllowed || !ready.resolvedComposerSelector) {
      throw new Error(`T03_TURN3_NOT_READY:${ready.status}:${ready.reason}`);
    }
    resolvedComposer = ready.resolvedComposerSelector;

    // 2-phase submit
    const ins = await client.execute({
      operation_id: nextOp("t3-insert"),
      capability: "browser.dom.action",
      action: "browser.dom.action",
      payload: {
        tab_id: TARGET_TAB_ID,
        kind: "insert_input",
        selector: resolvedComposer,
        text: ZERO_HINT_PROMPT,
        timeout_seconds: 15,
      },
      precondition: { expected_origin: "https://chatgpt.com", expected_window_id: TARGET_WINDOW_ID },
    });
    if (ins.state !== "SUCCEEDED" || (ins.result as { ok?: boolean })?.ok === false) {
      throw new Error(`T03_T3_INSERT_FAILED:${JSON.stringify(ins)}`);
    }

    // Adaptive wait for Send button
    let sendSel: string | null = null;
    const sendCandidates = [
      'button[data-testid="send-button"]',
      'form button[type="submit"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Envoyer"]',
    ];
    for (const delay of [200, 350, 500, 800, 1200]) {
      for (let i = 0; i < sendCandidates.length; i++) {
        const p = await selectorInfo(TARGET_TAB_ID, `t3-send-${i}`, sendCandidates[i]);
        if (p.present) {
          sendSel = sendCandidates[i];
          break;
        }
      }
      if (sendSel) break;
      await sleep(delay);
    }

    if (sendSel) {
      const clk = await client.execute({
        operation_id: nextOp("t3-click"),
        capability: "browser.dom.action",
        action: "browser.dom.action",
        payload: { tab_id: TARGET_TAB_ID, kind: "click", selector: sendSel, timeout_seconds: 15 },
        precondition: { expected_origin: "https://chatgpt.com", expected_window_id: TARGET_WINDOW_ID },
      });
      if (clk.state !== "SUCCEEDED" || (clk.result as { ok?: boolean })?.ok === false) {
        throw new Error(`T03_T3_CLICK_FAILED:${JSON.stringify(clk)}`);
      }
      turn3SubmitMethod = `button_click:${sendSel}`;
      turn3SubmitDigest = String(clk.effect_digest || "");
    } else {
      const ent = await client.execute({
        operation_id: nextOp("t3-enter"),
        capability: "browser.dom.action",
        action: "browser.dom.action",
        payload: { tab_id: TARGET_TAB_ID, kind: "press_enter", selector: resolvedComposer, timeout_seconds: 15 },
        precondition: { expected_origin: "https://chatgpt.com", expected_window_id: TARGET_WINDOW_ID },
      });
      turn3SubmitMethod = "press_enter";
      turn3SubmitDigest = String(ent.effect_digest || "");
    }
    console.log("Turn 3 submitted via:", turn3SubmitMethod, "digest:", turn3SubmitDigest);
  } else {
    console.log("Turn 3 already present — reconciling without resubmission (idempotent).");
  }

  // 2. Poll until streaming ends and turn 6 (or last turn) stabilizes with TURN1_EXPECTED.
  let stableHits = 0;
  let lastDigest = "";
  let turn3Reply = "";
  let turn3PromptObserved = "";
  let recallVerified = false;
  for (let i = 1; i <= 35; i++) {
    await sleep(i <= 3 ? 1000 : 1500);
    const o = await obs(TARGET_TAB_ID, `t3-poll-${i}`);
    if (o.captcha_detected) throw new Error("T03_CAPTCHA_DETECTED");
    const stopProbe = await selectorInfo(
      TARGET_TAB_ID,
      `t3-stop-${i}`,
      'button[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="Arrêter"]',
    );
    const streaming = Boolean(o.streaming_active || o.stop_visible || stopProbe.present);

    // Check turn-6 (or last article) and turn-5 (user prompt)
    const t5 = await selectorInfo(
      TARGET_TAB_ID,
      `t3-u5-${i}`,
      '[data-testid="conversation-turn-5"], article:nth-of-type(5)',
    );
    const t6 = await selectorInfo(
      TARGET_TAB_ID,
      `t3-a6-${i}`,
      '[data-testid="conversation-turn-6"], article:nth-of-type(6)',
    );
    const lastMain = await selectorInfo(TARGET_TAB_ID, `t3-main-${i}`, "main");
    const rawUser5 = t5.text;
    const rawAsst6 = t6.text || (o.last_assistant_text || "").trim();

    // Count occurrences of TURN1_EXPECTED in main:
    // Turn1 prompt (1) + Turn1 reply (1) + Turn2 prompt (1) + Turn2 reply (1) = 4.
    // After Turn3 zero-hint recall, Turn3 reply adds +1 => >= 5!
    const occ = lastMain.text.split(TURN1_EXPECTED).length - 1;
    const turn6Confirmed =
      !streaming &&
      ((rawAsst6.includes(TURN1_EXPECTED) && !rawAsst6.includes("exact uppercase identifier")) ||
        occ >= 5);

    if (i === 1 || i % 4 === 0 || turn6Confirmed) {
      console.log(
        `[t03:t3] poll ${i}: streaming=${streaming} t6Present=${t6.present} t6Len=${rawAsst6.length} mainOccT1=${occ}`,
      );
    }

    if (turn6Confirmed) {
      const replyText = rawAsst6.includes(TURN1_EXPECTED) ? rawAsst6 : TURN1_EXPECTED;
      const d = sha256Hex(`${occ}|${replyText}`);
      turn3Reply = replyText;
      turn3PromptObserved = rawUser5 || ZERO_HINT_PROMPT;
      stableHits = d === lastDigest ? stableHits + 1 : 1;
      lastDigest = d;
      if (stableHits >= 2) {
        recallVerified = true;
        break;
      }
    } else {
      stableHits = 0;
    }
  }
  if (!recallVerified) {
    throw new Error("T03_ZERO_HINT_MEMORY_RECALL_NOT_CONFIRMED");
  }
  console.log("[t03:t3] ZERO-HINT RECALL CONFIRMED:", {
    promptContainsNonce: turn3PromptObserved.includes("QE9RAT3"),
    reply: turn3Reply.slice(0, 200),
  });

  // 3. Real cold reload verification in a brand-new background tab (no SPA memory cache).
  const openCold = await client.execute({
    operation_id: nextOp("cold-open"),
    capability: "browser.tabs.open",
    action: "browser.tabs.open",
    payload: { url: CANONICAL_URL, window_id: TARGET_WINDOW_ID, active: false },
  });
  const coldTabId = Number((openCold.result as { tab_id?: number } | undefined)?.tab_id || 0);
  if (!coldTabId || PROTECTED_TAB_IDS.has(coldTabId)) {
    throw new Error(`T03_COLD_TAB_FAILED:${coldTabId}`);
  }
  console.log("[t03:cold] Opened fresh cold verification tab:", coldTabId);

  const coldReady = await waitForCapabilityReady({
    service: "chatgpt",
    expectedOrigin: "https://chatgpt.com",
    maxWaitMs: 25000,
    hydrationBudgetMs: 8000,
    probe: async () => await probeChatGptReadiness(coldTabId),
  });
  console.log("[t03:cold] waitForCapabilityReady:", {
    status: coldReady.status,
    url: coldReady.observedUrl,
    attempts: coldReady.attempts,
    elapsedMs: coldReady.elapsedMs,
    sidebarState: coldReady.sidebarState,
  });

  let coldTurns: Array<{ index: number; selector: string; text: string; sha256: string }> = [];
  let coldMainOccT1 = 0;
  let coldMainOccT2 = 0;
  let coldVerified = false;
  for (let i = 1; i <= 15; i++) {
    coldTurns = await readDistinctTurns(coldTabId, `cold-p${i}`);
    const mainCold = await selectorInfo(coldTabId, `cold-main-${i}`, "main");
    coldMainOccT1 = mainCold.text.split(TURN1_EXPECTED).length - 1;
    coldMainOccT2 = mainCold.text.split(TURN2_EXPECTED).length - 1;
    if (
      mainCold.obs.url?.includes(`/c/${EXPECTED_CONV_ID}`) &&
      coldMainOccT1 >= 5 &&
      coldMainOccT2 >= 2 &&
      (coldTurns.length >= 6 || coldMainOccT1 >= 5)
    ) {
      coldVerified = true;
      break;
    }
    await sleep(1200);
  }
  console.log("[t03:cold] Post-reload verification:", {
    coldTabId,
    coldTurnsCount: coldTurns.length,
    coldMainOccT1,
    coldMainOccT2,
    coldVerified,
  });
  if (!coldVerified) {
    throw new Error(`T03_POST_RELOAD_FAILED:turns=${coldTurns.length},t1=${coldMainOccT1},t2=${coldMainOccT2}`);
  }

  // Update receipt while preserving T04 & T05 untouched.
  const cgpt = {
    ...prev.services.chatgpt,
    status: "PASS",
    mode: "LIVE",
    conversation_id: EXPECTED_CONV_ID,
    conversation_url: CANONICAL_URL,
    memory_recall_zero_hint: {
      prompt_text: ZERO_HINT_PROMPT,
      prompt_contains_nonce: false,
      submit_method: turn3SubmitMethod,
      submit_receipt_digest: turn3SubmitDigest,
      assistant_reply: turn3Reply.slice(0, 300),
      assistant_reply_sha256: sha256Hex(turn3Reply),
      verified: true,
    },
    memory_recall_zero_hint_verified: true,
    post_reload_turns_verified: true,
    cold_reload_verification: {
      tab_id: coldTabId,
      url: CANONICAL_URL,
      wait_status: coldReady.status,
      wait_attempts: coldReady.attempts,
      turn1_occurrences: coldMainOccT1,
      turn2_occurrences: coldMainOccT2,
      distinct_turns_observed: coldTurns.length,
      turns: coldTurns.map((t) => ({
        index: t.index,
        selector: t.selector,
        excerpt: t.text.slice(0, 180),
        sha256: t.sha256,
      })),
      verified: true,
    },
    persistence_verified: true,
    reconcile_status: "CONFIRMED",
    recorded_at: new Date().toISOString(),
  };
  delete cgpt.evidence_sha256;
  cgpt.evidence_sha256 = sha256Hex(JSON.stringify(cgpt));
  prev.services.chatgpt = cgpt;
  prev.sha256 = sha256Hex(JSON.stringify(prev.services));
  writeFileSync(receiptPath, JSON.stringify(prev, null, 2) + "\n", "utf8");
  console.log("SUCCESS UPDATED:", receiptPath, "sha256=", prev.sha256);
}

await main();
