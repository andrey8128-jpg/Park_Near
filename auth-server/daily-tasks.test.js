'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DAILY_TASKS,
    getUtcDateKey,
    getDailyTaskDefinition,
    recordDailyTaskAction
} = require('./daily-tasks');

test('daily task selection is stable for the same user and UTC date', () => {
    const first = getDailyTaskDefinition('user-1', '2026-12-30');
    const second = getDailyTaskDefinition('user-1', '2026-12-30');
    assert.equal(first.id, second.id);
    assert.ok(DAILY_TASKS.some(task => task.id === first.id));
});

test('daily task date key uses UTC', () => {
    assert.equal(
        getUtcDateKey(new Date('2026-12-30T23:30:00-03:00')),
        '2026-12-31'
    );
});

test('matching daily task action completes once and awards XP once', async () => {
    const date = new Date('2026-12-30T12:00:00Z');
    const definition = getDailyTaskDefinition('user-1', getUtcDateKey(date));
    const userUpdates = [];
    let completionUpdates = 0;
    const client = {
        async query(sql, params = []) {
            if (sql.includes('INSERT INTO user_daily_tasks')) {
                return { rowCount: 0, rows: [] };
            }
            if (sql.includes('SELECT task_id, progress')) {
                return {
                    rowCount: 1,
                    rows: [{
                        task_id: definition.id,
                        progress: 0,
                        completed_at: null,
                        reward_xp_awarded_at: null
                    }]
                };
            }
            if (sql.includes('UPDATE user_daily_tasks')) {
                completionUpdates += 1;
                return {
                    rowCount: 1,
                    rows: [{
                        progress: 1,
                        completed_at: new Date('2026-12-30T12:01:00Z'),
                        reward_xp_awarded_at: new Date('2026-12-30T12:01:00Z')
                    }]
                };
            }
            if (sql.includes('UPDATE users')) {
                userUpdates.push(params[1]);
                return { rowCount: 1, rows: [] };
            }
            throw new Error('Unexpected SQL in daily task test');
        }
    };

    const result = await recordDailyTaskAction(
        client,
        'user-1',
        definition.action,
        date
    );

    assert.equal(result.completed, true);
    assert.equal(result.current, definition.target);
    assert.equal(result.rewardXpAwarded, definition.rewardXp);
    assert.equal(completionUpdates, 1);
    assert.deepEqual(userUpdates, [definition.rewardXp]);
});

test('unrelated action does not advance or reward daily task', async () => {
    const date = new Date('2026-12-30T12:00:00Z');
    const definition = getDailyTaskDefinition('user-2', getUtcDateKey(date));
    let updateCount = 0;
    const client = {
        async query(sql) {
            if (sql.includes('INSERT INTO user_daily_tasks')) {
                return { rowCount: 0, rows: [] };
            }
            if (sql.includes('SELECT task_id, progress')) {
                return {
                    rowCount: 1,
                    rows: [{
                        task_id: definition.id,
                        progress: 0,
                        completed_at: null,
                        reward_xp_awarded_at: null
                    }]
                };
            }
            updateCount += 1;
            return { rowCount: 0, rows: [] };
        }
    };
    const otherAction = definition.action === 'parking_confirmed'
        ? 'parking_session_completed'
        : 'parking_confirmed';
    const result = await recordDailyTaskAction(client, 'user-2', otherAction, date);
    assert.equal(result.completed, false);
    assert.equal(result.current, 0);
    assert.equal(updateCount, 0);
});


test('concurrent completion requests award daily task XP only once', async () => {
    const date = new Date('2026-12-30T12:00:00Z');
    const userId = 'concurrent-user';
    const definition = getDailyTaskDefinition(userId, getUtcDateKey(date));
    const state = {
        taskId: definition.id,
        progress: 0,
        completedAt: null,
        rewardAwardedAt: null,
        bonusXp: 0
    };
    let updateWinners = 0;
    const client = {
        async query(sql, params = []) {
            if (sql.includes('INSERT INTO user_daily_tasks')) {
                return { rowCount: 0, rows: [] };
            }
            if (sql.includes('SELECT task_id, progress')) {
                return {
                    rowCount: 1,
                    rows: [{
                        task_id: state.taskId,
                        progress: state.progress,
                        completed_at: state.completedAt,
                        reward_xp_awarded_at: state.rewardAwardedAt
                    }]
                };
            }
            if (sql.includes('UPDATE user_daily_tasks')) {
                // Model PostgreSQL's conditional UPDATE after row-lock
                // serialization: only the first request can change the row.
                if (state.completedAt) return { rowCount: 0, rows: [] };
                state.progress = Math.min(definition.target, state.progress + 1);
                state.completedAt = new Date('2026-12-30T12:01:00Z');
                state.rewardAwardedAt = state.completedAt;
                updateWinners += 1;
                return {
                    rowCount: 1,
                    rows: [{
                        progress: state.progress,
                        completed_at: state.completedAt,
                        reward_xp_awarded_at: state.rewardAwardedAt
                    }]
                };
            }
            if (sql.includes('UPDATE users')) {
                state.bonusXp += params[1];
                return { rowCount: 1, rows: [] };
            }
            throw new Error('Unexpected SQL in concurrent daily task test');
        }
    };

    const results = await Promise.all([
        recordDailyTaskAction(client, userId, definition.action, date),
        recordDailyTaskAction(client, userId, definition.action, date)
    ]);

    assert.equal(results.every(result => result.completed), true);
    assert.equal(results.every(result => result.current === definition.target), true);
    assert.equal(updateWinners, 1);
    assert.equal(state.bonusXp, definition.rewardXp);
    assert.equal(state.progress, definition.target);
    assert.ok(state.completedAt);
    assert.ok(state.rewardAwardedAt);
});
