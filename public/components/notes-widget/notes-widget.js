import { reportMissingProfile } from '../../js/api.js';
import { DEBOUNCE_DELAY_MS, NOTES_RETRY_DELAY_MS } from '../../js/constants.js';

/**
 * notes-widget — one text per profile, saved while typing.
 *
 * Several tabs and AI apps write the same text, so a save sends the text it
 * started from (`base`) and the server refuses it when something else is
 * stored by now. Words are then joined or put side by side, never replaced.
 *
 * API:
 *   flush() — saves what is typed; resolves to false when that did not work
 */
class NotesWidget extends HTMLElement {
    /** @type {Promise<[string, string]>|null} Cached templates Promise — see SPEC Code Rule 7 */
    static templateCache = null;

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        /** The text the server is known to have. */
        this.notes = { content: '' };
        this.saveNotesTimeout = null;
        /** @type {string|null} The text on its way to the server. */
        this.sending = null;
        /** @type {Promise<void>|null} The save that carries it. */
        this.saving = null;
        /** Counts saves, so an answer that comes too late is ignored. */
        this.turn = 0;
        /** The last save did not work. */
        this.failed = false;
        /** @type {string|null} The text from elsewhere, while the person has to choose. */
        this.otherText = null;

        this._onVisibilityChange = () => {
            if (document.visibilityState === 'visible') this.refresh();
            else this.saveNotes();
        };
        this._onPageShow = (e) => { if (e.persisted) this.refresh(); };
        this._onPageHide = () => this.saveNotes({ leaving: true });
        this._onBeforeUnload = (e) => {
            if (this.failed || this.otherText !== null) e.preventDefault();
        };
    }

    async connectedCallback() {
        if (!NotesWidget.templateCache) {
            NotesWidget.templateCache = Promise.all([
                fetch('/components/notes-widget/notes-widget.html').then(response => response.text()),
                fetch('/components/notes-widget/notes-widget.css').then(response => response.text())
            ]);
        }
        const [html, css] = await NotesWidget.templateCache;

        const style = document.createElement('style');
        style.textContent = css;

        this.shadowRoot.innerHTML = html;
        this.shadowRoot.prepend(style);

        this.notesTextarea = this.shadowRoot.querySelector('.js-notesTextarea');
        this.notesSaveStatus = this.shadowRoot.querySelector('.js-notesSaveStatus');
        this.notesConflict = this.shadowRoot.querySelector('.js-notesConflict');

        this.notesTextarea.addEventListener('input', () => this.debouncedSaveNotes());
        this.shadowRoot.querySelector('.js-notesKeepBoth').addEventListener('click', () => {
            this.settle(`${this.notesTextarea.value}\n\n--- The other text ---\n${this.otherText}`);
        });
        this.shadowRoot.querySelector('.js-notesUseOther').addEventListener('click', () => {
            this.settle(this.otherText);
        });

        document.addEventListener('visibilitychange', this._onVisibilityChange);
        window.addEventListener('pageshow', this._onPageShow);
        window.addEventListener('pagehide', this._onPageHide);
        window.addEventListener('beforeunload', this._onBeforeUnload);

        this.fetchNotes();
    }

    getApiBase() {
        const segments = window.location.pathname.split('/').filter(Boolean);
        const alias = segments[0] || 'default';
        return '/api/' + alias;
    }

    /**
     * Loads the notes. The box stays disabled until they are here: typing into
     * an empty box after a failed load would save over what is stored.
     */
    async fetchNotes() {
        this.notesTextarea.disabled = true;
        try {
            const response = await fetch(this.getApiBase() + '/notes');
            if (!response.ok) throw new Error(`Notes answered ${response.status}`);
            const data = await response.json();
            this.notes = { content: data.content || '' };
            this.notesTextarea.value = this.notes.content;
            this.notesTextarea.disabled = false;
            this.showNotesSaveStatus('idle');
        } catch (error) {
            console.error('Error fetching notes:', error);
            this.showNotesSaveStatus('error', 'Could not load. Trying again…');
            this.retryLater(() => this.fetchNotes());
        }
    }

    /** Whether the box holds words the server does not have. */
    hasUnsaved() {
        return !this.notesTextarea.disabled && this.notesTextarea.value !== this.notes.content;
    }

    /** Loads the notes again, unless something typed here is not saved yet. */
    async refresh() {
        const { turn } = this;
        if (this.notesTextarea.disabled || this.hasUnsaved() || this.sending !== null) return;
        try {
            const response = await fetch(this.getApiBase() + '/notes');
            const data = await response.json();
            if (!response.ok) return reportMissingProfile(data);
            // Typed, or even saved, while the answer was on its way
            if (turn !== this.turn || this.hasUnsaved() || data.content === this.notes.content) return;
            this.notes.content = data.content || '';
            this.replaceText(this.notes.content);
        } catch {
            // The next save compares anyway.
        }
    }

    /**
     * Saves what is typed, one save at a time: two at once, and a slow answer
     * would make this tab disagree with itself. Text typed meanwhile is saved
     * as soon as the answer is here.
     *
     * @param {{leaving?: boolean}} [opts] - The page is going away. There is no
     *     later then, so this one does not wait and outlives the page.
     * @returns {Promise<void>|null}
     */
    saveNotes({ leaving = false } = {}) {
        if (this.notesTextarea.disabled || this.otherText !== null) return null;
        if (this.sending !== null && !leaving) return this.saving;

        const content = this.notesTextarea.value;
        const base = this.sending !== null && this.sending !== content ? this.sending : this.notes.content;
        if (content === base) {
            if (this.failed) this.showNotesSaveStatus('idle');
            this.failed = false;
            return null;
        }
        this.saving = this.sendNotes(content, base, leaving);
        return this.saving;
    }

    async sendNotes(content, base, leaving) {
        const turn = ++this.turn;
        this.sending = content;
        this.showNotesSaveStatus('saving');
        try {
            const response = await fetch(this.getApiBase() + '/notes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content, base }),
                // Outlives the page. A phone may drop a hidden one without a word.
                keepalive: leaving || document.visibilityState === 'hidden'
            });
            const answer = await response.json().catch(() => ({}));
            if (turn !== this.turn) return;
            this.sending = null;

            if (response.status === 409) return await this.joinTexts(base, answer.content);
            if (response.status === 400 || response.status === 404) {
                // Refused for what it says (too long), or the profile is gone:
                // trying again won't help.
                this.failed = true;
                this.showNotesSaveStatus('error', `Not saved. ${answer.error || ''}`.trim());
                reportMissingProfile(answer);
                return;
            }
            if (!response.ok) throw new Error(`Notes answered ${response.status}`);

            this.failed = false;
            this.notes.content = content;
            this.showNotesSaveStatus('saved');
            if (this.hasUnsaved() && !this.saveNotesTimeout) this.saveNotes();
        } catch (error) {
            if (turn !== this.turn) return;
            this.sending = null;
            this.failed = true;
            console.error('Error saving notes:', error);
            this.showNotesSaveStatus('error', 'Not saved. Trying again…');
            // Unless something was typed meanwhile, which saves anyway.
            if (!this.saveNotesTimeout) this.retryLater(() => this.saveNotes());
        }
    }

    /**
     * The notes were changed somewhere else since `base`. Text added at the end,
     * which is what an AI app does, is added here too. Anything else is for the
     * person to decide, and nothing is saved until then.
     * @param {string} base
     * @param {string} other - What is stored now
     */
    joinTexts(base, other) {
        this.notes.content = other;
        if (other.startsWith(base)) {
            const mine = this.notesTextarea.value;
            const added = other.slice(base.length);
            const gap = !mine || mine.endsWith('\n') || added.startsWith('\n') ? '' : '\n';
            this.replaceText(mine + gap + added);
            return this.saveNotes();
        }
        this.otherText = other;
        this.notesConflict.hidden = false;
        this.showNotesSaveStatus('error', 'Not saved');
        return null;
    }

    /** Ends the choice between two texts with the one to keep. */
    settle(text) {
        this.otherText = null;
        this.notesConflict.hidden = true;
        this.replaceText(text);
        this.showNotesSaveStatus('idle');
        this.saveNotes();
        this.notesTextarea.focus();
    }

    /** Puts text in the box and leaves the cursor and the scroll position alone. */
    replaceText(text) {
        const { selectionStart, selectionEnd, scrollTop } = this.notesTextarea;
        this.notesTextarea.value = text;
        this.notesTextarea.setSelectionRange(selectionStart, selectionEnd);
        this.notesTextarea.scrollTop = scrollTop;
    }

    /**
     * Saves now, for a caller about to do something the notes must not miss.
     * @returns {Promise<boolean>} false when there are still unsaved words
     */
    async flush() {
        clearTimeout(this.saveNotesTimeout);
        this.saveNotesTimeout = null;
        do await this.saveNotes(); while (this.sending !== null);
        return !this.hasUnsaved();
    }

    /**
     * Shares the debounce timer, so typing replaces a pending retry.
     * @param {Function} fn
     */
    retryLater(fn) {
        if (!this.isConnected) return;
        clearTimeout(this.saveNotesTimeout);
        this.saveNotesTimeout = setTimeout(() => {
            this.saveNotesTimeout = null;
            fn();
        }, NOTES_RETRY_DELAY_MS);
    }

    /**
     * @param {'idle'|'saving'|'saved'|'error'} status
     * @param {string} [message] - What went wrong, for 'error'.
     */
    showNotesSaveStatus(status, message = '') {
        const el = this.notesSaveStatus;
        el.className = 'notes__status js-notesSaveStatus';
        el.style.opacity = status === 'idle' ? '' : '1';

        if (status === 'saving') {
            el.textContent = 'Saving...';
            el.classList.add('--saving');
        } else if (status === 'saved') {
            const now = new Date();
            const timeStr = now.toLocaleTimeString('en-US', {
                hour: '2-digit',
                minute: '2-digit'
            });
            el.textContent = `Saved at ${timeStr}`;
            el.classList.add('--saved');
        } else {
            el.textContent = message;
            if (status === 'error') el.classList.add('--error');
        }
    }

    debouncedSaveNotes() {
        if (this.saveNotesTimeout) {
            clearTimeout(this.saveNotesTimeout);
        }
        this.saveNotesTimeout = setTimeout(() => {
            this.saveNotesTimeout = null;
            this.saveNotes();
        }, DEBOUNCE_DELAY_MS);
    }

    disconnectedCallback() {
        document.removeEventListener('visibilitychange', this._onVisibilityChange);
        window.removeEventListener('pageshow', this._onPageShow);
        window.removeEventListener('pagehide', this._onPageHide);
        window.removeEventListener('beforeunload', this._onBeforeUnload);
        // Clean up pending debounce timeout to prevent memory leaks
        if (this.saveNotesTimeout) {
            clearTimeout(this.saveNotesTimeout);
            this.saveNotesTimeout = null;
        }
    }
}

customElements.define('notes-widget', NotesWidget);
