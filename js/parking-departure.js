(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.ParkNearDeparture = api;
    }
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const EARTH_RADIUS_METERS = 6371000;

    function getDistanceInMeters(lat1, lng1, lat2, lng2) {
        const values = [lat1, lng1, lat2, lng2].map(Number);
        if (!values.every(Number.isFinite)) return NaN;
        const [latitude1, longitude1, latitude2, longitude2] = values;
        if (
            Math.abs(latitude1) > 90 ||
            Math.abs(latitude2) > 90 ||
            Math.abs(longitude1) > 180 ||
            Math.abs(longitude2) > 180
        ) return NaN;

        const toRadians = value => value * Math.PI / 180;
        const latitudeDelta = toRadians(latitude2 - latitude1);
        const longitudeDelta = toRadians(longitude2 - longitude1);
        const haversine =
            Math.sin(latitudeDelta / 2) ** 2 +
            Math.cos(toRadians(latitude1)) *
            Math.cos(toRadians(latitude2)) *
            Math.sin(longitudeDelta / 2) ** 2;
        return EARTH_RADIUS_METERS * 2 * Math.atan2(
            Math.sqrt(haversine),
            Math.sqrt(Math.max(0, 1 - haversine))
        );
    }

    function isDefinitelyOutside(distance, accuracy, threshold) {
        return Number.isFinite(distance) &&
            Number.isFinite(accuracy) &&
            Number.isFinite(threshold) &&
            accuracy >= 0 &&
            threshold > 0 &&
            distance - accuracy >= threshold;
    }

    return { getDistanceInMeters, isDefinitelyOutside };
});
