import { describe, expect, test } from "bun:test";
import {
  createPreSubmitCheckpoint,
  evaluateCapabilityReadiness,
  guardRetryBeforeResubmit,
  reconcileTurnEffect,
  waitForCapabilityReady,
  WEB_SERVICE_ADAPTERS,
  type BrowserObservation,
  type TargetIdentity,
} from "../src/adapters/sovereign-session-broker";

function makeObs(overrides: Partial<BrowserObservation> = {}): BrowserObservation {
  return {
    ok: true,
    url: "https://chatgpt.com/",
    origin: "https://chatgpt.com",
    pathname: "/",
    title: "ChatGPT",
    ready_state: "complete",
    service: "chatgpt.com",
    auth_indicator: "authenticated",
    composer_present: false,
    send_enabled: false,
    stop_visible: false,
    streaming_active: false,
    captcha_detected: false,
    sidebar_loading: true,
    turn_counts: { user: 0, assistant: 0 },
    last_user_text: "",
    last_user_hash: "",
    last_assistant_text: "",
    last_assistant_hash: "",
    dom_revision_hash: "rev0",
    tab_id: 537114724,
    window_id: 537114412,
    ...overrides,
  };
}

describe("Temporal Awareness — waitForCapabilityReady", () => {
  test("slow sidebar (LOADING forever) does not block a ready semantic composer", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let calls = 0;

    const readiness = await waitForCapabilityReady({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      maxWaitMs: 10000,
      hydrationBudgetMs: 5000,
      nowFn: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      probe: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            observation: makeObs({
              ready_state: "interactive",
              sidebar_loading: true,
              composer_present: false,
            }),
            primaryComposerPresent: false,
            semanticComposerMatches: [
              { selector: "#prompt-textarea", isPrimary: true, present: false },
              {
                selector: 'div.ProseMirror[contenteditable="true"]',
                isPrimary: false,
                present: false,
              },
            ],
            sidebarLoading: true,
          };
        }
        return {
          observation: makeObs({
            ready_state: "interactive",
            sidebar_loading: true,
            composer_present: true,
          }),
          primaryComposerPresent: false,
          semanticComposerMatches: [
            { selector: "#prompt-textarea", isPrimary: true, present: false },
            {
              selector: 'div.ProseMirror[contenteditable="true"]',
              isPrimary: false,
              present: true,
            },
          ],
          sidebarLoading: true,
        };
      },
    });

    expect(calls).toBe(2);
    expect(sleeps).toEqual([200]);
    expect(readiness.status).toBe("READY");
    expect(readiness.executionAllowed).toBe(true);
    expect(readiness.authState).toBe("AUTHENTICATED");
    expect(readiness.composerState).toBe("READY");
    expect(readiness.sidebarState).toBe("LOADING");
    expect(readiness.selectorDriftDetected).toBe(true);
    expect(readiness.resolvedComposerSelector).toBe(
      'div.ProseMirror[contenteditable="true"]',
    );
    expect(WEB_SERVICE_ADAPTERS.chatgpt.composerSelectors).toContain(
      'form [contenteditable="true"][role="textbox"]',
    );
  });

  test("distinguishes NOT_READY, SELECTOR_DRIFT, AUTH_REQUIRED, and EFFECT_UNKNOWN", async () => {
    const notReady = evaluateCapabilityReadiness({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      elapsedMs: 500,
      hydrationBudgetMs: 4000,
      observation: makeObs({ ready_state: "interactive", auth_indicator: "unknown" }),
      primaryComposerPresent: false,
      semanticComposerMatches: [],
      sidebarLoading: true,
    });
    expect(notReady.status).toBe("NOT_READY");
    expect(notReady.executionAllowed).toBe(false);
    expect(notReady.sidebarState).toBe("LOADING");

    const driftTerminal = evaluateCapabilityReadiness({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      elapsedMs: 5000,
      hydrationBudgetMs: 4000,
      observation: makeObs({ ready_state: "complete", auth_indicator: "authenticated" }),
      primaryComposerPresent: false,
      semanticComposerMatches: [
        { selector: "#prompt-textarea", isPrimary: true, present: false },
      ],
      sidebarLoading: false,
    });
    expect(driftTerminal.status).toBe("SELECTOR_DRIFT");
    expect(driftTerminal.executionAllowed).toBe(false);
    expect(driftTerminal.selectorDriftDetected).toBe(true);

    let authCalls = 0;
    const authRequired = await waitForCapabilityReady({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      probe: async () => {
        authCalls += 1;
        return {
          observation: makeObs({ auth_indicator: "login_required" }),
        };
      },
    });
    expect(authCalls).toBe(1);
    expect(authRequired.status).toBe("AUTH_REQUIRED");
    expect(authRequired.executionAllowed).toBe(false);

    const captchaUnknown = evaluateCapabilityReadiness({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      elapsedMs: 100,
      hydrationBudgetMs: 4000,
      observation: makeObs({ captcha_detected: true }),
    });
    expect(captchaUnknown.status).toBe("EFFECT_UNKNOWN");
    expect(captchaUnknown.executionAllowed).toBe(false);

    const transportUnknown = evaluateCapabilityReadiness({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      elapsedMs: 100,
      hydrationBudgetMs: 4000,
      observation: null,
    });
    expect(transportUnknown.status).toBe("EFFECT_UNKNOWN");
    expect(transportUnknown.executionAllowed).toBe(false);
  });

  test("guardRetryBeforeResubmit blocks double submission after timeout unless ABSENT_PROVEN", () => {
    const identity: TargetIdentity = {
      profile: "A0-Default-Elephant",
      service: "chatgpt",
      origin: "https://chatgpt.com",
      tabId: 537114724,
      windowId: 537114412,
    };
    const preObs = makeObs({ composer_present: true });
    const cp = createPreSubmitCheckpoint({
      operationId: "op-t03-guard",
      missionId: "GENESIS-SHF-001",
      conversationKey: "chatgpt:537114724",
      service: "chatgpt",
      identity,
      promptText: "Reply OK",
      observation: preObs,
    });

    const absentDecision = guardRetryBeforeResubmit(reconcileTurnEffect(cp, preObs));
    expect(absentDecision.allowRetry).toBe(true);
    expect(absentDecision.status).toBe("ABSENT_PROVEN");

    const unknownDecision = guardRetryBeforeResubmit(
      reconcileTurnEffect(
        cp,
        makeObs({
          turn_counts: { user: 1, assistant: 0 },
          last_user_text: "Reply OK",
          streaming_active: false,
        }),
      ),
    );
    expect(unknownDecision.allowRetry).toBe(false);
    expect(unknownDecision.status).toBe("EFFECT_UNKNOWN");

    const partialDecision = guardRetryBeforeResubmit(
      reconcileTurnEffect(
        cp,
        makeObs({
          turn_counts: { user: 1, assistant: 1 },
          last_user_text: "Reply OK",
          last_assistant_text: "O",
          last_assistant_hash: "partial-h",
          streaming_active: true,
        }),
      ),
    );
    expect(partialDecision.allowRetry).toBe(false);
    expect(partialDecision.status).toBe("PARTIAL");

    const confirmedDecision = guardRetryBeforeResubmit(
      reconcileTurnEffect(
        cp,
        makeObs({
          turn_counts: { user: 1, assistant: 1 },
          last_user_text: "Reply OK",
          last_assistant_text: "OK",
          last_assistant_hash: "final-h",
          streaming_active: false,
        }),
      ),
    );
    expect(confirmedDecision.allowRetry).toBe(false);
    expect(confirmedDecision.status).toBe("CONFIRMED");
  });

  test("transient about:blank during new tab open yields NOT_READY within hydration budget then READY", async () => {
    let clock = 0;
    let calls = 0;
    const sleeps: number[] = [];

    const snap = await waitForCapabilityReady({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      maxWaitMs: 6000,
      hydrationBudgetMs: 3000,
      nowFn: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      probe: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            observation: makeObs({
              url: "about:blank",
              origin: "",
              pathname: "",
              ready_state: "loading",
              auth_indicator: "unknown",
            }),
          };
        }
        return {
          observation: makeObs({
            url: "https://chatgpt.com/c/6b2958b1-2198-83e9-9cb3-bc2042686eaa",
            origin: "https://chatgpt.com",
            pathname: "/c/6b2958b1-2198-83e9-9cb3-bc2042686eaa",
            ready_state: "complete",
            auth_indicator: "authenticated",
            composer_present: true,
          }),
          primaryComposerPresent: false,
          semanticComposerMatches: [
            { selector: "#prompt-textarea", isPrimary: true, present: false },
            {
              selector: 'form [contenteditable="true"][role="textbox"]',
              isPrimary: false,
              present: true,
            },
          ],
        };
      },
    });

    expect(calls).toBe(2);
    expect(sleeps).toEqual([200]);
    expect(snap.status).toBe("READY");
    expect(snap.executionAllowed).toBe(true);
    expect(snap.selectorDriftDetected).toBe(true);

    const expiredBlank = evaluateCapabilityReadiness({
      service: "chatgpt",
      expectedOrigin: "https://chatgpt.com",
      elapsedMs: 4000,
      hydrationBudgetMs: 3000,
      observation: makeObs({
        url: "about:blank",
        origin: "",
        ready_state: "loading",
      }),
    });
    expect(expiredBlank.status).toBe("EFFECT_UNKNOWN");
  });
});
