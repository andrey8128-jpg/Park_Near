'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const {
    getDailyTaskDefinition,
    getUtcDateKey,
    recordDailyTaskAction
} = require('./daily-tasks');

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL: concurrent daily task completion awards XP exactly once', {
    skip: !connectionString
        ? 'Set TEST_DATABASE_URL to run the PostgreSQL integration test'
        : false
}, async () => {
    const schema = 'daily_task_test_' + randomUUID().replace(/-/g, '');
    const admin = new Client({ connectionString });
    const first = new Client({ connectionString });
    const second = new Client({ connectionString });
    const userId = 'integration-user';
    const date = new Date('2026-12-30T12:00:00.000Z');
    const dateKey = getUtcDateKey(date);
    const definition = getDailyTaskDefinition(userId, dateKey);

    await admin.connect();
    try {
        await admin.query('CREATE SCHEMA ' + schema);
        await Promise.all([first.connect(), second.connect()]);
        await Promise.all([
            first.query('SET search_path TO ' + schema),
            second.query('SET search_path TO ' + schema)
        ]);

        await admin.query('SET search_path TO ' + schema);
        await admin.query(`
            CREATE TABLE users (
                id TEXT PRIMARY KEY,
                data JSONB NOT NULL DEFAULT '{}'::jsonb
            );
            CREATE TABLE user_daily_tasks (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                task_date DATE NOT NULL,
                task_id TEXT NOT NULL,
                progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0),
                completed_at TIMESTAMPTZ,
                reward_xp_awarded_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (user_id, task_date)
            );
            INSERT INTO users (id, data)
            VALUES ('${userId}', '{"stats":{"bonusXp":0}}'::jsonb);
            INSERT INTO user_daily_tasks (user_id, task_date, task_id)
            VALUES ('${userId}', '${dateKey}'::date, '${definition.id}');
        `);

        const runInTransaction = async client => {
            await client.query('BEGIN');
            try {
                const result = await recordDailyTaskAction(
                    client, userId, definition.action, date
                );
                await client.query('COMMIT');
                return result;
            } catch (error) {
                await client.query('ROLLBACK');
                throw error;
            }
        };

        const results = await Promise.all([
            runInTransaction(first),
            runInTransaction(second)
        ]);

        assert.ok(results.every(result => result.completed));
        assert.ok(results.every(
            result => result.current === definition.target
        ));

        const stored = await admin.query(`
            SELECT task.progress, task.completed_at,
                   task.reward_xp_awarded_at,
                   (users.data #>> '{stats,bonusXp}')::integer AS bonus_xp
            FROM user_daily_tasks AS task
            JOIN users ON users.id = task.user_id
            WHERE task.user_id = $1 AND task.task_date = $2::date
        `, [userId, dateKey]);

        assert.equal(stored.rowCount, 1);
        assert.equal(Number(stored.rows[0].progress), definition.target);
        assert.ok(stored.rows[0].completed_at);
        assert.ok(stored.rows[0].reward_xp_awarded_at);
        assert.equal(Number(stored.rows[0].bonus_xp), definition.rewardXp);
    } finally {
        await Promise.allSettled([
            first.end(),
            second.end()
        ]);
        await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        await admin.end();
    }
});
