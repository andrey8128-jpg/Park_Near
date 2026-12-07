/*
 * Предварительная оценка вместимости по фактическому контуру зоны.
 * Габариты типовые; результат является оценкой, а не проектом организации движения.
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

    function pointOnSegment(point, a, b) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const cross = (point.x - a.x) * dy - (point.y - a.y) * dx;
        if (Math.abs(cross) > EPSILON) return false;
        return point.x >= Math.min(a.x, b.x) - EPSILON &&
            point.x <= Math.max(a.x, b.x) + EPSILON &&
            point.y >= Math.min(a.y, b.y) - EPSILON &&
            point.y <= Math.max(a.y, b.y) + EPSILON;
    }

    function pointInPolygon(point, polygon) {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const a = polygon[j];
            const b = polygon[i];
            if (pointOnSegment(point, a, b)) return true;

            if ((a.y > point.y) !== (b.y > point.y)) {
                const intersectionX = a.x +
                    (point.y - a.y) * (b.x - a.x) / (b.y - a.y);
                if (point.x < intersectionX) inside = !inside;
            }
        }
        return inside;
    }

    function orientation(a, b, c) {
        return (b.x - a.x) * (c.y - a.y) -
            (b.y - a.y) * (c.x - a.x);
    }

    function segmentsProperlyIntersect(a, b, c, d) {
        const o1 = orientation(a, b, c);
        const o2 = orientation(a, b, d);
        const o3 = orientation(c, d, a);
        const o4 = orientation(c, d, b);
        return ((o1 > EPSILON && o2 < -EPSILON) ||
                (o1 < -EPSILON && o2 > EPSILON)) &&
            ((o3 > EPSILON && o4 < -EPSILON) ||
                (o3 < -EPSILON && o4 > EPSILON));
    }

    // Проверяем не только углы: ребро вогнутого полигона не должно
    // пересекать внутренность прямоугольника.
    function rectangleFits(polygon, axis, along, across, width, depth) {
        const vx = -axis.uy;
        const vy = axis.ux;
        const toWorld = (x, y) => ({
            x: x * axis.ux + y * vx,
            y: x * axis.uy + y * vy
        });
        const corners = [
            toWorld(along, across),
            toWorld(along + width, across),
            toWorld(along + width, across + depth),
            toWorld(along, across + depth)
        ];

        if (!corners.every(point => pointInPolygon(point, polygon))) {
            return false;
        }

        for (let i = 0; i < polygon.length; i++) {
            const a = polygon[i];
            const b = polygon[(i + 1) % polygon.length];
            for (let j = 0; j < corners.length; j++) {
                if (segmentsProperlyIntersect(
                    a, b, corners[j], corners[(j + 1) % corners.length]
                )) return false;
            }
            // Вершина полигона строго внутри прямоугольника означает,
            // что граница зоны проходит через его внутреннюю часть.
            const localX = (a.x * axis.ux + a.y * axis.uy) - along;
            const localY = (a.x * vx + a.y * vy) - across;
            if (localX > EPSILON && localX < width - EPSILON &&
                localY > EPSILON && localY < depth - EPSILON) {
                return false;
            }
        }
        return true;
    }

    // Главная ось по PCA плюс направления реальных сторон полигона.
    // У сложных контуров PCA может проходить по диагонали и не совпадать
    // с направлением парковочного ряда, поэтому проверяем несколько осей.
    function getCandidateAxes(points) {
        const center = points.reduce((sum, p) => ({
            x: sum.x + p.x / points.length,
            y: sum.y + p.y / points.length
        }), { x: 0, y: 0 });
        let xx = 0;
        let yy = 0;
        let xy = 0;
        for (const point of points) {
            const x = point.x - center.x;
            const y = point.y - center.y;
            xx += x * x;
            yy += y * y;
            xy += x * y;
        }
        const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
        const candidates = [{
            ux: Math.cos(angle),
            uy: Math.sin(angle),
            source: 'pca',
            length: Infinity
        }];

        const edges = points.map((point, index) => {
            const next = points[(index + 1) % points.length];
            const dx = next.x - point.x;
            const dy = next.y - point.y;
            return {
                ux: dx / Math.hypot(dx, dy),
                uy: dy / Math.hypot(dx, dy),
                length: Math.hypot(dx, dy)
            };
        }).filter(edge =>
            Number.isFinite(edge.ux) &&
            Number.isFinite(edge.uy) &&
            edge.length > 1
        ).sort((a, b) => b.length - a.length);

        const minDot = Math.cos(5 * Math.PI / 180);
        const minPrimaryAlignment = Math.cos(45 * Math.PI / 180);
        const primaryAxis = candidates[0];
        for (const edge of edges) {
            // Ось не имеет направления: противоположные векторы равнозначны.
            const axis = edge.ux < 0 ||
                (Math.abs(edge.ux) < 1e-9 && edge.uy < 0)
                ? { ...edge, ux: -edge.ux, uy: -edge.uy }
                : edge;
            // Не разрешаем алгоритму поворачивать парковку на 90° только
            // ради искусственного увеличения числа мест. Стороны, которые
            // сильно расходятся с основной осью контура, не подходят.
            const primaryAlignment = Math.abs(
                primaryAxis.ux * axis.ux + primaryAxis.uy * axis.uy
            );
            if (primaryAlignment < minPrimaryAlignment) continue;

            const duplicate = candidates.some(candidate =>
                Math.abs(candidate.ux * axis.ux +
                    candidate.uy * axis.uy) >= minDot
            );
            if (!duplicate) {
                candidates.push(axis);
                if (candidates.length >= 5) break;
            }
        }
        return candidates;
    }

    function getRows(minAcross, maxAcross, config, offset) {
        const first = minAcross + offset;
        if (config.aisleDepth <= 0) {
            return first + config.stallDepth <= maxAcross + EPSILON
                ? [{ position: first, aisleStart: null }]
                : [];
        }

        const moduleDepth = config.stallDepth * 2 + config.aisleDepth;
        const rows = [];

        // Два ряда учитываются только вместе с полноценным проездом.
        for (let start = first;
            start + moduleDepth <= maxAcross + EPSILON;
            start += moduleDepth) {
            rows.push({ position: start, aisleStart: start + config.stallDepth });
            rows.push({
                position: start + config.stallDepth + config.aisleDepth,
                aisleStart: start + config.stallDepth
            });
        }

        // Дополнительно проверяем один ряд: для него проезд может
        // находиться снаружи полигона. Это важно для Г-образных и сужающихся
        // зон, где общий габарит позволяет два ряда, но внутренний проезд
        // не помещается по всей длине.
        if (rows.length === 0 &&
            first + config.stallDepth <= maxAcross + EPSILON) {
            rows.push({ position: first, aisleStart: null });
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
        const acrossRange = maxAcross - minAcross;

        if (maxAlong - minAlong < config.pitch - EPSILON ||
            acrossRange < config.stallDepth - EPSILON) return 0;

        // Перебираем сдвиг рядов по ширине зоны. Раньше проверялись только
        // два положения (0 и половина глубины места), из-за чего трапеции,
        // клиновидные и другие неровные полигоны часто давали ложный ноль.
        const rowModuleDepth = config.aisleDepth > 0
            ? config.stallDepth * 2 + config.aisleDepth
            : config.stallDepth;
        const maxAcrossOffset = Math.min(
            Math.max(0, acrossRange - config.stallDepth),
            rowModuleDepth
        );
        const acrossStep = Math.max(
            0.5,
            Math.min(1, maxAcrossOffset / 40 || 0.5)
        );

        let best = 0;
        for (const alongOffset of [0, config.pitch / 2]) {
            for (let acrossOffset = 0;
                acrossOffset <= maxAcrossOffset + EPSILON;
                acrossOffset += acrossStep) {
                const rows = getRows(minAcross, maxAcross, config, acrossOffset);
                let count = 0;

                for (const row of rows) {
                    for (let start = minAlong + alongOffset;
                        start + config.pitch <= maxAlong + EPSILON;
                        start += config.pitch) {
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

        return getCandidateAxes(points).reduce(
            (best, axis) => Math.max(best, countForAxis(points, axis, config)),
            0
        );
    }

    root.ParkNearParkingCapacity = { calculateParkingSpots };
    root.calculateParkingSpots = calculateParkingSpots;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { calculateParkingSpots };
    }
})(typeof window !== 'undefined' ? window : globalThis);
