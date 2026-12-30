'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    ACHIEVEMENTS,
    calculateAchievementProgress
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
