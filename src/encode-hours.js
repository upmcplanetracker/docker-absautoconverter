'use strict';

/**
 * ENCODE_HOURS: the local hours in which new conversions may start.
 *
 * Format: one or more `start-end` ranges of whole hours, comma-separated,
 * e.g. `1-7` or `22-6,12-14`. `start` is inclusive and `end` exclusive, so
 * `1-7` allows starts from 01:00 to 06:59; a range may wrap past midnight
 * (`22-6`), and `0-24` is the whole day. Hours follow the container's TZ.
 */
class EncodeHours {
  /** @param {Array<[number, number]>} ranges validated [start, end) pairs */
  constructor(ranges) {
    this.ranges = ranges;
  }

  /**
   * Parse a setting value.
   * @param {string} value
   * @returns {EncodeHours}
   * @throws {Error} with a message naming the bad part
   */
  static parse(value) {
    const ranges = value.split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
      const match = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(part);
      if (!match) throw new Error(`"${part}" is not a range like "1-7"`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start > 23 || end > 24) throw new Error(`"${part}" must use hours 0-23 for the start and 0-24 for the end`);
      if (start === end) throw new Error(`"${part}" is empty (start and end are the same hour)`);
      return [start, end];
    });
    if (ranges.length === 0) throw new Error('no hour ranges given');
    return new EncodeHours(ranges);
  }

  /**
   * Whether new conversions may start at this local time.
   * @param {Date} date
   */
  contains(date) {
    const hour = date.getHours();
    return this.ranges.some(([start, end]) => (start < end
      ? hour >= start && hour < end
      : hour >= start || hour < end));
  }

  /**
   * Hours at which a range opens, for scheduling a cycle then. A range
   * starting at 0 that runs to 24 never opens (it is always open).
   * @returns {number[]}
   */
  openingHours() {
    return [...new Set(this.ranges.filter(([start, end]) => !(start === 0 && end === 24)).map(([start]) => start))];
  }

  /** e.g. "01:00-07:00, 22:00-06:00" */
  describe() {
    const hh = (h) => `${String(h).padStart(2, '0')}:00`;
    return this.ranges.map(([start, end]) => `${hh(start)}-${hh(end)}`).join(', ');
  }
}

module.exports = { EncodeHours };
