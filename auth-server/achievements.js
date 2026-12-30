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
    })
]);

const METRIC_READERS = Object.freeze({
    parkingsCreated: stats => toNonNegativeInteger(stats.parkingsCreated),
    parkingsUpdated: stats => toNonNegativeInteger(stats.parkingsUpdated),
    confirmations: stats => toNonNegativeInteger(stats.confirmations),
    parkingSessionsCompleted: stats =>
        toNonNegativeInteger(stats.parkingSessionsCompleted),
    activeDays: stats => countUniqueIsoDates(stats.activeDates)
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

module.exports = {
    ACHIEVEMENTS,
    calculateAchievementProgress
};
