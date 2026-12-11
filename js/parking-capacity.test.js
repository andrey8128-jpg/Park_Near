const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateParkingSpots } = require('./parking-capacity');
const { generateParkingStalls } = require('./parking-layout');

const METERS_PER_LAT_DEGREE = 111320;
const BASE_LAT = 52.52;
const BASE_LNG = 13.405;

function toGeo(points) {
    return points.map(([x, y]) => [
        BASE_LAT + y / METERS_PER_LAT_DEGREE,
        BASE_LNG + x / (
            METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180)
        )
    ]);
}

function rectangle(length, depth) {
    return toGeo([
        [0, 0], [length, 0], [length, depth], [0, depth]
    ]);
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

test('angled parking stalls follow the long sides of a parallelogram', () => {
    const zone = toGeo([
        [0, 0],
        [60, 0],
        [65.657, 5.657],
        [5.657, 5.657]
    ]);
    const stalls = generateParkingStalls(zone, 'angled');
    assert.ok(stalls.length >= 5);

    const toLocal = ([lat, lng]) => ({
        x: (lng - BASE_LNG) * METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180),
        y: (lat - BASE_LAT) * METERS_PER_LAT_DEGREE
    });
    const longEdges = stalls.map(stall => {
        const points = stall.map(toLocal);
        return points
            .map((point, index) => {
                const next = points[(index + 1) % points.length];
                return { dx: next.x - point.x, dy: next.y - point.y, length: Math.hypot(next.x - point.x, next.y - point.y) };
            })
            .sort((a, b) => b.length - a.length)[0];
    });
    const first = stalls[0].map(toLocal);
    const longEdge = longEdges[0];
    const expectedLongSide = { x: 1, y: 0 };
    const alignment = Math.abs(
        longEdge.dx * expectedLongSide.y - longEdge.dy * expectedLongSide.x
    ) / longEdge.length;
    for (const edge of longEdges) {
        const edgeAlignment = Math.abs(edge.dx * expectedLongSide.y - edge.dy * expectedLongSide.x) / edge.length;
        assert.ok(edgeAlignment < 0.02, 'Every stall long side must be parallel to the parallelogram long sides');
        assert.ok(Math.abs(edge.length - 5) < 0.05, 'Every stall long side must remain 5 m');
    }
    const shortEdge = first
        .map((point, index) => {
            const next = first[(index + 1) % first.length];
            return Math.hypot(next.x - point.x, next.y - point.y);
        })
        .sort((a, b) => a - b)[0];
    assert.ok(Math.abs(shortEdge - 2.5) < 0.05, 'Stall short side must remain 2.5 m');

    const centers = stalls.slice(0, 2).map(stall => {
        const points = stall.map(toLocal);
        return {
            x: points.reduce((sum, point) => sum + point.x / points.length, 0),
            y: points.reduce((sum, point) => sum + point.y / points.length, 0)
        };
    });
    const centerOffset = Math.abs(centers[1].x - centers[0].x);
    assert.ok(Math.abs(centerOffset - 5) < 0.05, 'Adjacent 5 m stalls must be packed along the long axis');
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

test('angled parking keeps stall long sides parallel to the long axis in a steep parallelogram', () => {
    const slopeAngle = 70 * Math.PI / 180;
    const halfShift = 6 * Math.cos(slopeAngle);
    const depth = 6 * Math.sin(slopeAngle);
    const zone = toGeo([
        [0, 0],
        [42, 0],
        [42 - halfShift, depth],
        [halfShift, depth]
    ]);
    const stalls = generateParkingStalls(zone, 'angled');
    assert.ok(stalls.length >= 2, 'Expected multiple stalls in the tapered zone');

    const points = stalls[0].map(([lat, lng]) => ({
        x: (lng - BASE_LNG) * METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180),
        y: (lat - BASE_LAT) * METERS_PER_LAT_DEGREE
    }));
    const longEdge = points
        .map((point, index) => {
            const next = points[(index + 1) % points.length];
            return { dx: next.x - point.x, dy: next.y - point.y, length: Math.hypot(next.x - point.x, next.y - point.y) };
        })
        .sort((a, b) => b.length - a.length)[0];
    const expected = { x: 1, y: 0 };
    const cross = Math.abs(longEdge.dx * expected.y - longEdge.dy * expected.x) /
        (longEdge.length * Math.hypot(expected.x, expected.y));
    assert.ok(cross < 0.02, 'Stall long edge must follow the parallelogram long side');
});

test('angled parking keeps a stable estimate for a rotated rectangular zone', () => {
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

    assert.equal(calculateParkingSpots(toGeo(localCorners), 'angled'), 12);
});

test('irregular tapered polygon gets an automatic estimate for every parking layout', () => {
    // Длинная трапеция с переменной шириной. В фиксированной оси и фазе
    // старый алгоритм мог не найти ни одного полного парковочного места.
    const zone = toGeo([
        [0, 0],
        [62, 0],
        [55, 7],
        [5, 5.5]
    ]);

    for (const layout of ['street', 'angled', 'perpendicular']) {
        assert.ok(
            calculateParkingSpots(zone, layout) > 0,
            `Expected a positive estimate for ${layout} layout`
        );
    }
});

test('parallel parking finds two stalls in a rotated tapered curbside zone', () => {
    const angle = 27 * Math.PI / 180;
    const localZone = [
        [0, 0],
        [13, 0.8],
        [12.5, 4],
        [-0.3, 3.2]
    ].map(([x, y]) => [
        x * Math.cos(angle) - y * Math.sin(angle),
        x * Math.sin(angle) + y * Math.cos(angle)
    ]);
    const zone = toGeo(localZone);

    const stalls = generateParkingStalls(zone, 'street');
    assert.equal(stalls.length, 2);
    assert.equal(calculateParkingSpots(zone, 'street'), stalls.length);
});

test('angled and perpendicular layouts follow a rotated tapered parking zone', () => {
    const angle = 33 * Math.PI / 180;
    const localZone = [
        [0, 0],
        [40, 0],
        [38, 6],
        [1, 5.5]
    ].map(([x, y]) => [
        x * Math.cos(angle) - y * Math.sin(angle),
        x * Math.sin(angle) + y * Math.cos(angle)
    ]);
    const zone = toGeo(localZone);

    const angled = generateParkingStalls(zone, 'angled');
    const perpendicular = generateParkingStalls(zone, 'perpendicular');

    // The rotated taper must not collapse to a single preview stall.
    assert.ok(angled.length >= 5, `Expected at least five angled stalls, got ${angled.length}`);
    assert.ok(perpendicular.length >= 5, `Expected at least five perpendicular stalls, got ${perpendicular.length}`);
    assert.equal(calculateParkingSpots(zone, 'angled'), angled.length);
    assert.equal(calculateParkingSpots(zone, 'perpendicular'), perpendicular.length);
});

test('perpendicular parking finds three stalls in a slightly skewed compact zone', () => {
    // Контур с небольшим наклоном: полезная площадь рассчитана на один ряд
    // из трёх перпендикулярных мест размером 2.5 × 5 метров.
    const zone = toGeo([
        [0, 0],
        [8.5, 0.5],
        [8, 6.5],
        [-0.5, 6]
    ]);

    assert.equal(calculateParkingSpots(zone, 'perpendicular'), 3);
});

test('concave L-shaped polygon gets a non-zero estimate where stalls fit', () => {
    const zone = toGeo([
        [0, 0],
        [42, 0],
        [42, 7],
        [14, 7],
        [14, 18],
        [0, 18]
    ]);

    assert.ok(calculateParkingSpots(zone, 'street') > 0);
    assert.ok(calculateParkingSpots(zone, 'perpendicular') > 0);
});


test('capacity estimate exactly matches the stalls rendered by the mini-map', () => {
    const zones = [
        rectangle(60, 2.5),
        rectangle(55, 16),
        rectangle(55, 10),
        rectangle(60, 6),
        toGeo([[0, 0], [62, 0], [55, 7], [5, 5.5]]),
        toGeo([[0, 0], [42, 0], [42, 7], [14, 7], [14, 18], [0, 18]])
    ];

    for (const zone of zones) {
        for (const layout of ['street', 'angled', 'perpendicular']) {
            assert.equal(
                calculateParkingSpots(zone, layout),
                generateParkingStalls(zone, layout).length,
                `Estimate must match rendered stalls for ${layout}`
            );
        }
    }
});


test('angled parking row stays parallel to the longest polygon edge', () => {
    const angle = 29 * Math.PI / 180;
    const localZone = [
        [0, 0],
        [42, 0],
        [39, 7],
        [2, 6]
    ].map(([x, y]) => [
        x * Math.cos(angle) - y * Math.sin(angle),
        x * Math.sin(angle) + y * Math.cos(angle)
    ]);
    const zone = toGeo(localZone);
    const stalls = generateParkingStalls(zone, 'angled');

    assert.ok(stalls.length >= 2, 'Expected multiple diagonal stalls');

    const centers = stalls.map(stall => {
        const points = stall.map(([lat, lng]) => ({
            x: (lng - BASE_LNG) * METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180),
            y: (lat - BASE_LAT) * METERS_PER_LAT_DEGREE
        }));
        return {
            x: points.reduce((sum, point) => sum + point.x / points.length, 0),
            y: points.reduce((sum, point) => sum + point.y / points.length, 0)
        };
    });
    const rowDirection = {
        x: centers[1].x - centers[0].x,
        y: centers[1].y - centers[0].y
    };
    const longestEdge = {
        x: localZone[1][0] - localZone[0][0],
        y: localZone[1][1] - localZone[0][1]
    };
    const rowLength = Math.hypot(rowDirection.x, rowDirection.y);
    const edgeLength = Math.hypot(longestEdge.x, longestEdge.y);
    const normalizedCross = Math.abs(
        rowDirection.x * longestEdge.y - rowDirection.y * longestEdge.x
    ) / (rowLength * edgeLength);

    assert.ok(
        normalizedCross < 0.02,
        'Expected row direction parallel to longest edge, cross=' + normalizedCross
    );
});
