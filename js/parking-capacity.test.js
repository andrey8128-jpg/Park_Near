const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateParkingSpots } = require('./parking-capacity');

const METERS_PER_LAT_DEGREE = 111320;
function rectangle(length, depth) {
    const lat = 52.52;
    const lng = 13.405;
    const lngDelta = length / (METERS_PER_LAT_DEGREE * Math.cos(lat * Math.PI / 180));
    const latDelta = depth / METERS_PER_LAT_DEGREE;
    return [
        [lat, lng], [lat, lng + lngDelta],
        [lat + latDelta, lng + lngDelta], [lat + latDelta, lng]
    ];
}

test('parallel street parking uses one curbside row', () => {
    assert.equal(calculateParkingSpots(rectangle(60, 2.5), 'street'), 10);
});

test('perpendicular parking counts both rows when the polygon contains a double-row module', () => {
    assert.equal(calculateParkingSpots(rectangle(55, 16), 'perpendicular'), 44);
});

test('perpendicular parking counts one row when the depth cannot fit two rows and an aisle', () => {
    assert.equal(calculateParkingSpots(rectangle(55, 10), 'perpendicular'), 22);
});

test('angled parking uses a wider stall pitch than perpendicular parking', () => {
    const zone = rectangle(60, 6);
    assert.equal(calculateParkingSpots(zone, 'angled'), 16);
});

test('only the three supported zone layouts are calculated', () => {
    const zone = rectangle(60, 16);
    assert.ok(calculateParkingSpots(zone, 'street') > 0);
    assert.ok(calculateParkingSpots(zone, 'angled') > 0);
    assert.ok(calculateParkingSpots(zone, 'perpendicular') > 0);
    assert.equal(calculateParkingSpots(zone, 'lot'), 0);
    assert.equal(calculateParkingSpots(zone, 'yard'), 0);
});

test('invalid geometry returns zero', () => {
    assert.equal(calculateParkingSpots([[52, 13], [52, 13.1]], 'perpendicular'), 0);
});

test('angled parking keeps the same estimate for a rotated rectangular zone', () => {
    const lat = 52.52;
    const lng = 13.405;
    const angle = Math.PI / 6;
    const length = 60;
    const depth = 6;
    const localCorners = [
        [0, 0],
        [length, 0],
        [length, depth],
        [0, depth]
    ].map(([x, y]) => [
        x * Math.cos(angle) - y * Math.sin(angle),
        x * Math.sin(angle) + y * Math.cos(angle)
    ]);
    const coordinates = localCorners.map(([x, y]) => [
        lat + y / METERS_PER_LAT_DEGREE,
        lng + x / (METERS_PER_LAT_DEGREE * Math.cos(lat * Math.PI / 180))
    ]);

    assert.equal(calculateParkingSpots(coordinates, 'angled'), 16);
});
