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

test('angled parking aligns 4.5 × 2.5 m stall long sides with the polygon short edge', () => {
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
    const theta = 45 * Math.PI / 180;
    const expectedPitch = 2.5 / Math.sin(theta);

    for (const stall of stalls) {
        const points = stall.map(toLocal);
        const edges = points.map((point, index) => {
            const next = points[(index + 1) % points.length];
            return {
                dx: next.x - point.x,
                dy: next.y - point.y,
                length: Math.hypot(next.x - point.x, next.y - point.y)
            };
        });
        const longEdge = edges.reduce((best, edge) => edge.length > best.length ? edge : best);
        const shortEdge = edges.reduce((best, edge) => edge.length < best.length ? edge : best);
        assert.ok(Math.abs(longEdge.length - 4.5) < 0.05, 'Every stall long side must remain 4.5 m');
        assert.ok(Math.abs(shortEdge.length - 2.5) < 0.05, 'Every stall short side must remain 2.5 m');

        const angleToRow = Math.atan2(Math.abs(longEdge.dy), Math.abs(longEdge.dx));
        assert.ok(Math.abs(angleToRow - theta) < 0.02, 'Every stall long side must be parallel to the polygon short edge');
    }

    const centers = stalls.slice(0, 2).map(stall => {
        const points = stall.map(toLocal);
        return {
            x: points.reduce((sum, point) => sum + point.x / points.length, 0),
            y: points.reduce((sum, point) => sum + point.y / points.length, 0)
        };
    });
    const centerDelta = {
        x: centers[1].x - centers[0].x,
        y: centers[1].y - centers[0].y
    };
    assert.ok(Math.abs(Math.hypot(centerDelta.x, centerDelta.y) - expectedPitch) < 0.05,
        'Adjacent stall centers must advance by the projected 2.5 m stall width');
    assert.ok(Math.abs(centerDelta.y) < 0.05, 'Stall centers must advance along the polygon long axis');

    assert.equal(calculateParkingSpots(zone, 'angled'), stalls.length,
        'Capacity and mini-map layout must use the same stall generator');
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

test('angled parking long sides follow the inclination of the short polygon sides', () => {
    const halfShift = 6 * Math.cos(70 * Math.PI / 180);
    const depth = 6 * Math.sin(70 * Math.PI / 180);
    const zone = toGeo([
        [0, 0],
        [42, 0],
        [42 + halfShift, depth],
        [halfShift, depth]
    ]);
    const stalls = generateParkingStalls(zone, 'angled');
    assert.ok(stalls.length >= 2, 'Expected multiple stalls in the skewed zone');

    const points = stalls[0].map(([lat, lng]) => ({
        x: (lng - BASE_LNG) * METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180),
        y: (lat - BASE_LAT) * METERS_PER_LAT_DEGREE
    }));
    const longEdge = points.map((point, index) => {
        const next = points[(index + 1) % points.length];
        return { dx: next.x - point.x, dy: next.y - point.y, length: Math.hypot(next.x - point.x, next.y - point.y) };
    }).reduce((best, edge) => edge.length > best.length ? edge : best);

    const angleToLongSide = Math.atan2(Math.abs(longEdge.dy), Math.abs(longEdge.dx));
    assert.ok(Math.abs(angleToLongSide - 70 * Math.PI / 180) < 0.02,
        'Stall long side must be parallel to the short polygon side');
    assert.ok(Math.abs(longEdge.length - 4.5) < 0.05);
});

test('angled parking supports rotated rectangular zones and reports rendered stall count', () => {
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
    const zone = toGeo(localCorners);
    const stalls = generateParkingStalls(zone, 'angled');

    assert.ok(stalls.length > 0);
    assert.equal(calculateParkingSpots(zone, 'angled'), stalls.length);
});

test('angled parking angle can be supplied and capacity stays in sync with rendering', () => {
    const zone = toGeo([
        [0, 0],
        [42, 0],
        [45, 6],
        [3, 6]
    ]);

    for (const angleDegrees of [30, 40, 45, 60]) {
        const options = { angleDegrees };
        const stalls = generateParkingStalls(zone, 'angled', options);
        assert.ok(stalls.length > 0, `Expected stalls at ${angleDegrees} degrees`);
        assert.equal(
            calculateParkingSpots(zone, 'angled', options),
            stalls.length,
            `Capacity must match rendered stalls at ${angleDegrees} degrees`
        );

        const points = stalls[0].map(([lat, lng]) => ({
            x: (lng - BASE_LNG) * METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180),
            y: (lat - BASE_LAT) * METERS_PER_LAT_DEGREE
        }));
        const longEdge = points.map((point, index) => {
            const next = points[(index + 1) % points.length];
            return { dx: next.x - point.x, dy: next.y - point.y, length: Math.hypot(next.x - point.x, next.y - point.y) };
        }).reduce((best, edge) => edge.length > best.length ? edge : best);
        const actual = Math.atan2(Math.abs(longEdge.dy), Math.abs(longEdge.dx)) * 180 / Math.PI;
        assert.ok(Math.abs(actual - angleDegrees) < 1.2,
            `Expected ${angleDegrees} degrees, got ${actual.toFixed(2)}`);
    }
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

test('angled stall long-side orientation follows different short-side inclinations while dimensions stay fixed', () => {
    const makeZone = sideAngle => {
        const radians = sideAngle * Math.PI / 180;
        // Делаем глубину зоны достаточной для места 4,5 × 2,5 м
        // при наклоне короткой стороны 65–80°. Наклон короткой стороны
        // задаётся sideAngle и должен напрямую задавать угол длинной стороны места.
        const sideLength = 6.3;
        const shift = sideLength * Math.cos(radians);
        const depth = sideLength * Math.sin(radians);
        return toGeo([
            [0, 0],
            [42, 0],
            [42 - shift, depth],
            [-shift, depth]
        ]);
    };
    const getStallLongSideAngle = stalls => {
        const points = stalls[0].map(([lat, lng]) => ({
            x: (lng - BASE_LNG) * METERS_PER_LAT_DEGREE * Math.cos(BASE_LAT * Math.PI / 180),
            y: (lat - BASE_LAT) * METERS_PER_LAT_DEGREE
        }));
        const edge = points.map((point, index) => {
            const next = points[(index + 1) % points.length];
            return { dx: next.x - point.x, dy: next.y - point.y, length: Math.hypot(next.x - point.x, next.y - point.y) };
        }).reduce((best, item) => item.length > best.length ? item : best);
        return {
            angle: Math.atan2(Math.abs(edge.dy), Math.abs(edge.dx)) * 180 / Math.PI,
            length: edge.length
        };
    };

    const mild = generateParkingStalls(makeZone(80), 'angled');
    const strong = generateParkingStalls(makeZone(65), 'angled');
    const mildGeometry = getStallLongSideAngle(mild);
    const strongGeometry = getStallLongSideAngle(strong);

    assert.ok(Math.abs(mildGeometry.angle - 80) < 1.2,
        `Expected 80-degree stall orientation from the short side, got ${mildGeometry.angle}`);
    assert.ok(Math.abs(strongGeometry.angle - 65) < 1.2,
        `Expected 65-degree stall orientation from the short side, got ${strongGeometry.angle}`);
    assert.ok(Math.abs(mildGeometry.length - 4.5) < 0.05);
    assert.ok(Math.abs(strongGeometry.length - 4.5) < 0.05);
});
