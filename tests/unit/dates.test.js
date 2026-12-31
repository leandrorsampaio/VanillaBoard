/**
 * Unit tests for dates: moments are stored, and whoever shows one turns it into
 * a day in the reader's zone. A bare YYYY-MM-DD is a day and is never shifted.
 *
 * The browser half (public/js/utils.js, dashboard-page.js) follows the zone of
 * the process, so each test sets TZ. The server half (lib/dates.js) is told.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { zoneOf, dayIn, deadlineMoment } = require('../../lib/dates');

const page = (file) => import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', file)).href);
const ZONES = ['America/Sao_Paulo', 'UTC', 'Europe/Berlin', 'Pacific/Auckland'];

describe('dates in the browser', () => {
    const realZone = process.env.TZ;
    after(() => {
        if (realZone === undefined) delete process.env.TZ;
        else process.env.TZ = realZone;
    });

    it('never shifts a bare day, in any zone', async () => {
        const { toDate, localDay } = await page('utils.js');
        for (const zone of ZONES) {
            process.env.TZ = zone;
            assert.strictEqual(toDate('2026-03-09').getDate(), 9, zone);
            assert.strictEqual(localDay('2026-03-09'), '2026-03-09', zone);
        }
    });

    it('shows a moment as the day it was for the reader', async () => {
        const { localDay } = await page('utils.js');
        const days = ZONES.map(zone => {
            process.env.TZ = zone;
            return localDay('2026-03-09T23:30:00.000Z');
        });
        assert.deepStrictEqual(days, ['2026-03-09', '2026-03-09', '2026-03-10', '2026-03-10']);
    });

    it('gives nothing for a missing or broken date', async () => {
        const { toDate, localDay } = await page('utils.js');
        for (const value of [undefined, null, '', 'soon']) {
            assert.ok(isNaN(toDate(value)), String(value));
            assert.strictEqual(localDay(value), '');
        }
    });

    it('counts Monday to Sunday as this week, across New Year', async () => {
        const { isThisWeek } = await page('dashboard-page.js');
        process.env.TZ = 'Europe/Berlin';
        const friday = new Date(2027, 0, 1, 12);
        assert.strictEqual(isThisWeek('2026-12-28', friday), true);
        assert.strictEqual(isThisWeek('2027-01-03', friday), true);
        assert.strictEqual(isThisWeek('2026-12-27', friday), false);
        assert.strictEqual(isThisWeek('2027-01-04', friday), false);
        // Both in a week 52 or 53 of the same calendar year
        assert.strictEqual(isThisWeek('2026-01-01', new Date(2026, 11, 31, 12)), false);
    });
});

describe('dates on the server', () => {
    it('takes a zone name, and falls back to its own zone', () => {
        const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
        assert.strictEqual(zoneOf('Europe/Berlin'), 'Europe/Berlin');
        for (const bad of [undefined, null, '', 'nonsense', 5, {}]) assert.strictEqual(zoneOf(bad), own);
    });

    it('knows the day in a zone, and leaves a bare day alone', () => {
        const at = '2026-03-10T01:00:00.000Z';
        assert.strictEqual(dayIn(at, 'America/Sao_Paulo'), '2026-03-09');
        assert.strictEqual(dayIn(at, 'Europe/Berlin'), '2026-03-10');
        assert.strictEqual(dayIn('2026-03-09', 'Pacific/Auckland'), '2026-03-09');
        assert.strictEqual(dayIn('soon', 'UTC'), '');
        assert.strictEqual(dayIn(undefined, 'UTC'), '');
    });

    it('reads a deadline without an offset in the given zone', () => {
        for (const [zone, text, want] of [
            ['America/Sao_Paulo', '2026-03-20', '2026-03-21T02:59:00.000Z'],
            ['Europe/Berlin', '2026-03-20T17:00:00', '2026-03-20T16:00:00.000Z'],
            // The clocks go forward on 29 March: the offset is that day's, not today's
            ['Europe/Berlin', '2026-03-29', '2026-03-29T21:59:00.000Z'],
            ['Europe/Berlin', '2026-03-29T00:30', '2026-03-28T23:30:00.000Z'],
            ['Europe/Berlin', '2026-03-20T17:00:00Z', '2026-03-20T17:00:00.000Z'],
            ['Europe/Berlin', '2026-03-20T17:00:00-03:00', '2026-03-20T20:00:00.000Z']
        ]) assert.strictEqual(deadlineMoment(text, zone), want, `${text} in ${zone}`);
        assert.strictEqual(deadlineMoment('soon', 'UTC'), null);
    });
});
