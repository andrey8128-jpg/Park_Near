const test = require('node:test');
const assert = require('node:assert/strict');
const { generatePerpendicularStalls } = require('./parking-layout');

test('generates two rows of perpendicular stalls inside a rectangular zone', () => {
    const longitude20m = 20 / 111320;
    const latitude16m = 16 / 111320;
    const coordinates = [
        [0, 0],
        [0, longitude20m],
        [latitude16m, longitude20m],
        [latitude16m, 0]
    ];

    const stalls = generatePerpendicularStalls(coordinates);

    assert.equal(stalls.length, 16);
    for (const stall of stalls) {
        assert.equal(stall.length, 4);
    }
});

test('returns no stalls for invalid or too-small zones', () => {
    assert.deepEqual(generatePerpendicularStalls([]), []);
    assert.deepEqual(generatePerpendicularStalls([[0, 0], [0, 0.00001], [0.00001, 0]]), []);
});
