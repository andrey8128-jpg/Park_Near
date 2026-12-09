(function attachParkingFreshness(root) {
    'use strict';

    const FRESHNESS_WINDOW_MS = 30 * 60 * 1000;
    const FUTURE_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

    function parseTimestamp(value) {
        if (value === null || value === undefined || value === '') return null;
        let timestamp;
        if (typeof value === 'number') timestamp = value;
        else if (typeof value === 'string') {
            const numericValue = Number(value);
            timestamp = Number.isFinite(numericValue) ? numericValue : Date.parse(value);
        } else return null;

        if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
        if (timestamp < 1e12) timestamp *= 1000;
        return Number.isFinite(timestamp) ? timestamp : null;
    }

    function getFreshness(parking, now = Date.now()) {
        const rawTimestamp = parking?.lastUpdatedAt ?? parking?.timestamp ?? null;
        const updatedAt = parseTimestamp(rawTimestamp);
        if (!updatedAt || !Number.isFinite(now)) {
            return { state: 'unknown', updatedAt: null, ageMinutes: null };
        }

        const ageMs = now - updatedAt;
        if (ageMs < -FUTURE_CLOCK_TOLERANCE_MS) {
            return { state: 'unknown', updatedAt, ageMinutes: null };
        }

        return {
            state: ageMs <= FRESHNESS_WINDOW_MS ? 'fresh' : 'stale',
            updatedAt,
            ageMinutes: Math.max(0, Math.floor(ageMs / 60000))
        };
    }

    const api = Object.freeze({ FRESHNESS_WINDOW_MS, getFreshness });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.ParkNearParkingFreshness = api;
})(typeof window !== 'undefined' ? window : globalThis);
