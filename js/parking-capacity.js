/*
 * Единая оценка вместимости на основе тех же парковочных мест,
 * которые отображаются на мини-карте.
 *
 * Это предварительная оценка геометрической вместимости, не проект ОДД.
 */
(function (root) {
    'use strict';

    function calculateParkingSpots(coordinates, layoutType = 'perpendicular', options = {}) {
        const layout = root.ParkNearParkingLayout;
        if (!layout || typeof layout.generateParkingStalls !== 'function') {
            return 0;
        }
        const stalls = layout.generateParkingStalls(coordinates, layoutType, options);
        return Array.isArray(stalls) ? Math.min(stalls.length, 500) : 0;
    }

    root.ParkNearParkingCapacity = { calculateParkingSpots };
    root.calculateParkingSpots = calculateParkingSpots;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { calculateParkingSpots };
    }
})(typeof window !== 'undefined' ? window : globalThis);
