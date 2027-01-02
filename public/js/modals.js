/**
 * Modals module for Vanilla Board.
 * Handles all modal dialogs: task add/edit, reports, archived tasks, checklist, and confirmations.
 */

import { DEFAULT_CATEGORY_ID, DEFAULT_TASK_TITLE, STORY_POINTS, STORY_POINT_LABELS, STORY_POINTS_INFINITE } from './constants.js';
import { escapeHtml, formatRelativeTime, localDay, toDatetimeLocalValue } from './utils.js';
import { tasks, editingTaskId, setEditingTaskId, createTasksSnapshot, restoreTasksFromSnapshot, replaceTask, generateTempId, removeTask, updateTaskInState, epics, setEpics, categories, setCategories, profiles, setProfiles, activeProfile, columns } from './state.js';
import {
    openAttachmentsFor,
    takePendingFiles,
    restorePendingFiles,
    flushPendingAttachments
} from './attachments.js';
import {
    createTaskApi,
    updateTaskApi,
    deleteTaskApi,
    fetchEpicsApi,
    deleteEpicApi,
    fetchCategoriesApi,
    deleteCategoryApi,
    fetchProfilesApi,
    deleteProfileApi
} from './api.js';

// ==========================================
// Schedule Helper Functions
// ==========================================

/**
 * Sets an <input type="datetime-local"> to a quick preset time relative to now.
 * Exported so app.js can call it via delegated task form click events.
 * @param {HTMLInputElement} inputEl
 * @param {string} offsetType - '+1h'|'+3h'|'+1d'|'morning'|'monday'
 */
export function setQuickDateTime(inputEl, offsetType) {
    const now = new Date();
    let target;
    switch (offsetType) {
        case '+1h':    target = new Date(now.getTime() + 3600000);     break;
        case '+3h':    target = new Date(now.getTime() + 3 * 3600000); break;
        case '+1d':    target = new Date(now.getTime() + 86400000);    break;
        case 'morning': {
            target = new Date(now);
            target.setDate(target.getDate() + 1);
            target.setHours(8, 0, 0, 0);
            break;
        }
        case 'monday': {
            target = new Date(now);
            const day = target.getDay(); // 0=Sun … 6=Sat
            // If today is Monday (1), go 7 days forward; otherwise go to next Monday
            const daysUntil = day === 1 ? 7 : (8 - day) % 7;
            target.setDate(target.getDate() + daysUntil);
            target.setHours(8, 0, 0, 0);
            break;
        }
    }
    if (target) inputEl.value = toDatetimeLocalValue(target);
}

// ==========================================
// Task Modal Functions
// ==========================================

/**
 * Renders the action buttons for the task modal.
 * @param {boolean} isEditing - Whether we're editing an existing task
 * @param {Object} elements - DOM element references
 * @param {Function} onDelete - Callback for delete button click
 * @param {Function} onSubmit - Form submit handler
 * @param {Function} [onClone] - Callback for clone button click
 * @param {Function} [onSendToBacklog] - Callback for send-to-backlog button click
 */
export function renderTaskModalActions(isEditing, elements, onDelete, onSubmit, onClone, onSendToBacklog) {
    elements.taskModalActions.innerHTML = '';

    const rightActions = document.createElement('div');
    rightActions.className = 'modal__actionsRight';

    // No Cancel button: the ✕ in the header already closes the dialog, and two
    // controls doing the same thing crowds a row that has four already.
    const saveBtn = document.createElement('custom-button');
    saveBtn.setAttribute('label', isEditing ? 'Update' : 'Save');
    saveBtn.setAttribute('modifier', 'save');
    saveBtn.setAttribute('type', 'submit');
    // The note about a failed save has the focus when it appears. Enter there
    // does nothing: it must be read before anything is saved again.
    document.querySelector('.js-taskFormNote').onkeydown = (e) => {
        if (e.key === 'Enter') e.stopPropagation();
    };

    // Enter anywhere in the task modal (except the description textarea)
    // saves — see <modal-dialog>.handleEnter
    saveBtn.classList.add('js-modalDefault');

    elements.taskForm.onsubmit = onSubmit;

    if (isEditing && onClone) {
        const cloneBtn = document.createElement('custom-button');
        cloneBtn.setAttribute('label', 'Clone');
        cloneBtn.setAttribute('modifier', 'secondary');
        cloneBtn.addEventListener('click', onClone);
        rightActions.appendChild(cloneBtn);
    }

    if (isEditing && onSendToBacklog) {
        const backlogBtn = document.createElement('custom-button');
        backlogBtn.setAttribute('label', 'Backlog');
        backlogBtn.setAttribute('modifier', 'secondary');
        backlogBtn.addEventListener('click', onSendToBacklog);
        rightActions.appendChild(backlogBtn);
    }

    rightActions.appendChild(saveBtn);

    if (isEditing) {
        const deleteBtn = document.createElement('custom-button');
        deleteBtn.setAttribute('label', 'Delete');
        deleteBtn.setAttribute('modifier', 'delete');
        deleteBtn.addEventListener('click', onDelete);
        elements.taskModalActions.appendChild(deleteBtn);
    }

    elements.taskModalActions.appendChild(rightActions);
}

/**
 * Renders dynamic category pills in the task modal.
 * @param {HTMLElement} container - The container element (.js-categoryPills)
 */
export function renderCategoryPills(container) {
    container.innerHTML = '';
    categories.forEach(cat => {
        const label = document.createElement('label');
        label.className = 'taskForm__categoryPill';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'task-category';
        radio.value = cat.id;
        if (cat.id === DEFAULT_CATEGORY_ID) radio.checked = true;
        const span = document.createElement('span');
        if (cat.icon) {
            const icon = document.createElement('svg-icon');
            icon.setAttribute('icon', cat.icon);
            icon.setAttribute('size', '14');
            span.appendChild(icon);
        }
        span.appendChild(document.createTextNode(cat.name));
        label.appendChild(radio);
        label.appendChild(span);
        container.appendChild(label);
    });
}

/**
 * Sets the category radio button selection.
 * @param {number} value - Category ID to select
 */
export function setCategorySelection(value) {
    const radio = document.querySelector(`input[name="task-category"][value="${value}"]`);
    if (radio) radio.checked = true;
}

/**
 * Gets the currently selected category from radio buttons.
 * @returns {number} The selected category ID
 */
export function getSelectedCategory() {
    const selected = document.querySelector('input[name="task-category"]:checked');
    return selected ? Number(selected.value) : DEFAULT_CATEGORY_ID;
}

/**
 * Focuses the inline-editable task title heading. When `selectAll` is true the
 * existing text is selected so typing replaces it (used for new + clone tasks).
 * @param {HTMLElement} titleEl - the contenteditable title element
 * @param {boolean} [selectAll=false]
 */
export function focusTaskTitle(titleEl, selectAll = false) {
    titleEl.focus();
    if (selectAll && window.getSelection) {
        const range = document.createRange();
        range.selectNodeContents(titleEl);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    }
}

/**
 * Reflects the schedule state onto the collapsed summary, and opens the
 * section when something is set.
 *
 * Collapsing a section that holds a live deadline would hide the fact that
 * the task is scheduled at all, which is worse than the space it saves.
 *
 * @param {Object} elements - DOM element references
 */
export function syncScheduleSummary(elements) {
    const details = document.querySelector('.js-scheduleDetails');
    const hint = document.querySelector('.js-scheduleSummaryHint');
    if (!details || !hint) return;

    const hasDeadline = Boolean(elements.taskDeadline?.value);
    const hasSnooze = Boolean(elements.taskSnooze?.value);

    const parts = [];
    if (hasDeadline) parts.push(`due ${elements.taskDeadline.value.split('T')[0]}`);
    if (hasSnooze) parts.push('snoozed');
    hint.textContent = parts.join(' · ');

    details.open = hasDeadline || hasSnooze;
}

/**
 * Renders the Activity tab — the task's log, newest first.
 *
 * Lives in a tab beside Files rather than in the right-hand column, where it
 * used to compete with the fields for space.
 *
 * @param {Object} elements - DOM element references
 * @param {Array<{date: string, action: string}>} [log]
 */
export function renderTaskLog(elements, log) {
    const entries = Array.isArray(log) ? log : [];
    const tab = document.querySelector('.js-activityTab');

    if (elements.taskLogList) {
        elements.taskLogList.innerHTML = [...entries].reverse().map(entry => `
            <li><span class="taskForm__logDate">${localDay(entry.date)}</span> ${escapeHtml(entry.action || '')}</li>
        `).join('');
    }
    const empty = document.querySelector('.js-taskLogEmpty');
    if (empty) empty.hidden = entries.length > 0;
    // A task with no history yet has nothing to show, so the tab stays out of
    // the way rather than offering an empty panel.
    if (tab) tab.hidden = entries.length === 0;
}

/**
 * Opens the add task modal.
 * @param {Object} elements - DOM element references
 * @param {Function} onDelete - Callback for delete button
 * @param {Function} onSubmit - Form submit handler
 */
export function openAddTaskModal(elements, onDelete, onSubmit) {
    if (isFormBusy(elements)) return;
    showFormNote('');
    setEditingTaskId(null);
    elements.taskForm.reset();
    elements.taskTitle.textContent = DEFAULT_TASK_TITLE;
    renderCategoryPills(elements.categoryPills);
    setCategorySelection(DEFAULT_CATEGORY_ID);
    renderEpicPills(elements.epicPills, '');
    renderPointsPills(elements.pointsPills, null);
    renderColumnPills(elements);
    renderTaskLog(elements, []);

    elements.taskDeadline.value       = '';
    elements.taskSnooze.value         = '';
    elements.deadlineHint.textContent = '';
    elements.snoozeHint.textContent   = '';

    // No task id yet — files dropped or pasted here queue up and are uploaded
    // by the submit handler once the server has created the task.
    openAttachmentsFor(null, []);

    syncScheduleSummary(elements);

    renderTaskModalActions(false, elements, onDelete, onSubmit);

    elements.taskModal.open();
    focusTaskTitle(elements.taskTitle, true);
}

/**
 * Opens the edit task modal.
 * @param {string} taskId - The ID of the task to edit
 * @param {Object} elements - DOM element references
 * @param {Function} onDelete - Callback for delete button
 * @param {Function} onSubmit - Form submit handler
 * @param {Function} [onClone] - Callback for clone button click
 * @param {Function} [onSendToBacklog] - Callback for send-to-backlog button click
 */
export function openEditModal(taskId, elements, onDelete, onSubmit, onClone, onSendToBacklog) {
    const task = tasks.find(t => t.id === taskId);
    if (!task || isFormBusy(elements)) return;

    showFormNote('');
    setEditingTaskId(taskId);
    elements.taskTitle.textContent = task.title;
    elements.taskDescription.value = task.description || '';
    elements.taskPriority.checked = task.priority || false;
    renderCategoryPills(elements.categoryPills);
    setCategorySelection(task.category || DEFAULT_CATEGORY_ID);
    renderEpicPills(elements.epicPills, task.epicId || '');
    renderPointsPills(elements.pointsPills, task.points ?? null);
    renderColumnPills(elements, task.status);

    renderTaskLog(elements, task.log);

    // Deadline
    if (task.deadline) {
        elements.taskDeadline.value       = toDatetimeLocalValue(new Date(task.deadline));
        elements.deadlineHint.textContent = formatRelativeTime(task.deadline);
    } else {
        elements.taskDeadline.value       = '';
        elements.deadlineHint.textContent = '';
    }

    // Snooze — Option B: show only if snooze is still in the future
    const snoozeActive = task.snoozeUntil && new Date(task.snoozeUntil) > new Date();
    if (snoozeActive) {
        elements.taskSnooze.value       = toDatetimeLocalValue(new Date(task.snoozeUntil));
        elements.snoozeHint.textContent = formatRelativeTime(task.snoozeUntil);
    } else {
        elements.taskSnooze.value       = '';
        elements.snoozeHint.textContent = '';
    }

    // Uploads happen immediately here, so keep the task in state in step with
    // what the panel just did — the card badge reads from it. By id: a save or a
    // move during the upload puts another object in the state.
    openAttachmentsFor(taskId, task.attachments || [], {
        onChange: (attachments) => updateTaskInState(taskId, { attachments })
    });

    syncScheduleSummary(elements);

    renderTaskModalActions(true, elements, onDelete, onSubmit, onClone, onSendToBacklog);
    opened = { values: readTaskForm(elements), task: { ...task }, columnId: task.status };

    elements.taskModal.open();
    // Not on a touch screen: see _focusInitial in modal-dialog.js.
    if (!window.matchMedia('(pointer: coarse)').matches) focusTaskTitle(elements.taskTitle);
}

/**
 * Opens the task modal pre-filled with a clone of an existing task.
 * Closes the current modal, updates the form with copied data (no logs),
 * prefixes the title with "(Clone) ", then reopens in Add mode.
 * @param {string} taskId - The ID of the task to clone
 * @param {Object} elements - DOM element references
 * @param {Function} onDelete - Callback for delete button (unused in add mode, kept for consistency)
 * @param {Function} onSubmit - Form submit handler
 */
export function openCloneTaskModal(taskId, elements, onDelete, onSubmit) {
    const task = tasks.find(t => t.id === taskId);
    if (!task || isFormBusy(elements)) return;

    // Close first so content updates are invisible during the transition
    elements.taskModal.close();
    showFormNote('');

    setEditingTaskId(null);
    elements.taskForm.reset();
    elements.taskTitle.textContent = `(Clone) ${task.title}`;
    elements.taskDescription.value = task.description || '';
    elements.taskPriority.checked = task.priority || false;
    renderCategoryPills(elements.categoryPills);
    setCategorySelection(task.category || DEFAULT_CATEGORY_ID);
    renderEpicPills(elements.epicPills, task.epicId || '');
    renderPointsPills(elements.pointsPills, task.points ?? null);
    renderColumnPills(elements, task.status);
    renderTaskLog(elements, []);

    // A clone is a brand-new task: it starts empty rather than sharing the
    // original's files, and anything added here queues until it is saved.
    openAttachmentsFor(null, []);

    if (task.deadline) {
        elements.taskDeadline.value       = toDatetimeLocalValue(new Date(task.deadline));
        elements.deadlineHint.textContent = formatRelativeTime(task.deadline);
    } else {
        elements.taskDeadline.value       = '';
        elements.deadlineHint.textContent = '';
    }

    const snoozeActive = task.snoozeUntil && new Date(task.snoozeUntil) > new Date();
    if (snoozeActive) {
        elements.taskSnooze.value       = toDatetimeLocalValue(new Date(task.snoozeUntil));
        elements.snoozeHint.textContent = formatRelativeTime(task.snoozeUntil);
    } else {
        elements.taskSnooze.value       = '';
        elements.snoozeHint.textContent = '';
    }

    renderTaskModalActions(false, elements, onDelete, onSubmit);

    syncScheduleSummary(elements);

    requestAnimationFrame(() => {
        elements.taskModal.open();
        focusTaskTitle(elements.taskTitle, true);
    });
}

/**
 * Creates a form submit handler for the task modal using optimistic UI.
 * Updates UI immediately, then makes API call. Rolls back on failure.
 * @param {Object} elements - DOM element references
 * @param {Function} renderColumn - Function to render a column
 * @param {Function} renderAllColumns - Function to render all columns
 * @param {Function} addTaskToState - Function to add task to state
 * @param {Function} updateTaskInState - Function to update task in state
 * @param {string|null} [overrideColumnId] - Where new tasks go when the modal offers no column
 * @param {Function|null} [moveTask] - (taskId, columnId, position), for a changed column
 * @returns {Function} The submit handler
 */
export function createTaskFormSubmitHandler(elements, renderColumn, renderAllColumns, addTaskToState, updateTaskInState, overrideColumnId = null, moveTask = null) {
    return async function handleTaskFormSubmit(e) {
        e.preventDefault();

        if (saving) return;

        const values = readTaskForm(elements);
        const columnId = getSelectedColumn();

        if (!values.title) {
            elements.toaster.warning('Title is required');
            return;
        }

        // Taken before the modal closes, because closing clears the panel.
        // Empty in edit mode — those uploads already happened inline.
        const pendingFiles = takePendingFiles();

        setSaving(elements, true);

        if (editingTaskId) {
            // UPDATE: Optimistic UI with rollback
            const taskId = editingTaskId;
            // Only what was changed here, and what it was changed from: an edit
            // made somewhere else is then kept, or refused with a 409.
            const changes = Object.fromEntries(Object.entries(values).filter(([field, value]) => value !== opened.values[field]));
            const base = Object.fromEntries(Object.keys(changes).map(field => [field, opened.task[field] ?? null]));
            const current = tasks.find(t => t.id === taskId);
            const previous = Object.fromEntries(Object.keys(changes).map(field => [field, current?.[field]]));

            // Optimistic update
            updateTaskInState(taskId, changes);
            renderAllColumns();

            try {
                if (Object.keys(changes).length > 0) {
                    // Replace with server response (includes updated log, etc.)
                    updateTaskInState(taskId, await updateTaskApi(taskId, { ...changes, base }));
                    renderAllColumns();
                }
            } catch (error) {
                // Only this task goes back: the others may have changed meanwhile
                const newer = error.status === 409 ? error.body.task : null;
                updateTaskInState(taskId, newer || previous);
                renderAllColumns();
                console.error('Error updating task:', error);
                // Now the newer text has been seen, saving again replaces it
                if (newer) opened.task = newer;
                keepFormOpen(elements, newer ? describeConflicts(error.body) : notSavedText(error));
                return;
            }
            closeAfterSave(elements);
            // Its own request, after the save, so it lands in the task's log
            // and has its own rollback.
            if (moveTask && columnId && columnId !== opened.columnId) await moveTask(taskId, columnId, 0);
        } else {
            // CREATE: Optimistic UI with rollback
            const defaultColumnId = overrideColumnId || columnId || columns[0]?.id || 'todo';
            const tempId = generateTempId();
            const tempTask = {
                id: tempId,
                ...values,
                status: defaultColumnId,
                position: 0, // Will be at top
                log: [],
                createdDate: new Date().toISOString()
            };

            // Optimistic add
            addTaskToState(tempTask);
            renderColumn(defaultColumnId);

            let newTask;
            try {
                newTask = await createTaskApi({ ...values, status: defaultColumnId });
            } catch (error) {
                // Rollback on failure - remove temp task
                removeTask(tempId);
                renderColumn(defaultColumnId);
                console.error('Error creating task:', error);
                keepFormOpen(elements, notSavedText(error), pendingFiles);
                return;
            }
            // Replace temp task with real one from server
            replaceTask(tempId, newTask);
            // The list was loaded again while saving, without the temp task
            if (!tasks.some(t => t.id === newTask.id)) addTaskToState(newTask);
            renderColumn(defaultColumnId);
            pendingFiles.push(...takePendingFiles());   // dropped while saving
            closeAfterSave(elements);

            // Files queued while the task had no id can be uploaded now.
            // Deliberately after the card is on screen: the task is saved
            // either way, and a slow upload shouldn't hold up the board.
            if (pendingFiles.length > 0) {
                await flushPendingAttachments(newTask.id, pendingFiles, elements, {
                    onChange: (attachments) => updateTaskInState(newTask.id, { attachments })
                });
                renderColumn(defaultColumnId);
            }
        }
    };
}

// ==========================================
// Saving the task form
//
// The card changes at once, but the dialog closes only when the server has
// answered. Whatever goes wrong, the words are still there.
// ==========================================

/**
 * What the edit form was opened with: the values it showed, and the task they
 * came from. Kept from the moment of opening. Read at saving time, a reload in
 * between would hide a change made somewhere else.
 * @type {{values: Object, task: Object, columnId: string}|null}
 */
let opened = null;

/** True while a save is on its way. */
let saving = false;

/** Names of the task fields, for a message. */
const FIELD_NAMES = {
    title: 'Title', description: 'Description', priority: 'Priority', category: 'Category',
    epicId: 'Epic', points: 'Size', deadline: 'Deadline', snoozeUntil: 'Snooze'
};

/** @returns {Object} The form's fields, as the API takes them. */
function readTaskForm(elements) {
    const isoOrNull = (value) => (value ? new Date(value).toISOString() : null);
    return {
        title: elements.taskTitle.textContent.trim(),
        description: elements.taskDescription.value.trim(),
        priority: elements.taskPriority.checked,
        category: getSelectedCategory(),
        epicId: getSelectedEpic(),
        points: getSelectedPoints(),
        deadline: isoOrNull(elements.taskDeadline.value),
        snoozeUntil: isoOrNull(elements.taskSnooze.value)
    };
}

/**
 * Freezes the form while a save is on its way: words typed into it now would
 * be in neither the saved task nor the closed dialog.
 */
function setSaving(elements, isSaving) {
    saving = isSaving;
    elements.taskForm.inert = isSaving;
    elements.taskTitle.inert = isSaving;
    const saveBtn = elements.taskModalActions.querySelector('[type="submit"]');
    if (isSaving) {
        showFormNote('');
        saveBtn.dataset.label = saveBtn.getAttribute('label');
        saveBtn.setAttribute('label', 'Saving…');
    } else {
        saveBtn.setAttribute('label', saveBtn.dataset.label);
    }
}

/**
 * The dialog has one form. Until its save is answered it may have to come back
 * with the words in it, so nothing else may use it.
 * @returns {boolean} true when the caller has to stop
 */
function isFormBusy(elements) {
    if (saving) elements.toaster.info('Still saving the last task. Try again in a moment.');
    return saving;
}

function closeAfterSave(elements) {
    setSaving(elements, false);
    elements.taskModal.close();
}

/**
 * After a failed save: the form stays, or comes back when it was closed
 * meanwhile, with everything in it and the reason above it.
 * @param {Object} elements
 * @param {string} reason
 * @param {Array<File>} [files] - Files that were waiting for the save
 */
function keepFormOpen(elements, reason, files = []) {
    setSaving(elements, false);
    if (!elements.taskModal.hasAttribute('open')) elements.taskModal.open();
    restorePendingFiles(files);
    showFormNote(reason);
    // No toast on top of the note: it would cover the Save button. The note gets
    // the focus, not Save: a second Enter would save again before it was read,
    // and after a conflict that replaces the other text.
    document.querySelector('.js-taskFormNote').focus();
}

/** Shows a message above the form; an empty one hides it. */
function showFormNote(text) {
    const note = document.querySelector('.js-taskFormNote');
    note.textContent = text;
    note.hidden = !text;
    if (text) note.scrollIntoView({ block: 'nearest' });
}

/** @returns {string} Why a save failed, in the server's words when it answered. */
function notSavedText(error) {
    const reason = error instanceof TypeError ? 'The server does not answer' : error.message;
    return `Not saved. ${reason.replace(/\.$/, '')}. Your text is still here.`;
}

/** @returns {string} What a field holds, for a message. */
function describeFieldValue(field, value) {
    if (field === 'priority') return value ? 'yes' : 'no';
    if (field === 'epicId') return epics.find(e => e.id === value)?.name || 'none';
    if (field === 'category') return categories.find(c => c.id === (value || DEFAULT_CATEGORY_ID))?.name || 'none';
    if ((field === 'deadline' || field === 'snoozeUntil') && value) return new Date(value).toLocaleString();
    return value ? String(value) : 'empty';
}

/**
 * @param {{conflicts: string[], task: Object}} answer - The body of a 409
 * @returns {string}
 */
function describeConflicts({ conflicts, task }) {
    return [
        'Not saved. This task was changed somewhere else. Your version is still in the form: save again to use it. The other version says:',
        ...conflicts.map(field => `${FIELD_NAMES[field]}: ${describeFieldValue(field, task[field])}`)
    ].join('\n\n');
}

/** @type {Object|null} Cached refs to the shared confirmation modal. Looked up
 *  lazily so page modules can call openConfirmDialog() without threading
 *  `elements` through. */
let confirmDialogEls = null;

/**
 * Resolves (and caches) the shared confirmation modal's elements.
 * @returns {{modal: HTMLElement, title: HTMLElement, message: HTMLElement,
 *            cancel: HTMLElement, accept: HTMLElement}}
 */
function getConfirmDialogEls() {
    if (!confirmDialogEls) {
        confirmDialogEls = {
            modal:   document.querySelector('.js-confirmModal'),
            title:   document.querySelector('.js-confirmTitle'),
            message: document.querySelector('.js-confirmMessage'),
            cancel:  document.querySelector('.js-confirmCancel'),
            accept:  document.querySelector('.js-confirmAccept')
        };
    }
    return confirmDialogEls;
}

/**
 * Opens the shared confirmation modal and resolves with the user's answer.
 *
 * One `<modal-dialog class="js-confirmModal">` in index.html backs every
 * confirmable action — a new one needs no markup and no wiring, just copy:
 *
 *   if (!await openConfirmDialog({ title: 'Archive Tasks', message: '…' })) return;
 *
 * Cancel, Escape, the backdrop and the ✕ button all resolve `false`.
 *
 * @param {Object} opts
 * @param {string} opts.title - Dialog heading (also its accessible name)
 * @param {string} opts.message - Body copy; say what happens and whether it's reversible
 * @param {string} [opts.confirmLabel='Confirm'] - Accept button label
 * @param {string} [opts.cancelLabel='Cancel'] - Cancel button label
 * @param {'delete'|'primary'} [opts.variant='delete'] - Accept button style;
 *        'delete' (red) for irreversible actions, 'primary' for reversible ones
 * @returns {Promise<boolean>} true when confirmed, false otherwise
 */
export function openConfirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', variant = 'delete' }) {
    const els = getConfirmDialogEls();
    els.title.textContent = title;
    els.message.textContent = message;
    els.accept.textContent = confirmLabel;
    els.cancel.textContent = cancelLabel;
    els.accept.className = `btn --${variant} js-confirmAccept js-modalDefault`;

    return new Promise(resolve => {
        let settled = false;

        // Listeners are detached before close() so the modal-closed handler
        // can't re-enter and resolve false over an accepted answer.
        const finish = (result) => {
            if (settled) return;
            settled = true;
            els.accept.removeEventListener('click', onAccept);
            els.cancel.removeEventListener('click', onCancel);
            els.modal.removeEventListener('modal-closed', onDismiss);
            els.modal.close();
            resolve(result);
        };
        const onAccept = () => finish(true);
        const onCancel = () => finish(false);
        const onDismiss = () => finish(false);  // Escape, backdrop, ✕

        els.accept.addEventListener('click', onAccept);
        els.cancel.addEventListener('click', onCancel);
        els.modal.addEventListener('modal-closed', onDismiss);
        els.modal.open();

        // The modal focuses its first control (Cancel) on open. For reversible
        // actions move focus to the accept button so Enter confirms; for
        // irreversible ones leave it on Cancel, so a stray Enter cannot delete
        // anything — Enter still confirms via .js-modalDefault when focus is
        // not on a button.
        if (variant !== 'delete') els.accept.focus();
    });
}

/**
 * Asks for confirmation, then deletes the task currently open in the task modal.
 * @param {Object} elements - DOM element references
 * @param {Function} render - Re-render callback for the calling page
 */
export async function openDeleteConfirmation(elements, render) {
    const task = tasks.find(t => t.id === editingTaskId);
    const confirmed = await openConfirmDialog({
        title: 'Delete task',
        message: task
            ? `Delete "${task.title}"? This cannot be undone — unlike archiving, the task is not recoverable.`
            : 'Delete this task? This cannot be undone.',
        confirmLabel: 'Delete'
    });
    if (confirmed) await deleteEditingTask(elements, render);
}

/**
 * Deletes the task being edited using optimistic UI.
 * Updates UI immediately, then makes API call. Rolls back on failure.
 * @param {Object} elements - DOM element references
 * @param {Function} render - Re-render callback for the calling page
 */
async function deleteEditingTask(elements, render) {
    if (!editingTaskId) return;

    // Save snapshot for potential rollback
    const previousTasks = createTasksSnapshot();
    const taskId = editingTaskId;

    // Optimistic UI: Update immediately
    removeTask(taskId);
    render();
    elements.taskModal.close();
    setEditingTaskId(null);

    try {
        await deleteTaskApi(taskId);
        // Success! UI already shows correct state
    } catch (error) {
        // Rollback: Restore previous state
        restoreTasksFromSnapshot(previousTasks);
        render();
        console.error('Error deleting task:', error);
        elements.toaster.error('Failed to delete task. Changes have been reverted.');
    }
}

// ==========================================
// Reports Modal Functions
// ==========================================

/**
 * Renders a single report view.
 * Supports both the new format (content.columns array) and the legacy format
 * (content.todo / content.inProgress / content.waiting / content.archived).
 * The back button is rendered with no handler — the caller is expected to
 * attach one (e.g., reports-page.js attaches a "close modal" handler).
 * @param {Object} report - The report to display
 * @param {Object} elements - DOM element references
 */
export function renderReportView(report, elements) {
    // Determine which format this report uses
    const isNewFormat = Array.isArray(report.content?.columns);

    // The columns hold titles only. A task worked on in the period has its
    // description in the activity; reports made before 2.72 have them in both.
    const { completed = [], advanced = [], created = [] } = report.activity || {};
    const descriptions = new Map([...completed, ...advanced, ...created].map(t => [t.id, t.description]));
    const describe = task => ({ ...task, description: task.description || descriptions.get(task.id) });

    const columnSectionsHtml = isNewFormat
        ? report.content.columns.map(col =>
            renderReportSection(escapeHtml(col.columnName), col.tasks.map(describe))
          ).join('')
        : [
            renderReportSection('Completed Tasks (Archived)', report.content.archived),
            renderReportSection('In Progress', report.content.inProgress),
            renderReportSection('Waiting/Blocked', report.content.waiting),
            renderReportSection('To Do', report.content.todo)
          ].join('');

    elements.reportsContainer.innerHTML = `
        <div class="reportDetail">
            <div class="reportDetail__header">
                <button class="reportDetail__backBtn js-backToReportsBtn">← Back to Reports</button>
                <h3>${escapeHtml(report.title)}</h3>
            </div>

            ${renderReportSummary(report)}

            ${columnSectionsHtml}

            <div class="reportDetail__section">
                <h4>Notes</h4>
                ${report.notes && (typeof report.notes === 'string' ? report.notes.trim() : report.notes.length > 0) ?
                    (typeof report.notes === 'string' ?
                        `<pre class="reportDetail__notesText">${escapeHtml(report.notes)}</pre>` :
                        report.notes.map(note => `
                            <div class="reportDetail__notesItem ${note.checked ? '--checked' : ''}">
                                ${note.checked ? '☑' : '☐'} ${escapeHtml(note.text)}
                            </div>
                        `).join('')
                    ) :
                    '<div class="emptyState">No notes</div>'
                }
            </div>
        </div>
    `;
}

/**
 * Renders a section of a report with tasks grouped by category.
 * @param {string} title - Section title (e.g., "Completed Tasks")
 * @param {Array<Object>} taskList - Array of task objects to display
 * @returns {string} HTML string for the report section
 */
/**
 * Renders the AI summary block at the top of a report — the part that gets
 * read out in a one-to-one, above the raw data that backs it.
 *
 * Three states: a written summary, a report old enough to predate period
 * tracking, or one whose summary hasn't been written yet.
 *
 * @param {Object} report
 * @returns {string} HTML
 */
export function renderReportSummary(report) {
    // Reports generated before periods existed are board snapshots; there is
    // nothing honest to summarise from them.
    if (!report.activity) return '';

    const summary = report.summary;
    if (!summary) {
        return `
            <div class="reportSummary reportSummary--empty">
                <div class="reportSummary__title">Summary</div>
                <p class="reportSummary__hint">Not written yet.</p>
                <button type="button" class="btn --secondary --sm js-resummariseBtn">Regenerate summary</button>
            </div>
        `;
    }

    const period = report.period
        ? `${localDay(report.period.start)} → ${localDay(report.period.end)}`
        : '';

    const silosHtml = summary.silos.map(silo => `
        <div class="reportSummary__silo">
            <div class="reportSummary__siloName">
                ${escapeHtml(silo.epic)}
                ${silo.stakeholder ? `<span class="reportSummary__stakeholder">${escapeHtml(silo.stakeholder)}</span>` : ''}
            </div>
            <ul class="reportSummary__bullets">
                ${silo.bullets.map(b => `<li>${escapeHtml(b)}</li>`).join('')}
            </ul>
        </div>
    `).join('');

    const attentionHtml = summary.attention?.length ? `
        <div class="reportSummary__silo reportSummary__silo--attention">
            <div class="reportSummary__siloName">Needs attention</div>
            <ul class="reportSummary__bullets">
                ${summary.attention.map(a => `<li>${escapeHtml(a)}</li>`).join('')}
            </ul>
        </div>
    ` : '';

    return `
        <div class="reportSummary">
            <div class="reportSummary__head">
                <div class="reportSummary__title">Summary${period ? ` · ${escapeHtml(period)}` : ''}</div>
                <div class="reportSummary__actions">
                    <button type="button" class="btn --secondary --sm js-copyBulletsBtn">Copy as bullets</button>
                    <button type="button" class="btn --secondary --sm js-resummariseBtn">Regenerate summary</button>
                </div>
            </div>
            <p class="reportSummary__tldr">${escapeHtml(summary.tldr)}</p>
            ${silosHtml}
            ${attentionHtml}
        </div>
    `;
}

export function renderReportSection(title, taskList) {
    if (!taskList || taskList.length === 0) {
        return `
            <div class="reportDetail__section">
                <h4>${title}</h4>
                <div class="emptyState">No tasks</div>
            </div>
        `;
    }

    // Group tasks by category
    const grouped = {};
    taskList.forEach(task => {
        const cat = task.category || 1;
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push(task);
    });

    // Sort category keys numerically
    const sortedKeys = Object.keys(grouped).map(Number).sort((a, b) => a - b);

    // Build category + epic lookups from state ONCE (SPEC Code Rule 4 — no
    // .find() inside loops). Was O(tasks × epics) before; now O(epics + tasks).
    const categoryLookup = new Map(categories.map(c => [c.id, c.name]));
    const epicLookup     = new Map(epics.map(e => [e.id, e]));

    const taskHtml = sortedKeys.map(catKey => {
        // Prefer categoryName stored on tasks (for reports with snapshot data), else use dynamic lookup
        const catTasks = grouped[catKey];
        const catLabel = catTasks[0]?.categoryName || categoryLookup.get(catKey) || 'Unknown';
        return `
            <div class="reportDetail__categoryGroup">
                <div class="reportDetail__categoryLabel">${escapeHtml(catLabel)}</div>
                ${catTasks.map(task => {
                    const epicName = task.epicId ? (epicLookup.get(task.epicId)?.name || '') : '';
                    const epicLabel = epicName ? ` | ${escapeHtml(epicName)}` : '';
                    return `
                    <div class="reportDetail__task">
                        <div class="reportDetail__taskId">[${escapeHtml(task.id.substring(0, 8))}${epicLabel}]</div>
                        <div class="reportDetail__taskTitle">${escapeHtml(task.title)}</div>
                        ${task.description ? `<div class="reportDetail__taskDesc">Description: ${escapeHtml(task.description)}</div>` : ''}
                    </div>
                    `;
                }).join('')}
            </div>
        `;
    }).join('');

    return `
        <div class="reportDetail__section">
            <h4>${title}</h4>
            ${taskHtml}
        </div>
    `;
}


/**
 * Renders the clickable epic pills in the task modal — one per epic, each filled
 * with the task-card epic-bar colour standard (tint + colour label). Toggleable
 * single-select: clicking the selected epic again clears it (no epic); the
 * toggle-off is wired in app.js. No selection = no epic.
 * @param {HTMLElement} container - The container element (.js-epicPills)
 * @param {string} selectedEpicId - The currently selected epic ID ('' = none)
 */
export function renderEpicPills(container, selectedEpicId) {
    const sel = selectedEpicId || null;
    container.innerHTML = '';

    const addPill = (epic) => {
        const lbl = document.createElement('label');
        lbl.className = 'taskForm__epicPill';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'task-epic';
        radio.value = epic.id;
        if (epic.id === sel) radio.checked = true;
        const span = document.createElement('span');
        // Same colour standard as the task-card epic bar: the hue flows in as
        // --epic-color and CSS does the tint + label colour (color-mix).
        span.style.setProperty('--epic-color', epic.color);
        span.textContent = epic.name;
        lbl.appendChild(radio);
        lbl.appendChild(span);
        container.appendChild(lbl);
    };

    // No "No epic" option — the pills toggle: clicking the selected epic again
    // clears it (handled in app.js). No selection = no epic.
    epics.forEach(addPill);
}

/**
 * Gets the currently selected epic ID from the epic pills, or null.
 * @returns {string|null}
 */
/**
 * Renders the story-point pills into the task modal.
 *
 * Toggleable single-select, matching the epic pills: clicking the selected
 * value again clears the estimate (handled in app.js). No "unestimated" pill —
 * no selection means unestimated.
 *
 * @param {HTMLElement} container
 * @param {number|null} selectedPoints
 */
export function renderPointsPills(container, selectedPoints) {
    if (!container) return;
    container.innerHTML = '';

    for (const value of STORY_POINTS) {
        const lbl = document.createElement('label');
        lbl.className = 'taskForm__pointPill';
        lbl.title = STORY_POINT_LABELS[value] || '';
        // 100 is the "too big to size" value — shown as ∞, because that is what
        // it means. Stored as a number so sorting and validation stay simple.
        if (value === STORY_POINTS_INFINITE) lbl.classList.add('--infinite');

        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'task-points';
        radio.value = String(value);
        if (Number(selectedPoints) === value) radio.checked = true;

        const span = document.createElement('span');
        span.textContent = value === STORY_POINTS_INFINITE ? '∞' : String(value);

        lbl.appendChild(radio);
        lbl.appendChild(span);
        container.appendChild(lbl);
    }
}

/**
 * Reads the selected story points from the task modal.
 * @returns {number|null} null when unestimated
 */
export function getSelectedPoints() {
    const selected = document.querySelector('input[name="task-points"]:checked');
    return selected ? Number(selected.value) : null;
}

/**
 * Renders the column choice in the task modal, using the category pill style.
 * Board only: on the backlog page, Promote is what moves a task.
 * @param {Object} elements - DOM element references
 * @param {string} [selectedId] - Defaults to the first board column.
 */
function renderColumnPills(elements, selectedId) {
    const { columnGroup, columnPills } = elements;
    if (!columnGroup) return;
    const boardColumns = document.body.dataset.page === 'board' ? columns.filter(c => !c.isBacklog) : [];
    columnGroup.hidden = boardColumns.length === 0;
    columnPills.innerHTML = '';

    const selected = selectedId || boardColumns[0]?.id;
    for (const col of boardColumns) {
        const lbl = document.createElement('label');
        lbl.className = 'taskForm__categoryPill';

        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'task-column';
        radio.value = col.id;
        radio.checked = col.id === selected;

        const span = document.createElement('span');
        span.textContent = col.name;

        lbl.append(radio, span);
        columnPills.appendChild(lbl);
    }
}

/**
 * Reads the chosen column from the task modal.
 * @returns {string|null} null when the modal does not offer the choice
 */
function getSelectedColumn() {
    return document.querySelector('input[name="task-column"]:checked')?.value || null;
}

export function getSelectedEpic() {
    const selected = document.querySelector('input[name="task-epic"]:checked');
    return (selected && selected.value) ? selected.value : null;
}


// ==========================================
// AI Staged Task Modals
// ==========================================

/**
 * Internal helper: populates the task modal form with staged task data and opens it.
 * @param {Object} stagedTask
 * @param {Object} elements
 * @param {string} titlePrefix - Prefix to prepend to task title (e.g. "(Clone) ")
 * @param {Function} onSave - Called with ({ title, description, priority, epicId, points,
 *        category, deadline }, files). Rejects when nothing was saved: the form then stays open
 */
function _openStagedTaskForm(stagedTask, elements, titlePrefix, onSave) {
    if (isFormBusy(elements)) return;
    showFormNote('');
    setEditingTaskId(null);
    elements.taskForm.reset();

    elements.taskTitle.textContent = titlePrefix + (stagedTask.title || '');
    elements.taskDescription.value = stagedTask.description || '';
    elements.taskPriority.checked  = stagedTask.priority || false;

    renderCategoryPills(elements.categoryPills);
    setCategorySelection(stagedTask.category || DEFAULT_CATEGORY_ID);
    renderEpicPills(elements.epicPills, stagedTask.epicId || '');
    renderPointsPills(elements.pointsPills, stagedTask.points ?? null);
    renderColumnPills(elements);

    renderTaskLog(elements, []);

    if (stagedTask.deadline && !titlePrefix) {
        elements.taskDeadline.value       = toDatetimeLocalValue(new Date(stagedTask.deadline));
        elements.deadlineHint.textContent = formatRelativeTime(stagedTask.deadline);
    } else {
        elements.taskDeadline.value       = '';
        elements.deadlineHint.textContent = '';
    }
    elements.taskSnooze.value       = '';
    elements.snoozeHint.textContent = '';

    // A staged task has a real id, so its files upload straight away — unless
    // this is the clone path, which becomes a new task and starts empty.
    if (titlePrefix) {
        openAttachmentsFor(null, []);
    } else {
        openAttachmentsFor(stagedTask.id, stagedTask.attachments || [], {
            onChange: (attachments) => { stagedTask.attachments = attachments; }
        });
    }

    // Render Cancel + Save only (no Delete, no Clone)
    elements.taskModalActions.innerHTML = '';
    const rightActions = document.createElement('div');
    rightActions.className = 'modal__actionsRight';

    const cancelBtn = document.createElement('custom-button');
    cancelBtn.setAttribute('label', 'Cancel');

    const saveBtn = document.createElement('custom-button');
    saveBtn.setAttribute('label', 'Save');
    saveBtn.setAttribute('modifier', 'save');
    saveBtn.setAttribute('type', 'submit');

    rightActions.appendChild(cancelBtn);
    rightActions.appendChild(saveBtn);
    elements.taskModalActions.appendChild(rightActions);

    function cleanup() {
        elements.taskForm.onsubmit = null;
        cancelBtn.removeEventListener('click', onCancel);
    }

    function onCancel() {
        cleanup();
        elements.taskModal.close();
    }

    elements.taskForm.onsubmit = async (e) => {
        e.preventDefault();
        if (saving) return;
        const files = takePendingFiles();
        const { snoozeUntil, ...values } = readTaskForm(elements);   // a staged task has no snooze
        setSaving(elements, true);
        try {
            await onSave(values, files);
        } catch (error) {
            console.error('Error saving staged task:', error);
            keepFormOpen(elements, notSavedText(error), files);
            return;
        }
        cleanup();
        closeAfterSave(elements);
    };

    cancelBtn.addEventListener('click', onCancel);

    syncScheduleSummary(elements);

    elements.taskModal.open();
    focusTaskTitle(elements.taskTitle, true);
}

/**
 * Opens the task modal pre-filled with a staged task for editing.
 * On save, calls onSave(updatedFields) — the caller persists the change.
 * @param {Object} stagedTask
 * @param {Object} elements
 * @param {{ onSave: Function }} opts
 */
export function openEditStagedTaskModal(stagedTask, elements, { onSave }) {
    _openStagedTaskForm(stagedTask, elements, '', onSave);
}

/**
 * Opens the task modal pre-filled as a clone of a staged task.
 * Title is prefixed with "(Clone) ". Deadline is cleared.
 * On save, calls onSave(taskData) — the caller decides the destination.
 * @param {Object} stagedTask
 * @param {Object} elements
 * @param {{ onSave: Function }} opts
 */
export function openCloneStagedTaskModal(stagedTask, elements, { onSave }) {
    _openStagedTaskForm(stagedTask, elements, '(Clone) ', onSave);
}

/**
 * Shows plain text in a modal, preserving its formatting.
 *
 * Deliberately not rendered as HTML: this exists so the user can check what is
 * actually stored, and rendering would hide the very characters they came to
 * look at.
 *
 * @param {Object} elements
 * @param {string} title
 * @param {string} text
 */
export function openMarkdownModal(elements, title, text) {
    elements.markdownModal.querySelector('[slot="title"]').textContent = title;
    elements.markdownContainer.textContent = text;
    elements.markdownModal.open();
}
