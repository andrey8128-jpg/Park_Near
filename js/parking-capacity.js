/*
 * Оценка вместимости парковочной зоны по её геометрии.
 * Все размеры приблизительные: итог зависит от разметки, проездов и реальной организации движения.
 */
(function (root) {
    'use strict';

    function toMetricPoints(coordinates) {
        if (!Array.isArray(coordinates)) return [];
        const valid = coordinates.filter(point =>
            Array.isArray(point) && point.length >= 2 &&
            Number.isFinite(Number(point[0])) &&
            Number.isFinite(Number(point[1]))
        );
        if (valid.length < 3) return [];
        const firstLat = Number(valid[0][0]);
        const firstLng = Number(valid[0][1]);
        const points = valid.map(point => ({
            x: (Number(point[1]) - firstLng) * 111320 * Math.cos(firstLat * Math.PI / 180),
            y: (Number(point[0]) - firstLat) * 111320
        }));
        if (points.length > 3) {
            const first = points[0];
            const last = points[points.length - 1];
            if (Math.hypot(first.x - last.x, first.y - last.y) < 0.01) points.pop();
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

    function getOrientedDimensions(points) {
        const center = points.reduce((sum, point) => ({
            x: sum.x + point.x / points.length,
            y: sum.y + point.y / points.length
        }), { x: 0, y: 0 });
        let xx = 0, yy = 0, xy = 0;
        for (const point of points) {
            const dx = point.x - center.x;
            const dy = point.y - center.y;
            xx += dx * dx;
            yy += dy * dy;
            xy += dx * dy;
        }
        const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
        const axisX = Math.cos(angle);
        const axisY = Math.sin(angle);
        const along = [];
        const across = [];
        for (const point of points) {
            const dx = point.x - center.x;
            const dy = point.y - center.y;
            along.push(dx * axisX + dy * axisY);
            across.push(-dx * axisY + dy * axisX);
        }
        return {
            length: Math.max(...along) - Math.min(...along),
            depth: Math.max(...across) - Math.min(...across)
        };
    }

    function countParkingRows(depth, stallDepth, aisleDepth) {
        if (depth < stallDepth) return 0;
        const doubleRowModule = stallDepth * 2 + aisleDepth;
        const fullModules = Math.floor(depth / doubleRowModule);
        const remainder = depth - fullModules * doubleRowModule;
        return fullModules * 2 + (remainder >= stallDepth ? 1 : 0);
    }

    function calculateParkingSpots(coordinates, layoutType = 'lot', settings = {}) {
        const points = toMetricPoints(coordinates);
        if (points.length < 3) return 0;
        const area = polygonArea(points);
        if (!Number.isFinite(area) || area <= 0) return 0;
        const { length, depth } = getOrientedDimensions(points);
        if (!Number.isFinite(length) || !Number.isFinite(depth) || length <= 0 || depth <= 0) return 0;

        const configuredSpotArea = Number(settings.spotArea);
        const spotArea = configuredSpotArea > 0 ? configuredSpotArea : 12.5;
        let spots = 0;

        switch (layoutType) {
            // Самостоятельная площадка: площадь учитывает места, проезды и манёвры.
            case 'lot':
                spots = Math.floor(area / (spotArea * 2));
                break;

            // Двор: больше площади уходит на проезды, развороты и свободные зоны.
            case 'yard':
                spots = Math.floor(area / (spotArea * 2.4));
                break;

            // Параллельная уличная парковка: один ряд вдоль бордюра.
            case 'street': {
                if (depth < 2.2) return 0;
                spots = Math.floor(length / 6);
                break;
            }

            // Диагональные места под 45°: считаем шаг вдоль ряда и число рядов по глубине.
            case 'angled': {
                const angle = Math.PI / 4;
                const vehicleWidth = 2.5;
                const vehicleLength = 5;
                const pitch = vehicleWidth / Math.sin(angle);
                const stallDepth = vehicleLength * Math.sin(angle) + vehicleWidth * Math.cos(angle);
                const rows = countParkingRows(depth, stallDepth, 5);
                spots = Math.floor(length / pitch) * rows;
                break;
            }

            // Перпендикулярные места: одинарный ряд или двусторонний модуль с проездом.
            case 'perpendicular': {
                const stallDepth = 5;
                const rows = countParkingRows(depth, stallDepth, 5.5);
                spots = Math.floor(length / 2.5) * rows;
                break;
            }

            default:
                spots = Math.floor(area / (spotArea * 2));
        }

        return Number.isFinite(spots) ? Math.max(0, spots) : 0;
    }

    root.ParkNearParkingCapacity = { calculateParkingSpots };
    // Подменяем прежнюю общую реализацию в классических скриптах приложения.
    root.calculateParkingSpots = calculateParkingSpots;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { calculateParkingSpots };
    }
})(typeof window !== 'undefined' ? window : globalThis);
