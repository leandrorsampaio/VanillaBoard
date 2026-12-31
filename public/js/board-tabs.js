/**
 * Column tabs above the board on phones, where one column fills the screen.
 * Shows which column you are in, how many cards each one holds, and jumps to
 * it on tap. Hidden by CSS on wider screens.
 */

/** @type {IntersectionObserver|null} Watches which column is on screen */
let observer = null;

/**
 * Builds one tab per board column and keeps the active one in step with
 * swiping.
 * @param {HTMLElement} tabsEl
 * @param {HTMLElement} scrollerEl - The element that scrolls sideways.
 * @param {Array<{id: string, name: string}>} boardColumns - Without the backlog.
 */
export function initBoardTabs(tabsEl, scrollerEl, boardColumns) {
    if (!tabsEl) return;
    observer?.disconnect();
    tabsEl.innerHTML = '';

    const tabByColumn = new Map();
    for (const col of boardColumns) {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'boardTabs__tab js-boardTab';
        tab.dataset.columnId = col.id;

        const name = document.createElement('span');
        name.className = 'boardTabs__name';
        name.textContent = col.name;
        const count = document.createElement('span');
        count.className = 'boardTabs__count js-boardTabCount';
        tab.append(name, count);

        tabsEl.appendChild(tab);
        tabByColumn.set(col.id, tab);
    }

    tabsEl.onclick = (e) => {
        const tab = e.target.closest('.js-boardTab');
        if (!tab) return;
        const columnEl = [...scrollerEl.querySelectorAll('kanban-column')]
            .find(el => el.dataset.status === tab.dataset.columnId);
        columnEl?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    };

    observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const active = tabByColumn.get(entry.target.dataset.status);
            for (const tab of tabByColumn.values()) {
                tab.classList.toggle('--active', tab === active);
                if (tab === active) tab.setAttribute('aria-current', 'true');
                else tab.removeAttribute('aria-current');
            }
            // Only the strip moves: scrollIntoView could also scroll the board.
            if (active) tabsEl.scrollTo({ left: active.offsetLeft - (tabsEl.clientWidth - active.offsetWidth) / 2, behavior: 'smooth' });
        }
    }, { root: scrollerEl, threshold: 0.6 });
    scrollerEl.querySelectorAll('kanban-column').forEach(el => observer.observe(el));
}

/**
 * Updates one column's card count.
 * @param {HTMLElement} tabsEl
 * @param {string} columnId
 * @param {number} count
 */
export function setBoardTabCount(tabsEl, columnId, count) {
    if (!tabsEl) return;
    for (const tab of tabsEl.children) {
        if (tab.dataset.columnId === columnId) tab.querySelector('.js-boardTabCount').textContent = String(count);
    }
}
