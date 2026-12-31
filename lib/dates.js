/**
 * Dates — the few places where the server has to know which day it is.
 *
 * The rule for the whole app: store moments, not days. Whoever shows a moment
 * turns it into a day, in the reader's own zone. A bare `YYYY-MM-DD` is a
 * calendar day and is never shifted.
 *
 * The server only needs a day for the assistant ("today", a deadline without an
 * offset) and for a report's title. The browser sends its zone name for those,
 * because the server may well run in UTC. A name, not an offset: an offset
 * would be an hour out for a date after the next clock change.
 */

/**
 * @param {*} name - What a browser sent, e.g. 'Europe/Berlin'.
 * @returns {string} That zone, or this machine's when it is missing or unknown.
 */
function zoneOf(name) {
    if (typeof name === 'string' && name) {
        try {
            return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
        } catch { /* not a zone */ }
    }
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The clock on the wall in `zone` at a moment, written as if it were UTC (epoch ms). */
function wallClock(at, zone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric'
    }).formatToParts(at).map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/**
 * @param {Date|string|number} value - A moment, or a bare day (returned as it is).
 * @param {string} zone
 * @returns {string} The calendar day in `zone`, YYYY-MM-DD; '' when it is not a date.
 */
function dayIn(value, zone) {
    if (isBareDay(value)) return value;
    const at = new Date(value ?? NaN).getTime();
    return isNaN(at) ? '' : new Date(wallClock(at, zone)).toISOString().slice(0, 10);
}

/** Log entries were bare UTC days up to 2.70; since then they are moments. */
const isBareDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);

/**
 * A model's deadline as an ISO moment. Without an offset it is wall time in
 * `zone`; a bare day runs to its end (23:59), as in lib/mcp-tools.js.
 * @param {string} text
 * @param {string} zone
 * @returns {string|null} null when it is not a date.
 */
function deadlineMoment(text, zone) {
    const local = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(text.trim());
    const at = Date.parse(local ? `${local[1]}T${local[2] || '23:59'}:00Z` : text);
    if (isNaN(at)) return null;
    if (!local) return new Date(at).toISOString();
    // The offset depends on the moment being looked for, so correct it once.
    const offset = (moment) => wallClock(moment, zone) - moment;
    return new Date(at - offset(at - offset(at))).toISOString();
}

module.exports = { zoneOf, dayIn, isBareDay, deadlineMoment };
