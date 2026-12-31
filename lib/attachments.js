/**
 * Attachments — the bytes, and every path built to reach them.
 *
 * Files are stored on disk under `data/{alias}/attachments/{taskId}/`, named
 * from an id this server generated plus an extension from a fixed allowlist.
 * Nothing a user typed ever reaches the filesystem: the original filename is
 * kept in the task's JSON for display and in a Content-Disposition header for
 * download, and is used for neither the path nor the content type.
 *
 * That is the whole security posture, and it is why the id and extension are
 * re-validated in `attachmentFilePath` even though they were validated on the
 * way in — the record has been to disk and back since.
 *
 * Without a data directory (Cloudflare) nothing can be stored: `available` is
 * false, the server answers the attachment routes with 501, and the helpers
 * that tidy up after tasks and profiles have nothing to do. A store built on
 * R2 would slot in at that branch, behind the same names — and take over the
 * reads and writes the upload, download and delete routes still do on disk.
 *
 * @param {Object} deps
 * @param {string|null} deps.DATA_DIR - Root of the per-profile data directories; null when there is no disk.
 * @param {Function} deps.generateId - Ids for stored files; never derived from user input.
 * @returns {Object} Attachment constants and helpers.
 */
const fs = require('fs').promises;
const path = require('path');

module.exports = function createAttachments({ DATA_DIR, generateId }) {

    /** Largest single file accepted, in bytes. */
    const MAX_ATTACHMENT_SIZE = 5 * 1024 * 1024;          // 5 MB

    /** Most attachments one task may carry. */
    const MAX_ATTACHMENTS_PER_TASK = 20;

    /** Total attachment bytes one profile may store on disk. */
    const MAX_PROFILE_ATTACHMENT_BYTES = 200 * 1024 * 1024;  // 200 MB

    /**
     * MIME types stored as declared. `inline` marks the ones safe to render in the
     * browser rather than force-download.
     *
     * `image/svg+xml` is deliberately absent: an SVG served from this origin can
     * execute script against the app, and every download here is same-origin.
     * Anything not listed still uploads fine — it is just stored as
     * application/octet-stream and can only ever be downloaded, never rendered.
     */
    const ATTACHMENT_TYPES = {
        'image/png':       { ext: '.png',  inline: true  },
        'image/jpeg':      { ext: '.jpg',  inline: true  },
        'image/gif':       { ext: '.gif',  inline: true  },
        'image/webp':      { ext: '.webp', inline: true  },
        'image/avif':      { ext: '.avif', inline: true  },
        'application/pdf': { ext: '.pdf',  inline: true  },
        'text/plain':      { ext: '.txt',  inline: true  },
        'text/csv':        { ext: '.csv',  inline: false },
        'application/json':{ ext: '.json', inline: false },
        'application/zip': { ext: '.zip',  inline: false }
    };

    /** Fallback for any MIME type outside the allowlist. */
    const ATTACHMENT_FALLBACK = { mime: 'application/octet-stream', ext: '.bin', inline: false };

    /** Stored ids are base36 from generateId(); anything else never touches a path. */
    const ATTACHMENT_ID_REGEX = /^[a-z0-9]{1,32}$/;

    const ATTACHMENT_EXT_REGEX = /^\.[a-z0-9]{1,8}$/;

    /** Wider than our own ids, so old or hand-made ones keep working — but never a dot or a slash. */
    const isSafeTaskId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

    /**
     * Builds a Content-Disposition header for a download. RFC 6266: the plain
     * `filename` carries an ASCII-safe fallback for old clients, `filename*`
     * carries the real UTF-8 name. Quotes and backslashes are stripped from the
     * fallback so a crafted name can't inject extra header parameters.
     * @param {boolean} inline - Render in the browser instead of downloading.
     * @param {string} name - Original filename.
     * @returns {string}
     */
    function buildContentDisposition(inline, name) {
        const safeName = String(name || 'attachment')
            .replace(/[^\x20-\x7e]/g, '_')
            .replace(/["\\]/g, '_');
        const disposition = inline ? 'inline' : 'attachment';
        return `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(name || 'attachment')}`;
    }

    // No disk: nothing was ever stored, so nothing to measure, move or remove.
    if (!DATA_DIR) {
        return {
            available: false,
            ATTACHMENT_FALLBACK,
            MAX_ATTACHMENT_SIZE,
            MAX_ATTACHMENTS_PER_TASK,
            MAX_PROFILE_ATTACHMENT_BYTES,
            ATTACHMENT_TYPES,
            buildContentDisposition,
            attachmentsDir: () => null,
            attachmentFilePath: () => null,
            profileAttachmentBytes: async () => 0,
            removeTaskAttachments: async () => {},
            moveTaskAttachments: async () => [],
            hasProfileAttachments: async () => false,
            renameProfileAttachments: async () => {},
            removeProfileAttachments: async () => {}
        };
    }

    /**
     * Directory holding one task's attachment files. Throws on an id that is
     * not a plain name: ids can come from a hand-edited file or an imported
     * backup, and one like `../..` would lead outside the attachments directory.
     */
    function attachmentsDir(alias, taskId) {
        if (!isSafeTaskId(taskId)) throw new Error('Invalid task id');
        return path.join(DATA_DIR, alias, 'attachments', taskId);
    }

    /**
     * Absolute path of one stored attachment, or null when the metadata record is
     * malformed. Both components are re-validated here so a hand-edited JSON file
     * can't build a path outside the attachments directory.
     * @param {string} alias
     * @param {string} taskId
     * @param {{id: string, ext: string}} attachment
     * @returns {string|null}
     */
    function attachmentFilePath(alias, taskId, attachment) {
        const id = attachment && attachment.id;
        const ext = (attachment && attachment.ext) || ATTACHMENT_FALLBACK.ext;
        if (!isSafeTaskId(taskId)) return null;
        if (!ATTACHMENT_ID_REGEX.test(id || '') || !ATTACHMENT_EXT_REGEX.test(ext)) return null;
        return path.join(attachmentsDir(alias, taskId), id + ext);
    }

    /**
     * Total bytes currently stored under a profile's attachments directory.
     * Measured from disk rather than summed from metadata so orphaned files still
     * count against the budget — this guards disk usage, not bookkeeping.
     * @param {string} alias
     * @returns {Promise<number>}
     */
    async function profileAttachmentBytes(alias) {
        const root = path.join(DATA_DIR, alias, 'attachments');
        let taskDirs;
        try {
            taskDirs = await fs.readdir(root, { withFileTypes: true });
        } catch {
            return 0;   // no attachments directory yet
        }

        let total = 0;
        for (const dirent of taskDirs) {
            if (!dirent.isDirectory()) continue;
            const dir = path.join(root, dirent.name);
            let files;
            try {
                files = await fs.readdir(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const file of files) {
                if (!file.isFile()) continue;
                try {
                    total += (await fs.stat(path.join(dir, file.name))).size;
                } catch { /* vanished mid-walk — not our problem */ }
            }
        }
        return total;
    }

    /**
     * Removes a task's whole attachment directory. Best effort: a failure here
     * leaves disk clutter but never breaks the delete that triggered it.
     * @param {string} alias
     * @param {string} taskId
     */
    async function removeTaskAttachments(alias, taskId) {
        try {
            await fs.rm(attachmentsDir(alias, taskId), { recursive: true, force: true });
        } catch (err) {
            console.warn(`Attachment cleanup failed for task ${taskId}:`, err.message);
        }
    }

    /**
     * Re-keys a task's attachment directory when the task itself gets a new id
     * (promoting a staged task creates a new board/backlog task). Returns the
     * attachment metadata to copy onto the new task, or an empty array.
     * @param {string} alias
     * @param {string} fromTaskId
     * @param {string} toTaskId
     * @param {Array|undefined} attachments
     * @returns {Promise<Array>}
     */
    async function moveTaskAttachments(alias, fromTaskId, toTaskId, attachments) {
        const list = Array.isArray(attachments) ? attachments : [];
        if (list.length === 0) return [];
        try {
            await fs.rename(attachmentsDir(alias, fromTaskId), attachmentsDir(alias, toTaskId));
            return list;
        } catch (err) {
            // The files stayed put but the task they belonged to is gone — drop the
            // metadata rather than hand the new task a list of dead links.
            console.warn(`Attachment move failed ${fromTaskId} -> ${toTaskId}:`, err.message);
            return [];
        }
    }

    /**
     * Whether attachments are stored under an alias. An import or a restore
     * leaves those of the profiles it removes, so a free alias can have some.
     * @param {string} alias
     * @returns {Promise<boolean>}
     */
    async function hasProfileAttachments(alias) {
        try {
            await fs.access(path.join(DATA_DIR, alias, 'attachments'));
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Moves a profile's attachments when its alias changes. Runs after the
     * storage driver has re-keyed the documents: the JSON driver renames the
     * whole profile directory, attachments included, so there is often
     * nothing left here to move.
     * @param {string} oldAlias
     * @param {string} newAlias
     */
    async function renameProfileAttachments(oldAlias, newAlias) {
        const oldRoot = path.join(DATA_DIR, oldAlias, 'attachments');
        // Already moved with the profile, or never had any.
        if (!(await hasProfileAttachments(oldAlias))) return;
        await fs.mkdir(path.join(DATA_DIR, newAlias), { recursive: true });
        await fs.rename(oldRoot, path.join(DATA_DIR, newAlias, 'attachments'));
        // Empty unless something else lives there; then it stays.
        try { await fs.rmdir(path.join(DATA_DIR, oldAlias)); } catch { /* not empty */ }
    }

    /**
     * Deletes a profile's attachments, then its directory once nothing else
     * is in it. Runs after the storage driver has dropped the documents.
     * @param {string} alias
     */
    async function removeProfileAttachments(alias) {
        await fs.rm(path.join(DATA_DIR, alias, 'attachments'), { recursive: true, force: true });
        try { await fs.rmdir(path.join(DATA_DIR, alias)); } catch { /* absent, or not empty */ }
    }

    return {
        available: true,
        // The upload and download routes both need the fallback, for a type
        // that is not on the allowlist: stored as octet-stream, served as a
        // download rather than inline.
        ATTACHMENT_FALLBACK,
        MAX_ATTACHMENT_SIZE,
        MAX_ATTACHMENTS_PER_TASK,
        MAX_PROFILE_ATTACHMENT_BYTES,
        ATTACHMENT_TYPES,
        buildContentDisposition,
        attachmentsDir,
        attachmentFilePath,
        profileAttachmentBytes,
        removeTaskAttachments,
        moveTaskAttachments,
        hasProfileAttachments,
        renameProfileAttachments,
        removeProfileAttachments
    };
};
