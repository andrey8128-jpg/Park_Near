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


const { generateParkingStalls } = require('./parking-layout');

const METERS_PER_DEGREE = 111320;

function polygonFromMeters(points) {
    return points.map(([x, y]) => [
        y / METERS_PER_DEGREE,
        x / METERS_PER_DEGREE
    ]);
}

function toLocalMeters(point) {
    return {
        x: point[1] * METERS_PER_DEGREE,
        y: point[0] * METERS_PER_DEGREE
    };
}

function pointInPolygon(point, polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const a = polygon[j];
        const b = polygon[i];
        const crosses = ((a.y > point.y) !== (b.y > point.y)) &&
            point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x;
        if (crosses) inside = !inside;
    }
    return inside;
}

function orientation(a, b, c) {
    return (b.x - a.x) * (c.y - a.y) -
        (b.y - a.y) * (c.x - a.x);
}

function properlyIntersects(a, b, c, d) {
    const o1 = orientation(a, b, c);
    const o2 = orientation(a, b, d);
    const o3 = orientation(c, d, a);
    const o4 = orientation(c, d, b);
    return ((o1 > 0.02 && o2 < -0.02) || (o1 < -0.02 && o2 > 0.02)) &&
        ((o3 > 0.02 && o4 < -0.02) || (o3 < -0.02 && o4 > 0.02));
}

function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
}

function assertStallsStayInside(stalls, coordinates) {
    const polygon = coordinates.map(toLocalMeters);
    for (const stall of stalls) {
        assert.equal(stall.length, 4);
        const corners = stall.map(toLocalMeters);

        for (const corner of corners) {
            assert.ok(pointInPolygon(corner, polygon) ||
                polygon.some((point, index) => {
                    const next = polygon[(index + 1) % polygon.length];
                    const cross = orientation(point, next, corner);
                    const within =
                        corner.x >= Math.min(point.x, next.x) - 0.03 &&
                        corner.x <= Math.max(point.x, next.x) + 0.03 &&
                        corner.y >= Math.min(point.y, next.y) - 0.03 &&
                        corner.y <= Math.max(point.y, next.y) + 0.03;
                    return Math.abs(cross) <= 0.03 && within;
                }), 'stall corner must remain inside the parking polygon');
        }

        for (let i = 0; i < 4; i++) {
            const stallA = corners[i];
            const stallB = corners[(i + 1) % 4];
            for (let j = 0; j < polygon.length; j++) {
                assert.equal(properlyIntersects(
                    stallA, stallB, polygon[j], polygon[(j + 1) % polygon.length]
                ), false, 'stall edge must not cross the polygon boundary');
            }
        }
    }
}

const geometryFixtures = [
    {
        name: 'skewed trapezoid',
        coordinates: polygonFromMeters([
            [0, 0], [60, 0], [54, 22], [6, 22]
        ])
    },
    {
        name: 'concave L-shaped zone',
        coordinates: polygonFromMeters([
            [0, 0], [42, 0], [42, 12], [24, 12],
            [24, 30], [0, 30]
        ])
    }
];

for (const fixture of geometryFixtures) {
    for (const layout of ['street', 'angled', 'perpendicular']) {
        test(`keeps ${layout} stalls inside the ${fixture.name}`, () => {
            const stalls = generateParkingStalls(fixture.coordinates, layout);
            assert.ok(stalls.length > 0, 'fixture should produce at least one valid stall');
            assertStallsStayInside(stalls, fixture.coordinates);
            assert.deepEqual(
                generateParkingStalls(fixture.coordinates, layout),
                stalls,
                'same geometry must produce deterministic stall coordinates'
            );

            if (layout !== 'street') {
                const expectedLongSide = layout === 'angled' ? 4.5 : 5;
                for (const stall of stalls) {
                    const corners = stall.map(toLocalMeters);
                    const sideLengths = corners.map((point, index) =>
                        distance(point, corners[(index + 1) % 4])
                    ).sort((a, b) => a - b);
                    assert.ok(Math.abs(sideLengths[0] - 2.5) < 0.02);
                    assert.ok(Math.abs(sideLengths[1] - 2.5) < 0.02);
                    assert.ok(Math.abs(sideLengths[2] - expectedLongSide) < 0.02);
                    assert.ok(Math.abs(sideLengths[3] - expectedLongSide) < 0.02);
                }
            }
        });
    }
}


const stressFixtures = [
    {
        name: 'U-shaped zone with a narrow passage',
        coordinates: polygonFromMeters([
            [0, 0], [34, 0], [34, 28], [24, 28],
            [24, 9], [10, 9], [10, 28], [0, 28]
        ])
    },
    {
        name: 'acute tapered zone',
        coordinates: polygonFromMeters([
            [0, 0], [38, 0], [22, 18], [14, 18]
        ])
    },
    {
        name: 'zone with a short nearly-collinear edge',
        coordinates: polygonFromMeters([
            [0, 0], [32, 0], [32, 18], [16.1, 18],
            [16, 18.02], [0, 18]
        ])
    },
    {
        name: 'asymmetric tapered diagonal zone',
        coordinates: polygonFromMeters([
            [0, 0], [60, 0], [78, 18], [18, 30]
        ])
    }
];

for (const fixture of stressFixtures) {
    for (const [winding, coordinates] of [
        ['forward', fixture.coordinates],
        ['reversed', [...fixture.coordinates].reverse()]
    ]) {
        for (const layout of ['street', 'angled', 'perpendicular']) {
            test(`keeps ${layout} stalls valid for ${fixture.name} (${winding} winding)`, () => {
                const stalls = generateParkingStalls(coordinates, layout);
                assert.ok(stalls.length > 0, 'fixture should produce at least one valid stall');
                assertStallsStayInside(stalls, coordinates);
                assert.deepEqual(
                    generateParkingStalls(coordinates, layout),
                    stalls,
                    'same geometry must produce deterministic stall coordinates'
                );

                if (layout !== 'street') {
                    const expectedLongSide = layout === 'angled' ? 4.5 : 5;
                    for (const stall of stalls) {
                        const corners = stall.map(toLocalMeters);
                        const sideLengths = corners.map((point, index) =>
                            distance(point, corners[(index + 1) % 4])
                        ).sort((a, b) => a - b);
                        assert.ok(Math.abs(sideLengths[0] - 2.5) < 0.02);
                        assert.ok(Math.abs(sideLengths[1] - 2.5) < 0.02);
                        assert.ok(Math.abs(sideLengths[2] - expectedLongSide) < 0.02);
                        assert.ok(Math.abs(sideLengths[3] - expectedLongSide) < 0.02);
                    }
                }
            });
        }
    }
}



test('aligns angled stall long sides with short polygon sides at different tilts', () => {
    const fixtures = [
        {
            name: 'strongly skewed parallelogram',
            points: [[0, 0], [60, 0], [72, 22], [12, 22]],
            shortSide: [12, 22]
        },
        {
            name: 'moderately skewed parallelogram',
            points: [[0, 0], [60, 0], [75, 15], [15, 15]],
            shortSide: [15, 15]
        },
        {
            name: 'parallelogram with extra collinear vertices',
            points: [
                [0, 0], [30, 0], [60, 0], [66, 11],
                [72, 22], [42, 22], [12, 22], [6, 11]
            ],
            shortSide: [12, 22]
        }
    ];

    for (const fixture of fixtures) {
        const coordinates = polygonFromMeters(fixture.points);
        const stalls = generateParkingStalls(coordinates, 'angled');
        assert.ok(stalls.length > 0, fixture.name + ' should produce stalls');
        const edge = fixture.shortSide;
        const edgeLength = Math.hypot(edge[0], edge[1]);
        for (const stall of stalls) {
            const corners = stall.map(toLocalMeters);
            const longSide = {
                x: corners[1].x - corners[0].x,
                y: corners[1].y - corners[0].y
            };
            const longSideLength = Math.hypot(longSide.x, longSide.y);
            assert.ok(Math.abs(longSideLength - 4.5) < 0.02,
                fixture.name + ': long side must remain 4.5 m');
            const parallelism = Math.abs(
                (longSide.x * edge[0] + longSide.y * edge[1]) /
                (longSideLength * edgeLength)
            );
            assert.ok(parallelism > 0.999,
                fixture.name + ': long side must be parallel to the short polygon side');
        }
        assertStallsStayInside(stalls, coordinates);
    }
});

test('preserves angled parking capacity for benchmark regression polygons', () => {
    const rectangle = polygonFromMeters([
        [0, 0], [60, 0], [60, 16], [0, 16]
    ]);
    const regular36 = polygonFromMeters(Array.from({ length: 36 }, (_, index) => {
        const angle = 2 * Math.PI * index / 36;
        return [35 * Math.cos(angle), 18 * Math.sin(angle)];
    }));

    assert.equal(generateParkingStalls(rectangle, 'angled').length, 24);
    assert.equal(generateParkingStalls(regular36, 'angled').length, 25);
});

test('angled stalls keep row direction separate from vehicle direction in a rotated zone', () => {
    const rowAngle = 35 * Math.PI / 180;
    const vehicleAngle = 56.31 * Math.PI / 180;
    const row = [60 * Math.cos(rowAngle), 60 * Math.sin(rowAngle)];
    const short = [14.4 * Math.cos(vehicleAngle), 14.4 * Math.sin(vehicleAngle)];
    const coordinates = polygonFromMeters([
        [0, 0],
        row,
        [row[0] + short[0], row[1] + short[1]],
        short
    ]);

    const stalls = generateParkingStalls(coordinates, 'angled');
    assert.ok(stalls.length >= 2, 'rotated diagonal zone should produce multiple stalls');
    assertStallsStayInside(stalls, coordinates);

    const corners = stalls[0].map(toLocalMeters);
    const longSide = {
        x: corners[1].x - corners[0].x,
        y: corners[1].y - corners[0].y
    };
    const longSideLength = Math.hypot(longSide.x, longSide.y);
    const actualVehicleAngle = Math.atan2(longSide.y, longSide.x) * 180 / Math.PI;
    const normalizedAngle = ((actualVehicleAngle % 180) + 180) % 180;

    assert.ok(Math.abs(longSideLength - 4.5) < 0.02,
        'vehicle direction must retain the 4.5 m stall length');
    assert.ok(Math.abs(normalizedAngle - 56.31) < 0.5,
        'stall long side must follow the short polygon edge, not the road axis');
    assert.ok(Math.abs(normalizedAngle - 35) > 10,
        'stall direction must remain distinct from the parking row direction');
});

test('rejects malformed parking polygons before generating stalls', () => {
    const valid = polygonFromMeters([
        [0, 0], [30, 0], [30, 18], [0, 18]
    ]);
    const bowTie = polygonFromMeters([
        [0, 0], [30, 18], [0, 18], [30, 0]
    ]);
    const zeroArea = polygonFromMeters([
        [0, 0], [10, 0], [20, 0]
    ]);
    const repeatedAdjacent = polygonFromMeters([
        [0, 0], [30, 0], [30, 0], [0, 18]
    ]);
    const outOfRange = [[91, 0], [91, 0.001], [91.001, 0]];

    for (const layout of ['street', 'angled', 'perpendicular']) {
        assert.deepEqual(generateParkingStalls(bowTie, layout), [],
            'self-intersecting ring must be rejected');
        assert.deepEqual(generateParkingStalls(zeroArea, layout), []);
        assert.deepEqual(generateParkingStalls(repeatedAdjacent, layout), []);
        assert.deepEqual(generateParkingStalls(outOfRange, layout), []);

        const closedRing = [...valid, [...valid[0]]];
        assert.deepEqual(
            generateParkingStalls(closedRing, layout),
            generateParkingStalls(valid, layout),
            'a valid ring with a repeated closing coordinate should be normalized'
        );
    }
});

test('aligns the long sides of angled stalls with the short polygon edge', () => {
    const polygon = polygonFromMeters([
        [0, 0], [60, 0], [72, 22], [12, 22]
    ]);
    const stalls = generateParkingStalls(polygon, 'angled');
    assert.ok(stalls.length > 0);

    const edge = { x: 12, y: 22 };
    const edgeLength = Math.hypot(edge.x, edge.y);
    for (const stall of stalls) {
        const corners = stall.map(toLocalMeters);
        const longSide = {
            x: corners[1].x - corners[0].x,
            y: corners[1].y - corners[0].y
        };
        const longSideLength = Math.hypot(longSide.x, longSide.y);
        assert.ok(Math.abs(longSideLength - 4.5) < 0.02);
        const parallelism = Math.abs(
            (longSide.x * edge.x + longSide.y * edge.y) /
            (longSideLength * edgeLength)
        );
        assert.ok(parallelism > 0.999,
            'the 4.5 m side must be parallel to the short polygon edge');
    }
});
