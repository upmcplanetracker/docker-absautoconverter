'use strict';

/** Waits before repeating a cycle Audiobookshelf didn't answer */
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

/**
 * Repeats cycles that Audiobookshelf didn't answer (it was restarting, or
 * not up yet after a reboot), so a sparse CRON_SETTING doesn't turn a short
 * outage into hours without work.
 *
 * One retry is owed at a time. A full cycle covers everything a partial one
 * (backfill, resume) does, so it replaces an owed partial one, never the
 * other way round. When the waits are used up, the schedule takes over; the
 * retry stays owed for runNow(), called when the live feed reconnects.
 */
class CycleRetry {
  /**
   * @param {{ run: (reason: string) => void, delaysMs?: number[] }} options
   *   `run` starts a cycle; it gets the partial reason, or "retry" for a full one
   */
  constructor({ run, delaysMs = RETRY_DELAYS_MS }) {
    this.run = run;
    this.delaysMs = delaysMs;
    /** Reason to run with, or null when nothing is owed */
    this.owed = null;
    this.attempts = 0;
    this.timer = null;
    /** When the timer fires (ms), or null */
    this.at = null;
  }

  /**
   * A cycle got no answer.
   * @param {string | null} partial its reason if it was a partial cycle, null for a full one
   * @returns {number | null} ms until the retry just scheduled; null if one is
   *   already waiting or the waits are used up
   */
  incomplete(partial) {
    if (!this.owed || !partial) this.owed = partial || 'retry';
    if (this.timer || this.attempts >= this.delaysMs.length) return null;
    const delay = this.delaysMs[this.attempts++];
    this.at = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.clearTimer();
      this.run(this.owed);
    }, delay);
    return delay;
  }

  /**
   * A cycle was answered.
   * @param {string | null} partial as for incomplete()
   */
  complete(partial) {
    if (partial && this.owed === 'retry') return;
    this.stop();
  }

  /**
   * Run an owed retry at once.
   * @returns {boolean} false if none is owed
   */
  runNow() {
    if (!this.owed) return false;
    this.clearTimer();
    this.attempts = 0;
    this.run(this.owed);
    return true;
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = null;
    this.at = null;
  }

  /** Forget any owed retry. */
  stop() {
    this.clearTimer();
    this.owed = null;
    this.attempts = 0;
  }
}

module.exports = { CycleRetry, RETRY_DELAYS_MS };
