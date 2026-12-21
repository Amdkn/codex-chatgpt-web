import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  AmfM1BrowserClient,
  createPreSubmitCheckpoint,
  reconcileTurnEffect,
  sha256Hex,
  type BrowserObservation,
} from "../src/adapters/sovereign-session-broker";

const rt = JSON.parse(readFileSync(join(homedir(), ".aspace", "dc", "run", "runtime.json"), "utf8"));
const client = new AmfM1BrowserClient({ sessionBaseUrl: `http://127.0.0.1:${rt.ports.session}` });
const receiptPath = join(homedir(), ".aspace", "shf-runtime", "receipts", "t03_t05_live_web_broker.json");
const prev = JSON.parse(readFileSync(receiptPath, "utf8"));

const tabId = Number(prev.services.chatgpt.tab_id);
const windowId = Number(prev.services.chatgpt.window_id);
const ts = Math.floor(Date.now() / 1000);
const nonce = `${ts.toString(36).toUpperCase().slice(-5)}99`;
const expectedToken = `SHF_V6_CHATGPT_OK_${nonce}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function obs(opId: string): Promise<BrowserObservation> {
  const r = await client.execute({
    operation_id: opId,
    capability: "browser.dom.observe",
    action: "browser.dom.observe",
    payload: { tab_id: tabId, timeout_seconds: 15 },
    precondition: { expected_origin: "https://chatgpt.com", expected_window_id: windowId },
  });
  return (r.result || { ok: false, error: r.error || r.state }) as BrowserObservation;
}

async function runTurn(label: string, prompt: string, pre: BrowserObservation) {
  const cp = createPreSubmitCheckpoint({
    operationId: `shf-cgpt-${label}-${ts}`,
    missionId: "GENESIS-SHF-001",
    conversationKey: `chatgpt:${tabId}`,
    service: "chatgpt",
    identity: { profile: "A0-Default-Elephant", service: "chatgpt", origin: "https://chatgpt.com", tabId, windowId },
    promptText: prompt,
    observation: pre,
  });
  const sub = await client.execute({
    operation_id: `shf-cgpt-${label}-${ts}`,
    capability: "browser.dom.action",
    action: "browser.dom.action",
    payload: { tab_id: tabId, kind: "submit_composer", text: prompt, timeout_seconds: 20 },
    precondition: { expected_origin: "https://chatgpt.com", expected_window_id: windowId },
  });
  const sr = sub.result as { ok?: boolean; method?: string; error?: string } | undefined;
  console.log(`[chatgpt:${label}] submit:`, sub.state, sr);
  if (sub.state !== "SUCCEEDED" || sr?.ok === false) return { ok: false, reason: sr?.error || String(sub.state), receiptDigest: String(sub.effect_digest || "") };

  let lastHash = "", hits = 0, lastText = "", lastUrl = pre.url, lastStatus = "EFFECT_UNKNOWN";
  for (let i = 1; i <= 32; i++) {
    await sleep(1600);
    const o = await obs(`shf-cgpt-${label}-obs-${ts}-${i}`);
    if (o.ok && o.url) lastUrl = o.url;
    const rec = reconcileTurnEffect(cp, o);
    lastStatus = rec.status;
    if (rec.status === "CONFIRMED" && rec.assistantText) {
      lastText = rec.assistantText;
      hits = rec.assistantHash === lastHash ? hits + 1 : 1;
      lastHash = rec.assistantHash || "";
      if (hits >= 2 && lastText.includes(expectedToken)) {
        return { ok: true, response: lastText.slice(0, 400), url: lastUrl, receiptDigest: String(sub.effect_digest || ""), status: "CONFIRMED" };
      }
      if (hits >= 3) {
        return { ok: false, response: lastText.slice(0, 400), url: lastUrl, receiptDigest: String(sub.effect_digest || ""), reason: "TOKEN_MISMATCH", status: "CONFIRMED" };
      }
    }
  }
  return { ok: false, response: lastText.slice(0, 300), url: lastUrl, receiptDigest: String(sub.effect_digest || ""), reason: `TIMEOUT:${lastStatus}`, status: lastStatus };
}

const initial = await obs(`shf-cgpt-hyd-${ts}`);
console.log("[chatgpt] initial obs:", { ok: initial.ok, url: initial.url, ready: initial.ready_state, auth: initial.auth_indicator, composer: initial.composer_present, captcha: initial.captcha_detected });
if (!initial.ok || !initial.composer_present || initial.captcha_detected) {
  console.log("[chatgpt] STOP: composer not ready or captcha");
  process.exit(0);
}
const t1 = await runTurn("t1", `Reply with the exact token ${expectedToken} and nothing else.`, initial);
console.log("[chatgpt] T1:", t1);
if (!t1.ok) {
  prev.services.chatgpt = { service: "chatgpt", status: "BLOCKED", mode: "LIVE", tab_id: tabId, window_id: windowId, token: expectedToken, reason: t1.reason, turn1_response: t1.response, conversation_url: t1.url };
} else {
  const pre2 = await obs(`shf-cgpt-pre2-${ts}`);
  const t2 = await runTurn("t2", "Confirm persistence by repeating the exact token from your previous reply and nothing else.", pre2);
  console.log("[chatgpt] T2:", t2);
  prev.services.chatgpt = {
    service: "chatgpt",
    status: t2.ok ? "PASS" : "BLOCKED",
    mode: "LIVE",
    token: expectedToken,
    tab_id: tabId,
    window_id: windowId,
    conversation_url: t2.url || t1.url,
    turn1_response: t1.response,
    turn1_receipt_digest: t1.receiptDigest,
    turn2_response: t2.response,
    turn2_receipt_digest: t2.receiptDigest,
    persistence_verified: Boolean(t2.ok),
    reconcile_status: t2.status || t1.status,
  };
  prev.services.chatgpt.evidence_sha256 = sha256Hex(JSON.stringify(prev.services.chatgpt));
}
prev.sha256 = sha256Hex(JSON.stringify(prev.services));
writeFileSync(receiptPath, JSON.stringify(prev, null, 2) + "\n", "utf8");
console.log("UPDATED:", receiptPath, "chatgpt=", prev.services.chatgpt.status, "sha256=", prev.sha256);
