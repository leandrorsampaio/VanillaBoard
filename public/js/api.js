/**
 * API module for Vanilla Board.
 * Contains all HTTP fetch functions for communicating with the server.
 * These are pure functions that return data - state updates are handled by callers.
 */

import { attachmentMimeFor, parseSseChunk } from './utils.js';

/** Profile-scoped API base path (e.g., '/api/work') */
let apiBase = '/api';

/**
 * Sets the API base path for profile-scoped routes.
 * @param {string} alias - The profile alias
 */
export function setApiBase(alias) {
    apiBase = '/api/' + alias;
}

/**
 * Tells the page when its profile is gone from under it: renamed or deleted in
 * another tab. app.js listens and shows where to go.
 * @param {{error?: string}} body - The body of a failed answer
 */
export function reportMissingProfile(body) {
    if (body.error === 'Profile not found') window.dispatchEvent(new CustomEvent('profile-missing'));
}

/**
 * One request. Data goes as JSON; text goes as it is.
 * @param {string} method
 * @param {string} url
 * @param {Object|string} [data]
 * @returns {Promise<Response>}
 */
function send(method, url, data) {
    return fetch(url, data === undefined ? { method } : {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: typeof data === 'string' ? data : JSON.stringify(data)
    });
}

/**
 * The parsed body of an answer. Throws the server's message for anything but a
 * 2xx, so a caller's rollback runs. The error also carries `status` and
 * `body`: a 409 says what is stored now.
 * @param {Response} response
 * @returns {Promise<any>}
 */
async function parseOrThrow(response) {
    if (response.ok) return response.json();
    const body = await response.json().catch(() => ({}));
    reportMissingProfile(body);
    throw Object.assign(new Error(body.error || `Request failed (${response.status})`), { status: response.status, body });
}

/** A request whose caller has a catch: resolves to the answer, or throws. */
const call = async (method, url, data) => parseOrThrow(await send(method, url, data));

/**
 * A request whose caller has no catch: never throws. An unreachable server, or
 * an answer that is not JSON (a proxy's error page), is a failure with a
 * message to show.
 * @param {string} failure - The message when the server gives none
 * @param {string} method
 * @param {string} url
 * @param {Object} [data]
 * @returns {Promise<{ok: boolean, data?: any, error?: string, status?: number, body?: Object}>}
 */
async function attempt(failure, method, url, data) {
    try {
        const response = await send(method, url, data);
        if (response.headers.get('content-type')?.includes('json')) {
            const body = await response.json();
            if (response.ok) return { ok: true, data: body };
            // An install-wide address has other reasons to miss a profile.
            if (url.startsWith(`${apiBase}/`)) reportMissingProfile(body);
            return { ok: false, error: body.error || failure, status: response.status, body };
        }
    } catch {
        // Answered below, like an answer that is not JSON
    }
    return { ok: false, error: 'Cannot reach the server', status: 503, body: {} };
}

/** @type {{names: Set<string>, answer: Promise<Object>}|null} What was asked for in this moment. */
let asked = null;

/**
 * Reads one part of the profile. Everything asked for in the same moment (a
 * Promise.all, say) goes out as one request: a page used to make ten.
 * @param {string} part - A name the server's PROFILE_PARTS or SHARED_PARTS has
 * @returns {Promise<any>}
 */
async function readPart(part) {
    if (!asked) {
        const names = new Set();
        // Runs once the code that is asking now has finished asking.
        const answer = Promise.resolve().then(() => {
            asked = null;
            return call('GET', `${apiBase}/read?parts=${[...names]}`);
        });
        asked = { names, answer };
    }
    asked.names.add(part);
    const { parts, failed } = await asked.answer;
    if (failed.includes(part)) throw new Error(`Failed to read ${part}`);
    return parts[part];
}

/**
 * The reader's time zone, for requests where the AI needs to know which day
 * it is or a deadline is read from text. The server may run in another zone.
 * @returns {string} e.g. 'Europe/Berlin'
 */
function browserTimeZone() {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Fetches all active tasks from the server.
 * @returns {Promise<Array<Object>>} Array of task objects
 */
export function fetchTasksApi() {
    return readPart('tasks');
}

/**
 * Creates a new task via the API.
 * @param {Object} taskData - The task data to create
 * @param {string} taskData.title - Task title (required)
 * @param {string} [taskData.description] - Task description
 * @param {boolean} [taskData.priority] - Whether this is a priority task
 * @param {number} [taskData.category] - Category ID (1-6)
 * @returns {Promise<Object>} The created task object
 */
export function createTaskApi(taskData) {
    return call('POST', `${apiBase}/tasks`, taskData);
}

/**
 * Updates an existing task via the API.
 * @param {string} id - The task ID to update
 * @param {Object} taskData - The fields to update
 * @returns {Promise<Object>} The updated task object
 */
export function updateTaskApi(id, taskData) {
    return call('PUT', `${apiBase}/tasks/${id}`, taskData);
}

/**
 * Deletes a task permanently via the API.
 * @param {string} id - The task ID to delete
 * @returns {Promise<Object>} Success response
 */
export function deleteTaskApi(id) {
    return call('DELETE', `${apiBase}/tasks/${id}`);
}

/**
 * Moves a task to a different column or reorders within the same column.
 * @param {string} id - The task ID to move
 * @param {string} newStatus - Target column status (todo, wait, inprogress, done)
 * @param {number} newPosition - Zero-based position in the target column
 * @returns {Promise<Object>} The moved task object
 */
export function moveTaskApi(id, newStatus, newPosition) {
    return call('POST', `${apiBase}/tasks/${id}/move`, { newStatus, newPosition });
}

/**
 * Generates a report snapshot via the API.
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function generateReportApi() {
    return attempt('Failed to generate report', 'POST', `${apiBase}/reports/generate`, { timeZone: browserTimeZone() });
}

/**
 * Archives tasks from a specific column via the API.
 * @param {string} columnId - The column ID whose tasks should be archived
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function archiveTasksApi(columnId) {
    return attempt('Failed to archive tasks', 'POST', `${apiBase}/tasks/archive`, columnId ? { columnId } : {});
}

/**
 * Fetches all archived tasks from the server.
 * @returns {Promise<Array<Object>>} Array of archived task objects
 */
export function fetchArchivedTasksApi() {
    return readPart('archived');
}

/**
 * Restores an archived task back to the first board column.
 * @param {string} id - The archived task ID to restore
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function restoreArchivedTaskApi(id) {
    return attempt('Failed to restore task', 'POST', `${apiBase}/archived/${id}/restore`);
}

/**
 * Fetches the full profile data export bundle (tasks, archive, epics,
 * categories, notes, reports, staged tasks + the profile itself).
 * @returns {Promise<Object>} The export bundle
 */
export function fetchProfileExportApi() {
    return call('GET', `${apiBase}/export`);
}

/**
 * Fetches the list of reports: id, title and dates, without their contents.
 * @returns {Promise<Array<Object>>}
 */
export function fetchReportsApi() {
    return call('GET', `${apiBase}/reports?view=list`);
}

/**
 * Fetches one report in full.
 * @param {string} id
 * @returns {Promise<Object>}
 */
export function fetchReportApi(id) {
    return call('GET', `${apiBase}/reports/${id}`);
}

/**
 * Deletes a report via the API.
 * @param {string} id - The report ID to delete
 * @returns {Promise<Object>} Success response
 */
export function deleteReportApi(id) {
    return call('DELETE', `${apiBase}/reports/${id}`);
}

// ===========================================
// Category API Functions
// ===========================================

/**
 * Fetches all categories from the server.
 * @returns {Promise<Array<Object>>} Array of category objects
 */
export function fetchCategoriesApi() {
    return readPart('categories');
}

/**
 * Creates a new category via the API.
 * @param {Object} categoryData - The category data { name, icon }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function createCategoryApi(categoryData) {
    return attempt('Failed to create category', 'POST', `${apiBase}/categories`, categoryData);
}

/**
 * Updates an existing category via the API.
 * @param {number} id - The category ID to update
 * @param {Object} categoryData - The fields to update { name?, icon? }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function updateCategoryApi(id, categoryData) {
    return attempt('Failed to update category', 'PUT', `${apiBase}/categories/${id}`, categoryData);
}

/**
 * Deletes a category via the API.
 * @param {number} id - The category ID to delete
 * @returns {Promise<{ok: boolean, error?: string}>} Result object
 */
export function deleteCategoryApi(id) {
    return attempt('Failed to delete category', 'DELETE', `${apiBase}/categories/${id}`);
}

// ===========================================
// Epic API Functions
// ===========================================

/**
 * Fetches all epics from the server.
 * @returns {Promise<Array<Object>>} Array of epic objects
 */
export function fetchEpicsApi() {
    return readPart('epics');
}

/**
 * Creates a new epic via the API.
 * @param {Object} epicData - The epic data { name, color }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function createEpicApi(epicData) {
    return attempt('Failed to create epic', 'POST', `${apiBase}/epics`, epicData);
}

/**
 * Updates an existing epic via the API.
 * @param {string} id - The epic ID to update
 * @param {Object} epicData - The fields to update { name?, color? }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function updateEpicApi(id, epicData) {
    return attempt('Failed to update epic', 'PUT', `${apiBase}/epics/${id}`, epicData);
}

/**
 * Deletes an epic via the API.
 * @param {string} id - The epic ID to delete
 * @returns {Promise<{ok: boolean, error?: string}>} Result object
 */
export function deleteEpicApi(id) {
    return attempt('Failed to delete epic', 'DELETE', `${apiBase}/epics/${id}`);
}

// ===========================================
// Profile API Functions (use /api/profiles directly, NOT apiBase)
// ===========================================

/**
 * Fetches the install state: whether this data directory is installed, the
 * storage kind in use, and which kinds this Node can run.
 * @returns {Promise<{installed: boolean, storage: string|null,
 *                    storageKinds: Array<{id: string, available: boolean}>}>}
 */
export function fetchInstallApi() {
    return call('GET', '/api/install');
}

/**
 * Runs the first-run install: records the storage kind and creates the first profile.
 * @param {{profileName: string, storage: string}} data
 * @returns {Promise<{ok: boolean, alias?: string, error?: string, fields?: Object}>}
 *   `fields` maps a field name to its error when the server rejected the input.
 */
export async function installApi(data) {
    const { ok, data: result, error, body } = await attempt('Install failed', 'POST', '/api/install', data);
    return ok ? { ok, alias: result.alias } : { ok, error, fields: body.fields };
}

/**
 * Fetches what AI apps may do through MCP, and how to start mcp.js.
 * @returns {Promise<{access: string, levels: string[], command: string|null, script: string|null}>}
 *   `command` and `script` are null where MCP is not available (Cloudflare).
 */
export function fetchMcpApi() {
    return call('GET', '/api/mcp');
}

/**
 * Saves the MCP access level.
 * @param {string} access - One of `levels` from fetchMcpApi.
 * @returns {Promise<Object>} The same shape as fetchMcpApi.
 */
export function updateMcpApi(access) {
    return call('PUT', '/api/mcp', { access });
}

/**
 * Fetches the whole-install backup: every profile's documents and the AI
 * configuration, API key included.
 * @returns {Promise<{format: string, version: number, exportedAt: string,
 *                    appVersion: string, documents: Object}>}
 */
export function fetchBackupApi() {
    return call('GET', '/api/backup');
}

/**
 * Replaces everything in this install with a backup. The file's text goes
 * as it is — the server parses it and checks all of it before writing.
 * @param {string} text - The backup file's contents.
 * @returns {Promise<{ok: boolean, profiles?: number, error?: string}>}
 */
export async function importBackupApi(text) {
    const { ok, data, error } = await attempt('Import failed', 'POST', '/api/backup', text);
    return ok ? { ok, profiles: data.profiles } : { ok, error };
}

/**
 * Fetches all profiles together with what else the page asks for at this
 * moment. Fails when the profile in the address does not exist.
 * @returns {Promise<Array<Object>>} Array of profile objects
 */
export function fetchProfilesWithPageApi() {
    return readPart('profiles');
}

/**
 * Fetches all profiles from the server.
 * @returns {Promise<Array<Object>>} Array of profile objects
 */
export function fetchProfilesApi() {
    return call('GET', '/api/profiles');
}

/**
 * Creates a new profile via the API.
 * @param {Object} data - The profile data { name, color, letters }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function createProfileApi(data) {
    return attempt('Failed to create profile', 'POST', '/api/profiles', data);
}

/**
 * Updates an existing profile via the API.
 * @param {string} id - The profile ID to update
 * @param {Object} data - The fields to update { name?, color?, letters? }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function updateProfileApi(id, data) {
    return attempt('Failed to update profile', 'PUT', `/api/profiles/${id}`, data);
}

/**
 * Deletes a profile via the API.
 * @param {string} id - The profile ID to delete
 * @returns {Promise<{ok: boolean, error?: string}>} Result object
 */
export function deleteProfileApi(id) {
    return attempt('Failed to delete profile', 'DELETE', `/api/profiles/${id}`);
}

// ===========================================
// Column API Functions
// ===========================================

/**
 * Fetches all columns for the active profile (sorted by order).
 * @returns {Promise<Array<Object>>} Array of column objects
 */
export function fetchColumnsApi() {
    return readPart('columns');
}

/**
 * Creates a new column via the API.
 * @param {Object} data - The column data { name }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function createColumnApi(data) {
    return attempt('Failed to create column', 'POST', `${apiBase}/columns`, data);
}

/**
 * Updates a column via the API (rename / toggle hasArchive).
 * @param {string} id - The column ID to update
 * @param {Object} data - The fields to update { name?, hasArchive? }
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function updateColumnApi(id, data) {
    return attempt('Failed to update column', 'PUT', `${apiBase}/columns/${id}`, data);
}

/**
 * Saves the full reordered columns array via the API.
 * @param {Array<Object>} columns - Full columns array in new order
 * @returns {Promise<{ok: boolean, data?: Array<Object>, error?: string}>} Result object
 */
export function reorderColumnsApi(columns) {
    return attempt('Failed to reorder columns', 'PUT', `${apiBase}/columns`, { columns });
}

/**
 * Deletes a column via the API (tasks are moved to the first column).
 * @param {string} id - The column ID to delete
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>} Result object
 */
export function deleteColumnApi(id) {
    return attempt('Failed to delete column', 'DELETE', `${apiBase}/columns/${id}`);
}

// ===========================================
// AI Configuration API Functions (global — not profile-scoped)
// ===========================================

/**
 * Fetches AI configuration metadata (never returns API keys).
 * @returns {Promise<{ activeConfigId: string|null, configs: Array<Object> }>}
 */
export function fetchAiConfigApi() {
    return call('GET', '/api/ai/config');
}

/**
 * Creates a new AI config entry.
 * @param {{ name: string, provider: string, model: string, apiKey?: string, baseUrl?: string }} data
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function createAiConfigEntryApi(data) {
    return attempt('Failed to create AI config', 'POST', '/api/ai/config/entries', data);
}

/**
 * Updates an existing AI config entry.
 * @param {string} id
 * @param {{ name: string, provider: string, model: string, apiKey?: string, baseUrl?: string }} data
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function updateAiConfigEntryApi(id, data) {
    return attempt('Failed to update AI config', 'PUT', `/api/ai/config/entries/${encodeURIComponent(id)}`, data);
}

/**
 * Deletes an AI config entry.
 * @param {string} id
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function deleteAiConfigEntryApi(id) {
    return attempt('Failed to delete AI config', 'DELETE', `/api/ai/config/entries/${encodeURIComponent(id)}`);
}

/**
 * Sets the active AI config entry.
 * @param {string} configId
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function setActiveAiConfigApi(configId) {
    return attempt('Failed to set active AI config', 'PUT', '/api/ai/config/active', { configId });
}

// ===========================================
// AI Chat API Function (profile-scoped)
// ===========================================

/**
 * Sends a chat message to the AI and returns narrative + newly staged tasks.
 * @param {Array<{ role: string, content: string }>} messages - Full conversation history
 * @returns {Promise<{ok: boolean, data?: { narrative: string, tasks: Array<Object> }, error?: string}>}
 */
export function sendAiChatApi(messages, context = null, skillIds = [], mode = 'chat') {
    return attempt('AI request failed', 'POST', `${apiBase}/ai/chat`, { messages, context, skillIds, mode, timeZone: browserTimeZone() });
}

// ===========================================
// AI Staged Tasks API Functions (profile-scoped)
// ===========================================

/**
 * Fetches all staged tasks for the active profile.
 * @returns {Promise<Array<Object>>}
 */
export function fetchStagedTasksApi() {
    return readPart('ai/staged');
}

/**
 * Updates a staged task.
 * @param {string} id
 * @param {Object} data
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function updateStagedTaskApi(id, data) {
    return attempt('Failed to update staged task', 'PUT', `${apiBase}/ai/staged/${id}`, data);
}

/**
 * Deletes a staged task permanently.
 * @param {string} id
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export function deleteStagedTaskApi(id) {
    return attempt('Failed to delete staged task', 'DELETE', `${apiBase}/ai/staged/${id}`);
}

/**
 * Promotes a staged task to the backlog column.
 * Auto-creates the backlog column if none exists.
 * @param {string} id
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function promoteToBacklogApi(id) {
    return attempt('Failed to promote to backlog', 'POST', `${apiBase}/ai/staged/${id}/promote/backlog`);
}

/**
 * Promotes a staged task to the board's first column.
 * @param {string} id
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export function promoteToBoardApi(id) {
    return attempt('Failed to promote to board', 'POST', `${apiBase}/ai/staged/${id}/promote/board`);
}

/**
 * Builds the URL of a stored attachment. Used as an <img> src, an <a> href,
 * and as the fetch target for the text preview.
 * @param {string} taskId - The task the attachment belongs to
 * @param {string} attachmentId
 * @param {{download?: boolean}} [opts] - download: force a save dialog even
 *        for types the browser would otherwise render inline
 * @returns {string}
 */
export function attachmentUrl(taskId, attachmentId, { download = false } = {}) {
    return `${apiBase}/tasks/${taskId}/attachments/${attachmentId}${download ? '?download=1' : ''}`;
}

/**
 * Uploads one file to a task.
 *
 * The File is handed to fetch as the body verbatim — raw bytes, no
 * multipart/form-data and no base64. The two pieces of metadata the server
 * needs ride in headers instead: the type in Content-Type, the original
 * filename percent-encoded in X-Attachment-Name (header values are
 * ASCII-only, and filenames frequently are not).
 *
 * @param {string} taskId
 * @param {File} file
 * @returns {Promise<Object>} The created attachment record
 */
export async function uploadAttachmentApi(taskId, file) {
    const response = await fetch(`${apiBase}/tasks/${taskId}/attachments`, {
        method: 'POST',
        headers: {
            'Content-Type': attachmentMimeFor(file),
            'X-Attachment-Name': encodeURIComponent(file.name || 'attachment')
        },
        body: file
    });
    return parseOrThrow(response);
}

/**
 * Deletes one attachment from a task.
 * @param {string} taskId
 * @param {string} attachmentId
 * @returns {Promise<Object>} Success response
 */
export function deleteAttachmentApi(taskId, attachmentId) {
    return call('DELETE', `${apiBase}/tasks/${taskId}/attachments/${attachmentId}`);
}

/**
 * Reports whether the AI is usable right now — configured, known provider, key
 * present. Callers use this to degrade gracefully instead of firing a request
 * that is guaranteed to fail. Never returns the API key.
 * @returns {Promise<{available: boolean, reason?: string, message?: string,
 *                    provider?: string, model?: string, name?: string}>}
 */
export function fetchAiAvailabilityApi() {
    // Failing must not break the caller's UI — an unreachable server is just
    // another flavour of "no AI".
    return readPart('ai/availability')
        .catch(() => ({ available: false, reason: 'offline', message: 'Cannot reach the server.' }));
}

/**
 * Fetches the persisted conversation for the active profile.
 * @returns {Promise<{messages: Array<{role: string, content: string, at: string}>}>}
 */
export function fetchAiConversationApi() {
    return readPart('ai/conversation');
}

/**
 * Replaces the persisted conversation. The client owns the transcript; the
 * server only bounds its length.
 * @param {Array<{role: string, content: string}>} messages
 * @param {string[]} [skillIds]
 * @param {string} [conversationId] - The open thread. Without it the server
 *   writes to the active one, which another tab may have changed.
 * @returns {Promise<Object>}
 */
export function saveAiConversationApi(messages, skillIds, conversationId) {
    return call('PUT', `${apiBase}/ai/conversation`, { messages, skillIds, conversationId: conversationId || undefined });
}

/**
 * Clears the persisted conversation.
 * @returns {Promise<Object>}
 */
export function clearAiConversationApi() {
    return call('DELETE', `${apiBase}/ai/conversation`);
}

/**
 * Lists saved conversations, newest first, without their transcripts.
 * @returns {Promise<{activeId: string, conversations: Array<Object>}>}
 */
export function fetchAiConversationsApi() {
    return readPart('ai/conversations');
}

/**
 * Starts a new conversation and makes it active. An untouched thread is
 * reused rather than leaving a trail of empty ones.
 * @param {Array<string>} [skillIds] - Skills for the new thread.
 * @returns {Promise<Object>} The now-active conversation.
 */
export function createAiConversationApi(skillIds, mode) {
    return call('POST', `${apiBase}/ai/conversations`, { ...(skillIds ? { skillIds } : {}), ...(mode ? { mode } : {}) });
}

/**
 * Switches to a saved conversation.
 * @param {string} id
 * @returns {Promise<Object>} The conversation, transcript included.
 */
export function activateAiConversationApi(id) {
    return call('PUT', `${apiBase}/ai/conversations/${id}/activate`, {});
}

/**
 * Renames a conversation.
 * @param {string} id
 * @param {string} title
 * @returns {Promise<Object>}
 */
export function renameAiConversationApi(id, title) {
    return call('PUT', `${apiBase}/ai/conversations/${id}`, { title });
}

/**
 * Deletes a saved conversation.
 * @param {string} id
 * @returns {Promise<{ok: boolean, activeId: string}>}
 */
export function deleteAiConversationApi(id) {
    return call('DELETE', `${apiBase}/ai/conversations/${id}`);
}

/**
 * What the assistant does not know yet, computed server-side across every task
 * including the archive. Answers with the AI switched off.
 * @returns {Promise<{prefixes: Array, names: Array, epicsMissingContext: Array,
 *                    totals: Object, hasGaps: boolean}>}
 */
export function fetchInterviewDigestApi() {
    return call('GET', `${apiBase}/ai/interview/digest`);
}

/**
 * Everything the assistant knows, as Markdown — for reading and checking, as
 * opposed to the JSON file, which is the source of truth.
 * @returns {Promise<string>}
 */
export async function fetchMemoryMarkdownApi() {
    const response = await fetch(`${apiBase}/ai/memory/markdown`);
    if (!response.ok) throw new Error('Failed to render memory');
    return response.text();
}

// ===========================================
// AI Skills API (profile-scoped)
// ===========================================

/**
 * Fetches all defined skills.
 * @returns {Promise<Array<Object>>}
 */
export function fetchAiSkillsApi() {
    return readPart('ai/skills');
}

/**
 * @param {{name: string, instructions: string, alwaysOn: boolean}} data
 * @returns {Promise<Object>}
 */
export function createAiSkillApi(data) {
    return call('POST', `${apiBase}/ai/skills`, data);
}

/**
 * @param {string} id
 * @param {Object} data - Any subset of name, instructions, alwaysOn.
 * @returns {Promise<Object>}
 */
export function updateAiSkillApi(id, data) {
    return call('PUT', `${apiBase}/ai/skills/${id}`, data);
}

/**
 * @param {string} id
 * @returns {Promise<Object>}
 */
export function deleteAiSkillApi(id) {
    return call('DELETE', `${apiBase}/ai/skills/${id}`);
}

/**
 * Captures a note as a task. Deliberately does not involve the AI: this call
 * must be instant and must not fail, so the note is safe on the board before
 * anything slower is attempted.
 * @param {string} text - The raw captured line
 * @returns {Promise<Object>} The created task
 */
export function captureTaskApi(text) {
    return call('POST', `${apiBase}/capture`, { text });
}

/**
 * Asks the AI to classify a captured task (epic, category, priority, column).
 *
 * Best effort by contract: the server answers 200 with `classified: false` and
 * the untouched task when the AI is unavailable, so callers never need to treat
 * a missing classification as an error.
 * @param {string} taskId
 * @returns {Promise<{classified: boolean, reason?: string, task: Object}>}
 */
export function classifyTaskApi(taskId) {
    return call('POST', `${apiBase}/tasks/${taskId}/classify`, { timeZone: browserTimeZone() });
}

/**
 * Fetches the pending AI proposals for the active profile.
 * @returns {Promise<Array<Object>>}
 */
export function fetchProposalsApi() {
    return readPart('ai/proposals');
}

/**
 * Applies one proposal. This is the only path from the review buffer to the
 * board — nothing the AI proposes reaches a task without this call.
 *
 * A 409 means the board moved on and the proposal is now stale; the server
 * has already discarded it, so callers should drop the row rather than retry.
 * @param {string} proposalId
 * @returns {Promise<{ok: boolean, data?: Object, error?: string, stale?: boolean}>}
 */
export async function applyProposalApi(proposalId) {
    const result = await attempt('Failed to apply', 'POST', `${apiBase}/ai/proposals/${proposalId}/apply`);
    return result.ok ? result : { ...result, stale: result.status === 409 };
}

/**
 * Applies every pending proposal. Individual failures are reported rather than
 * aborting the batch.
 * @returns {Promise<{applied: number, failed: Array<{id: string, reason: string}>}>}
 */
export function applyAllProposalsApi() {
    return call('POST', `${apiBase}/ai/proposals/apply-all`);
}

/**
 * Rejects one proposal without touching the board.
 * @param {string} proposalId
 * @returns {Promise<Object>}
 */
export function rejectProposalApi(proposalId) {
    return call('DELETE', `${apiBase}/ai/proposals/${proposalId}`);
}

/**
 * Rejects every pending proposal.
 * @returns {Promise<Object>}
 */
export function rejectAllProposalsApi() {
    return call('DELETE', `${apiBase}/ai/proposals`);
}

/**
 * Fetches the assistant's memory — both approved entries and anything the AI
 * has proposed and is awaiting review.
 * @returns {Promise<Array<Object>>}
 */
export function fetchMemoriesApi() {
    return call('GET', `${apiBase}/ai/memory`);
}

/**
 * Adds a memory by hand. Approved immediately — the user wrote it.
 * @param {string} text
 * @returns {Promise<Object>}
 */
export function createMemoryApi(text, category = 'other') {
    return call('POST', `${apiBase}/ai/memory`, { text, category });
}

/**
 * Edits a memory's text and/or approves it. Approving an AI-proposed entry is
 * what allows it into a prompt.
 * @param {string} id
 * @param {{text?: string, approved?: boolean}} data
 * @returns {Promise<Object>}
 */
export function updateMemoryApi(id, data) {
    return call('PUT', `${apiBase}/ai/memory/${id}`, data);
}

/**
 * Deletes a memory.
 * @param {string} id
 * @returns {Promise<Object>}
 */
export function deleteMemoryApi(id) {
    return call('DELETE', `${apiBase}/ai/memory/${id}`);
}

/**
 * Streaming chat. Narrative text arrives token by token via `onDelta`; the
 * resolved value carries everything the buffered endpoint returns.
 *
 * Deliberately reports failure rather than throwing on a non-OK response, so
 * the caller can fall back to the buffered endpoint. Not every
 * OpenAI-compatible server streams correctly, and a broken stream should cost
 * a retry rather than the whole message.
 *
 * @param {Array<{role: string, content: string}>} messages
 * @param {Function} onDelta - Called with each text fragment as it arrives
 * @returns {Promise<{ok: boolean, data?: Object, error?: string}>}
 */
export async function sendAiChatStreamApi(messages, onDelta, context = null, skillIds = [], mode = 'chat') {
    let response;
    try {
        response = await fetch(`${apiBase}/ai/chat/stream`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages, context, skillIds, mode, timeZone: browserTimeZone() })
        });
    } catch {
        return { ok: false, error: 'Could not reach the server' };
    }

    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        return { ok: false, error: body.error || `Request failed (${response.status})` };
    }
    if (!response.body) {
        // No readable stream (very old browser, or a proxy that buffered it).
        return { ok: false, error: 'Streaming not available' };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result = null;
    let streamError = null;

    while (true) {
        // reader.read() REJECTS when the connection drops mid-stream — laptop
        // sleeps, wifi blips, server restarts. Letting that escape breaks this
        // function's stated contract of reporting failure rather than throwing,
        // and strands the caller with a permanently disabled composer.
        let chunk;
        try {
            chunk = await reader.read();
        } catch {
            // A partial reply is still worth keeping: the caller has already
            // rendered it, and silently deleting it is more alarming than
            // saying the connection dropped.
            return { ok: false, error: 'The connection dropped mid-reply', partial: true };
        }
        const { done, value } = chunk;
        if (done) break;
        // stream: true keeps multi-byte characters intact across chunks
        const parsed = parseSseChunk(buffer, decoder.decode(value, { stream: true }));
        buffer = parsed.buffer;

        for (const event of parsed.events) {
            let payload;
            try { payload = JSON.parse(event.data); } catch { continue; }

            if (event.event === 'text' && typeof payload.delta === 'string') {
                onDelta(payload.delta);
            } else if (event.event === 'done') {
                result = payload;
            } else if (event.event === 'error') {
                streamError = payload.error || 'AI provider error';
            }
        }
    }

    if (streamError) return { ok: false, error: streamError };
    if (!result) {
        // The connection closed without a `done` event — the reply is
        // incomplete, and treating it as success would store half an answer.
        return { ok: false, error: 'The response ended unexpectedly' };
    }
    return { ok: true, data: result };
}

/**
 * Asks the AI to summarise a report for a one-to-one.
 *
 * Best effort by contract: the server answers 200 with `summarised: false`
 * and the untouched report when the AI cannot help, so a report is never
 * blocked on, or damaged by, a missing model.
 * @param {string} reportId
 * @returns {Promise<{summarised: boolean, reason?: string, report: Object}>}
 */
export function summariseReportApi(reportId) {
    return call('POST', `${apiBase}/reports/${reportId}/summarise`, { timeZone: browserTimeZone() });
}
