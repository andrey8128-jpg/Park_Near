/*
 * Предварительная оценка вместимости по фактическому контуру зоны.
 * Размеры мест и проездов являются расчётными допущениями, а не нормативным проектом.
 */
(function (root) {
    'use strict';

    const METERS_PER_DEGREE = 111320;
    const VEHICLE_WIDTH = 2.5;
    const VEHICLE_LENGTH = 5;
    const AISLE_PERPENDICULAR = 5.5;
    const AISLE_ANGLED = 5;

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
            const crosses = ((a.y > point.y) !== (b.y > point.y)) &&
                (point.x < (b.x - a.x) * (point.y - a.y) /
                    (b.y - a.y) + a.x);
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
            // Направление оси несущественно: угол нормализуется в диапазон [0, PI).
            angle = ((angle % Math.PI) + Math.PI) % Math.PI;
            const key = Math.round(angle * 1000);
            if (seen.has(key)) continue;
            seen.add(key);
            axes.push({ ux: Math.cos(angle), uy: Math.sin(angle) });
        }
        return axes;
    }

    function projectPolygon(points, axis) {
        const vx = -axis.uy;
        const vy = axis.ux;
        return points.map(point => ({
            along: point.x * axis.ux + point.y * axis.uy,
            across: point.x * vx + point.y * vy
        }));
    }

    function rectangleFits(polygon, axis, along, across, width, depth) {
        const vx = -axis.uy;
        const vy = axis.ux;

        // Проверяем не только углы, но и внутренние точки прямоугольника:
        // это отсекает места, пересекающие вогнутые участки границы.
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

    function countForAxis(points, axis, config) {
        const projected = projectPolygon(points, axis);
        const minAlong = Math.min(...projected.map(p => p.along));
        const maxAlong = Math.max(...projected.map(p => p.along));
        const minAcross = Math.min(...projected.map(p => p.across));
        const maxAcross = Math.max(...projected.map(p => p.across));
        const length = maxAlong - minAlong;
        const depth = maxAcross - minAcross;

        if (length < config.pitch || depth < config.stallDepth) return 0;

        let best = 0;
        // Сдвиг сетки позволяет не терять места из-за произвольного положения
        // первой вершины полигона относительно парковочного ряда.
        const alongOffsets = [0, config.pitch / 2];
        const acrossOffsets = [0, config.stallDepth / 2];

        for (const alongOffset of alongOffsets) {
            for (const acrossOffset of acrossOffsets) {
                let count = 0;
                let rowStart = minAcross + acrossOffset;

                while (rowStart + config.stallDepth <= maxAcross + 0.001) {
                    for (
                        let start = minAlong + alongOffset;
                        start + config.pitch <= maxAlong + 0.001;
                        start += config.pitch
                    ) {
                        if (rectangleFits(
                            points, axis, start, rowStart,
                            config.pitch, config.stallDepth
                        )) {
                            count++;
                            if (count >= 500) return 500;
                        }
                    }

                    if (config.aisleDepth === 0) {
                        rowStart += config.stallDepth;
                    } else {
                        // После первого ряда оставляем проезд, затем второй ряд.
                        const rowInModule = Math.round(
                            (rowStart - (minAcross + acrossOffset)) /
                            (2 * config.stallDepth + config.aisleDepth)
                        );
                        const withinModule = rowStart -
                            (minAcross + acrossOffset) -
                            rowInModule * (2 * config.stallDepth + config.aisleDepth);

                        if (withinModule < config.stallDepth / 2) {
                            rowStart += config.stallDepth + config.aisleDepth;
                        } else {
                            rowStart += config.stallDepth + config.aisleDepth;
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
        if (points.length < 3) return 0;

        const area = polygonArea(points);
        if (!Number.isFinite(area) || area < 1) return 0;

        let config;
        switch (layoutType) {
            case 'street':
                // Параллельный ряд: 6 м вдоль улицы и 2,5 м глубины.
                // Проезд считается находящимся за пределами выделенной зоны.
                config = { pitch: 6, stallDepth: VEHICLE_WIDTH, aisleDepth: 0 };
                break;
            case 'angled': {
                const angle = Math.PI / 4;
                config = {
                    pitch: VEHICLE_WIDTH / Math.sin(angle),
                    stallDepth: VEHICLE_LENGTH * Math.sin(angle) +
                        VEHICLE_WIDTH * Math.cos(angle),
                    aisleDepth: AISLE_ANGLED
                };
                break;
            }
            case 'perpendicular':
                config = {
                    pitch: VEHICLE_WIDTH,
                    stallDepth: VEHICLE_LENGTH,
                    aisleDepth: AISLE_PERPENDICULAR
                };
                break;
            default:
                return 0;
        }

        const axes = makeAxes(points);
        if (!axes.length) return 0;

        let best = 0;
        for (const axis of axes) {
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
