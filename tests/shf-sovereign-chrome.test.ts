import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import {
  assertIdentityMatch,
  createPreSubmitCheckpoint,
  reconcileTurnEffect,
  WEB_SERVICE_ADAPTERS,
  type BrowserObservation,
  type TargetIdentity,
} from "../src/adapters/sovereign-session-broker";

const require = createRequire(import.meta.url);
const localChrome = require("../launcher/electron/aspace-local-chrome.cjs");

const baseIdentity: TargetIdentity = {
  profile: "A0-Default-Elephant",
  service: "chatgpt",
  origin: "https://chatgpt.com",
  conversationPathPrefix: "/c/",
  tabId: 101,
  windowId: 1,
};

const baseObs: BrowserObservation = {
  ok: true,
  url: "https://chatgpt.com/c/test-conv-123",
  origin: "https://chatgpt.com",
  pathname: "/c/test-conv-123",
  title: "Test Conv",
  ready_state: "complete",
  turn_counts: { user: 1, assistant: 1 },
  last_user_text: "hello",
  last_user_hash: "h_u1",
  last_assistant_text: "hi",
  last_assistant_hash: "h_a1",
  dom_revision_hash: "rev1",
  tab_id: 101,
  window_id: 1,
  streaming_active: false,
  stop_visible: false,
};

describe("SHF Saga A — Sovereign Chrome & Zero Silent Electron Fallback", () => {
  test("T06: elephant mode refuses silent fallback to Electron when M1 and CDP are down", async () => {
    await expect(
      localChrome.resolvePreferredCdpEndpoint(9333, 9222, {
        sessionMode: "elephant",
        probeAmfM1Fn: async () => ({ available: false, reason: "m1-down" }),
        probeCdpFn: async () => ({ available: false, reason: "cdp-down" }),
      }),
    ).rejects.toMatchObject({ code: "ELECTRON_FALLBACK_FORBIDDEN" });
  });

  test("elephant mode prefers AMF M1 Native Messaging before CDP", async () => {
    const resolved = await localChrome.resolvePreferredCdpEndpoint(9333, 9222, {
      sessionMode: "elephant",
      probeAmfM1Fn: async () => ({
        available: true,
        sessionPort: 61092,
        endpoint: "http://127.0.0.1:61092",
        workerRef: "worker-abc",
        fencingToken: 17,
        browser: "Chrome (AMF M1 Native Messaging / Elephant)",
      }),
    });
    expect(resolved.mode).toBe("amf-m1-elephant");
    expect(resolved.transport).toBe("amf-m1-native-messaging");
    expect(resolved.fencingToken).toBe(17);
  });

  test("explicit sandbox mode allows sandbox-electron only when opted in", async () => {
    const resolved = await localChrome.resolvePreferredCdpEndpoint(9333, 9222, {
      sessionMode: "sandbox",
      allowSandboxElectron: true,
      preferLocalChrome: false,
    });
    expect(resolved.mode).toBe("sandbox-electron-webview");
  });

  test("forbids silent session mode transition", () => {
    expect(() => localChrome.assertExplicitSessionModeTransition("elephant", "goldfish", false)).toThrow();
    expect(localChrome.assertExplicitSessionModeTransition("elephant", "goldfish", true)).toBe(true);
  });

  test("multimodel adapters register ChatGPT, Gemini, Claude, and NotebookLM", () => {
    expect(Object.keys(WEB_SERVICE_ADAPTERS).sort()).toEqual(["chatgpt", "claude", "gemini", "notebooklm"]);
  });

  test("T07: prompt text alone never confirms execution and blocks resubmit (EFFECT_UNKNOWN)", () => {
    const cp = createPreSubmitCheckpoint({
      operationId: "op-t07-1",
      missionId: "m-t07",
      conversationKey: "ck-1",
      service: "chatgpt",
      identity: baseIdentity,
      promptText: "Ping SHF_TOKEN",
      observation: baseObs,
    });
    const afterPromptOnly: BrowserObservation = {
      ...baseObs,
      turn_counts: { user: 2, assistant: 1 },
      last_user_text: "Ping SHF_TOKEN",
      streaming_active: false,
      stop_visible: false,
    };
    const rec = reconcileTurnEffect(cp, afterPromptOnly);
    expect(rec.status).toBe("EFFECT_UNKNOWN");
    expect(rec.allowResubmit).toBe(false);
  });

  test("reconciler distinguishes CONFIRMED, PARTIAL, ABSENT_PROVEN, and identity mismatch", () => {
    const cp = createPreSubmitCheckpoint({
      operationId: "op-rec-1",
      missionId: "m-rec",
      conversationKey: "ck-1",
      service: "chatgpt",
      identity: baseIdentity,
      promptText: "Say OK",
      observation: baseObs,
    });

    // ABSENT_PROVEN allows resubmit
    expect(reconcileTurnEffect(cp, baseObs).status).toBe("ABSENT_PROVEN");
    expect(reconcileTurnEffect(cp, baseObs).allowResubmit).toBe(true);

    // PARTIAL blocks resubmit
    const partial = reconcileTurnEffect(cp, {
      ...baseObs,
      turn_counts: { user: 2, assistant: 2 },
      last_user_text: "Say OK",
      last_assistant_text: "O...",
      last_assistant_hash: "h_a2_partial",
      streaming_active: true,
    });
    expect(partial.status).toBe("PARTIAL");
    expect(partial.allowResubmit).toBe(false);

    // CONFIRMED blocks resubmit
    const confirmed = reconcileTurnEffect(cp, {
      ...baseObs,
      turn_counts: { user: 2, assistant: 2 },
      last_user_text: "Say OK",
      last_assistant_text: "OK",
      last_assistant_hash: "h_a2_final",
      streaming_active: false,
    });
    expect(confirmed.status).toBe("CONFIRMED");
    expect(confirmed.allowResubmit).toBe(false);

    // Identity mismatch -> EFFECT_UNKNOWN
    expect(() => assertIdentityMatch(baseIdentity, { tabId: 999, windowId: 1, url: baseObs.url })).toThrow();
    expect(reconcileTurnEffect(cp, { ...baseObs, tab_id: 999 }).status).toBe("EFFECT_UNKNOWN");
  });
});
