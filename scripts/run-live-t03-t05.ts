import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  AmfM1BrowserClient,
  assertIdentityMatch,
  createPreSubmitCheckpoint,
  reconcileTurnEffect,
  sha256Hex,
  WEB_SERVICE_ADAPTERS,
  type BrowserObservation,
  type SupportedWebService,
  type TargetIdentity,
} from "../src/adapters/sovereign-session-broker";

interface LiveServiceResult {
  service: SupportedWebService;
  status: "PASS" | "FAIL" | "BLOCKED";
  mode: "LIVE";
  reason?: string;
  token?: string;
  tab_id?: number;
  window_id?: number;
  conversation_url?: string;
  turn1_response?: string;
  turn1_receipt_digest?: string;
  turn2_response?: string;
  turn2_receipt_digest?: string;
  persistence_verified?: boolean;
  reconcile_status?: string;
  evidence_sha256?: string;
}

const RUNTIME_JSON = join(homedir(), ".aspace", "dc", "run", "runtime.json");
const OUT_PATH = join(homedir(), ".aspace", "shf-runtime", "receipts", "t03_t05_live_web_broker.json");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function readRuntime() {
  const txt = await Bun.file(RUNTIME_JSON).text();
  return JSON.parse(txt) as { ports: { session: number; gateway: number }; gateway_url: string };
}

async function observeTab(
  client: AmfM1BrowserClient,
  tabId: number,
  windowId: number,
  origin: string,
  opId: string,
): Promise<BrowserObservation> {
  const res = await client.execute({
    operation_id: opId,
    capability: "browser.dom.observe",
    action: "browser.dom.observe",
    payload: { tab_id: tabId, timeout_seconds: 15 },
    precondition: { expected_origin: origin, expected_window_id: windowId },
  });
  const resultObj = res.result as BrowserObservation | undefined;
  if (resultObj && typeof resultObj === "object") {
    return resultObj;
  }
  return {
    ok: false,
    error: String(res.error || res.state || "NO_OBSERVATION"),
    url: "",
    origin: "",
    pathname: "",
    title: "",
    ready_state: "unknown",
    turn_counts: { user: 0, assistant: 0 },
    last_user_text: "",
    last_user_hash: "",
    last_assistant_text: "",
    last_assistant_hash: "",
    dom_revision_hash: "",
  };
}

async function waitForComposer(
  client: AmfM1BrowserClient,
  tabId: number,
  windowId: number,
  origin: string,
  opPrefix: string,
  timeoutMs = 20_000,
): Promise<BrowserObservation> {
  const deadline = Date.now() + timeoutMs;
  let last: BrowserObservation | null = null;
  let attempt = 0;
  while (Date.now() < deadline) {
    last = await observeTab(client, tabId, windowId, origin, `${opPrefix}-hyd-${++attempt}`);
    if (last.ok && (last.captcha_detected || last.auth_indicator === "login_required")) {
      return last;
    }
    if (last.ok && last.composer_present) {
      return last;
    }
    await sleep(1200);
  }
  return last ?? {
    ok: false, error: "HYDRATION_TIMEOUT", url: "", origin: "", pathname: "", title: "",
    ready_state: "unknown", turn_counts: { user: 0, assistant: 0 },
    last_user_text: "", last_user_hash: "", last_assistant_text: "", last_assistant_hash: "", dom_revision_hash: "",
  };
}

async function submitAndWait(params: {
  client: AmfM1BrowserClient;
  protectedTabIds: Set<number>;
  service: SupportedWebService;
  tabId: number;
  windowId: number;
  promptText: string;
  expectedToken: string;
  preObs: BrowserObservation;
  opPrefix: string;
}): Promise<{
  ok: boolean;
  blocked?: string;
  responseText?: string;
  url?: string;
  receiptDigest?: string;
  reconcileStatus: string;
}> {
  const { client, protectedTabIds, service, tabId, windowId, promptText, expectedToken, preObs, opPrefix } = params;
  if (protectedTabIds.has(tabId)) {
    throw new Error(`PROTECTION_VIOLATION: refusing to act on A0 existing tab ${tabId}`);
  }
  const adapter = WEB_SERVICE_ADAPTERS[service];
  const identity: TargetIdentity = {
    profile: "A0-Default-Elephant",
    service,
    origin: adapter.origin,
    tabId,
    windowId,
  };
  assertIdentityMatch(identity, { tabId: preObs.tab_id, windowId: preObs.window_id, url: preObs.url });

  const checkpoint = createPreSubmitCheckpoint({
    operationId: `${opPrefix}-submit`,
    missionId: "GENESIS-SHF-001",
    conversationKey: `${service}:${tabId}:${opPrefix}`,
    service,
    identity,
    promptText,
    observation: preObs,
  });

  // Submit using AMF M1 submit_composer (React/ProseMirror/Quill compatible)
  const submitRes = await client.execute({
    operation_id: `${opPrefix}-submit`,
    capability: "browser.dom.action",
    action: "browser.dom.action",
    payload: {
      tab_id: tabId,
      kind: "submit_composer",
      text: promptText,
      timeout_seconds: 20,
    },
    precondition: { expected_origin: adapter.origin, expected_window_id: windowId },
  });

  const receiptDigest = typeof submitRes.effect_digest === "string" ? submitRes.effect_digest : undefined;
  const submitResult = submitRes.result as { ok?: boolean; method?: string; error?: string } | undefined;
  if (submitRes.state !== "SUCCEEDED" || submitResult?.ok === false) {
    return {
      ok: false,
      blocked: `SUBMIT_FAILED:${submitResult?.error || submitRes.error || submitRes.state}`,
      reconcileStatus: "ABSENT_PROVEN",
      receiptDigest,
    };
  }

  // Wait for stable CONFIRMED assistant response (2 consecutive matching stable observations)
  const deadline = Date.now() + 55_000;
  let lastHash = "";
  let stableHits = 0;
  let poll = 0;
  let lastVerdict = "EFFECT_UNKNOWN";
  let lastText = "";
  let lastUrl = preObs.url;

  while (Date.now() < deadline) {
    await sleep(1800);
    const obs = await observeTab(client, tabId, windowId, adapter.origin, `${opPrefix}-obs-${++poll}`);
    if (obs.ok && obs.captcha_detected) {
      return { ok: false, blocked: "CAPTCHA_DETECTED", reconcileStatus: "EFFECT_UNKNOWN", receiptDigest };
    }
    if (obs.ok && obs.url) lastUrl = obs.url;

    const rec = reconcileTurnEffect(checkpoint, obs);
    lastVerdict = rec.status;
    if (rec.status === "CONFIRMED" && rec.assistantText) {
      lastText = rec.assistantText;
      if (rec.assistantHash === lastHash) {
        stableHits += 1;
      } else {
        lastHash = rec.assistantHash || "";
        stableHits = 1;
      }
      if (stableHits >= 2 && lastText.includes(expectedToken)) {
        return {
          ok: true,
          responseText: lastText.slice(0, 600),
          url: lastUrl,
          receiptDigest,
          reconcileStatus: "CONFIRMED",
        };
      }
      // If confirmed with non-empty text but doesn't match token after 2 stable polls, stop and inspect honestly
      if (stableHits >= 3) {
        return {
          ok: false,
          blocked: "TOKEN_NOT_IN_RESPONSE",
          responseText: lastText.slice(0, 400),
          url: lastUrl,
          receiptDigest,
          reconcileStatus: "CONFIRMED",
        };
      }
    }
  }

  return {
    ok: false,
    blocked: `RESPONSE_TIMEOUT:${lastVerdict}`,
    responseText: lastText ? lastText.slice(0, 400) : undefined,
    url: lastUrl,
    receiptDigest,
    reconcileStatus: lastVerdict,
  };
}

async function runService(
  client: AmfM1BrowserClient,
  protectedTabIds: Set<number>,
  windowId: number,
  service: SupportedWebService,
  ts: number,
): Promise<LiveServiceResult> {
  const adapter = WEB_SERVICE_ADAPTERS[service];
  const nonce = `${ts.toString(36).toUpperCase().slice(-5)}${Math.floor(Math.random() * 90 + 10)}`;
  const expectedToken = `SHF_V6_${service.toUpperCase()}_OK_${nonce}`;
  console.log(`[${service}] Opening dedicated test tab: ${adapter.newChatUrl} (token=${expectedToken})`);

  const openRes = await client.execute({
    operation_id: `shf-${service}-open-${ts}`,
    capability: "browser.tabs.open",
    action: "browser.tabs.open",
    payload: { url: adapter.newChatUrl, window_id: windowId, active: true, timeout_seconds: 15 },
  });
  const openEv = openRes.result as { ok?: boolean; tab_id?: number; window_id?: number; url?: string } | undefined;
  if (openRes.state !== "SUCCEEDED" || !openEv?.tab_id) {
    return {
      service,
      status: "BLOCKED",
      mode: "LIVE",
      reason: `TAB_OPEN_FAILED:${openRes.error || openRes.state}`,
    };
  }
  const tabId = Number(openEv.tab_id);
  const actualWinId = Number(openEv.window_id ?? windowId);
  if (protectedTabIds.has(tabId)) {
    return { service, status: "FAIL", mode: "LIVE", reason: "NEW_TAB_COLLIDED_WITH_PROTECTED_SET" };
  }

  const hydrated = await waitForComposer(client, tabId, actualWinId, adapter.origin, `shf-${service}-${ts}`);
  if (!hydrated.ok) {
    return { service, status: "BLOCKED", mode: "LIVE", tab_id: tabId, window_id: actualWinId, reason: `HYDRATE_FAILED:${hydrated.error}` };
  }
  if (hydrated.captcha_detected) {
    return { service, status: "BLOCKED", mode: "LIVE", tab_id: tabId, window_id: actualWinId, reason: "CAPTCHA_DETECTED" };
  }
  if (hydrated.auth_indicator === "login_required" || !hydrated.composer_present) {
    return { service, status: "BLOCKED", mode: "LIVE", tab_id: tabId, window_id: actualWinId, reason: `COMPOSER_OR_AUTH:${hydrated.auth_indicator}` };
  }

  // Turn 1
  const t1Prompt = `Reply with the exact token ${expectedToken} and nothing else.`;
  const t1 = await submitAndWait({
    client,
    protectedTabIds,
    service,
    tabId,
    windowId: actualWinId,
    promptText: t1Prompt,
    expectedToken,
    preObs: hydrated,
    opPrefix: `shf-${service}-t1-${ts}`,
  });
  console.log(`[${service}] Turn 1:`, t1.ok, t1.reconcileStatus, t1.blocked || "", (t1.responseText || "").slice(0, 80));

  if (!t1.ok) {
    return {
      service,
      status: t1.blocked?.includes("CAPTCHA") || t1.blocked?.includes("TIMEOUT") || t1.blocked?.includes("SUBMIT_FAILED") ? "BLOCKED" : "FAIL",
      mode: "LIVE",
      tab_id: tabId,
      window_id: actualWinId,
      token: expectedToken,
      conversation_url: t1.url,
      turn1_response: t1.responseText,
      turn1_receipt_digest: t1.receiptDigest,
      reconcile_status: t1.reconcileStatus,
      reason: t1.blocked,
    };
  }

  // Turn 2 (conversation persistence verification on the SAME conversation)
  const obsBeforeT2 = await observeTab(client, tabId, actualWinId, adapter.origin, `shf-${service}-pre2-${ts}`);
  const t2Prompt = `Confirm conversation persistence by repeating the exact token from your previous reply and nothing else.`;
  const t2 = await submitAndWait({
    client,
    protectedTabIds,
    service,
    tabId,
    windowId: actualWinId,
    promptText: t2Prompt,
    expectedToken,
    preObs: obsBeforeT2,
    opPrefix: `shf-${service}-t2-${ts}`,
  });
  console.log(`[${service}] Turn 2:`, t2.ok, t2.reconcileStatus, t2.blocked || "", (t2.responseText || "").slice(0, 80));

  const resObj: LiveServiceResult = {
    service,
    status: t1.ok && t2.ok ? "PASS" : (t1.ok ? "BLOCKED" : "FAIL"),
    mode: "LIVE",
    token: expectedToken,
    tab_id: tabId,
    window_id: actualWinId,
    conversation_url: t2.url || t1.url,
    turn1_response: t1.responseText,
    turn1_receipt_digest: t1.receiptDigest,
    turn2_response: t2.responseText,
    turn2_receipt_digest: t2.receiptDigest,
    persistence_verified: Boolean(t2.ok),
    reconcile_status: t2.reconcileStatus,
    ...(t2.blocked ? { reason: t2.blocked } : {}),
  };
  resObj.evidence_sha256 = sha256Hex(JSON.stringify(resObj));
  return resObj;
}

async function main() {
  const rt = await readRuntime();
  const client = new AmfM1BrowserClient({ sessionBaseUrl: `http://127.0.0.1:${rt.ports.session}` });
  const tabsSnap = await client.listTabs();
  if (!tabsSnap.fresh || tabsSnap.tabs.length === 0) {
    throw new Error("AMF M1 tab inventory not fresh");
  }
  const protectedTabIds = new Set(tabsSnap.tabs.map((t) => Number(t.id)));
  const windowId = Number(tabsSnap.tabs.find((t) => t.windowId)?.windowId ?? 537114412);
  console.log(`Protected A0 tabs: ${protectedTabIds.size} | Target window: ${windowId}`);

  const ts = Math.floor(Date.now() / 1000);
  const results: Record<string, LiveServiceResult> = {};
  for (const svc of ["chatgpt", "gemini", "claude"] as const) {
    try {
      results[svc] = await runService(client, protectedTabIds, windowId, svc, ts);
    } catch (err) {
      results[svc] = {
        service: svc,
        status: "BLOCKED",
        mode: "LIVE",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const out = {
    schema: "aspace.shf.live-web-broker-receipt.v1",
    timestamp_utc: new Date().toISOString(),
    protected_tab_count: protectedTabIds.size,
    window_id: windowId,
    services: results,
    sha256: sha256Hex(JSON.stringify(results)),
  };
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(out, null, 2) + "\n", "utf8");
  console.log("SAVED:", OUT_PATH, "SHA256:", out.sha256);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
