'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { PersistError } = require('./persist');

/** How often a running instance rewrites its lock file */
const REFRESH_MS = 10 * 1000;
/** A lock that didn't change for this long has no owner (killed, power loss) */
const STALE_MS = 25 * 1000;
const POLL_MS = 1000;

/** Block this thread. Startup has nothing else to do while it waits. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Keeps two instances from using one state file: each would overwrite the
 * other's records of encodes in flight and blocked books.
 *
 * Node has no flock(), so the lock is a file, `<state file>.lock`, that its
 * owner keeps rewriting with a counter. Whether the owner lives is judged by
 * watching the file change, not by timestamps or PIDs: every container has
 * its own PIDs, and hosts sharing /data over NFS have their own clocks. A
 * clean stop removes the file; after a kill the next start waits STALE_MS
 * (acquireLocks).
 *
 * The content has a fixed length and is overwritten in place, so refreshing
 * needs no free disk space, and an NFS client sees it when it opens the file.
 */
class InstanceLock {
  /**
   * @param {string} statePath the state file to protect
   * @param {{ log: (msg: string) => void, host?: string }} options
   */
  constructor(statePath, { log, host = os.hostname() }) {
    this.statePath = statePath;
    this.path = `${statePath}.lock`;
    this.log = log;
    this.host = host;
    this.id = crypto.randomUUID();
    this.beat = 0;
    this.held = false;
    this.writeFailed = false;
  }

  content() {
    return `${JSON.stringify({ id: this.id, host: this.host, beat: String(this.beat).padStart(12, '0') })}\n`;
  }

  /** @returns {string | null} the lock file's content, null if there is none */
  read() {
    try {
      return fs.readFileSync(this.path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Take the lock if it is free. @returns {boolean} false if the file exists */
  create() {
    try {
      fs.writeFileSync(this.path, this.content(), { flag: 'wx' });
      this.held = true;
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  }

  /** Take over a lock whose owner is gone. */
  overwrite() {
    fs.writeFileSync(this.path, this.content());
    this.held = true;
  }

  inUse(content) {
    const { host } = parse(content);
    return new PersistError(`${this.statePath} is in use by another running instance${host ? ` (host ${host})` : ''}; two would overwrite each other's state. Stop it, or give this one its own /data`);
  }

  /**
   * Show that this instance lives. Call every REFRESH_MS.
   * @returns {boolean} false if another instance has taken the lock (this one
   *   was suspended for a while): stop without saving anything
   */
  refresh() {
    if (!this.held) return true;
    try {
      const content = this.read();
      this.beat++;
      if (content === null) {
        this.create();
      } else {
        const { id } = parse(content);
        if (id && id !== this.id) {
          this.held = false;
          return false;
        }
        const fd = fs.openSync(this.path, 'r+');
        try {
          fs.writeSync(fd, this.content(), 0);
        } finally {
          fs.closeSync(fd);
        }
      }
      this.writeFailed = false;
    } catch (error) {
      if (!this.writeFailed) this.log(`Warning: could not refresh ${this.path}: ${error.message}`);
      this.writeFailed = true;
    }
    return true;
  }

  /** Remove the lock file if it is this instance's. Never throws. */
  release() {
    if (!this.held) return;
    this.held = false;
    try {
      if (parse(this.read()).id === this.id) fs.unlinkSync(this.path);
    } catch {
      // The next start waits STALE_MS instead
    }
  }
}

/**
 * Take several locks, or none. Locks an earlier run left behind are watched
 * together, so startup waits STALE_MS once: longer than that, and a stop
 * request would run into the container's stop timeout.
 * @param {InstanceLock[]} locks
 * @param {{ log: (msg: string) => void, sleep?: (ms: number) => void }} options
 * @throws {PersistError} when another instance is running, or a file can't be used
 */
function acquireLocks(locks, { log, sleep = sleepSync }) {
  try {
    /** @type {Map<InstanceLock, string | null>} locks that exist → content first seen */
    const found = new Map();
    for (const lock of locks) if (!lock.create()) found.set(lock, lock.read());
    if (found.size === 0) return;

    log(`Found ${[...found.keys()].map((lock) => lock.path).join(', ')}: waiting up to ${STALE_MS / 1000}s to see whether another instance is running or an earlier one was killed`);
    for (let waited = POLL_MS; found.size > 0 && waited <= STALE_MS; waited += POLL_MS) {
      sleep(POLL_MS);
      for (const [lock, seen] of found) {
        const now = lock.read();
        if (now === null) {
          // Released meanwhile; if someone else was faster, start watching theirs
          if (lock.create()) found.delete(lock);
          else found.set(lock, lock.read());
        } else if (now !== seen) {
          throw lock.inUse(now);
        }
      }
      // Those already taken must not look abandoned to others
      if (waited % REFRESH_MS === 0) locks.forEach((lock) => lock.refresh());
    }

    if (found.size > 0) {
      for (const lock of found.keys()) lock.overwrite();
      // Another instance may have waited just as long and taken them too
      sleep(2 * POLL_MS);
      for (const lock of found.keys()) {
        const now = lock.read();
        if (parse(now).id !== lock.id) {
          lock.held = false;
          throw lock.inUse(now);
        }
      }
    }
    log('No other instance is running, continuing');
  } catch (error) {
    if (error instanceof PersistError) throw error;
    throw new PersistError(`a lock file can't be used (${error.message}); fix its permissions or remove it`);
  }
}

/**
 * @param {string | null} content
 * @returns {{ id?: string, host?: string }} empty for a torn or foreign file
 */
function parse(content) {
  try {
    return JSON.parse(content) || {};
  } catch {
    return {};
  }
}

module.exports = { InstanceLock, acquireLocks, REFRESH_MS, STALE_MS };
