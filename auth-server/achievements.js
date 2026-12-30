'use strict';

// Versioned achievement catalogue. Progress is derived from trusted server stats;
// the frontend must never submit counters or claim an unlocked achievement.
const ACHIEVEMENTS = Object.freeze([
    Object.freeze({
        id: 'first_parking',
        category: 'explorer',
        title: 'Первое место',
        description: 'Добавить первую парковку, прошедшую модерацию.',
        metric: 'parkingsCreated',
        target: 1,
    }),
    Object.freeze({
        id: 'parking_mapper_10',
        category: 'explorer',
        title: 'Картограф',
        description: 'Добавить 10 парковок, прошедших модерацию.',
        metric: 'parkingsCreated',
        target: 10,
    }),
    Object.freeze({
        id: 'parking_mapper_50',
        category: 'explorer',
        title: 'Городской картограф',
        description: 'Добавить 50 парковок, прошедших модерацию.',
        metric: 'parkingsCreated',
        target: 50,
    }),
    Object.freeze({
        id: 'trusted_author',
        category: 'reliability',
        title: 'Проверенный автор',
        description: 'Получить 10 подтверждений от других пользователей.',
        metric: 'confirmations',
        target: 10,
        rewardXp: 100
    }),
    Object.freeze({
        id: 'community_helper',
        category: 'community',
        title: 'Помощник сообщества',
        description: 'Обновить 10 парковок после успешной модерации.',
        metric: 'parkingsUpdated',
        target: 10,
        rewardXp: 100
    }),
    Object.freeze({
        id: 'first_parking_session',
        category: 'driver',
        title: 'Первая стоянка',
        description: 'Завершить первую парковочную сессию.',
        metric: 'parkingSessionsCompleted',
        target: 1,
        rewardXp: 50
    }),
    Object.freeze({
        id: 'parking_sessions_10',
        category: 'driver',
        title: 'Опытный автомобилист',
        description: 'Завершить 10 парковочных сессий.',
        metric: 'parkingSessionsCompleted',
        target: 10,
    }),
    Object.freeze({
        id: 'active_days_7',
        category: 'activity',
        title: 'Неделя с ParkNear',
        description: 'Быть полезно активным 7 разных дней.',
        metric: 'activeDays',
        target: 7,
        rewardXp: 100
    }),
    Object.freeze({
        id: 'active_days_30',
        category: 'activity',
        title: 'Постоянный участник',
        description: 'Быть полезно активным 30 разных дней.',
        metric: 'activeDays',
        target: 30,
        rewardXp: 250
    }),
    Object.freeze({
        id: 'streak_3',
        category: 'activity',
        rarity: 'rare',
        title: 'Вошёл в ритм',
        description: 'Быть полезно активным 3 дня подряд.',
        metric: 'activeStreak',
        target: 3,
        rewardXp: 50
    }),
    Object.freeze({
        id: 'streak_7',
        category: 'activity',
        rarity: 'rare',
        title: 'Неделя без пауз',
        description: 'Быть полезно активным 7 дней подряд.',
        metric: 'activeStreak',
        target: 7,
        rewardXp: 150
    }),
    Object.freeze({
        id: 'streak_14',
        category: 'activity',
        rarity: 'epic',
        title: 'Две недели в строю',
        description: 'Быть полезно активным 14 дней подряд.',
        metric: 'activeStreak',
        target: 14,
        rewardXp: 300
    }),
    Object.freeze({
        id: 'streak_30',
        category: 'activity',
        rarity: 'legendary',
        title: 'Легенда постоянства',
        description: 'Быть полезно активным 30 дней подряд.',
        metric: 'activeStreak',
        target: 30,
        rewardXp: 750
    })
]);

const METRIC_READERS = Object.freeze({
    parkingsCreated: stats => toNonNegativeInteger(stats.parkingsCreated),
    parkingsUpdated: stats => toNonNegativeInteger(stats.parkingsUpdated),
    confirmations: stats => toNonNegativeInteger(stats.confirmations),
    parkingSessionsCompleted: stats =>
        toNonNegativeInteger(stats.parkingSessionsCompleted),
    activeDays: stats => countUniqueIsoDates(stats.activeDates),
    activeStreak: stats => calculateCurrentStreak(stats.activeDates)
});

function toNonNegativeInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function isValidIsoDate(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return false;
    }
    const [year, month, day] = date.split('-').map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month - 1 &&
        parsed.getUTCDate() === day;
}

function countUniqueIsoDates(value) {
    if (!Array.isArray(value)) return 0;
    return new Set(value.filter(isValidIsoDate)).size;
}

function calculateCurrentStreak(value, referenceDate = new Date()) {
    if (!Array.isArray(value)) return 0;
    const activeDates = new Set(value.filter(isValidIsoDate));
    const today = new Date(Date.UTC(
        referenceDate.getUTCFullYear(),
        referenceDate.getUTCMonth(),
        referenceDate.getUTCDate()
    ));
    const todayKey = today.toISOString().slice(0, 10);
    if (!activeDates.has(todayKey)) today.setUTCDate(today.getUTCDate() - 1);
    let streak = 0;
    while (activeDates.has(today.toISOString().slice(0, 10))) {
        streak += 1;
        today.setUTCDate(today.getUTCDate() - 1);
    }
    return streak;
}

function calculateAchievementProgress(stats = {}) {
    const safeStats = stats && typeof stats === 'object' && !Array.isArray(stats)
        ? stats
        : {};

    return ACHIEVEMENTS.map(achievement => {
        const readMetric = METRIC_READERS[achievement.metric];
        const current = readMetric(safeStats);
        return {
            ...achievement,
            current: Math.min(current, achievement.target),
            target: achievement.target,
            progressPercent: Math.min(
                100,
                Math.floor((current / achievement.target) * 100)
            ),
            completed: current >= achievement.target
        };
    });
}


/**
 * Persists newly completed achievements inside the caller's transaction.
 * The unique (user_id, achievement_id) key makes awarding idempotent.
 */
async function awardCompletedAchievements(client, userId) {
    const userResult = await client.query(
        'SELECT data FROM users WHERE id = $1 FOR UPDATE',
        [String(userId)]
    );
    if (userResult.rowCount === 0) return [];

    const stats = userResult.rows[0].data?.stats || {};
    const completed = calculateAchievementProgress(stats)
        .filter(achievement => achievement.completed);
    const awarded = [];

    for (const achievement of completed) {
        const result = await client.query(
            `INSERT INTO user_achievements
                (user_id, achievement_id, reward_xp)
             VALUES ($1, $2, $3)
             ON CONFLICT (user_id, achievement_id) DO NOTHING
             RETURNING achievement_id, reward_xp, awarded_at`,
            [
                String(userId),
                achievement.id,
                Number.isSafeInteger(achievement.rewardXp)
                    ? Math.max(0, achievement.rewardXp)
                    : 0
            ]
        );
        if (result.rowCount > 0) awarded.push(result.rows[0]);
    }

    const bonusXp = awarded.reduce(
        (total, item) => total + Math.max(0, Number(item.reward_xp) || 0),
        0
    );
    if (bonusXp > 0) {
        await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb)
                 || jsonb_build_object(
                     'bonusXp',
                     COALESCE(
                         (data #>> '{stats,bonusXp}')::integer,
                         0
                     ) + $2::integer
                 ),
                 true
             )
             WHERE id = $1`,
            [String(userId), bonusXp]
        );
    }

    return awarded;
}

module.exports = {
    ACHIEVEMENTS,
    calculateAchievementProgress,
    awardCompletedAchievements
};
