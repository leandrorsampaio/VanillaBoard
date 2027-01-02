/**
 * Unit tests for applying accepted AI proposals (lib/ai-validators.js) to
 * tasks from before the log existed.
 *
 * Run with: node --test tests/unit/ai-proposals.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const createAiValidators = require('../../lib/ai-validators');

describe('applyProposal', () => {
    it('archives a task without a log', () => {
        const { applyProposal } = createAiValidators({});
        const tasks = [{ id: 'old', title: 'Old task', status: 'todo', position: 0 }];
        const result = applyProposal(tasks, { kind: 'delete', taskId: 'old' }, {});
        assert.strictEqual(result.ok, true);
        assert.deepStrictEqual(tasks, []);
        assert.strictEqual(result.archivedTask.status, 'archived');
        assert.deepStrictEqual(result.archivedTask.log.map(entry => entry.action), ['Archived from an AI proposal']);
    });
});
