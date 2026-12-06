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

    function generatePerpendicularStalls(coordinates) {
        if (!Array.isArray(coordinates) || coordinates.length < 3) return [];
        const valid = coordinates.every(p =>
            Array.isArray(p) && p.length >= 2 &&
            Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))
        );
        if (!valid) return [];

        const originLat = Number(coordinates[0][0]);
        const originLng = Number(coordinates[0][1]);
        const longitudeScale = METERS_PER_DEGREE * Math.cos(originLat * Math.PI / 180);
        const toLocal = p => ({
            x: (Number(p[1]) - originLng) * longitudeScale,
            y: (Number(p[0]) - originLat) * METERS_PER_DEGREE
        });
        const toGeo = p => [
            originLat + p.y / METERS_PER_DEGREE,
            originLng + p.x / longitudeScale
        ];
        const polygon = coordinates.map(toLocal);
        // Keep preview orientation consistent with the capacity estimator (PCA).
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
        const ux = Math.cos(angle);
        const uy = Math.sin(angle);
        const vx = -uy, vy = ux;
        const projected = polygon.map(p => ({
            along: p.x * ux + p.y * uy,
            across: p.x * vx + p.y * vy
        }));
        const minAlong = Math.min(...projected.map(p => p.along));
        const maxAlong = Math.max(...projected.map(p => p.along));
        const minAcross = Math.min(...projected.map(p => p.across));
        const maxAcross = Math.max(...projected.map(p => p.across));
        const depth = maxAcross - minAcross;
        const rowOffsets = depth >= STALL_DEPTH * 2 + AISLE_WIDTH
            ? [minAcross, minAcross + STALL_DEPTH + AISLE_WIDTH]
            : (depth >= STALL_DEPTH ? [minAcross] : []);
        const inside = point => pointInPolygon(point, polygon);
        const stalls = [];

        for (const rowStart of rowOffsets) {
            for (let along = minAlong; along + STALL_WIDTH <= maxAlong + 0.001; along += STALL_WIDTH) {
                const corners = [
                    [along, rowStart],
                    [along + STALL_WIDTH, rowStart],
                    [along + STALL_WIDTH, rowStart + STALL_DEPTH],
                    [along, rowStart + STALL_DEPTH]
                ].map(([a, b]) => ({
                    x: a * ux + b * vx,
                    y: a * uy + b * vy
                }));
                if (!corners.every(inside)) continue;
                stalls.push(corners.map(toGeo));
            }
        }
        return stalls;
    }

    root.ParkNearParkingLayout = { generatePerpendicularStalls };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { generatePerpendicularStalls };
    }
})(typeof window !== 'undefined' ? window : globalThis);
