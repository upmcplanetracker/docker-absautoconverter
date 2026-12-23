'use strict';

const fs = require('fs');
const nodePath = require('path');

/**
 * Shared JSON persistence for the state files in /data.
 *
 * Writes are atomic and durable: temp file, fsync, rename, fsync of the
 * directory, so neither a kill mid-write nor a power loss can leave a
 * truncated or empty file. The save before the last is kept as `<path>.bak`.
 * A file that can't be parsed (a hand edit gone wrong) is moved aside to
 * `<path>.corrupt-<ts>` and replaced by that previous save. A file that
 * exists but can't be *read* (permissions, I/O error) is not touched: that
 * raises a PersistError, because starting with empty state would silently
 * redo work the file records.
 */

/** A state file exists but can't be read, or a state path can't be written. */
class PersistError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PersistError';
  }
}

/**
 * Rename a state file out of the way so it is kept for inspection.
 * @throws {PersistError} when that fails (e.g. the file itself is a bind
 *   mount): carrying on would overwrite it with empty state
 * @param {string} path
 * @param {string} suffix e.g. "corrupt" → `<path>.corrupt-<ts>`
 * @param {string} reason why, for the log line
 * @param {(msg: string) => void} log
 * @param {string} label human-readable name used in log lines
 * @param {string} [next] what happens now, for the log line
 */
function moveAside(path, suffix, reason, log, label, next = 'starting fresh') {
  const aside = `${path}.${suffix}-${Date.now()}`;
  try {
    fs.renameSync(path, aside);
    log(`WARNING: ${label} ${path} ${reason}; moved to ${aside}, ${next}`);
  } catch (renameError) {
    throw new PersistError(`${label} ${path} ${reason} and could not be moved aside (${renameError.message}); mount its directory rather than the file, or remove it`);
  }
}

/**
 * Read a JSON object from disk.
 * @param {string | null} path file to read; null disables persistence
 * @param {(msg: string) => void} log
 * @param {string} label human-readable name used in log lines (e.g. "failure file")
 * @returns {object | null} the parsed object, or null if there is no file,
 *   persistence is disabled, or the file was unparseable (and moved aside)
 *   with no previous save to fall back to
 * @throws {PersistError} when the file exists but can't be read
 */
function loadJson(path, log, label) {
  if (!path) return null;
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new PersistError(`${label} ${path} exists but can't be read (${error.message}); fix its permissions or remove it`);
  }
  try {
    return parseObject(text);
  } catch (error) {
    const previous = loadPrevious(path);
    moveAside(path, 'corrupt', `is unreadable (${error.message})`, log, label, previous ? 'using the previous save' : undefined);
    // Back in place at once: a missing file means "start fresh" next time
    if (previous) saveJsonAtomic(path, previous, log, label);
    return previous;
  }
}

/**
 * @param {string} text
 * @returns {object}
 * @throws {Error} when it isn't a JSON object
 */
function parseObject(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not a JSON object');
  return data;
}

/**
 * The save kept by keepPrevious(). At most one save behind, which only means
 * judging the latest piece of work again.
 * @param {string} path the state file, not the backup
 * @returns {object | null} null when there is none or it is unusable too
 */
function loadPrevious(path) {
  try {
    return parseObject(fs.readFileSync(`${path}.bak`, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Keep the current state file as `<path>.bak` before it is replaced. A hard
 * link, so it costs no copy; filesystems without links get a copy. Best
 * effort: a missing backup must not stop a save.
 * @param {string} path
 */
function keepPrevious(path) {
  const backup = `${path}.bak`;
  try {
    fs.rmSync(backup, { force: true });
    fs.linkSync(path, backup);
  } catch (error) {
    if (error.code === 'ENOENT') return; // first save
    try { fs.copyFileSync(path, backup); } catch { /* best effort */ }
  }
}

/**
 * fsync a directory so a rename inside it survives a power loss. Some
 * filesystems refuse to open or sync a directory; that only weakens
 * durability, so errors are ignored.
 * @param {string} dir
 */
function syncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Best effort
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Write a whole buffer. A single write(2) may write fewer bytes than asked
 * (a nearly full disk); renaming such a file into place would replace good
 * state with truncated JSON, so keep writing until done and treat a write
 * that makes no progress as an error.
 * @param {number} fd
 * @param {Buffer} buffer
 * @throws {Error} when the data can't be written in full
 */
function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!(written > 0)) throw new Error(`short write (${offset} of ${buffer.length} bytes)`);
    offset += written;
  }
}

/**
 * Write a JSON object atomically. Errors are logged, never thrown: losing a
 * state write must not abort a conversion cycle.
 * @param {string | null} path file to write; null disables persistence
 * @param {object} data
 * @param {(msg: string) => void} log
 * @param {string} label human-readable name used in log lines (e.g. "failure counts")
 * @param {{ durable?: boolean }} [options] durable (default true) fsyncs the
 *   data and the directory and keeps the previous save as `<path>.bak`; turn
 *   it off for throwaway files on tmpfs
 * @returns {boolean} true if the file was written
 */
function saveJsonAtomic(path, data, log, label, { durable = true } = {}) {
  if (!path) return false;
  const tmp = `${path}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    writeAll(fd, Buffer.from(JSON.stringify(data, null, 2), 'utf8'));
    if (durable) fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (durable) keepPrevious(path);
    fs.renameSync(tmp, path);
    if (durable) syncDir(nodePath.dirname(path));
    return true;
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already failing */ }
    }
    log(`Warning: failed to save ${label} to ${path}: ${error.message}`);
    return false;
  }
}

/**
 * Prove a state path can be written before relying on it: creates and
 * removes a probe file next to it, and checks an existing path is a file
 * that is readable and writable. Catches a /data that isn't mounted on a read-only root, a
 * wrong owner, or an SELinux denial at startup instead of on every save.
 * @param {string} path
 * @param {string} label name of the setting, for the error
 * @throws {PersistError}
 */
function assertWritable(path, label) {
  const probe = `${path}.probe-${process.pid}`;
  try {
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    if (fs.existsSync(path)) {
      // A directory passes the access check, but every later write to it fails
      if (fs.statSync(path).isDirectory()) throw new Error('it is a directory, not a file');
      fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK);
    }
  } catch (error) {
    throw new PersistError(`${label} ${path} is not writable (${error.message}); mount a writable directory there (owned by uid 1000) or unset ${label}`);
  }
}

module.exports = { loadJson, saveJsonAtomic, moveAside, assertWritable, PersistError };
