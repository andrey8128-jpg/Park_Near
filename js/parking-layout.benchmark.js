'use strict';

// Diagnostic benchmark for the parking layout generator.
// Run with: node js/parking-layout.benchmark.js
// Timings are informational, not pass/fail thresholds: CI hardware varies.

const { performance } = require('node:perf_hooks');
const { generateParkingStalls } = require('./parking-layout');

const METERS_PER_DEGREE = 111320;
const BASE_LAT = 52.52;
const BASE_LNG = 13.405;
const longitudeScale = METERS_PER_DEGREE * Math.cos(BASE_LAT * Math.PI / 180);

function toGeo(points) {
    return points.map(([x, y]) => [
        BASE_LAT + y / METERS_PER_DEGREE,
        BASE_LNG + x / longitudeScale
    ]);
}

function regularPolygon(vertexCount, radiusX, radiusY = radiusX) {
    return toGeo(Array.from({ length: vertexCount }, (_, index) => {
        const angle = 2 * Math.PI * index / vertexCount;
        return [radiusX * Math.cos(angle), radiusY * Math.sin(angle)];
    }));
}

const scenarios = [
    {
        name: 'rectangle-60x16',
        coordinates: toGeo([[0, 0], [60, 0], [60, 16], [0, 16]])
    },
    {
        name: 'large-rectangle-200x30',
        coordinates: toGeo([[0, 0], [200, 0], [200, 30], [0, 30]])
    },
    {
        name: 'tapered-quad',
        coordinates: toGeo([[0, 0], [100, 0], [92, 12], [8, 10]])
    },
    {
        name: 'concave-L',
        coordinates: toGeo([[0, 0], [80, 0], [80, 8], [22, 8], [22, 45], [0, 45]])
    },
    {
        name: 'regular-12-vertices',
        coordinates: regularPolygon(12, 35, 18)
    },
    {
        name: 'regular-24-vertices',
        coordinates: regularPolygon(24, 35, 18)
    },
    {
        name: 'regular-36-vertices',
        coordinates: regularPolygon(36, 35, 18)
    }
];

const layouts = ['street', 'perpendicular', 'angled'];
const results = [];

for (const scenario of scenarios) {
    for (const layout of layouts) {
        const startedAt = performance.now();
        const stalls = generateParkingStalls(scenario.coordinates, layout);
        const elapsedMs = performance.now() - startedAt;

        results.push({
            scenario: scenario.name,
            vertices: scenario.coordinates.length,
            layout,
            stalls: stalls.length,
            elapsedMs: Number(elapsedMs.toFixed(2))
        });
    }
}

console.log(JSON.stringify({
    node: process.version,
    generatedAt: new Date().toISOString(),
    note: 'Single-run wall-clock timings; compare on the same runner/device.',
    results
}, null, 2));
