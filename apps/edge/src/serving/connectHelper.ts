import {
  CONSENT_ATTEMPT_TTL_SECONDS,
  CONNECT_MESSAGE_VERSION,
  CONSENT_MESSAGE_OUTCOMES,
  CONSENT_MESSAGE_REASONS,
  HELIX_CONNECT_MESSAGE_SOURCE,
  PROVIDER_REF_MAX,
  PROVIDER_REF_PATTERN,
} from "@azx-pbc/shared";
import {
  ROUTE_CONSENT_CANCEL,
  ROUTE_CONSENT_START,
  ROUTE_CONSENT_STATUS,
} from "@azx-pbc/shared/telemetry";
import { jsonInline } from "./shim.js";

/**
 * The `window.helix.connect()` consent-popup helper — inlined into an app's HTML at
 * serve time **only when the app's manifest grants `shim.connect`** (the
 * platform does not inject JavaScript into app documents
 * unbidden). The raw platform entry (`GET /_api/connections/:ref/start` +
 * the documented message contract) stays available without the grant.
 *
 * The helper is a function, not UI, and has no automatic behavior: it does not
 * watch responses, does not open a popup on `connection_required`, and does not
 * retry anything. Every flow result is an outcome;
 * it never throws and the promise never rejects.
 *
 * It must be called inside a user gesture — that is the caller's documented
 * obligation, enforced by the browser itself: without a
 * gesture the popup blocker refuses `window.open` and the helper resolves
 * `blocked`. Helix never navigates the current tab and never
 * retries the open.
 *
 * Per call (one popup per call; concurrent calls are fully independent):
 *
 * 1. Mint an attempt correlation tag (128-bit hex — `ConsentAttemptTagSchema`'s
 *    shape) and open exactly one popup at the start route with `?attempt=`.
 * 2. Listen for the completion message and
 *    verify it before trusting it: the sender is the popup this
 *    call opened (`event.source`), `event.origin` is one of the baked-in
 *    platform origins (this app's own host for start-route terminal pages, the
 *    auth host for completion pages), the producer is Helix's message contract,
 *    and the attempt tag matches when the message carries one. Anything else —
 *    a sibling window, the vendor's page, any other origin — is discarded.
 * 3. Watch the popup and the opener. An identity provider hop can send
 *    `Cross-Origin-Opener-Policy: same-origin`, which severs `window.opener`
 *    and flips `popup.closed` true while the popup is still open, so a closed
 *    popup alone never cancels the attempt. The helper tracks opener focus
 *    (`blur`/`focus`) and visibility and, starting when the opener loses focus
 *    or the popup reports closed, queries the session-gated
 *    `GET /_api/connections/:ref/status` route (same-origin, no-store) about
 *    every 1.5 s within the five-minute attempt TTL, rechecking immediately
 *    when focus returns or the document becomes visible. `connected` proves a
 *    server-saved connection, so it acknowledges this call's own attempt
 *    (best-effort, fire-once) and resolves `connected`. Only after the opener
 *    lost and regained focus, the popup reports closed, and a short settle
 *    check still reports `not_connected` does it acknowledge the cancellation
 *    to `POST /_api/connections/attempt/cancel` (session-gated,
 *    own-attempts-only — the platform marks the attempt cancelled so a late
 *    vendor completion cannot claim it; a connection saved before the close is
 *    a connection row, out of cancel's reach) and resolve `cancelled`. Opener
 *    focus is shared by every pending call, so under a COOP-severed close at
 *    most one settled cancellation is attributed per blur/focus cycle; sibling
 *    calls stay pending and recover, complete, or time out independently. A
 *    later blur/focus cycle can attribute one additional cancellation. Without
 *    one, a sibling still close/focus/settle-eligible after another call
 *    claimed the focus generation waits for the five-minute deadline and then
 *    settles `cancelled` with its own acknowledgement. On a severed path a
 *    vendor denial or error has no message channel and so collapses to
 *    `cancelled`. When focus state is uncertain the helper never cancels
 *    prematurely; it waits for status recovery or the deadline.
 * 4. Give up after five minutes (`timeout`; the attempt is expired
 *    server-side regardless; an already eligible claimed-generation sibling
 *    settles `cancelled` at that bound).
 *
 * Listeners and timers are released and any in-flight status request is aborted
 * on every exit (message, close recovery, timeout, blocked), repeated
 * open/close cycles accumulate nothing.
 */

/** How often the helper polls the popup's `closed` flag. */
const POLL_CLOSE_MS = 250;
/** How often the COOP fallback polls the connection-status route. */
const STATUS_POLL_MS = 1500;
/** Grace period after focus returns before treating `not_connected` as a cancel. */
const SETTLE_MS = 300;

export function buildConnectScript(opts: { platformOrigins: readonly string[] }): string {
  // Baked per app: the origins a message may arrive from are this app's own
  // host (start-route pages) plus the auth host (completion pages) — the
  // receiver-verification set.
  return `(function () {
  "use strict";
  if (window.__helixConnect) return;
  window.__helixConnect = true;
  var START_TEMPLATE = ${jsonInline(ROUTE_CONSENT_START)};
  var CANCEL_PATH = ${jsonInline(ROUTE_CONSENT_CANCEL)};
  var STATUS_TEMPLATE = ${jsonInline(ROUTE_CONSENT_STATUS)};
  var MESSAGE_SOURCE = ${jsonInline(HELIX_CONNECT_MESSAGE_SOURCE)};
  var MESSAGE_VERSION = ${jsonInline(CONNECT_MESSAGE_VERSION)};
  var OUTCOMES = ${jsonInline([...CONSENT_MESSAGE_OUTCOMES])};
  var REASONS = ${jsonInline([...CONSENT_MESSAGE_REASONS])};
  var PLATFORM_ORIGINS = ${jsonInline([...opts.platformOrigins])};
  var TIMEOUT_MS = ${jsonInline(CONSENT_ATTEMPT_TTL_SECONDS * 1000)};
  var POLL_MS = ${jsonInline(POLL_CLOSE_MS)};
  var STATUS_POLL_MS = ${jsonInline(STATUS_POLL_MS)};
  var SETTLE_MS = ${jsonInline(SETTLE_MS)};
  var REF_TEST = ${jsonInline(PROVIDER_REF_PATTERN.source)};
  var REF_MAX = ${jsonInline(PROVIDER_REF_MAX)};
  var POPUP_FEATURES = ${jsonInline("popup=yes,width=520,height=680,resizable=yes,scrollbars=yes")};

  // Opener focus is shared by every pending call, while COOP makes a closed
  // popup indistinguishable from an open one. One focus return can therefore
  // account for at most one prompt cancellation; other pending calls stay
  // unsettled and recover, complete, or time out. A sibling already eligible
  // for cancellation when the generation was claimed settles at the deadline.
  var openerBlurGeneration = 0;
  var claimedCancelGeneration = -1;

  function inList(list, value) {
    for (var i = 0; i < list.length; i++) if (list[i] === value) return true;
    return false;
  }

  function newAttemptTag() {
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    var tag = "";
    for (var i = 0; i < bytes.length; i++) tag += ("0" + bytes[i].toString(16)).slice(-2);
    return tag;
  }

  function resultOf(outcome, provider, attempt, reason) {
    var result = { outcome: outcome, provider: provider };
    if (attempt !== undefined) result.attempt = attempt;
    if (reason !== undefined) result.reason = reason;
    return result;
  }

  function acknowledgeCancel(provider, attempt) {
    try {
      window.fetch(window.location.origin + CANCEL_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body: JSON.stringify({ provider: provider, attempt: attempt })
      }).catch(function () {});
    } catch (e) {
      // Best-effort by contract: the attempt's five-minute expiry bounds it.
    }
  }

  function connect(providerRef) {
    return new Promise(function (resolve) {
      try {
        // A malformed ref can never start consent (the start route would 404
        // it as a probe) — report it as the bounded unavailable outcome
        // without opening anything.
        if (
          typeof providerRef !== "string" ||
          providerRef.length > REF_MAX ||
          !(new RegExp(REF_TEST)).test(providerRef)
        ) {
          resolve(resultOf("error", String(providerRef), undefined, "provider_unavailable"));
          return;
        }

        var attempt = newAttemptTag();
        var startUrl =
          window.location.origin +
          START_TEMPLATE.replace(":ref", encodeURIComponent(providerRef)) +
          "?attempt=" +
          encodeURIComponent(attempt);
        var popup = window.open(startUrl, "_blank", POPUP_FEATURES);
        if (!popup) {
          // Blocked: control returns immediately; the app may offer another
          // explicit Connect action. No navigation, no retry.
          resolve(resultOf("blocked", providerRef));
          return;
        }

        var settled = false;
        var closePollTimer = null;
        var statusPollTimer = null;
        var settleTimer = null;
        var deadlineTimer = null;
        var popupClosed = false;
        var focusLost = false;
        var focusRegained = false;
        var settleReady = false;
        var settleNotConnected = false;
        var settleEpoch = 0;
        var statusInFlight = false;
        var statusQueued = false;
        var statusAbort = null;
        var doc = null;
        try {
          if (typeof document !== "undefined" && document) doc = document;
        } catch (e) {
          // A minimal environment without a document skips visibility tracking.
        }
        var statusUrl =
          window.location.origin +
          STATUS_TEMPLATE.replace(":ref", encodeURIComponent(providerRef));

        function release() {
          if (window.removeEventListener) {
            window.removeEventListener("message", onMessage);
            window.removeEventListener("blur", onBlur);
            window.removeEventListener("focus", onFocus);
          }
          if (doc && doc.removeEventListener) {
            doc.removeEventListener("visibilitychange", onVisibility);
          }
          if (statusAbort !== null) {
            statusAbort.abort();
            statusAbort = null;
          }
          if (closePollTimer !== null) {
            clearInterval(closePollTimer);
            closePollTimer = null;
          }
          if (statusPollTimer !== null) {
            clearInterval(statusPollTimer);
            statusPollTimer = null;
          }
          if (settleTimer !== null) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          if (deadlineTimer !== null) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
          }
        }

        function finish(result) {
          if (settled) return;
          settled = true;
          release();
          resolve(result);
        }

        function statusPoll() {
          if (settled) return;
          requestStatus(false);
        }

        function ensureStatusPolling() {
          if (settled || statusPollTimer !== null) return;
          statusPollTimer = setInterval(statusPoll, STATUS_POLL_MS);
        }

        function requestStatus(immediate) {
          if (settled) return;
          if (statusInFlight) {
            if (immediate) statusQueued = true;
            return;
          }
          if (immediate && statusPollTimer !== null) {
            // Re-anchor the periodic cadence to the immediate check.
            clearInterval(statusPollTimer);
            statusPollTimer = setInterval(statusPoll, STATUS_POLL_MS);
          }
          statusInFlight = true;
          var controller =
            typeof AbortController !== "undefined" ? new AbortController() : null;
          statusAbort = controller;
          // Only an answer requested in the current settle cycle may cancel.
          var cancelEligible = settleReady;
          var cancelEpoch = settleEpoch;
          var completed = false;
          function done() {
            if (completed) return;
            completed = true;
            if (statusAbort === controller) statusAbort = null;
            statusInFlight = false;
            if (settled) return;
            if (statusQueued) {
              statusQueued = false;
              requestStatus(true);
            }
          }

          function handleBody(body) {
            if (settled) return;
            if (body === null || typeof body !== "object" || Array.isArray(body)) return;
            var status = body.status;
            if (status === "connected") {
              // A server-saved connection is the only proof of success: this
              // call's own pending attempt is retired best-effort.
              acknowledgeCancel(providerRef, attempt);
              finish(resultOf("connected", providerRef, attempt));
              return;
            }
            if (status === "not_connected") {
              if (
                cancelEligible &&
                cancelEpoch === settleEpoch &&
                popupClosed &&
                focusLost &&
                focusRegained &&
                settleReady
              ) {
                settleNotConnected = true;
                if (claimedCancelGeneration !== openerBlurGeneration) {
                  claimedCancelGeneration = openerBlurGeneration;
                  acknowledgeCancel(providerRef, attempt);
                  finish(resultOf("cancelled", providerRef, attempt));
                }
              }
            }
            // "not_available" and unknown answers are non-decisive: stay
            // unsettled and keep polling within the attempt deadline.
          }

          try {
            var request = window.fetch(statusUrl, {
              method: "GET",
              credentials: "same-origin",
              cache: "no-store",
              signal: controller === null ? undefined : controller.signal
            });
            request.then(
              function (response) {
                if (settled || !response || response.status !== 200) {
                  done();
                  return;
                }
                var parsed;
                try {
                  parsed = response.json();
                } catch (e) {
                  done();
                  return;
                }
                try {
                  parsed.then(
                    function (body) {
                      try {
                        handleBody(body);
                      } catch (e) {
                        // A malformed status answer is non-decisive.
                      }
                      done();
                    },
                    function () {
                      done();
                    }
                  );
                } catch (e) {
                  done();
                }
              },
              function () {
                done();
              }
            );
          } catch (e) {
            done();
          }
        }

        function scheduleSettle() {
          if (settled) return;
          if (!popupClosed || !focusLost || !focusRegained || settleReady || settleTimer !== null) {
            return;
          }
          settleTimer = setTimeout(function () {
            settleTimer = null;
            if (settled) return;
            if (!popupClosed || !focusLost || !focusRegained) return;
            settleReady = true;
            requestStatus(true);
          }, SETTLE_MS);
        }

        function checkClosed() {
          if (settled) return;
          try {
            if (!popup.closed || popupClosed) return;
            popupClosed = true;
            if (closePollTimer !== null) {
              clearInterval(closePollTimer);
              closePollTimer = null;
            }
            ensureStatusPolling();
            requestStatus(true);
            scheduleSettle();
          } catch (e) {
            // Reading the closed flag cannot fail for a window we opened; stay quiet.
          }
        }

        function onBlur() {
          if (settled) return;
          openerBlurGeneration += 1;
          settleEpoch += 1;
          focusLost = true;
          focusRegained = false;
          settleReady = false;
          settleNotConnected = false;
          if (settleTimer !== null) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          ensureStatusPolling();
        }

        function onFocus() {
          if (settled) return;
          if (focusLost) {
            settleEpoch += 1;
            focusRegained = true;
            settleReady = false;
            settleNotConnected = false;
            if (settleTimer !== null) {
              clearTimeout(settleTimer);
              settleTimer = null;
            }
            scheduleSettle();
          }
          requestStatus(true);
        }

        function onVisibility() {
          if (settled) return;
          if (doc && doc.visibilityState === "visible") {
            requestStatus(true);
          }
        }

        function onMessage(event) {
          if (settled) return;
          try {
            // Receiver verification. The sender must be the
            // popup THIS call opened — a sibling window or the app's own
            // script cannot occupy event.source.
            if (!event || event.source !== popup) return;
            if (typeof event.origin !== "string" || !inList(PLATFORM_ORIGINS, event.origin)) {
              return;
            }
            var m = event.data;
            if (m === null || typeof m !== "object" || Array.isArray(m)) return;
            if (m.source !== MESSAGE_SOURCE || m.version !== MESSAGE_VERSION) return;
            if (m.provider !== providerRef) return;
            // The tag must match ours when the message carries one; the
            // sender+origin checks bind a tag-less completion page message to
            // this popup either way.
            if (m.attempt !== undefined && m.attempt !== null && m.attempt !== attempt) return;
            if (!inList(OUTCOMES, m.outcome)) return;
            // The message contract always carries reason — null unless the
            // outcome is error (ConnectOutcomeMessageSchema's refine).
            if (m.reason === undefined) return;
            if (m.outcome === "error") {
              if (m.reason !== null && !inList(REASONS, m.reason)) return;
            } else if (m.reason !== null) {
              return;
            }
            finish(
              resultOf(
                m.outcome,
                providerRef,
                m.attempt === undefined ? attempt : m.attempt,
                m.outcome === "error" && m.reason !== null ? m.reason : undefined,
              )
            );
          } catch (e) {
            // A malformed event is discarded, never thrown into the app.
          }
        }

        if (window.addEventListener) {
          window.addEventListener("message", onMessage);
          window.addEventListener("blur", onBlur);
          window.addEventListener("focus", onFocus);
        }
        if (doc && doc.addEventListener) {
          doc.addEventListener("visibilitychange", onVisibility);
        }

        closePollTimer = setInterval(checkClosed, POLL_MS);
        deadlineTimer = setTimeout(function () {
          if (
            !settled &&
            popupClosed &&
            focusLost &&
            focusRegained &&
            settleReady &&
            settleNotConnected &&
            claimedCancelGeneration === openerBlurGeneration
          ) {
            acknowledgeCancel(providerRef, attempt);
            finish(resultOf("cancelled", providerRef, attempt));
            return;
          }
          finish(resultOf("timeout", providerRef, attempt));
        }, TIMEOUT_MS);
      } catch (e) {
        // Never throws, never rejects: every flow result is an outcome.
        resolve(resultOf("error", String(providerRef), undefined, "service_unavailable"));
      }
    });
  }

  // Defensive, not cosmetic: this runs inside the app's document, and an app
  // that clobbered its own window.helix with a non-object must not break its
  // page load — the helper is ergonomics, never a load dependency.
  try {
    window.helix = window.helix || {};
    window.helix.connect = connect;
  } catch (e) {}
})();
//# sourceURL=helix/connect-helper.js
`;
}
