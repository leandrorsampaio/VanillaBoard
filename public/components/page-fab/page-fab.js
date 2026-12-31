/**
 * page-fab — Reusable floating action button for list pages.
 *
 * Inline component (no external .html/.css).
 *
 * Attributes:
 *   label  — accessible aria-label (default: "Add")
 *   icon   — svg-icon name (default: "plus-lg")
 *
 * Events dispatched:
 *   fab-click (bubbles, composed)
 */
class PageFab extends HTMLElement {
    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
    }

    connectedCallback() {
        const label = this.getAttribute('label') || 'Add';
        const icon = this.getAttribute('icon') || 'plus-lg';

        this.shadowRoot.innerHTML = `
            <style>
                :host {
                    position: fixed;
                    /* Bottom-RIGHT is the assistant launcher's spot, and it is
                       present on every page, so the FAB sits on the left. */
                    bottom: calc(var(--nav-bar-height) + var(--space-24));
                    left: calc(var(--nav-rail-width) + var(--space-24));
                    z-index: 100;
                }
                button {
                    width: 48px;
                    height: 48px;
                    border-radius: var(--radius-pill);
                    border: none;
                    background: var(--color-accent-primary);
                    color: var(--color-text-on-accent);
                    cursor: pointer;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    box-shadow: var(--shadow-md);
                    transition: background-color 0.15s, transform 0.1s;
                    font-family: inherit;
                }
                button:hover {
                    background: var(--color-accent-primary-hover);
                    transform: scale(1.08);
                }
            </style>
            <button type="button" aria-label="${label}"><svg-icon icon="${icon}" size="20"></svg-icon></button>
        `;

        this.shadowRoot.querySelector('button').addEventListener('click', () => {
            this.dispatchEvent(new CustomEvent('fab-click', {
                bubbles: true,
                composed: true
            }));
        });
    }
}

customElements.define('page-fab', PageFab);
