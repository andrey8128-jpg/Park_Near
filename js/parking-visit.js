(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.ParkNearVisitDetection = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const DEFAULTS = Object.freeze({
        radiusMeters: 50,
        maxAccuracyMeters: 30,
        maxSpeedMetersPerSecond: 5 / 3.6,
        dwellMs: 30_000,
        exitGraceMs: 120_000,
        maxSampleGapMs: 45_000,
        maxPositionAgeMs: 30_000,
        storageKey: 'parknear_parking_visits_v1'
    });
    const EARTH_RADIUS_METERS = 6371000;

    function distanceMeters(lat1, lng1, lat2, lng2) {
        const toRadians = value => value * Math.PI / 180;
        const dLat = toRadians(lat2 - lat1);
        const dLng = toRadians(lng2 - lng1);
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
            Math.sin(dLng / 2) ** 2;
        return EARTH_RADIUS_METERS * 2 * Math.atan2(
            Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a))
        );
    }

    function isValidCoordinatePair(point) {
        return Array.isArray(point) && point.length >= 2 &&
            Number.isFinite(Number(point[0])) &&
            Number.isFinite(Number(point[1])) &&
            Math.abs(Number(point[0])) <= 90 &&
            Math.abs(Number(point[1])) <= 180;
    }

    function distanceToPolygonMeters(latitude, longitude, coordinates) {
        if (!Array.isArray(coordinates) || coordinates.length < 3 ||
            !coordinates.every(isValidCoordinatePair)) return Infinity;

        const cosLatitude = Math.cos(latitude * Math.PI / 180);
        const points = coordinates.map(point => ({
            x: (Number(point[1]) - longitude) * 111320 * cosLatitude,
            y: (Number(point[0]) - latitude) * 111320
        }));
        if (points.length > 3) {
            const first = points[0];
            const last = points[points.length - 1];
            if (Math.hypot(first.x - last.x, first.y - last.y) < 0.01) points.pop();
        }
        if (points.length < 3) return Infinity;

        let inside = false;
        let minDistance = Infinity;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
            const a = points[j];
            const b = points[i];
            const crosses = ((b.y > 0) !== (a.y > 0)) &&
                (0 < (a.x - b.x) * (0 - b.y) / (a.y - b.y) + b.x);
            if (crosses) inside = !inside;

            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const lengthSquared = dx * dx + dy * dy;
            const t = lengthSquared > 0
                ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / lengthSquared))
                : 0;
            minDistance = Math.min(minDistance, Math.hypot(a.x + t * dx, a.y + t * dy));
        }
        return inside ? 0 : minDistance;
    }

    function normalizeParking(parking) {
        if (!parking || parking.id === undefined || parking.id === null) return null;
        const coordinates = parking.coordinates;
        if (!Array.isArray(coordinates) || coordinates.length < 3 ||
            !coordinates.every(isValidCoordinatePair)) return null;
        return { id: String(parking.id), coordinates };
    }

    function createDetector(options = {}) {
        const config = { ...DEFAULTS, ...options };
        const storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
        const now = options.now || (() => Date.now());
        const onVisit = typeof options.onVisit === 'function' ? options.onVisit : () => {};
        let previousSample = null;
        let candidate = null;
        let activeVisit = null;
        let outsideSince = null;

        function persist() {
            if (!storage) return;
            try {
                storage.setItem(config.storageKey, JSON.stringify({
                    activeVisit,
                    candidate,
                    outsideSince
                }));
            } catch (error) {
                // Storage can be unavailable in private mode; in-memory safety remains.
            }
        }

        function restore() {
            if (!storage) return;
            try {
                const saved = JSON.parse(storage.getItem(config.storageKey) || 'null');
                if (!saved || typeof saved !== 'object') return;
                if (saved.activeVisit && typeof saved.activeVisit.parkingId === 'string' &&
                    typeof saved.activeVisit.id === 'string') activeVisit = saved.activeVisit;
                if (saved.candidate && typeof saved.candidate.parkingId === 'string' &&
                    Number.isFinite(saved.candidate.since)) candidate = saved.candidate;
                if (Number.isFinite(saved.outsideSince)) outsideSince = saved.outsideSince;
            } catch (error) {
                activeVisit = null;
                candidate = null;
                outsideSince = null;
            }
        }
        restore();

        function resetCandidate() {
            candidate = null;
            persist();
        }

        function createVisitId() {
            if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
                return crypto.randomUUID();
            }
            return `visit-${now()}-${Math.random().toString(36).slice(2, 10)}`;
        }

        function processPosition(position, parkings) {
            const timestamp = Number(position?.timestamp) || now();
            const coords = position?.coords;
            const latitude = coords?.latitude;
            const longitude = coords?.longitude;
            const accuracy = coords?.accuracy;
            if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
                Math.abs(latitude) > 90 || Math.abs(longitude) > 180 ||
                !Number.isFinite(accuracy) || accuracy <= 0 ||
                accuracy > config.maxAccuracyMeters ||
                Math.abs(now() - timestamp) > config.maxPositionAgeMs) {
                previousSample = null;
                resetCandidate();
                return null;
            }

            let speed = coords.speed;
            if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0) {
                if (previousSample && timestamp > previousSample.timestamp) {
                    const travelledMeters = distanceMeters(
                        previousSample.latitude,
                        previousSample.longitude,
                        latitude,
                        longitude
                    );
                    const gpsUncertaintyMeters = previousSample.accuracy + accuracy;
                    speed = Math.max(0, travelledMeters - gpsUncertaintyMeters) /
                        ((timestamp - previousSample.timestamp) / 1000);
                } else {
                    speed = NaN;
                }
            }
            const sample = { latitude, longitude, accuracy, timestamp };
            const sampleGap = previousSample ? timestamp - previousSample.timestamp : Infinity;
            previousSample = sample;

            const allParkings = (Array.isArray(parkings) ? parkings : [])
                .map(normalizeParking)
                .filter(Boolean)
                .map(parking => ({
                    ...parking,
                    distance: distanceToPolygonMeters(latitude, longitude, parking.coordinates)
                }));

            if (activeVisit) {
                const activeParking = allParkings.find(parking => parking.id === activeVisit.parkingId);
                const stillNearActiveParking = activeParking &&
                    activeParking.distance <= config.radiusMeters;
                if (stillNearActiveParking) {
                    activeVisit.lastSeenAt = timestamp;
                    outsideSince = null;
                    persist();
                    return null;
                }
                if (outsideSince === null) {
                    outsideSince = Number(activeVisit.lastSeenAt) || timestamp;
                }
                if (timestamp - outsideSince >= config.exitGraceMs) {
                    const parkingId = activeVisit.parkingId;
                    activeVisit = null;
                    candidate = null;
                    outsideSince = null;
                    persist();
                    return { type: 'visit-ended', parkingId };
                }
                persist();
                return null;
            }

            const closest = allParkings
                .filter(parking => parking.distance <= config.radiusMeters)
                .sort((a, b) => a.distance - b.distance)[0];
            if (!closest) {
                resetCandidate();
                return null;
            }
            outsideSince = null;
            if (!Number.isFinite(speed) || speed > config.maxSpeedMetersPerSecond ||
                sampleGap <= 0 || sampleGap > config.maxSampleGapMs) {
                resetCandidate();
                return null;
            }

            if (!candidate || candidate.parkingId !== closest.id ||
                timestamp - candidate.lastSeenAt > config.maxSampleGapMs) {
                candidate = { parkingId: closest.id, since: timestamp, lastSeenAt: timestamp };
                persist();
                return null;
            }
            candidate.lastSeenAt = timestamp;
            if (timestamp - candidate.since < config.dwellMs) {
                persist();
                return null;
            }

            const visit = {
                id: createVisitId(),
                parkingId: closest.id,
                startedAt: candidate.since,
                detectedAt: timestamp,
                triggeredAt: timestamp,
                lastSeenAt: timestamp
            };
            activeVisit = visit;
            candidate = null;
            persist();
            onVisit({ ...visit, distanceMeters: Math.round(closest.distance) });
            return { type: 'visit-detected', visit: { ...visit } };
        }

        function pause() {
            previousSample = null;
            resetCandidate();
        }

        function getActiveVisit() {
            return activeVisit ? { ...activeVisit } : null;
        }

        return { processPosition, pause, getActiveVisit };
    }

    return { DEFAULTS, distanceMeters, distanceToPolygonMeters, createDetector };
});
