'use strict';

const { formatDuration } = require('./log');

/** How long Audiobookshelf may be silent before it is reported; an update or reboot takes less */
const ALERT_AFTER_MS = 5 * 60 * 1000;

/**
 * Reports, once per outage, that Audiobookshelf refuses the API token or
 * doesn't answer, and once more when that is over. A refusal is reported at
 * once, silence after ALERT_AFTER_MS.
 *
 * Fed by the outcome of every cycle (update), plus the live feed losing its
 * connection (suspect), which can be hours before the next cycle.
 */
class OutageAlert {
  /**
   * @param {{
   *   notify: (body: string, type: string) => void,
   *   log: (msg: string) => void,
   *   onRecovered?: (kind: 'refused' | 'unreachable') => void,
   *   alertAfterMs?: number,
   *   clock?: () => number,
   * }} options `clock` is monotonic ms, so clock steps don't count
   */
  constructor({ notify, log, onRecovered = () => {}, alertAfterMs = ALERT_AFTER_MS, clock = () => performance.now() }) {
    this.notify = notify;
    this.log = log;
    this.onRecovered = onRecovered;
    this.alertAfterMs = alertAfterMs;
    this.clock = clock;
    /** When the current silence began, or null */
    this.since = null;
    /** @type {{ kind: 'refused' | 'unreachable', admin: boolean } | null} what has been reported */
    this.open = null;
  }

  /** The live feed lost its connection: silence counts from now. */
  suspect() {
    if (this.since === null) this.since = this.clock();
  }

  /** The live feed is back: an unreported silence is over. */
  unsuspect() {
    this.since = null;
  }

  /**
   * Take in how a cycle went.
   * @param {{ kind: 'refused' | 'unreachable', admin: boolean, detail: string } | null} outage
   *   null when ABS answered; `admin`: refused was a request only admins may make
   * @param {boolean} adminOk whether ABS accepted such a request in this cycle
   */
  update(outage, adminOk) {
    if (!outage) return this.answered(adminOk);
    if (outage.kind === 'refused') {
      this.since = null;
      if (this.open && this.open.kind === 'refused') return undefined;
      return this.report(outage, `Audiobookshelf refuses the API token (${outage.detail}). Nothing is converted until TOKEN is a valid token of an admin user`);
    }
    this.suspect();
    const silentMs = this.clock() - this.since;
    if (this.open || silentMs < this.alertAfterMs) return undefined;
    return this.report(outage, `Audiobookshelf has not answered for ${formatDuration(silentMs)} (${outage.detail}). Nothing is converted until it does`);
  }

  report({ kind, admin }, message) {
    this.open = { kind, admin };
    this.log(`WARNING: ${message}`);
    this.notify(message, 'failure');
  }

  answered(adminOk) {
    this.since = null;
    // A token of a non-admin user can read; only an admin request proves it is fixed
    if (!this.open || (this.open.admin && !adminOk)) return;
    const { kind } = this.open;
    this.open = null;
    const message = kind === 'refused' ? 'Audiobookshelf accepts the API token again' : 'Audiobookshelf is answering again';
    this.log(message);
    this.notify(message, 'success');
    this.onRecovered(kind);
  }
}

module.exports = { OutageAlert, ALERT_AFTER_MS };
