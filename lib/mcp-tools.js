/**
 * MCP tools — what an AI app may do with the board, at which access level.
 *
 * Every tool goes through the board's HTTP API with the injected
 * `api(method, path, body)`, so the server's validation and locks apply. The
 * access level is read from the board on every list and call, and no tool can
 * change it. No tool reads or changes AI provider settings or keys.
 */

const { isBareDay } = require('./dates');

const LEVELS = ['off', 'read', 'daily', 'full'];

/** Source of truth: /public/js/constants.js (STORY_POINTS) */
const STORY_POINTS = [1, 2, 3, 5, 8, 13, 21, 34, 100];

/** Source of truth: /public/js/constants.js (EPIC_COLORS) */
const COLORS = [
    ['Ruby Red', '#E74C3C'], ['Coral', '#FF6F61'], ['Tangerine', '#E67E22'], ['Amber', '#F5A623'],
    ['Sunflower', '#F1C40F'], ['Lime', '#A8D84E'], ['Emerald', '#2ECC71'], ['Jade', '#00B894'],
    ['Teal', '#1ABC9C'], ['Cyan', '#00CEC9'], ['Sky Blue', '#54A0FF'], ['Ocean', '#2E86DE'],
    ['Royal Blue', '#3742FA'], ['Indigo', '#5758BB'], ['Purple', '#8E44AD'], ['Orchid', '#B24BDB'],
    ['Magenta', '#E84393'], ['Rose', '#FD79A8'], ['Slate', '#636E72'], ['Charcoal', '#2D3436']
].map(([name, hex]) => ({ name, hex }));

/** Some of the icons in /public/components/svg-icon/svg-icon.js, for categories. */
const ICONS = [
    'inbox', 'code-slash', 'chat-text', 'bookmark-star', 'list-check', 'check2-square', 'star', 'flag',
    'folder', 'heart', 'house', 'key', 'lamp', 'layers', 'lightning', 'envelope', 'gear', 'box-seam',
    'cup-hot', 'feather', 'paperclip', 'pin-angle', 'rocket-takeoff', 'umbrella', 'globe-americas'
];

const NOTES_MAX = 10000;

/** A problem to tell the model in plain words. `status` is set for API answers. */
class ToolError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

// ----- Dates -----

const pad = (n) => String(n).padStart(2, '0');

/** @param {Date|string} value @returns {string} The local calendar day, YYYY-MM-DD. A bare day stays that day. */
function localDay(value) {
    if (isBareDay(value)) return value;
    const d = new Date(value);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Turns YYYY-MM-DD into an ISO datetime at a local time of that day. */
function dayToIso(text, field, hours, minutes) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    const date = match && new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hours, minutes);
    if (!date || localDay(date) !== text) {
        throw new ToolError(`${field} must be a real date written as YYYY-MM-DD, not "${text}".`);
    }
    return date.toISOString();
}

// A deadline runs to the end of its day; a snooze ends in the morning, as the app's presets do.
const deadlineIso = (text) => (text ? dayToIso(text, 'deadline', 23, 59) : null);
const snoozeIso = (text) => (text ? dayToIso(text, 'snooze_until', 8, 0) : null);

// ----- Lookups -----

/**
 * The item a reference points at: its id, or else its exact name in any case.
 * Refuses one that is the id of one item and the name of another: built-in
 * columns keep ids like `done` whatever they are renamed to.
 * @param {Array<Object>} items
 * @param {string|number} ref
 * @param {string} what - For the message, e.g. 'column'.
 * @param {string} [key='name'] - The field that holds the name.
 * @returns {Object}
 */
function pick(items, ref, what, key = 'name') {
    const byId = items.find(item => String(item.id) === String(ref));
    const wanted = String(ref).trim().toLowerCase();
    const named = items.filter(item => String(item[key]).trim().toLowerCase() === wanted);
    const other = byId && named.find(item => item !== byId);
    if (other) {
        throw new ToolError(`"${ref}" could be two ${what} entries. Use "${byId[key]}" for the one with that id, or "${other.id}" for the one with that name.`);
    }
    if (byId) return byId;
    if (named.length === 1) return named[0];
    if (named.length > 1) {
        throw new ToolError(`More than one ${what} is called "${ref}". Use an id: ${named.map(i => i.id).join(', ')}.`);
    }
    const known = items.map(item => `"${item[key]}" (${item.id})`).join(', ');
    throw new ToolError(`No ${what} "${ref}". There is: ${known || 'none'}.`);
}

/** @returns {Object} The item with exactly this id. */
function byId(items, id, what) {
    const found = items.find(item => item.id === id);
    if (!found) throw new ToolError(`No ${what} with id "${id}".`);
    return found;
}

/** An API path from its parts, each encoded. "." and ".." would walk up the path. */
function apiPath(...parts) {
    return '/api/' + parts.map(part => {
        const text = String(part);
        if (!text || text === '.' || text === '..') throw new ToolError(`"${text}" is not a valid id.`);
        return encodeURIComponent(text);
    }).join('/');
}

function colorHex(ref) {
    const wanted = ref.trim().toLowerCase();
    const color = COLORS.find(c => c.name.toLowerCase() === wanted || c.hex.toLowerCase() === wanted);
    if (!color) throw new ToolError(`No color "${ref}". Choose one of: ${COLORS.map(c => c.name).join(', ')}.`);
    return color.hex;
}

const colorName = (hex) => COLORS.find(c => c.hex === hex)?.name || hex;

/** The first palette color nothing in `items` has. */
function freeColor(items) {
    const used = new Set(items.map(item => item.color));
    return (COLORS.find(c => !used.has(c.hex)) || COLORS[0]).hex;
}

/** Initials for a profile avatar that no other profile has. */
function freeLetters(name, profiles) {
    const used = new Set(profiles.map(p => p.letters));
    const words = name.toUpperCase().match(/[A-Z]+/g) || [];
    const first = (words.length > 1 ? words[0][0] + words[1][0] : words.join('').slice(0, 2)) || 'P';
    const spare = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(letter => first[0] + letter);
    return [first, ...spare].find(letters => !used.has(letters)) || first;
}

/** Keeps the fields that are set. */
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));

// ----- What a model sees of the board -----

/**
 * Loads one profile's lists, and the lookups a task needs, in one request.
 * @param {Object} ctx
 * @param {string|number} [ref] - Profile id or name
 * @param {...string} more - Other parts the tool needs, such as 'tasks'; they are in `parts`
 * @returns {Promise<Object>}
 */
async function loadBoard(ctx, ref, ...more) {
    const profiles = await ctx.api('GET', '/api/profiles');
    let profile;
    if (ref !== undefined) profile = pick(profiles, ref, 'profile');
    else if (profiles.length === 1) profile = profiles[0];
    else throw new ToolError(`Say which profile: ${profiles.map(p => `"${p.name}"`).join(', ')}.`);
    const url = (...parts) => apiPath(profile.alias, ...parts);
    const { parts, failed } = await ctx.api('GET', `${url('read')}?parts=${['columns', 'categories', 'epics', ...more]}`);
    if (failed.length) throw new ToolError(`The board could not read: ${failed.join(', ')}.`);
    const { columns, categories, epics } = parts;
    return {
        profiles, profile, url, parts, columns, categories, epics,
        columnMap: new Map(columns.map(c => [c.id, c])),
        categoryMap: new Map(categories.map(c => [c.id, c.name])),
        epicMap: new Map(epics.map(e => [e.id, e.name])),
        backlog: columns.find(c => c.isBacklog)
    };
}

/**
 * Overdue as the dashboard counts it: past the deadline, on a board column that is not a done column.
 * @returns {boolean}
 */
function isOverdue(task, board, now) {
    const column = board.columnMap.get(task.status);
    return Boolean(column && !column.isBacklog && !column.hasArchive && task.deadline && new Date(task.deadline) < now);
}

const isSnoozed = (task, now) => Boolean(task.snoozeUntil && new Date(task.snoozeUntil) > now);

function taskView(task, board, now) {
    return defined({
        id: task.id,
        title: task.title,
        column: task.status === 'archived' ? 'archived' : board.columnMap.get(task.status)?.name || task.status,
        category: board.categoryMap.get(task.category || 1) || task.categoryName || 'Non categorized',
        epic: board.epicMap.get(task.epicId),
        priority: task.priority || undefined,
        points: task.points ?? undefined,
        deadline: task.deadline ? localDay(task.deadline) : undefined,
        overdue: isOverdue(task, board, now) || undefined,
        snoozed_until: isSnoozed(task, now) ? localDay(task.snoozeUntil) : undefined
    });
}

/** The fields of a task that create and update share, resolved to API values. */
function taskFields(args, board) {
    let epicId;
    if (args.epic !== undefined) epicId = args.epic ? pick(board.epics, args.epic, 'epic').id : null;
    return defined({
        title: args.title,
        description: args.description,
        priority: args.priority,
        category: args.category === undefined ? undefined : pick(board.categories, args.category, 'category').id,
        epicId,
        points: args.points,
        deadline: args.deadline === undefined ? undefined : deadlineIso(args.deadline),
        snoozeUntil: args.snooze_until === undefined ? undefined : snoozeIso(args.snooze_until)
    });
}

// ----- Schemas -----

const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = (description, extra) => ({ type: 'string', description, ...extra });
const flag = (description) => ({ type: 'boolean', description });
const ref = (description) => ({ type: ['string', 'integer'], description });

const PROFILE = ref('Profile id or name. Leave out when there is only one profile.');
const inProfile = (properties, required) => object({ profile: PROFILE, ...properties }, required);

const TASK_FIELDS = {
    title: text('Up to 200 characters.', { minLength: 1, maxLength: 200 }),
    description: text('Up to 2000 characters.', { maxLength: 2000 }),
    category: ref('Category id or name.'),
    epic: { type: ['string', 'null'], description: 'Epic id or name; null for none.' },
    priority: flag('Marked as a priority.'),
    points: { type: ['integer', 'null'], enum: [...STORY_POINTS, null], description: 'Story points; 100 means too big to size; null for none.' },
    deadline: { type: ['string', 'null'], description: 'YYYY-MM-DD; null for none.' },
    snooze_until: { type: ['string', 'null'], description: 'YYYY-MM-DD, hidden until that morning; null to wake it.' }
};

/**
 * Checks arguments against a tool's schema. Only the keywords used above.
 * @param {*} value
 * @param {Object} schema
 * @param {string} at - Name of the value, for the message.
 */
function check(value, schema, at) {
    const types = [].concat(schema.type);
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (!types.includes(actual) && !(types.includes('integer') && Number.isInteger(value))) {
        throw new ToolError(`${at || 'arguments'} must be ${types.join(' or ')}.`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
        throw new ToolError(`${at} must be one of: ${schema.enum.join(', ')}.`);
    }
    if (actual === 'string') {
        if (value.trim().length < (schema.minLength || 0)) throw new ToolError(`${at} must not be empty.`);
        if (value.length > schema.maxLength) throw new ToolError(`${at} must be ${schema.maxLength} characters or less.`);
    }
    if (actual === 'number' && (value < schema.minimum || value > schema.maximum)) {
        throw new ToolError(`${at} must be from ${schema.minimum} to ${schema.maximum}.`);
    }
    if (actual === 'array') {
        if (value.length < schema.minItems || value.length > schema.maxItems) {
            throw new ToolError(`${at} must hold ${schema.minItems} to ${schema.maxItems} items.`);
        }
        value.forEach((item, i) => check(item, schema.items, `${at}[${i}]`));
    }
    if (actual === 'object') {
        const inside = at ? `${at}.` : '';
        for (const [key, item] of Object.entries(value)) {
            if (!Object.hasOwn(schema.properties, key)) {
                throw new ToolError(`Unknown field "${inside}${key}". Allowed: ${Object.keys(schema.properties).join(', ') || 'none'}.`);
            }
            check(item, schema.properties[key], inside + key);
        }
        for (const key of schema.required) {
            if (value[key] === undefined) throw new ToolError(`${inside}${key} is required.`);
        }
    }
}

// ----- The tools -----
// { name, level, risky, description, inputSchema, run(args, ctx) }
// run() resolves to an object (sent as JSON) or a sentence.

const read = (name, description, inputSchema, run) => ({ name, level: 'read', description, inputSchema, run });
const daily = (name, description, inputSchema, run) => ({ name, level: 'daily', description, inputSchema, run });
const full = (name, description, inputSchema, run) => ({ name, level: 'full', description, inputSchema, run });
const risky = (name, description, inputSchema, run) => ({ ...full(name, `${description} A safety copy is made first.`, inputSchema, run), risky: true });

const TOOLS = [
    read('get_overview', 'The profiles and, for one profile, its columns, categories, epics, task counts and today\'s date. Call this first.',
        inProfile({}), async (args, ctx) => {
            const profiles = await ctx.api('GET', '/api/profiles');
            const overview = {
                today: localDay(ctx.now()),
                profiles: profiles.map(p => defined({ id: p.id, name: p.name, letters: p.letters, color: colorName(p.color), default: p.isDefault || undefined }))
            };
            if (args.profile === undefined && profiles.length > 1) return overview;

            const board = await loadBoard(ctx, args.profile, 'tasks', 'archived');
            const { tasks, archived } = board.parts;
            const now = ctx.now();
            const tally = (field) => tasks.reduce((map, t) => map.set(t[field], (map.get(t[field]) || 0) + 1), new Map());
            const perColumn = tally('status');
            const perCategory = tally('category');
            const perEpic = tally('epicId');
            const onBoard = tasks.filter(t => board.columnMap.has(t.status) && !board.columnMap.get(t.status).isBacklog);
            return {
                ...overview,
                profile: board.profile.name,
                columns: board.columns.map(c => defined({ id: c.id, name: c.name, tasks: perColumn.get(c.id) || 0, backlog: c.isBacklog || undefined, has_archive: c.hasArchive || undefined, celebrate: c.celebrate || undefined })),
                categories: board.categories.map(c => ({ id: c.id, name: c.name, icon: c.icon, tasks: perCategory.get(c.id) || 0 })),
                epics: board.epics.map(e => defined({ id: e.id, name: e.name, color: colorName(e.color), stakeholder: e.stakeholder || undefined, cadence: e.cadence || undefined, expectations: e.expectations || undefined, tasks: perEpic.get(e.id) || 0 })),
                counts: {
                    on_board: onBoard.length,
                    backlog: tasks.length - onBoard.length,
                    priority: onBoard.filter(t => t.priority).length,
                    overdue: tasks.filter(t => isOverdue(t, board, now)).length,
                    snoozed: tasks.filter(t => isSnoozed(t, now)).length,
                    archived: archived.length
                }
            };
        }),

    read('search_tasks', 'Find tasks; every filter given must match. Returns the total and up to `limit` tasks, without descriptions (use get_task).',
        inProfile({
            text: text('Words to look for in title or description.'),
            column: ref('Column id or name. The backlog is a column.'),
            category: ref('Category id or name.'),
            epic: ref('Epic id or name.'),
            priority: flag('Only priority tasks (true) or only the others (false).'),
            overdue: flag('Past the deadline, not in the backlog and not in a done column.'),
            due_before: text('YYYY-MM-DD; deadline earlier than this day.'),
            snoozed: flag('Only snoozed tasks (true) or only awake ones (false).'),
            archived: flag('Search the archive instead of the active tasks.'),
            limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 50.' }
        }), async (args, ctx) => {
            const list = args.archived ? 'archived' : 'tasks';
            const board = await loadBoard(ctx, args.profile, list);
            if (args.archived && args.column !== undefined) throw new ToolError('Archived tasks have no column. Leave column out.');
            const column = args.column === undefined ? null : pick(board.columns, args.column, 'column').id;
            const category = args.category === undefined ? null : pick(board.categories, args.category, 'category').id;
            const epic = args.epic === undefined ? null : pick(board.epics, args.epic, 'epic').id;
            if (args.due_before !== undefined) dayToIso(args.due_before, 'due_before', 0, 0);
            const words = args.text?.toLowerCase();
            const now = ctx.now();
            const found = board.parts[list].filter(t =>
                (!words || `${t.title}\n${t.description || ''}`.toLowerCase().includes(words))
                && (column === null || t.status === column)
                && (category === null || (t.category || 1) === category)
                && (epic === null || t.epicId === epic)
                && (args.priority === undefined || Boolean(t.priority) === args.priority)
                && (args.overdue === undefined || isOverdue(t, board, now) === args.overdue)
                && (args.due_before === undefined || (t.deadline && localDay(t.deadline) < args.due_before))
                && (args.snoozed === undefined || isSnoozed(t, now) === args.snoozed));
            const order = (t) => board.columnMap.get(t.status)?.order ?? 0;
            found.sort(args.archived
                ? (a, b) => String(b.archivedDate || '').localeCompare(String(a.archivedDate || ''))
                : (a, b) => order(a) - order(b) || a.position - b.position);
            return { total: found.length, tasks: found.slice(0, args.limit || 50).map(t => taskView(t, board, now)) };
        }),

    read('get_task', 'One task in full, active or archived: description, history and attachment names.',
        inProfile({ id: text('Task id.') }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile, 'tasks', 'archived');
            let task = board.parts.tasks.find(t => t.id === args.id);
            if (!task) task = byId(board.parts.archived, args.id, 'task');
            return {
                ...taskView(task, board, ctx.now()),
                description: task.description || '',
                created: task.createdDate ? localDay(task.createdDate) : undefined,
                history: (task.log || []).map(entry => ({ ...entry, date: localDay(entry.date) })),
                attachments: (task.attachments || []).map(a => ({ name: a.name, bytes: a.size }))
            };
        }),

    read('get_notes', 'The profile\'s notes, as plain text.', inProfile({}), async (args, ctx) => {
        const board = await loadBoard(ctx, args.profile, 'notes');
        return { notes: board.parts.notes.content || '' };
    }),

    read('list_reports', 'The saved reports: id, title and date.', inProfile({}), async (args, ctx) => {
        const board = await loadBoard(ctx, args.profile);
        const reports = await ctx.api('GET', `${board.url('reports')}?view=list`);
        return { reports: reports.map(r => ({ id: r.id, title: r.title, generated: r.generatedDate, dates: r.dateRange })) };
    }),

    read('get_report', 'One report: its summary, notes, and the titles of what was completed, advanced, created or needs attention.', inProfile({
        id: text('Report id.'),
        full: flag('Also the title of every task that was on the board, and descriptions of the work. Can be very long.')
    }, ['id']), async (args, ctx) => {
        const board = await loadBoard(ctx, args.profile);
        const report = await ctx.api('GET', board.url('reports', args.id));
        if (args.full) return report;
        const { content, activity, ...rest } = report;
        if (!activity) return { ...rest, note: 'An old report that lists only the board of that time. Ask again with full: true to see it.' };
        const titles = (tasks) => tasks.map(({ id, title, epicName }) => defined({ id, title, epic: epicName || undefined }));
        return { ...rest, activity: Object.fromEntries(Object.entries(activity).map(([name, tasks]) => [name, titles(tasks)])) };
    }),

    daily('create_tasks', 'Add 1 to 20 tasks. Without a column a task goes to the first column that is not the backlog.',
        inProfile({
            tasks: {
                type: 'array', minItems: 1, maxItems: 20,
                items: object({ ...TASK_FIELDS, column: ref('Column id or name.') }, ['title'])
            }
        }, ['tasks']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const first = board.columns.find(c => !c.isBacklog);
            // Every name and date is checked before the first task is made.
            const bodies = args.tasks.map(task => ({
                ...taskFields(task, board),
                status: task.column === undefined ? first.id : pick(board.columns, task.column, 'column').id
            }));
            const made = [];
            for (const body of bodies) {
                try {
                    made.push(taskView(await ctx.api('POST', board.url('tasks'), body), board, ctx.now()));
                } catch (error) {
                    const done = made.length ? made.map(t => `"${t.title}" (${t.id})`).join(', ') : 'none';
                    throw new ToolError(`Task ${made.length + 1} of ${bodies.length}, "${body.title}", failed: ${error.message} `
                        + `Created before it: ${done}. It and the tasks after it were not created.`);
                }
            }
            return { created: made };
        }),

    daily('update_task', 'Change fields of an active task. To change its column use move_task.',
        inProfile({ id: text('Task id.'), ...TASK_FIELDS }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile, 'tasks');
            const body = taskFields(args, board);
            if (!Object.keys(body).length) throw new ToolError('Nothing to change: give at least one field.');
            byId(board.parts.tasks, args.id, 'active task');
            return { updated: taskView(await ctx.api('PUT', board.url('tasks', args.id), body), board, ctx.now()) };
        }),

    daily('move_task', 'Move a task to a column, or to another place in its column.',
        inProfile({
            id: text('Task id.'),
            column: ref('Column id or name.'),
            position: { type: 'integer', minimum: 0, maximum: 100000, description: '0 is the top. Leave out for the bottom.' }
        }, ['id', 'column']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile, 'tasks');
            const column = pick(board.columns, args.column, 'column');
            const tasks = board.parts.tasks;
            byId(tasks, args.id, 'active task');
            const others = tasks.filter(t => t.status === column.id && t.id !== args.id).length;
            const moved = await ctx.api('POST', board.url('tasks', args.id, 'move'),
                { newStatus: column.id, newPosition: Math.min(args.position ?? others, others) });
            return { moved: taskView(moved, board, ctx.now()) };
        }),

    daily('restore_archived_task', 'Put an archived task back at the top of the first column.',
        inProfile({ id: text('Task id.') }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile, 'archived');
            byId(board.parts.archived, args.id, 'archived task');
            const { task } = await ctx.api('POST', board.url('archived', args.id, 'restore'), {});
            return { restored: taskView(task, board, ctx.now()) };
        }),

    daily('write_notes', 'Add to the profile\'s notes, or replace them all. Replacing makes a safety copy first.',
        inProfile({
            content: text('Plain text.', { maxLength: NOTES_MAX }),
            mode: text('append adds a new line at the end; replace overwrites everything.', { enum: ['append', 'replace'] })
        }, ['content', 'mode']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            if (args.mode === 'replace') {
                return ctx.risky(async () => {
                    await ctx.api('POST', board.url('notes'), { content: args.content });
                    return 'Notes replaced.';
                });
            }
            const append = async () => {
                const base = (await ctx.api('GET', board.url('notes'))).content || '';
                const content = base ? `${base.replace(/\n$/, '')}\n${args.content}` : args.content;
                if (content.length > NOTES_MAX) {
                    throw new ToolError(`The notes would be ${content.length} characters; the limit is ${NOTES_MAX}. Nothing was changed.`);
                }
                await ctx.api('POST', board.url('notes'), { content, base });
                return 'Added to the notes.';
            };
            try {
                return await append();
            } catch (error) {
                if (error.status !== 409) throw error;
                return append();   // the person typed in between: read again, once
            }
        }),

    daily('create_report', 'Make a report of the work since the last report. No AI summary is written.',
        inProfile({ title: text('Default: the week and its dates.', { minLength: 1, maxLength: 200 }) }), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            let report = await ctx.api('POST', board.url('reports', 'generate'), {});
            if (args.title) {
                try {
                    report = await ctx.api('PUT', board.url('reports', report.id), { title: args.title });
                } catch (error) {
                    throw new ToolError(`The report was made (id ${report.id}) but not renamed: ${error.message}`);
                }
            }
            return { id: report.id, title: report.title, completed: report.activity.completed.map(t => t.title) };
        }),

    daily('update_report', 'Rename a report.',
        inProfile({ id: text('Report id.'), title: text('New title.', { minLength: 1, maxLength: 200 }) }, ['id', 'title']),
        async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            byId(await ctx.api('GET', `${board.url('reports')}?view=list`), args.id, 'report');
            const report = await ctx.api('PUT', board.url('reports', args.id), { title: args.title });
            return { id: report.id, title: report.title };
        }),

    full('save_column', 'Create a column (no id) or change one (with id).',
        inProfile({
            id: ref('Column to change: id or name. Leave out to create.'),
            name: text('Column name.', { minLength: 1, maxLength: 200 }),
            has_archive: flag('The column has an Archive button and counts as done.'),
            celebrate: flag('Confetti when a task arrives.')
        }), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const body = defined({ name: args.name, hasArchive: args.has_archive, celebrate: args.celebrate });
            if (args.id !== undefined) {
                const column = pick(board.columns, args.id, 'column');
                return { saved: await ctx.api('PUT', board.url('columns', column.id), body) };
            }
            if (!args.name) throw new ToolError('A new column needs a name.');
            let column = await ctx.api('POST', board.url('columns'), { name: args.name });
            if (args.has_archive !== undefined || args.celebrate !== undefined) {
                try {
                    column = await ctx.api('PUT', board.url('columns', column.id), body);
                } catch (error) {
                    throw new ToolError(`The column was created (id ${column.id}) but its settings were not: ${error.message}`);
                }
            }
            return { saved: column };
        }),

    full('reorder_columns', 'Set the left-to-right order of the columns.',
        inProfile({
            columns: { type: 'array', minItems: 1, maxItems: 15, items: ref('Column id or name.'), description: 'Every board column once, in the new order. The backlog may be left out.' }
        }, ['columns']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const order = args.columns.map(c => pick(board.columns, c, 'column'));
            if (new Set(order).size !== order.length) throw new ToolError('A column is listed twice.');
            const missing = board.columns.filter(c => !order.includes(c) && !c.isBacklog);
            if (missing.length) throw new ToolError(`Also list: ${missing.map(c => `"${c.name}"`).join(', ')}.`);
            if (board.backlog && !order.includes(board.backlog)) order.push(board.backlog);
            const saved = await ctx.api('PUT', board.url('columns'), { columns: order.map(c => ({ id: c.id })) });
            return { columns: saved.map(c => c.name) };
        }),

    full('save_category', 'Create a category (no id) or change one (with id).',
        inProfile({
            id: ref('Category to change: id or name. Leave out to create.'),
            name: text('Category name.', { minLength: 1, maxLength: 200 }),
            icon: text('Icon.', { enum: ICONS })
        }), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const body = defined({ name: args.name, icon: args.icon });
            if (args.id !== undefined) {
                const category = pick(board.categories, args.id, 'category');
                return { saved: await ctx.api('PUT', board.url('categories', category.id), body) };
            }
            if (!args.name) throw new ToolError('A new category needs a name.');
            return { saved: await ctx.api('POST', board.url('categories'), { icon: 'inbox', ...body }) };
        }),

    full('save_epic', 'Create an epic (no id) or change one (with id). No two epics share a color.',
        inProfile({
            id: ref('Epic to change: id or name. Leave out to create.'),
            name: text('Epic name.', { minLength: 1, maxLength: 200 }),
            color: text(`One of: ${COLORS.map(c => c.name).join(', ')}. A free one is picked for a new epic.`),
            stakeholder: text('Who asks about it.', { maxLength: 500 }),
            cadence: text('How often.', { maxLength: 500 }),
            expectations: text('What they expect.', { maxLength: 500 })
        }), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const body = defined({
                name: args.name, color: args.color === undefined ? undefined : colorHex(args.color),
                stakeholder: args.stakeholder, cadence: args.cadence, expectations: args.expectations
            });
            let saved;
            if (args.id !== undefined) {
                saved = await ctx.api('PUT', board.url('epics', pick(board.epics, args.id, 'epic').id), body);
            } else {
                if (!args.name) throw new ToolError('A new epic needs a name.');
                saved = await ctx.api('POST', board.url('epics'), { color: freeColor(board.epics), ...body });
            }
            return { saved: { ...saved, color: colorName(saved.color) } };
        }),

    full('save_profile', 'Create a profile, a separate board (no id), or change one (with id).',
        object({
            id: ref('Profile to change: id or name. Leave out to create.'),
            name: text('Profile name.', { minLength: 1, maxLength: 200 }),
            color: text(`One of: ${COLORS.map(c => c.name).join(', ')}.`),
            letters: text('1 to 3 letters for the avatar.', { minLength: 1, maxLength: 3 }),
            make_default: flag('true makes it the profile the app opens.')
        }), async (args, ctx) => {
            const profiles = await ctx.api('GET', '/api/profiles');
            const body = defined({
                name: args.name,
                color: args.color === undefined ? undefined : colorHex(args.color),
                letters: args.letters?.toUpperCase()
            });
            const view = (p) => ({ saved: { id: p.id, name: p.name, letters: p.letters, color: colorName(p.color), default: Boolean(p.isDefault) } });
            if (args.id !== undefined) {
                const profile = pick(profiles, args.id, 'profile');
                if (args.make_default) body.isDefault = true;
                return view(await ctx.api('PUT', apiPath('profiles', profile.id), body));
            }
            if (!args.name) throw new ToolError('A new profile needs a name.');
            let created = await ctx.api('POST', '/api/profiles', {
                color: freeColor(profiles), letters: freeLetters(args.name, profiles), ...body
            });
            if (args.make_default) {
                try {
                    created = await ctx.api('PUT', apiPath('profiles', created.id), { isDefault: true });
                } catch (error) {
                    throw new ToolError(`The profile was created (id ${created.id}) but not made the default: ${error.message}`);
                }
            }
            return view(created);
        }),

    risky('delete_task', 'Delete an active task for good, with its attached files (files are not in safety copies).',
        inProfile({ id: text('Task id.') }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile, 'tasks');
            const task = byId(board.parts.tasks, args.id, 'active task');
            return ctx.risky(async () => {
                await ctx.api('DELETE', board.url('tasks', task.id));
                return `Deleted task "${task.title}".`;
            });
        }),

    risky('delete_report', 'Delete a report.', inProfile({ id: text('Report id.') }, ['id']), async (args, ctx) => {
        const board = await loadBoard(ctx, args.profile);
        const report = byId(await ctx.api('GET', `${board.url('reports')}?view=list`), args.id, 'report');
        return ctx.risky(async () => {
            await ctx.api('DELETE', board.url('reports', report.id));
            return `Deleted report "${report.title}".`;
        });
    }),

    risky('archive_column', 'Move every task in a column to the archive.',
        inProfile({ column: ref('Column id or name.') }, ['column']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile, 'tasks');
            const column = pick(board.columns, args.column, 'column');
            const tasks = board.parts.tasks;
            if (!tasks.some(t => t.status === column.id)) throw new ToolError(`"${column.name}" has no tasks to archive.`);
            return ctx.risky(async () => {
                const { archivedCount } = await ctx.api('POST', board.url('tasks', 'archive'), { columnId: column.id });
                return `Archived ${archivedCount} task(s) from "${column.name}".`;
            });
        }),

    risky('delete_column', 'Delete a column; its tasks move to the first board column.',
        inProfile({ id: ref('Column id or name.') }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const column = pick(board.columns, args.id, 'column');
            if (column.isBacklog) throw new ToolError('The backlog column cannot be deleted.');
            if (board.columns.filter(c => !c.isBacklog).length === 1) throw new ToolError('The last board column cannot be deleted.');
            return ctx.risky(async () => {
                const done = await ctx.api('DELETE', board.url('columns', column.id));
                return `Deleted column "${column.name}"; ${done.movedCount} task(s) moved to "${done.defaultColumnName}".`;
            });
        }),

    risky('delete_category', 'Delete a category; its active tasks become "Non categorized".',
        inProfile({ id: ref('Category id or name.') }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const category = pick(board.categories, args.id, 'category');
            if (category.id === 1) throw new ToolError('The default category cannot be deleted.');
            return ctx.risky(async () => {
                await ctx.api('DELETE', board.url('categories', category.id));
                return `Deleted category "${category.name}".`;
            });
        }),

    risky('delete_epic', 'Delete an epic; its tasks stay, without an epic.',
        inProfile({ id: ref('Epic id or name.') }, ['id']), async (args, ctx) => {
            const board = await loadBoard(ctx, args.profile);
            const epic = pick(board.epics, args.id, 'epic');
            return ctx.risky(async () => {
                await ctx.api('DELETE', board.url('epics', epic.id));
                return `Deleted epic "${epic.name}".`;
            });
        }),

    risky('delete_profile', 'Delete a whole profile: its tasks, archive, reports, notes and attached files (files are not in safety copies).',
        object({ id: ref('Profile id or name.') }, ['id']), async (args, ctx) => {
            const profiles = await ctx.api('GET', '/api/profiles');
            const profile = pick(profiles, args.id, 'profile');
            if (profiles.length === 1) throw new ToolError('The last profile cannot be deleted.');
            return ctx.risky(async () => {
                await ctx.api('DELETE', apiPath('profiles', profile.id));
                return `Deleted profile "${profile.name}".`;
            });
        }),

    risky('restore_safety_copy', 'Replace EVERY profile with what a safety copy holds. Changes made since are lost; attached files are not restored.',
        object({ name: text('Name from list_safety_copies.') }, ['name']), async (args, ctx) => {
            const copies = await ctx.api('GET', '/api/backup/safety-copies');
            if (!copies.some(c => c.name === args.name)) throw new ToolError(`No safety copy called "${args.name}". See list_safety_copies.`);
            // The board makes the safety copy itself here, after it has read this
            // one: a copy made before that could push the wanted one out.
            await ctx.api('POST', apiPath('backup', 'safety-copies', args.name, 'restore'), {});
            const [before] = await ctx.api('GET', '/api/backup/safety-copies');
            return `Restored the safety copy ${args.name}. Safety copy made first: ${before.name}`;
        }),

    full('list_safety_copies', 'The safety copies of the whole board, newest first.', object({}), async (args, ctx) => ({
        copies: await ctx.api('GET', '/api/backup/safety-copies')
    }))
];

const READ_ONLY = new Set([...TOOLS.filter(t => t.level === 'read').map(t => t.name), 'list_safety_copies']);

/** What tools/list says about one tool. */
const describe = ({ name, description, inputSchema, risky: isRisky }) => ({
    name,
    description,
    inputSchema,
    annotations: {
        readOnlyHint: READ_ONLY.has(name),
        // Replacing the notes is the one daily call that can lose text.
        destructiveHint: Boolean(isRisky) || name === 'write_notes',
        openWorldHint: false
    }
});

/**
 * @param {(method: string, path: string, body?: Object) => Promise<*>} api - Resolves to
 *   the parsed answer, or throws a ToolError in plain words.
 * @param {Object} [options]
 * @param {() => Date} [options.now]
 * @returns {{has: Function, list: Function, call: Function}}
 */
function createTools(api, { now = () => new Date() } = {}) {
    const byName = new Map(TOOLS.map(tool => [tool.name, tool]));
    const allows = (level, tool) => LEVELS.indexOf(level) >= LEVELS.indexOf(tool.level);

    /** The access level, asked every time. Anything unexpected refuses. */
    async function access() {
        const answer = await api('GET', '/api/mcp');
        if (!LEVELS.includes(answer?.access)) throw new ToolError('The board did not say what AI apps may do, so nothing is allowed.');
        return answer.access;
    }

    /** Makes a safety copy, then does the risky thing, and names the copy. */
    async function risky(action) {
        let copy;
        try {
            copy = await api('POST', '/api/backup/safety-copy', {});
        } catch (error) {
            throw new ToolError(`No safety copy could be made, so nothing was changed. ${error.message}`);
        }
        try {
            return `${await action()} Safety copy made first: ${copy.name}`;
        } catch (error) {
            throw new ToolError(`${error.message} A safety copy had been made: ${copy.name}`);
        }
    }

    return {
        has: (name) => byName.has(name),

        async list() {
            const level = await access();
            return TOOLS.filter(tool => allows(level, tool)).map(describe);
        },

        async call(name, args = {}) {
            try {
                const tool = byName.get(name);
                const level = await access();
                if (level === 'off') {
                    throw new ToolError('AI apps are turned off for this board. Only the person can change that, in the board\'s Configuration page.');
                }
                if (!allows(level, tool)) {
                    throw new ToolError(`${name} needs the access level "${tool.level}"; this board is set to "${level}". Only the person can change that, in the board's Configuration page.`);
                }
                check(args, tool.inputSchema, '');
                const answer = await tool.run(args, { api, now, risky });
                return { text: typeof answer === 'string' ? answer : JSON.stringify(answer), isError: false };
            } catch (error) {
                if (error instanceof ToolError) return { text: error.message, isError: true };
                console.error(error);
                return { text: `The tool failed (${error.name}).`, isError: true };
            }
        }
    };
}

module.exports = { createTools, ToolError, LEVELS };
