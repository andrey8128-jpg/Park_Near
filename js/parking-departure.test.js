const test = require('node:test');
const assert = require('node:assert/strict');
const {
    getDistanceInMeters,
    isDefinitelyOutside
} = require('./parking-departure');

test('distance is zero for identical coordinates', () => {
    assert.equal(getDistanceInMeters(54.3, 48.4, 54.3, 48.4), 0);
});

test('distance calculation is approximately correct for 200 metres north', () => {
    const latitudeDelta = 200 / 111320;
    const distance = getDistanceInMeters(54.3, 48.4, 54.3 + latitudeDelta, 48.4);
    assert.ok(Math.abs(distance - 200) < 1, `Expected about 200 m, got ${distance}`);
});

test('invalid coordinates return NaN', () => {
    assert.ok(Number.isNaN(getDistanceInMeters(91, 48, 54, 48)));
    assert.ok(Number.isNaN(getDistanceInMeters('bad', 48, 54, 48)));
});

test('departure requires distance minus GPS accuracy to reach threshold', () => {
    assert.equal(isDefinitelyOutside(260, 60, 200), true);
    assert.equal(isDefinitelyOutside(259, 60, 200), false);
    assert.equal(isDefinitelyOutside(300, 76, 200), true);
});

test('invalid accuracy and threshold never trigger departure', () => {
    assert.equal(isDefinitelyOutside(300, -1, 200), false);
    assert.equal(isDefinitelyOutside(300, NaN, 200), false);
    assert.equal(isDefinitelyOutside(300, 10, 0), false);
    assert.equal(isDefinitelyOutside(NaN, 10, 200), false);
});
