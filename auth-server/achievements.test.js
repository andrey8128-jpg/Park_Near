'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    ACHIEVEMENTS,
    calculateAchievementProgress,
    awardCompletedAchievements
} = require('./achievements');

test('achievement catalogue has unique stable identifiers', () => {
    const ids = ACHIEVEMENTS.map(item => item.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every(id => /^[a-z0-9_]+$/.test(id)));
});

test('progress is calculated from server stats and capped at target', () => {
    const result = calculateAchievementProgress({
        parkingsCreated: 12,
        parkingsUpdated: 3,
        confirmations: 10,
        parkingSessionsCompleted: 1,
        activeDates: [
            '2026-12-01',
            '2026-12-01',
            '2026-12-02',
            '2026-02-31',
            'invalid'
        ]
    });

    const firstParking = result.find(item => item.id === 'first_parking');
    const mapper10 = result.find(item => item.id === 'parking_mapper_10');
    const active7 = result.find(item => item.id === 'active_days_7');

    assert.equal(firstParking.completed, true);
    assert.equal(firstParking.current, 1);
    assert.equal(mapper10.current, 10);
    assert.equal(mapper10.progressPercent, 100);
    assert.equal(active7.current, 2);
    assert.equal(active7.progressPercent, 28);
    assert.equal(active7.completed, false);
});

test('daily streak achievements count consecutive UTC dates and reset on a gap', () => {
    const today = new Date();
    const todayKey = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    const makeDate = offset => {
        const date = new Date(todayKey);
        date.setUTCDate(date.getUTCDate() - offset);
        return date.toISOString().slice(0, 10);
    };
    const sevenDayDates = Array.from({ length: 7 }, (_, index) => makeDate(index));
    const result = calculateAchievementProgress({ activeDates: sevenDayDates });
    assert.equal(result.find(item => item.id === 'streak_7').completed, true);
    assert.equal(result.find(item => item.id === 'streak_7').current, 7);
    const broken = calculateAchievementProgress({
        activeDates: [makeDate(0), makeDate(1), makeDate(3), makeDate(4)]
    });
    assert.equal(broken.find(item => item.id === 'streak_3').completed, false);
    assert.equal(broken.find(item => item.id === 'streak_3').current, 2);
});

test('invalid, negative and non-object stats safely produce zero progress', () => {
    const result = calculateAchievementProgress({
        parkingsCreated: -5,
        parkingsUpdated: 'not-a-number',
        confirmations: null,
        parkingSessionsCompleted: {},
        activeDates: '2026-12-01'
    });

    assert.ok(result.every(item => item.current === 0));
    assert.ok(result.every(item => item.progressPercent === 0));
    assert.ok(result.every(item => item.completed === false));
});

test('missing stats are supported', () => {
    const result = calculateAchievementProgress();
    assert.equal(result.length, ACHIEVEMENTS.length);
    assert.ok(result.every(item => item.current === 0));
});


test('completed achievements are awarded once and bonus XP is added once', async () => {
    const awardedIds = new Set();
    const updates = [];
    const client = {
        async query(sql, params = []) {
            if (sql.includes('SELECT data FROM users')) {
                return {
                    rowCount: 1,
                    rows: [{
                        data: {
                            stats: {
                                confirmations: 10,
                                parkingSessionsCompleted: 1
                            }
                        }
                    }]
                };
            }
            if (sql.includes('INSERT INTO user_achievements')) {
                const [userId, achievementId, rewardXp] = params;
                const key = `${userId}:${achievementId}`;
                if (awardedIds.has(key)) {
                    return { rowCount: 0, rows: [] };
                }
                awardedIds.add(key);
                return {
                    rowCount: 1,
                    rows: [{
                        achievement_id: achievementId,
                        reward_xp: rewardXp,
                        awarded_at: new Date('2026-12-30T00:00:00Z')
                    }]
                };
            }
            if (sql.includes("'{stats,bonusXp}'")) {
                updates.push(params[1]);
                return { rowCount: 1, rows: [] };
            }
            throw new Error('Unexpected SQL in achievement test');
        }
    };

    const firstAwards = await awardCompletedAchievements(client, 'user-1');
    const secondAwards = await awardCompletedAchievements(client, 'user-1');

    assert.equal(firstAwards.length, 2);
    assert.equal(secondAwards.length, 0);
    assert.deepEqual(updates, [150]);
    assert.equal(awardedIds.size, 2);
});
