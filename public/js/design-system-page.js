/**
 * Design System page — visual reference for text, spacing and button styles.
 * No API data — pure showcase rendered from the current token set + button inventory.
 */

const TEXT_SIZES = [
    { token: '--text-small',   value: '12px', use: 'Labels, chips, dates, hints' },
    { token: '--text-body',    value: '14px', use: 'Everything you read or press' },
    { token: '--text-heading', value: '16px', use: 'Panel and section headings' },
    { token: '--text-page',    value: '20px', use: 'The one title of a page or dialog' },
    { token: '--text-figure',  value: '28px', use: 'A single big number' },
];

const FONT_WEIGHTS = [
    { token: '--font-weight-regular',  value: 400, label: 'Reading' },
    { token: '--font-weight-medium',   value: 500, label: 'Pressing: tabs, pills, chips' },
    { token: '--font-weight-semibold', value: 600, label: 'Headings and buttons' },
];

const SPACES = [
    { token: '--space-2',  value: '2px',  use: 'Two lines of one thing' },
    { token: '--space-4',  value: '4px',  use: 'An icon and its text' },
    { token: '--space-8',  value: '8px',  use: 'Related items next to each other' },
    { token: '--space-12', value: '12px', use: 'Inside controls, rows and cards' },
    { token: '--space-16', value: '16px', use: 'Inside panels; the edge of a phone page' },
    { token: '--space-24', value: '24px', use: 'Between groups' },
    { token: '--space-32', value: '32px', use: 'Top of a page, sides of a dialog' },
];

const RADII = [
    { token: '--radius-sm',   value: '4px',   use: 'Chips and choices' },
    { token: '--radius-md',   value: '6px',   use: 'Buttons, fields, cards' },
    { token: '--radius-lg',   value: '8px',   use: 'Columns, panels, dialogs' },
    { token: '--radius-pill', value: '999px', use: 'Counts, avatars, round buttons' },
];

const TYPE_CLASSES = [
    { cls: 'title --lg', selector: '.title.--lg', size: '--text-page',    weight: 'Semibold', use: 'Page and dialog titles' },
    { cls: 'title --md', selector: '.title.--md', size: '--text-heading', weight: 'Semibold', use: 'Section headings' },
    { cls: 'title --sm', selector: '.title.--sm', size: '--text-body',    weight: 'Semibold', use: 'Small headings, names' },
    { cls: 'text --md',  selector: '.text.--md',  size: '--text-body',    weight: 'Regular',  use: 'Default' },
    { cls: 'text --sm',  selector: '.text.--sm',  size: '--text-small',   weight: 'Regular',  use: 'Secondary text' },
];

function tokenRow(t, sample) {
    return `
        <div class="designSystemPage__row">
            <div class="designSystemPage__meta">
                <code class="designSystemPage__token">${t.token}</code>
                <span class="designSystemPage__value">${t.value}</span>
                <span class="designSystemPage__use">${t.use}</span>
            </div>
            ${sample}
        </div>
    `;
}

function renderSpacingSection() {
    const spaceRows = SPACES.map(s => tokenRow(s,
        `<div class="designSystemPage__spaceSample" style="width: var(${s.token});"></div>`)).join('');
    const radiusRows = RADII.map(r => tokenRow(r,
        `<div class="designSystemPage__radiusSample" style="border-radius: var(${r.token});"></div>`)).join('');

    return `
        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Spacing</h3>
            <p class="designSystemPage__sectionLead">The closer two things belong together, the smaller the gap between them.</p>
            <div class="designSystemPage__table">${spaceRows}</div>
        </section>

        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Corners</h3>
            <p class="designSystemPage__sectionLead">The bigger the box, the rounder the corner.</p>
            <div class="designSystemPage__table">${radiusRows}</div>
        </section>

        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Lines</h3>
            <p class="designSystemPage__sectionLead">
                1px everywhere. 2px only for the active tab and the keyboard focus. 3px only for the colour edge of an epic or a message.
                A dashed line always means "not final yet".
            </p>
        </section>
    `;
}

function renderTypographySection() {
    const classRows = TYPE_CLASSES.map(t => `
        <div class="designSystemPage__row">
            <div class="designSystemPage__meta">
                <code class="designSystemPage__token">${t.selector}</code>
                <span class="designSystemPage__value">${t.size} · ${t.weight}</span>
                <span class="designSystemPage__use">${t.use}</span>
            </div>
            <div class="${t.cls}">
                The quick brown fox jumps over the lazy dog
            </div>
        </div>
    `).join('');

    const sizeRows = TEXT_SIZES.map(s => `
        <div class="designSystemPage__row">
            <div class="designSystemPage__meta">
                <code class="designSystemPage__token">${s.token}</code>
                <span class="designSystemPage__value">${s.value}</span>
                <span class="designSystemPage__use">${s.use}</span>
            </div>
            <div class="designSystemPage__sample" style="font-size: var(${s.token});">
                The quick brown fox jumps over the lazy dog
            </div>
        </div>
    `).join('');

    const weightRows = FONT_WEIGHTS.map(w => `
        <div class="designSystemPage__row">
            <div class="designSystemPage__meta">
                <code class="designSystemPage__token">${w.token}</code>
                <span class="designSystemPage__value">${w.value}</span>
                <span class="designSystemPage__use">${w.label}</span>
            </div>
            <div class="designSystemPage__sample" style="font-weight: var(${w.token}); font-size: var(--text-body);">
                The quick brown fox jumps over the lazy dog
            </div>
        </div>
    `).join('');

    return `
        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Text classes</h3>
            <p class="designSystemPage__sectionLead">
                Composable BEM blocks. Apply one of these to every piece of copy. Example: <code>&lt;h2 class="title --lg"&gt;</code>.
                <code>.title</code> for headings, <code>.text</code> for body and button labels.
            </p>
            <div class="designSystemPage__table">${classRows}</div>
        </section>

        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Text sizes</h3>
            <p class="designSystemPage__sectionLead">Five sizes, one job each. There is no sixth: pick the closest job. A test fails on any other size.</p>
            <div class="designSystemPage__table">${sizeRows}</div>
        </section>

        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Text weights</h3>
            <p class="designSystemPage__sectionLead">Three weights. Capitals and extra letter spacing are not used.</p>
            <div class="designSystemPage__table">${weightRows}</div>
        </section>

        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">Font</h3>
            <p class="designSystemPage__sectionLead"><code>--font-family</code>: native system stack — no Google Fonts, no web fonts.</p>
            <div class="designSystemPage__familySample">
                -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif
            </div>
        </section>
    `;
}

function buttonGroup(title, lead, buttonsHtml) {
    return `
        <section class="designSystemPage__section">
            <h3 class="designSystemPage__sectionTitle">${title}</h3>
            <p class="designSystemPage__sectionLead">${lead}</p>
            <div class="designSystemPage__buttons">${buttonsHtml}</div>
        </section>
    `;
}

function buttonCard(label, className, inner) {
    return `
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">${inner}</div>
            <code class="designSystemPage__buttonClass">${className}</code>
            <span class="designSystemPage__buttonLabel">${label}</span>
        </div>
    `;
}

function renderButtonSystem() {
    const variants = [
        buttonCard('Primary',   '.btn.--primary',   '<button type="button" class="btn --primary">Save</button>'),
        buttonCard('Secondary', '.btn.--secondary', '<button type="button" class="btn --secondary">Cancel</button>'),
        buttonCard('Danger',    '.btn.--danger',    '<button type="button" class="btn --danger">Delete</button>'),
        buttonCard('Ghost',     '.btn.--ghost',     '<button type="button" class="btn --ghost">Clear</button>'),
    ].join('');

    const sizes = [
        buttonCard('Small',   '.btn.--primary.--sm', '<button type="button" class="btn --primary --sm">Filter</button>'),
        buttonCard('Medium (default)', '.btn.--primary', '<button type="button" class="btn --primary">Save task</button>'),
        buttonCard('Large',   '.btn.--primary.--lg', '<button type="button" class="btn --primary --lg">Generate report</button>'),
    ].join('');

    const shapes = [
        buttonCard('Pill', '.btn.--secondary.--pill', '<button type="button" class="btn --secondary --pill">Snooze</button>'),
        buttonCard('Icon-only', '.btn.--ghost.--icon', '<button type="button" class="btn --ghost --icon" aria-label="Close"><svg-icon icon="x-lg" size="16"></svg-icon></button>'),
        buttonCard('Icon (small)', '.btn.--danger.--icon.--sm', '<button type="button" class="btn --danger --icon --sm" aria-label="Remove"><svg-icon icon="trash" size="16"></svg-icon></button>'),
        buttonCard('Block (full width)', '.btn.--primary.--block', '<button type="button" class="btn --primary --block">Continue</button>'),
    ].join('');

    const states = [
        buttonCard('Disabled (any variant)', '.btn.--primary[disabled]', '<button type="button" class="btn --primary" disabled>Send</button>'),
        buttonCard('Disabled ghost', '.btn.--ghost[disabled]', '<button type="button" class="btn --ghost" disabled>Clear</button>'),
    ].join('');

    const combos = [
        buttonCard('Compact filter (active)', '.btn.--primary.--sm', '<button type="button" class="btn --primary --sm">High</button>'),
        buttonCard('Compact filter (inactive)', '.btn.--ghost.--sm', '<button type="button" class="btn --ghost --sm">All</button>'),
        buttonCard('Destructive icon', '.btn.--danger.--icon', '<button type="button" class="btn --danger --icon" aria-label="Delete"><svg-icon icon="trash" size="16"></svg-icon></button>'),
        buttonCard('Large CTA', '.btn.--primary.--lg', '<button type="button" class="btn --primary --lg">Continue</button>'),
    ].join('');

    return `
        ${buttonGroup('Buttons — Variants', 'Four intent variants on the <code>.btn</code> block. Default size is medium — combine with <code>.--sm</code> or <code>.--lg</code> as needed.', variants)}
        ${buttonGroup('Buttons — Sizes', 'Three sizes. <code>.--md</code> is implicit on plain <code>.btn</code>; use <code>.--sm</code> for compact controls (filters, toolbar) and <code>.--lg</code> for primary CTAs.', sizes)}
        ${buttonGroup('Buttons — Shape Modifiers', 'Stackable on top of any variant + size. <code>.--pill</code> rounds the ends, <code>.--icon</code> makes it a square icon button, <code>.--block</code> stretches to container width.', shapes)}
        ${buttonGroup('Buttons — Disabled State', 'Works on any variant via <code>:disabled</code> or <code>[disabled]</code> attribute. Hover effect is suppressed.', states)}
        ${buttonGroup('Buttons — Combinations', 'Real-world combos. The point of the system: one block, many modifiers, no bespoke CSS per button.', combos)}
    `;
}

function renderButtonsSection() {
    // Modal / form action buttons (.btn family)
    const modalBtns = [
        buttonCard('Primary action',  '.btn.--save',   '<button type="button" class="btn --save">Save task</button>'),
        buttonCard('Cancel / dismiss','.btn.--cancel', '<button type="button" class="btn --cancel">Cancel</button>'),
        buttonCard('Destructive',     '.btn.--delete', '<button type="button" class="btn --delete">Delete</button>'),
    ].join('');

    // Toolbar buttons — render with the same .toolbar wrapper so styling resolves
    const toolbarBtns = `
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <div class="toolbar">
                    <button type="button" class="toolbar__priorityBtn">All</button>
                    <button type="button" class="toolbar__priorityBtn --active">High</button>
                </div>
            </div>
            <code class="designSystemPage__buttonClass">.toolbar__priorityBtn / .--active</code>
            <span class="designSystemPage__buttonLabel">Toolbar filter (default + active)</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <div class="toolbar">
                    <button type="button" class="toolbar__privacyBtn">Blur</button>
                    <button type="button" class="toolbar__privacyBtn --active">Blur</button>
                </div>
            </div>
            <code class="designSystemPage__buttonClass">.toolbar__privacyBtn / .--active</code>
            <span class="designSystemPage__buttonLabel">Toolbar toggle</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="toolbar__snoozeBtn">Snooze</button>
                <button type="button" class="toolbar__snoozeBtn --active">Active</button>
            </div>
            <code class="designSystemPage__buttonClass">.toolbar__snoozeBtn</code>
            <span class="designSystemPage__buttonLabel">Toolbar toggle, only shown when tasks are snoozed</span>
        </div>
    `;

    // Editor buttons
    const editorBtns = `
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="checklistEditor__addBtn">+ Add item</button>
            </div>
            <code class="designSystemPage__buttonClass">.checklistEditor__addBtn</code>
            <span class="designSystemPage__buttonLabel">Dashed-border add button</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="checklistEditor__removeBtn" aria-label="Remove"><svg-icon icon="trash" size="16"></svg-icon></button>
            </div>
            <code class="designSystemPage__buttonClass">.checklistEditor__removeBtn</code>
            <span class="designSystemPage__buttonLabel">Delete in a list</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="taskForm__quickBtn">Today</button>
                <button type="button" class="taskForm__quickBtn">Tomorrow</button>
            </div>
            <code class="designSystemPage__buttonClass">.taskForm__quickBtn</code>
            <span class="designSystemPage__buttonLabel">Inline quick-pick</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="configPage__profilesBtn">Manage profiles →</button>
            </div>
            <code class="designSystemPage__buttonClass">.configPage__profilesBtn</code>
            <span class="designSystemPage__buttonLabel">Outline / secondary action</span>
        </div>
    `;

    // Icon-only & minimal
    const minimalBtns = `
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage" style="background: var(--color-bg-primary); padding: var(--space-16); border-radius: var(--radius-md);">
                <button type="button" class="modal__closeBtn" aria-label="Close"><svg-icon icon="x-lg" size="16"></svg-icon></button>
            </div>
            <code class="designSystemPage__buttonClass">.modal__closeBtn</code>
            <span class="designSystemPage__buttonLabel">Close a dialog</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="reportsList__deleteBtn">Delete</button>
            </div>
            <code class="designSystemPage__buttonClass">.reportsList__deleteBtn</code>
            <span class="designSystemPage__buttonLabel">Minimal destructive (text → red on hover)</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="aiPage__clearBtn">Clear chat</button>
            </div>
            <code class="designSystemPage__buttonClass">.aiPage__clearBtn</code>
            <span class="designSystemPage__buttonLabel">Ghost text button</span>
        </div>
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage">
                <button type="button" class="aiPage__sendBtn">Send</button>
                <button type="button" class="aiPage__sendBtn" disabled>Send</button>
            </div>
            <code class="designSystemPage__buttonClass">.aiPage__sendBtn (+ :disabled)</code>
            <span class="designSystemPage__buttonLabel">Inline primary (with disabled state)</span>
        </div>
    `;

    // FAB — visual replica (real <page-fab> uses position:fixed via Shadow :host
    // and would float to the page corner instead of sitting in the showcase card).
    const fabBtns = `
        <div class="designSystemPage__buttonCard">
            <div class="designSystemPage__buttonStage designSystemPage__buttonStage--fab">
                <button type="button" class="designSystemPage__fabReplica" aria-label="Add"><svg-icon icon="plus-lg" size="20"></svg-icon></button>
            </div>
            <code class="designSystemPage__buttonClass">&lt;page-fab&gt;</code>
            <span class="designSystemPage__buttonLabel">Floating action (48×48, position: fixed bottom-left in production)</span>
        </div>
    `;

    return `
        ${renderButtonSystem()}

        <div class="designSystemPage__legacyDivider">
            <h3 class="designSystemPage__sectionTitle">Bespoke / Legacy Buttons</h3>
            <p class="designSystemPage__sectionLead">
                Buttons that pre-date the system above. Each has its own CSS rules. Long-term these should be migrated to <code>.btn</code> + modifiers, but for now they're documented here for reference.
            </p>
        </div>

        ${buttonGroup('Modal / Form Actions (legacy names)', 'The original <code>.btn</code> modifiers — <code>.--save</code>, <code>.--cancel</code>, <code>.--delete</code>. Visually identical to <code>.--primary</code> / <code>.--secondary</code> / <code>.--danger</code> in the new system.', modalBtns)}
        ${buttonGroup('Toolbar Buttons', 'Compact buttons used in the board toolbar. Filters use <code>.--active</code> to indicate selection.', toolbarBtns)}
        ${buttonGroup('Editor &amp; Inline Buttons', 'Buttons that live inside forms, editors, and config panels.', editorBtns)}
        ${buttonGroup('Icon-Only &amp; Minimal', 'Low-emphasis or icon-only controls. Most have a hover state that reveals colour.', minimalBtns)}
        ${buttonGroup('Floating Action Button', 'The <code>&lt;page-fab&gt;</code> Web Component used on Backlog and Reports pages.', fabBtns)}
    `;
}

/**
 * Initialises the Design System page inside the given container element.
 * @param {HTMLElement} pageViewEl
 */
export async function initDesignSystemPage(pageViewEl) {
    pageViewEl.classList.add('--fullPage');
    pageViewEl.innerHTML = `
        <div class="designSystemPage">
            <header class="designSystemPage__header">
                <h2 class="designSystemPage__title">Design system</h2>
                <p class="designSystemPage__subtitle">Text, spacing and buttons, drawn from the live tokens in <code>:root</code>.</p>
            </header>

            <nav class="designSystemPage__nav">
                <button type="button" class="designSystemPage__navLink js-dsNavLink" data-section="typography">Typography</button>
                <button type="button" class="designSystemPage__navLink js-dsNavLink" data-section="spacing">Spacing</button>
                <button type="button" class="designSystemPage__navLink js-dsNavLink" data-section="buttons">Buttons</button>
            </nav>

            <div class="designSystemPage__anchor js-dsSection" data-section="typography">${renderTypographySection()}</div>
            <div class="designSystemPage__anchor js-dsSection" data-section="spacing">${renderSpacingSection()}</div>
            <div class="designSystemPage__anchor js-dsSection" data-section="buttons">${renderButtonsSection()}</div>
        </div>
    `;

    // scrollIntoView instead of fragment hrefs: with <base href="/"> in the
    // head, href="#typography" resolves to /#typography and navigates back to
    // the board. (Also keeps the page free of id attributes per Code Rules.)
    pageViewEl.querySelectorAll('.js-dsNavLink').forEach(link => {
        link.addEventListener('click', () => {
            const target = pageViewEl.querySelector(`.js-dsSection[data-section="${link.dataset.section}"]`);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
}
