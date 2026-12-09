const test = require('node:test');
const assert = require('node:assert/strict');
const { getFreshness } = require('./parking-freshness');

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

test('recent parking updates are marked fresh', () => {
    const result = getFreshness({ lastUpdatedAt: NOW - 12 * 60 * 1000 }, NOW);
    assert.equal(result.state, 'fresh');
    assert.equal(result.ageMinutes, 12);
    assert.equal(result.updatedAt, NOW - 12 * 60 * 1000);
});

test('updates older than thirty minutes are marked stale', () => {
    const result = getFreshness({ lastUpdatedAt: NOW - 31 * 60 * 1000 }, NOW);
    assert.equal(result.state, 'stale');
    assert.equal(result.ageMinutes, 31);
});

test('Unix timestamps in seconds are supported', () => {
    const timestampSeconds = Math.floor((NOW - 5 * 60 * 1000) / 1000);
    const result = getFreshness({ timestamp: timestampSeconds }, NOW);
    assert.equal(result.state, 'fresh');
    assert.equal(result.ageMinutes, 5);
    assert.equal(result.updatedAt, timestampSeconds * 1000);
});

test('missing or invalid timestamps are not treated as fresh', () => {
    assert.equal(getFreshness({}, NOW).state, 'unknown');
    assert.equal(getFreshness({ lastUpdatedAt: 'not-a-date' }, NOW).state, 'unknown');
    assert.equal(getFreshness({ lastUpdatedAt: 0 }, NOW).state, 'unknown');
});

test('timestamps too far in the future are not treated as fresh', () => {
    const result = getFreshness({ lastUpdatedAt: NOW + 10 * 60 * 1000 }, NOW);
    assert.equal(result.state, 'unknown');
    assert.equal(result.ageMinutes, null);
});

test('timestamps within the five-minute clock tolerance remain fresh', () => {
    const result = getFreshness({ lastUpdatedAt: NOW + 2 * 60 * 1000 }, NOW);
    assert.equal(result.state, 'fresh');
    assert.equal(result.ageMinutes, 0);
});
