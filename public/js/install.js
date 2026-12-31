/**
 * First-run installer — the script of install.html, which the server shows
 * instead of the app until a data directory is installed. Standalone: it does
 * not load app.js. Sends the first profile's name and the storage kind to
 * POST /api/install, keeps the theme the way the app does (per profile, in
 * localStorage), then opens the new board.
 */

import { THEMES } from './constants.js';
import { escapeHtml, resolveTheme, setStoredTheme } from './utils.js';
import { fetchInstallApi, installApi } from './api.js';

const form = document.querySelector('.js-installForm');
const profileNameInput = form.querySelector('.js-profileName');
const themeSelect = form.querySelector('.js-themeSelect');
const installBtn = form.querySelector('.js-installBtn');

/** The storage kind when the server offers only one (Cloudflare); null when there is a choice. */
let onlyKind = null;

/** Previews a theme choice the way the app applies one: data-theme on <html>. */
function previewTheme(value) {
    document.documentElement.setAttribute('data-theme', resolveTheme(value));
}

/**
 * Shows each field's error under it and clears the rest.
 * @param {Object<string, string>} [fields] - Field name → message
 */
function showErrors(fields = {}) {
    form.querySelectorAll('.js-fieldError').forEach(el => {
        el.textContent = fields[el.dataset.field] || '';
    });
    profileNameInput.setAttribute('aria-invalid', String(Boolean(fields.profileName)));
}

themeSelect.innerHTML = [{ id: 'auto', name: 'Auto (follow system)' }, ...THEMES]
    .map(theme => `<option value="${escapeHtml(theme.id)}">${escapeHtml(theme.name)}</option>`)
    .join('');
previewTheme(themeSelect.value);
themeSelect.addEventListener('change', () => previewTheme(themeSelect.value));

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showErrors();
    installBtn.disabled = true;

    const data = new FormData(form);
    let result;
    try {
        result = await installApi({ profileName: data.get('profileName'), storage: onlyKind || data.get('storage') });
    } catch {
        result = { ok: false, error: 'Cannot reach the server.' };
    }

    if (result.ok) {
        setStoredTheme(result.alias, data.get('theme'));
        window.location.assign(`/${result.alias}`);
        return;
    }
    showErrors(result.fields || { form: result.error });
    installBtn.disabled = false;
    if (result.fields?.profileName) profileNameInput.focus();
});

try {
    const { storageKinds, dataFolderMissing } = await fetchInstallApi();
    // One kind on offer (Cloudflare): nothing to choose, and nothing on this machine.
    if (storageKinds.length === 1) {
        onlyKind = storageKinds[0].id;
        form.querySelector('.js-storageField').hidden = true;
        form.querySelector('.js-installIntro').textContent = 'Two choices and your board is ready.';
    }
    for (const { id, available } of storageKinds) {
        if (available) continue;
        const radio = form.querySelector(`input[name="storage"][value="${id}"]`);
        radio.disabled = true;
        radio.closest('label').querySelector('.js-unavailable').hidden = false;
    }
    if (dataFolderMissing) {
        showErrors({ form: 'The data folder this board is set to use does not exist. If it is on a drive that is not connected, connect it and restart the server. Installing makes a new, empty board there.' });
    }
} catch {
    // Unreachable server: submitting reports it.
}
