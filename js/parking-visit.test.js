const test = require('node:test');
const assert = require('node:assert/strict');
const { createDetector, distanceToPolygonMeters } = require('./parking-visit');

const polygon = [
    [55.0000, 37.0000],
    [55.0000, 37.0005],
    [55.0005, 37.0005],
    [55.0005, 37.0000]
];

function createStorage() {
    const values = new Map();
    return {
        getItem: key => values.get(key) || null,
        setItem: (key, value) => values.set(key, value)
    };
}

let clock = 0;
function position(timestamp, latitude = 55.00025, longitude = 37.00025, overrides = {}) {
    clock = timestamp;
    return {
        timestamp,
        coords: { latitude, longitude, accuracy: 8, speed: 0, ...overrides }
    };
}

test('measures inside and outside distance from a polygon', () => {
    assert.equal(distanceToPolygonMeters(55.00025, 37.00025, polygon), 0);
    assert.ok(distanceToPolygonMeters(55.00025, 37.001, polygon) > 20);
});

test('detects a visit only after the dwell period at low speed', () => {
    const events = [];
    const detector = createDetector({ storage: createStorage(), now: () => clock, onVisit: event => events.push(event) });
    const parking = { id: 'p1', coordinates: polygon };
    assert.equal(detector.processPosition(position(1000), [parking]), null);
    assert.equal(detector.processPosition(position(16000), [parking]), null);
    detector.processPosition(position(31000), [parking]);
    const result = detector.processPosition(position(46000), [parking]);
    assert.equal(result.type, 'visit-detected');
    assert.equal(events.length, 1);
    assert.equal(events[0].parkingId, 'p1');
});

test('does not detect when GPS accuracy is poor', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    assert.equal(detector.processPosition(position(1000, 55.00025, 37.00025, { accuracy: 45 }), [parking]), null);
    assert.equal(detector.getActiveVisit(), null);
});

test('does not detect a moving vehicle', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    detector.processPosition(position(1000, 55.00025, 37.00025, { speed: 8 }), [parking]);
    detector.processPosition(position(31000, 55.00025, 37.00025, { speed: 8 }), [parking]);
    assert.equal(detector.getActiveVisit(), null);
});

test('requires a fresh consecutive sample after a long GPS gap', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    detector.processPosition(position(1000), [parking]);
    detector.processPosition(position(22000), [parking]);
    assert.equal(detector.processPosition(position(68000), [parking]), null);
    assert.equal(detector.getActiveVisit(), null);
});

test('persists the detected visit and does not emit it again after reload', () => {
    const storage = createStorage();
    const parking = { id: 'p1', coordinates: polygon };
    const first = createDetector({ storage, now: () => clock });
    first.processPosition(position(1000), [parking]);
    first.processPosition(position(16000), [parking]);
    first.processPosition(position(31000), [parking]);
    first.processPosition(position(46000), [parking]);
    const savedVisit = first.getActiveVisit();
    assert.ok(savedVisit);

    const events = [];
    const restored = createDetector({ storage, now: () => clock, onVisit: event => events.push(event) });
    restored.processPosition(position(61000), [parking]);
    assert.equal(events.length, 0);
    assert.equal(restored.getActiveVisit().id, savedVisit.id);
});

test('ends a visit only after the configured outside grace period', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    detector.processPosition(position(1000), [parking]);
    detector.processPosition(position(16000), [parking]);
    detector.processPosition(position(31000), [parking]);
    detector.processPosition(position(46000), [parking]);
    assert.equal(detector.processPosition(position(90000, 55.002, 37.002), [parking]), null);
    assert.equal(detector.processPosition(position(210000, 55.002, 37.002), [parking]).type, 'visit-ended');
    assert.equal(detector.getActiveVisit(), null);
});


test('derives a conservative speed when the browser does not provide speed', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    const stationary = { speed: null };
    detector.processPosition(position(1000, 55.00025, 37.00025, stationary), [parking]);
    detector.processPosition(position(16000, 55.00025, 37.00025, stationary), [parking]);
    detector.processPosition(position(31000, 55.00025, 37.00025, stationary), [parking]);
    const result = detector.processPosition(position(46000, 55.00025, 37.00025, stationary), [parking]);
    assert.equal(result.type, 'visit-detected');
});

test('rejects a moving vehicle when the browser does not provide speed', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    detector.processPosition(position(1000, 55.00025, 37.00025, { speed: null }), [parking]);
    detector.processPosition(position(16000, 55.00025, 37.0012, { speed: null }), [parking]);
    detector.processPosition(position(31000, 55.00025, 37.0022, { speed: null }), [parking]);
    assert.equal(detector.getActiveVisit(), null);
});


test('restored visit expires immediately when the user has been away long enough', () => {
    const storage = createStorage();
    const parking = { id: 'p1', coordinates: polygon };
    const first = createDetector({ storage, now: () => clock });
    first.processPosition(position(1000), [parking]);
    first.processPosition(position(16000), [parking]);
    first.processPosition(position(31000), [parking]);
    first.processPosition(position(46000), [parking]);
    assert.ok(first.getActiveVisit());

    const restored = createDetector({ storage, now: () => clock });
    const result = restored.processPosition(
        position(200000, 55.002, 37.002),
        [parking]
    );
    assert.equal(result.type, 'visit-ended');
    assert.equal(restored.getActiveVisit(), null);
});


test('does not count duplicate GPS timestamps toward dwell time', () => {
    const detector = createDetector({ storage: createStorage(), now: () => clock });
    const parking = { id: 'p1', coordinates: polygon };
    detector.processPosition(position(1000), [parking]);
    detector.processPosition(position(16000), [parking]);
    detector.processPosition(position(16000), [parking]);
    detector.processPosition(position(31000), [parking]);
    assert.equal(detector.getActiveVisit(), null);
});
