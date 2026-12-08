(function (root) {
    'use strict';

    const METERS_PER_DEGREE = 111320;
    const STALL_WIDTH = 2.5;
    const STALL_DEPTH = 5;
    const AISLE_WIDTH = 5.5;

    function pointInPolygon(point, polygon) {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const a = polygon[i], b = polygon[j];
            const cross = (point.x - a.x) * (b.y - a.y) -
                (point.y - a.y) * (b.x - a.x);
            const withinSegment =
                point.x >= Math.min(a.x, b.x) - 0.02 &&
                point.x <= Math.max(a.x, b.x) + 0.02 &&
                point.y >= Math.min(a.y, b.y) - 0.02 &&
                point.y <= Math.max(a.y, b.y) + 0.02;
            if (Math.abs(cross) <= 0.02 && withinSegment) return true;
            const crosses = ((a.y > point.y) !== (b.y > point.y)) &&
                (point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x);
            if (crosses) inside = !inside;
        }
        return inside;
    }

    function generateParkingStalls(coordinates, layoutType = 'perpendicular') {
        if (!Array.isArray(coordinates) || coordinates.length < 3) return [];
        const valid = coordinates.every(p =>
            Array.isArray(p) && p.length >= 2 &&
            Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))
        );
        if (!valid) return [];

        const originLat = Number(coordinates[0][0]);
        const originLng = Number(coordinates[0][1]);
        const longitudeScale = METERS_PER_DEGREE * Math.cos(originLat * Math.PI / 180);
        if (Math.abs(longitudeScale) < 0.001) return [];
        const toLocal = p => ({
            x: (Number(p[1]) - originLng) * longitudeScale,
            y: (Number(p[0]) - originLat) * METERS_PER_DEGREE
        });
        const toGeo = p => [
            originLat + p.y / METERS_PER_DEGREE,
            originLng + p.x / longitudeScale
        ];
        const polygon = coordinates.map(toLocal);

        // Главная ось рассчитывается так же, как в алгоритме оценки вместимости.
        const center = polygon.reduce((sum, point) => ({
            x: sum.x + point.x / polygon.length,
            y: sum.y + point.y / polygon.length
        }), { x: 0, y: 0 });
        let xx = 0, yy = 0, xy = 0;
        for (const point of polygon) {
            const dx = point.x - center.x;
            const dy = point.y - center.y;
            xx += dx * dx;
            yy += dy * dy;
            xy += dx * dy;
        }
        const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
        const ux = Math.cos(angle), uy = Math.sin(angle);
        const vx = -uy, vy = ux;
        const projected = polygon.map(p => ({
            along: p.x * ux + p.y * uy,
            across: p.x * vx + p.y * vy
        }));
        const minAlong = Math.min(...projected.map(p => p.along));
        const maxAlong = Math.max(...projected.map(p => p.along));
        const minAcross = Math.min(...projected.map(p => p.across));
        const maxAcross = Math.max(...projected.map(p => p.across));

        let pitch, depth, aisleDepth, angleOffset = 0;
        switch (layoutType) {
            case 'street':
                pitch = 6;
                depth = 2.5;
                aisleDepth = 0;
                break;
            case 'angled':
                angleOffset = Math.PI / 4;
                pitch = 2.5 / Math.sin(angleOffset);
                depth = 5 * Math.sin(angleOffset) + 2.5 * Math.cos(angleOffset);
                aisleDepth = 5;
                break;
            case 'perpendicular':
                pitch = STALL_WIDTH;
                depth = STALL_DEPTH;
                aisleDepth = AISLE_WIDTH;
                break;
            default:
                return [];
        }

        const rows = [];
        if (layoutType === 'street') {
            rows.push(minAcross);
        } else if (maxAcross - minAcross >= depth * 2 + aisleDepth) {
            rows.push(minAcross, minAcross + depth + aisleDepth);
        } else if (maxAcross - minAcross >= depth) {
            rows.push(minAcross);
        }
        const stalls = [];
        const toWorld = (along, across) => ({
            x: along * ux + across * vx,
            y: along * uy + across * vy
        });
        const inside = point => pointInPolygon(point, polygon);

        for (const rowStart of rows) {
            for (let along = minAlong; along + pitch <= maxAlong + 0.001; along += pitch) {
                let corners;
                if (layoutType === 'angled') {
                    // Повернутый прямоугольник парковочного места под 45°.
                    const ca = Math.cos(angleOffset), sa = Math.sin(angleOffset);
                    const centerAlong = along + pitch / 2;
                    const centerAcross = rowStart + depth / 2;
                    const halfLength = 2.5;
                    const halfWidth = 1.25;
                    const localCorners = [
                        [-halfLength, -halfWidth],
                        [halfLength, -halfWidth],
                        [halfLength, halfWidth],
                        [-halfLength, halfWidth]
                    ].map(([a, b]) => ({
                        along: centerAlong + a * sa - b * ca,
                        across: centerAcross + a * ca + b * sa
                    }));
                    corners = localCorners.map(p => toWorld(p.along, p.across));
                } else {
                    corners = [
                        [along, rowStart],
                        [along + pitch, rowStart],
                        [along + pitch, rowStart + depth],
                        [along, rowStart + depth]
                    ].map(([a, b]) => toWorld(a, b));
                }
                if (!corners.every(inside)) continue;
                stalls.push(corners.map(toGeo));
            }
        }
        return stalls;
    }

    function generatePerpendicularStalls(coordinates) {
        return generateParkingStalls(coordinates, 'perpendicular');
    }

    root.ParkNearParkingLayout = { generateParkingStalls, generatePerpendicularStalls };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { generateParkingStalls, generatePerpendicularStalls };
    }
})(typeof window !== 'undefined' ? window : globalThis);
