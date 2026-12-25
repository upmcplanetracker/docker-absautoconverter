'use strict';

const axios = require('axios');
const { describeError, isSafeToResend, oneLine } = require('./log');

const TITLE = 'abs-autoconverter';
/** Waits before sending again after an attempt that certainly wasn't delivered */
const RETRY_DELAYS_MS = [2000, 10000];

/**
 * Notifications through an Apprise API server (POST /notify).
 *
 * With APPRISE_URLS the targets are sent in the request (stateless
 * `/notify`); without, APPRISE_URL names a stored config (`/notify/<key>`).
 * Sending never throws: an Apprise outage must not affect conversions. An
 * attempt that can't have been delivered is repeated (RETRY_DELAYS_MS). URLs
 * are never logged, as they usually embed secrets.
 *
 * @param {{ appriseUrl: string | null, appriseUrls: string | null, httpTimeoutMs: number, dryRun?: boolean }} config
 * @param {(msg: string) => void} log
 * @param {{ post: Function }} [http] injectable for tests
 * @param {{ retryDelaysMs?: number[] }} [options]
 * @returns {((body: string, type?: 'success' | 'warning' | 'failure') => Promise<void>) & { idle: () => Promise<void> }}
 *   `idle()` resolves once everything sent so far is delivered or given up on
 */
function createNotifier(config, log, http = axios, { retryDelaysMs = RETRY_DELAYS_MS } = {}) {
  if (!config.appriseUrl || config.dryRun) return Object.assign(async () => {}, { idle: async () => {} });

  const send = async (body, type) => {
    const payload = { title: TITLE, body: oneLine(body), type };
    if (config.appriseUrls) payload.urls = config.appriseUrls;
    for (let attempt = 0; ; attempt++) {
      try {
        await http.post(config.appriseUrl, payload, { timeout: config.httpTimeoutMs, maxRedirects: 0 });
        return;
      } catch (error) {
        if (attempt >= retryDelaysMs.length || !isSafeToResend(error)) {
          log(`Warning: could not send the Apprise notification (${describeError(error)})`);
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  };

  const inFlight = new Set();
  const notify = (body, type = 'success') => {
    const sending = send(body, type).finally(() => inFlight.delete(sending));
    inFlight.add(sending);
    return sending;
  };
  return Object.assign(notify, { idle: async () => { await Promise.all(inFlight); } });
}

module.exports = { createNotifier };
