/*
 * Предварительная оценка вместимости по фактическому контуру зоны.
 * Расчёт использует типовые габариты автомобиля и проезды, поэтому является оценкой.
 */
(function (root) {
    'use strict';

    const METERS_PER_DEGREE = 111320;
    const VEHICLE_WIDTH = 2.5;
    const VEHICLE_LENGTH = 5;
    const EPSILON = 0.02;

    function toMetricPoints(coordinates) {
        if (!Array.isArray(coordinates)) return [];
        const valid = coordinates.filter(point =>
            Array.isArray(point) && point.length >= 2 &&
            Number.isFinite(Number(point[0])) &&
            Number.isFinite(Number(point[1])) &&
            Math.abs(Number(point[0])) <= 90 &&
            Math.abs(Number(point[1])) <= 180
        );
        if (valid.length < 3) return [];

        const firstLat = Number(valid[0][0]);
        const firstLng = Number(valid[0][1]);
        const longitudeScale = METERS_PER_DEGREE *
            Math.cos(firstLat * Math.PI / 180);
        if (Math.abs(longitudeScale) < 0.001) return [];

        const points = valid.map(point => ({
            x: (Number(point[1]) - firstLng) * longitudeScale,
            y: (Number(point[0]) - firstLat) * METERS_PER_DEGREE
        }));

        if (points.length > 3) {
            const first = points[0];
            const last = points[points.length - 1];
            if (Math.hypot(first.x - last.x, first.y - last.y) < 0.01) {
                points.pop();
            }
        }
        return points;
    }

    function polygonArea(points) {
        let twiceArea = 0;
        for (let i = 0; i < points.length; i++) {
            const next = points[(i + 1) % points.length];
            twiceArea += points[i].x * next.y - next.x * points[i].y;
        }
        return Math.abs(twiceArea) / 2;
    }

    function pointInPolygon(point, polygon) {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const a = polygon[i];
            const b = polygon[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const cross = (point.x - a.x) * dy - (point.y - a.y) * dx;
            const within =
                point.x >= Math.min(a.x, b.x) - EPSILON &&
                point.x <= Math.max(a.x, b.x) + EPSILON &&
                point.y >= Math.min(a.y, b.y) - EPSILON &&
                point.y <= Math.max(a.y, b.y) + EPSILON;
            if (Math.abs(cross) <= EPSILON && within) return true;

            const crosses = ((a.y > point.y) !== (b.y > point.y)) &&
                (point.x < dx * (point.y - a.y) / dy + a.x);
            if (crosses) inside = !inside;
        }
        return inside;
    }

    function makeAxes(points) {
        const axes = [];
        const seen = new Set();

        for (let i = 0; i < points.length; i++) {
            const a = points[i];
            const b = points[(i + 1) % points.length];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const length = Math.hypot(dx, dy);
            if (length < 0.5) continue;

            let angle = Math.atan2(dy, dx);
            angle = ((angle % Math.PI) + Math.PI) % Math.PI;
            const key = Math.round(angle * 1000);
            if (seen.has(key)) continue;
            seen.add(key);
            axes.push({ ux: Math.cos(angle), uy: Math.sin(angle) });
        }
        return axes;
    }

    function rectangleFits(polygon, axis, along, across, width, depth) {
        const vx = -axis.uy;
        const vy = axis.ux;
        const samples = [0, 0.5, 1];

        for (const xPart of samples) {
            for (const yPart of samples) {
                const x = along + width * xPart;
                const y = across + depth * yPart;
                const point = {
                    x: x * axis.ux + y * vx,
                    y: x * axis.uy + y * vy
                };
                if (!pointInPolygon(point, polygon)) return false;
            }
        }
        return true;
    }

    function getRows(minAcross, maxAcross, stallDepth, aisleDepth, offset) {
        const rows = [];
        const first = minAcross + offset;
        const moduleDepth = stallDepth * 2 + aisleDepth;

        if (aisleDepth <= 0) {
            // Параллельная парковка считается одним рядом вдоль бордюра;
            // второй ряд потребовал бы отдельного проезда.
            if (first + stallDepth <= maxAcross + EPSILON) {
                rows.push({ position: first, aisleStart: null });
            }
            return rows;
        }

        // Проезд входит в нарисованную зону. Без места для проезда
        // ряд не считается пригодным для реального использования.
        for (let moduleStart = first;
            moduleStart + stallDepth + aisleDepth <= maxAcross + EPSILON;
            moduleStart += moduleDepth) {
            rows.push({
                position: moduleStart,
                aisleStart: moduleStart + stallDepth
            });

            const secondRow = moduleStart + stallDepth + aisleDepth;
            if (secondRow + stallDepth <= maxAcross + EPSILON) {
                rows.push({
                    position: secondRow,
                    aisleStart: moduleStart + stallDepth
                });
            }
        }

        return rows;
    }

    function countForAxis(points, axis, config) {
        const vx = -axis.uy;
        const vy = axis.ux;
        const projected = points.map(point => ({
            along: point.x * axis.ux + point.y * axis.uy,
            across: point.x * vx + point.y * vy
        }));
        const minAlong = Math.min(...projected.map(p => p.along));
        const maxAlong = Math.max(...projected.map(p => p.along));
        const minAcross = Math.min(...projected.map(p => p.across));
        const maxAcross = Math.max(...projected.map(p => p.across));

        if (maxAlong - minAlong < config.pitch ||
            maxAcross - minAcross < config.stallDepth) return 0;

        let best = 0;
        const alongOffsets = [0, config.pitch / 2];
        const acrossOffsets = [0, config.stallDepth / 2];

        for (const alongOffset of alongOffsets) {
            for (const acrossOffset of acrossOffsets) {
                const rows = getRows(
                    minAcross, maxAcross, config.stallDepth,
                    config.aisleDepth, acrossOffset
                );
                let count = 0;

                for (const row of rows) {
                    for (
                        let start = minAlong + alongOffset;
                        start + config.pitch <= maxAlong + EPSILON;
                        start += config.pitch
                    ) {
                        const stallFits = rectangleFits(
                            points, axis, start, row.position,
                            config.pitch, config.stallDepth
                        );
                        const aisleFits = row.aisleStart === null ||
                            rectangleFits(
                                points, axis, start, row.aisleStart,
                                config.pitch, config.aisleDepth
                            );

                        if (stallFits && aisleFits) {
                            count++;
                            if (count >= 500) return 500;
                        }
                    }
                }
                best = Math.max(best, count);
            }
        }
        return best;
    }

    function calculateParkingSpots(coordinates, layoutType = 'perpendicular') {
        const points = toMetricPoints(coordinates);
        if (points.length < 3 || polygonArea(points) < 1) return 0;

        let config;
        switch (layoutType) {
            case 'street':
                // Параллельный ряд: 6 м вдоль улицы и 2,5 м глубины.
                // Проезд считается за пределами нарисованной парковочной зоны.
                config = { pitch: 6, stallDepth: VEHICLE_WIDTH, aisleDepth: 0 };
                break;
            case 'angled': {
                const angle = Math.PI / 4;
                config = {
                    pitch: VEHICLE_WIDTH / Math.sin(angle),
                    stallDepth: VEHICLE_LENGTH * Math.sin(angle) +
                        VEHICLE_WIDTH * Math.cos(angle),
                    aisleDepth: 5
                };
                break;
            }
            case 'perpendicular':
                config = {
                    pitch: VEHICLE_WIDTH,
                    stallDepth: VEHICLE_LENGTH,
                    aisleDepth: 5.5
                };
                break;
            default:
                return 0;
        }

        let best = 0;
        for (const axis of makeAxes(points)) {
            best = Math.max(best, countForAxis(points, axis, config));
            if (best >= 500) return 500;
        }
        return best;
    }

    root.ParkNearParkingCapacity = { calculateParkingSpots };
    root.calculateParkingSpots = calculateParkingSpots;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { calculateParkingSpots };
    }
})(typeof window !== 'undefined' ? window : globalThis);
