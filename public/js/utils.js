/**
 * Shared utility functions for the Vanilla Board application.
 *
 * Note: server.js has its own copies of getWeekNumber and toCamelCase
 * because it runs in Node.js and cannot import ES modules from /public.
 * If you modify getWeekNumber or toCamelCase here, also update server.js.
 */

import { THEMES, AUTO_THEME_LIGHT, AUTO_THEME_DARK, TEXT_ATTACHMENT_EXTENSIONS, INLINE_ATTACHMENT_MIMES, TEMPLATE_RETRY_DELAY_MS, TEMPLATE_RETRY_MAX_MS } from './constants.js';

/** @type {Map<string, Promise<[string, string]>>} One load per component, shared by all its instances */
const templates = new Map();

/**
 * Loads a component's HTML and CSS, once for all its instances. A failed load
 * is tried again until it works, so a moment without connection does not leave
 * the component empty until the page is reloaded.
 * @param {string} name - Folder and file name in /components
 * @returns {Promise<[string, string]>} HTML and CSS; never rejects
 */
export function loadTemplate(name) {
    if (!templates.has(name)) templates.set(name, fetchTemplate(name));
    return templates.get(name);
}

async function fetchTemplate(name) {
    const load = async (type) => {
        const response = await fetch(`/components/${name}/${name}.${type}`);
        if (!response.ok) throw new Error(`${name}.${type} answered ${response.status}`);
        return response.text();
    };
    for (let wait = TEMPLATE_RETRY_DELAY_MS; ; wait = Math.min(wait * 2, TEMPLATE_RETRY_MAX_MS)) {
        try {
            return await Promise.all([load('html'), load('css')]);
        } catch (error) {
            console.error('Error loading a component, trying again:', error);
            await new Promise(resolve => setTimeout(resolve, wait));
        }
    }
}

/**
 * Gives every checklist item an id, so a tick belongs to its item and not to
 * its place in the list. An item saved before there were ids gets its position,
 * which is what its tick was stored under.
 * @param {Array<{id?: string, text: string, url?: string}>} items
 * @returns {Array<{id: string, text: string, url?: string}>}
 */
export function withChecklistIds(items) {
    return items.map((item, index) => ({ ...item, id: item.id ?? String(index) }));
}

/**
 * Escapes HTML special characters to prevent XSS attacks.
 * @param {string} text - The text to escape
 * @returns {string} The escaped HTML string
 */
export function escapeHtml(text) {
    // Quotes too: the result is also used inside attributes (value="…").
    return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
}

/**
 * Renders the small amount of Markdown a chat model actually emits.
 *
 * Models write `**bold**`, `*italic*` and `` `code` `` whether or not you ask
 * them to, and showing the asterisks raw looks broken. This is not a Markdown
 * parser and is not trying to be one — block structure (headings, tables) is
 * left as written, because the assistant's replies are short.
 *
 * Safe by construction: the text is HTML-escaped FIRST, so the only tags that
 * can reach the DOM are the ones added afterwards from a fixed set. Never
 * reorder those two steps.
 *
 * @param {string} text
 * @returns {string} HTML
 */
export function renderInlineMarkdown(text) {
    const escaped = escapeHtml(text);

    // Code spans are lifted out before emphasis runs and put back after.
    // Formatting them first is not enough: the later passes would still match
    // asterisks *inside* the code, so `a**b**c` came back bolded.
    const codeSpans = [];
    const withoutCode = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
        codeSpans.push(code);
        return `\u0000${codeSpans.length - 1}\u0000`;
    });

    return withoutCode
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        // Single asterisks only when they wrap a word — avoids mangling a bare
        // `*` used as a bullet at the start of a line.
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>')
        .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codeSpans[Number(i)]}</code>`);
}

/**
 * Reads a stored date. A bare `YYYY-MM-DD` is a calendar day and is never
 * shifted: `new Date()` would read it as UTC midnight, which is the day before
 * in the Americas. Anything else is a moment.
 * @param {string} value
 * @returns {Date} Local midnight for a bare day; Invalid Date for no date
 */
export function toDate(value) {
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value ?? NaN);
}

/**
 * The calendar day of a stored date, in the reader's own time zone.
 * @param {string} value
 * @returns {string} YYYY-MM-DD, or '' when it is not a date
 */
export function localDay(value) {
    const date = toDate(value);
    return isNaN(date) ? '' : toDatetimeLocalValue(date).slice(0, 10);
}

/**
 * Runs `fn` when the person comes back to this page: its tab is shown again, or
 * the Back button brings the page out of the browser's memory as it was left.
 * @param {Function} fn
 */
export function onReturn(fn) {
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') fn();
    });
    window.addEventListener('pageshow', (e) => { if (e.persisted) fn(); });
}

/**
 * Moves what this browser keeps for a profile (`{alias}:…` in localStorage: the
 * checklist, the theme, the General settings) to the profile's new alias.
 * Whatever an older profile left under that alias goes away.
 * @param {string} oldAlias
 * @param {string} newAlias
 */
export function moveProfileSettings(oldAlias, newAlias) {
    const keysOf = (alias) => Object.keys(localStorage).filter(key => key.startsWith(`${alias}:`));
    keysOf(newAlias).forEach(key => localStorage.removeItem(key));
    for (const key of keysOf(oldAlias)) {
        localStorage.setItem(newAlias + key.slice(oldAlias.length), localStorage.getItem(key));
        localStorage.removeItem(key);
    }
}

/**
 * Calculates the ISO week number for a given date.
 * @param {Date} date - The date to get the week number for
 * @returns {number} The ISO week number (1-53)
 */
export function getWeekNumber(date) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

/**
 * Converts a string to camelCase.
 * Used for epic alias generation.
 * @param {string} str - The string to convert
 * @returns {string} camelCase version
 */
export function toCamelCase(str) {
    return str
        .replace(/[^a-zA-Z0-9\s]/g, '')
        .split(/\s+/)
        .filter(w => w.length > 0)
        .map((word, i) => i === 0
            ? word.toLowerCase()
            : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        )
        .join('');
}

/**
 * Converts a Date object to the value format required by <input type="datetime-local">.
 * Uses LOCAL time (not UTC).
 * @param {Date} date
 * @returns {string} e.g. "2026-03-01T08:00"
 */
export function toDatetimeLocalValue(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Returns a human-readable relative time string for an ISO datetime.
 * Positive diff (future): "in 2d 3h" / "in 45m"
 * Negative diff (past):   "expired 4h ago" / "expired 2d ago"
 * @param {string} isoString - ISO 8601 datetime
 * @returns {string}
 */
export function formatRelativeTime(isoString) {
    const diffMs = new Date(isoString) - new Date();
    const past = diffMs < 0;
    const abs = Math.abs(diffMs);

    const totalMinutes = Math.floor(abs / 60000);
    const totalHours   = Math.floor(abs / 3600000);
    const totalDays    = Math.floor(abs / 86400000);

    let label;
    if (abs < 60000) {
        label = 'just now';
    } else if (abs < 3600000) {
        label = `${totalMinutes}m`;
    } else if (abs < 86400000) {
        const remainingMins = totalMinutes % 60;
        label = remainingMins > 0 ? `${totalHours}h ${remainingMins}m` : `${totalHours}h`;
    } else {
        const remainingHours = totalHours % 24;
        label = remainingHours > 0 ? `${totalDays}d ${remainingHours}h` : `${totalDays}d`;
    }

    return past ? `expired ${label} ago` : `in ${label}`;
}

/**
 * Returns the urgency level of a deadline based on configurable hour thresholds.
 * @param {string} isoString - ISO 8601 deadline datetime
 * @param {number[]} thresholds - [urgentHours, warningHours]
 * @returns {'overdue'|'urgent'|'warning'|'upcoming'}
 */
export function getDeadlineLevel(isoString, thresholds) {
    const diffHours = (new Date(isoString) - new Date()) / 3600000;
    if (diffHours <= 0)             return 'overdue';
    if (diffHours <= thresholds[0]) return 'urgent';
    if (diffHours <= thresholds[1]) return 'warning';
    return 'upcoming';
}

/* ============================================================================
 * Theme — profile-scoped, flat named themes.
 *
 * A theme is a single appearance (see constants.js THEMES); it simply IS light
 * or dark. Stored per profile at localStorage `${alias}:theme` as a theme id
 * (e.g. 'light' | 'paper' | 'dark') OR 'auto'. 'auto' (the default when unset)
 * follows the OS `prefers-color-scheme`, mapping to AUTO_THEME_LIGHT/DARK. The
 * resolved theme id is applied as `data-theme` on <html>; the matching
 * `[data-theme="<id>"]` token block does the rest (id 'light' = base :root).
 *
 * Source of truth for this logic. The inline bootstrap in index.html duplicates
 * only the *resolve* step (read key → explicit id, else fall back to OS) because
 * it must run before ES modules load to avoid a flash of the wrong theme.
 * ========================================================================== */

/** The theme object for an id, or null. */
export function getThemeById(id) {
    return THEMES.find(t => t.id === id) || null;
}

/** A theme id's appearance ('light' | 'dark'); defaults to 'light' for unknowns. */
export function getThemeAppearance(id) {
    return getThemeById(id)?.appearance || 'light';
}

/** The default theme id for an appearance — used by the rail light/dark toggle. */
export function defaultThemeFor(appearance) {
    return appearance === 'dark' ? AUTO_THEME_DARK : AUTO_THEME_LIGHT;
}

/** Reads a profile's stored theme choice. Returns a theme id or 'auto'. */
export function getStoredTheme(alias) {
    try {
        return localStorage.getItem(`${alias}:theme`) || 'auto';
    } catch (e) {
        return 'auto';
    }
}

/** Whether the OS currently prefers a dark colour scheme. */
export function systemPrefersDark() {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

/** Resolves a stored value (theme id or 'auto') to a concrete theme id. */
export function resolveTheme(value) {
    if (value && value !== 'auto' && getThemeById(value)) return value;
    return systemPrefersDark() ? AUTO_THEME_DARK : AUTO_THEME_LIGHT;
}

/**
 * Applies the given profile's resolved theme to <html> and fires a
 * `themechanged` event on document so live UI (e.g. the rail toggle) can sync.
 * Returns the resolved theme id.
 */
export function applyTheme(alias) {
    const id = resolveTheme(getStoredTheme(alias));
    document.documentElement.setAttribute('data-theme', id);
    document.dispatchEvent(new CustomEvent('themechanged', {
        detail: { theme: id, appearance: getThemeAppearance(id) }
    }));
    return id;
}

/** Persists a theme choice (theme id or 'auto') for a profile and applies it. */
export function setStoredTheme(alias, value) {
    try {
        localStorage.setItem(`${alias}:theme`, value);
    } catch (e) { /* private mode — still apply below */ }
    return applyTheme(alias);
}

// ===========================================
// Attachments
// ===========================================

/**
 * Formats a byte count for display next to a filename.
 * @param {number} bytes
 * @returns {string} e.g. "184 KB", "1.4 MB"
 */
export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Decides the Content-Type to declare when uploading a file.
 * Browsers leave `File.type` empty for most code files, so an extension in
 * TEXT_ATTACHMENT_EXTENSIONS wins over whatever the OS reported — that's what
 * makes a pasted snippet previewable instead of an opaque download.
 * @param {File} file
 * @returns {string} A MIME type suitable for the upload's Content-Type header.
 */
export function attachmentMimeFor(file) {
    const name = (file.name || '').toLowerCase();
    const dot = name.lastIndexOf('.');
    const ext = dot === -1 ? '' : name.slice(dot);
    if (ext && TEXT_ATTACHMENT_EXTENSIONS.includes(ext)) return 'text/plain';
    return file.type || 'application/octet-stream';
}

/**
 * Whether an attachment can be shown in the in-app viewer.
 * @param {{mime: string}} attachment
 * @returns {boolean}
 */
export function isViewableAttachment(attachment) {
    return INLINE_ATTACHMENT_MIMES.includes(attachment?.mime);
}

// ===========================================
// Server-sent events
// ===========================================

/**
 * Incrementally splits a server-sent-event stream into complete events.
 *
 * A network chunk can end anywhere — mid-line, mid-event — so the tail of an
 * incomplete line is returned in `buffer` and prepended to the next chunk.
 * Getting this wrong silently truncates the model's output, which is why it
 * lives in one place with its own tests.
 *
 * NOTE: server.js has its own copy, because Node cannot import ES modules
 * from /public. This file is the source of truth — change both together.
 *
 * @param {string} buffer - Leftover text from the previous chunk
 * @param {string} chunk - Newly decoded text
 * @returns {{events: Array<{event: string|null, data: string}>, buffer: string}}
 */
export function parseSseChunk(buffer, chunk) {
    const text = buffer + chunk;
    // Events are separated by a blank line. Tolerate CRLF as well as LF.
    const parts = text.split(/\r?\n\r?\n/);
    const remainder = parts.pop();   // possibly incomplete — keep for next time

    const events = [];
    for (const part of parts) {
        if (!part.trim()) continue;
        let eventName = null;
        const dataLines = [];
        for (const line of part.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            // Comment lines (":" prefixed) and unknown fields are ignored.
        }
        if (dataLines.length > 0) {
            events.push({ event: eventName, data: dataLines.join('\n') });
        }
    }
    return { events, buffer: remainder };
}
