'use strict';

const axios = require('axios');
const { describeError } = require('./log');

const TITLE = 'abs-autoconverter';

/**
 * Notifications through an Apprise API server (POST /notify).
 *
 * With APPRISE_URLS the targets are sent in the request (stateless
 * `/notify`); without, APPRISE_URL names a stored config (`/notify/<key>`).
 * Sending never throws: an Apprise outage must not affect conversions. URLs
 * are never logged, as they usually embed secrets.
 *
 * @param {{ appriseUrl: string | null, appriseUrls: string | null, httpTimeoutMs: number, dryRun?: boolean }} config
 * @param {(msg: string) => void} log
 * @param {{ post: Function }} [http] injectable for tests
 * @returns {(body: string, type?: 'success' | 'warning' | 'failure') => Promise<void>}
 */
function createNotifier(config, log, http = axios) {
  if (!config.appriseUrl || config.dryRun) return async () => {};
  return async (body, type = 'success') => {
    const payload = { title: TITLE, body, type };
    if (config.appriseUrls) payload.urls = config.appriseUrls;
    try {
      await http.post(config.appriseUrl, payload, { timeout: config.httpTimeoutMs, maxRedirects: 0 });
    } catch (error) {
      log(`Warning: could not send the Apprise notification (${describeError(error)})`);
    }
  };
}

module.exports = { createNotifier };
