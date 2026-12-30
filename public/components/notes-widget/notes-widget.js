import { DEBOUNCE_DELAY_MS, NOTES_RETRY_DELAY_MS } from '../../js/constants.js';

class NotesWidget extends HTMLElement {
    /** @type {Promise<[string, string]>|null} Cached templates Promise — see SPEC Code Rule 7 */
    static templateCache = null;

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this.notes = { content: '' };
        this.saveNotesTimeout = null;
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

        this.notesTextarea.addEventListener('input', () => this.debouncedSaveNotes());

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

    async saveNotes() {
        try {
            this.showNotesSaveStatus('saving');
            const response = await fetch(this.getApiBase() + '/notes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(this.notes)
            });
            if (response.status === 400) {
                // Refused for what it says (too long): trying again won't help.
                const { error } = await response.json().catch(() => ({}));
                this.showNotesSaveStatus('error', `Not saved. ${error || ''}`.trim());
                return;
            }
            if (!response.ok) throw new Error(`Notes answered ${response.status}`);
            this.showNotesSaveStatus('saved');
        } catch (error) {
            console.error('Error saving notes:', error);
            this.showNotesSaveStatus('error', 'Not saved. Trying again…');
            // Unless something was typed meanwhile, which saves anyway.
            if (!this.saveNotesTimeout) this.retryLater(() => this.saveNotes());
        }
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
            this.notes.content = this.notesTextarea.value;
            this.saveNotes();
        }, DEBOUNCE_DELAY_MS);
    }

    disconnectedCallback() {
        // Clean up pending debounce timeout to prevent memory leaks
        if (this.saveNotesTimeout) {
            clearTimeout(this.saveNotesTimeout);
            this.saveNotesTimeout = null;
        }
    }
}

customElements.define('notes-widget', NotesWidget);
