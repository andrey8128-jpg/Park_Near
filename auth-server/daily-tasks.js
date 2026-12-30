'use strict';

const DAILY_TASKS = Object.freeze([
    Object.freeze({
        id: 'confirm_parking',
        action: 'parking_confirmed',
        title: 'Проверь парковку',
        description: 'Подтверди актуальность одной парковки.',
        target: 1,
        rewardXp: 20
    }),
    Object.freeze({
        id: 'finish_parking_session',
        action: 'parking_session_completed',
        title: 'Заверши поездку',
        description: 'Заверши одну парковочную сессию.',
        target: 1,
        rewardXp: 20
    })
]);

function getUtcDateKey(date = new Date()) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
        throw new TypeError('Для ежедневного задания нужна корректная дата');
    }
    return date.toISOString().slice(0, 10);
}

function getDailyTaskDefinition(userId, dateKey) {
    const normalizedUserId = String(userId || '').trim();
    if (!normalizedUserId || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
        throw new TypeError('Некорректный пользователь или дата задания');
    }
    let hash = 2166136261;
    const seed = normalizedUserId + ':' + dateKey;
    for (let index = 0; index < seed.length; index += 1) {
        hash ^= seed.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return DAILY_TASKS[(hash >>> 0) % DAILY_TASKS.length];
}

async function getOrCreateDailyTask(client, userId, date = new Date()) {
    const dateKey = getUtcDateKey(date);
    const definition = getDailyTaskDefinition(userId, dateKey);
    await client.query(
        `INSERT INTO user_daily_tasks (user_id, task_date, task_id)
         VALUES ($1, $2::date, $3)
         ON CONFLICT (user_id, task_date) DO NOTHING`,
        [String(userId), dateKey, definition.id]
    );
    const result = await client.query(
        `SELECT task_id, progress, completed_at, reward_xp_awarded_at
         FROM user_daily_tasks
         WHERE user_id = $1 AND task_date = $2::date`,
        [String(userId), dateKey]
    );
    if (result.rowCount === 0) {
        throw new Error('Не удалось получить ежедневное задание пользователя');
    }
    const row = result.rows[0];
    const actualDefinition = DAILY_TASKS.find(task => task.id === row.task_id);
    if (!actualDefinition) {
        throw new Error('В базе сохранено неизвестное ежедневное задание');
    }
    return {
        id: actualDefinition.id,
        title: actualDefinition.title,
        description: actualDefinition.description,
        target: actualDefinition.target,
        current: Math.min(actualDefinition.target, Math.max(0, Number(row.progress) || 0)),
        rewardXp: actualDefinition.rewardXp,
        completed: Boolean(row.completed_at),
        completedAt: row.completed_at || null,
        rewardXpAwarded: row.reward_xp_awarded_at ? actualDefinition.rewardXp : 0,
        date: dateKey
    };
}

async function recordDailyTaskAction(client, userId, action, date = new Date()) {
    const task = await getOrCreateDailyTask(client, userId, date);
    if (task.completed) return task;
    const definition = DAILY_TASKS.find(item => item.id === task.id);
    if (!definition || definition.action !== action) return task;

    const dateKey = getUtcDateKey(date);
    const updated = await client.query(
        `UPDATE user_daily_tasks
         SET progress = LEAST($3, progress + 1),
             completed_at = CASE
                 WHEN progress + 1 >= $3 THEN COALESCE(completed_at, NOW())
                 ELSE completed_at
             END,
             reward_xp_awarded_at = CASE
                 WHEN progress + 1 >= $3 THEN COALESCE(reward_xp_awarded_at, NOW())
                 ELSE reward_xp_awarded_at
             END
         WHERE user_id = $1
           AND task_date = $2::date
           AND completed_at IS NULL
         RETURNING progress, completed_at, reward_xp_awarded_at`,
        [String(userId), dateKey, definition.target]
    );

    if (updated.rowCount > 0 && updated.rows[0].reward_xp_awarded_at) {
        await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb)
                 || jsonb_build_object(
                     'bonusXp',
                     COALESCE((data #>> '{stats,bonusXp}')::integer, 0) + $2::integer
                 ),
                 true
             )
             WHERE id = $1`,
            [String(userId), definition.rewardXp]
        );
        return {
            ...task,
            current: Number(updated.rows[0].progress) || definition.target,
            completed: true,
            completedAt: updated.rows[0].completed_at,
            rewardXpAwarded: definition.rewardXp
        };
    }
    // Another request may have completed the task while this UPDATE waited
    // for the row lock. Return the authoritative state instead of the stale
    // snapshot read before the UPDATE.
    return getOrCreateDailyTask(client, userId, date);
}

module.exports = {
    DAILY_TASKS,
    getUtcDateKey,
    getDailyTaskDefinition,
    getOrCreateDailyTask,
    recordDailyTaskAction
};
