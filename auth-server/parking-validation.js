const PUT_FIELDS = new Set([
    'name',
    'street',
    'houseNumber',
    'totalSpots',
    'description'
]);

const PATCH_FIELDS = new Set([
    'city',
    'region',
    'coordinates',
    'lat',
    'lng',
    // Совместимость со старыми клиентами. Эти значения не доверяются сервером.
    'lastUpdatedAt',
    'lastUpdatedBy'
]);

const MODERATION_FIELDS = new Set([
    'name',
    'city',
    'region',
    'street',
    'houseNumber',
    'totalSpots',
    'lat',
    'lng',
    'coordinates',
    'layoutType'
]);

const TEXT_LIMITS = {
    name: 250,
    city: 250,
    region: 250,
    street: 250,
    houseNumber: 100
};

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function validateParkingCoordinates(coordinates) {
    const MAX_POLYGON_VERTICES = 200;
    const MAX_ZONE_WIDTH_METERS = 100;
    const MAX_ZONE_LENGTH_METERS = 100;
    const MAX_ZONE_DIAGONAL_METERS = Math.hypot(
        MAX_ZONE_WIDTH_METERS,
        MAX_ZONE_LENGTH_METERS
    );

    if (
        !Array.isArray(coordinates) ||
        coordinates.length < 3 ||
        coordinates.length > MAX_POLYGON_VERTICES ||
        !coordinates.every(point =>
            Array.isArray(point) &&
            point.length === 2 &&
            typeof point[0] === 'number' &&
            Number.isFinite(point[0]) &&
            point[0] >= -90 &&
            point[0] <= 90 &&
            typeof point[1] === 'number' &&
            Number.isFinite(point[1]) &&
            point[1] >= -180 &&
            point[1] <= 180
        )
    ) {
        return 'Некорректный контур парковки';
    }

    const distanceInMeters = (lat1, lng1, lat2, lng2) => {
        const radians = value => value * Math.PI / 180;
        const dLat = radians(lat2 - lat1);
        const dLng = radians(lng2 - lng1);
        const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos(radians(lat1)) *
                Math.cos(radians(lat2)) *
                Math.sin(dLng / 2) ** 2;
        return 6371000 * 2 * Math.atan2(
            Math.sqrt(a),
            Math.sqrt(1 - a)
        );
    };

    const latitudes = coordinates.map(point => point[0]);
    const longitudes = coordinates.map(point => point[1]);
    const minLat = Math.min(...latitudes);
    const maxLat = Math.max(...latitudes);
    const minLng = Math.min(...longitudes);
    const maxLng = Math.max(...longitudes);
    const widthMeters = distanceInMeters(
        minLat, minLng, minLat, maxLng
    );
    const lengthMeters = distanceInMeters(
        minLat, minLng, maxLat, minLng
    );

    let maxPairDistance = 0;
    for (let i = 0; i < coordinates.length; i++) {
        for (let j = i + 1; j < coordinates.length; j++) {
            maxPairDistance = Math.max(
                maxPairDistance,
                distanceInMeters(
                    coordinates[i][0],
                    coordinates[i][1],
                    coordinates[j][0],
                    coordinates[j][1]
                )
            );
        }
    }

    const firstLat = coordinates[0][0];
    const firstLng = coordinates[0][1];
    // Accept both open rings and GeoJSON-style rings whose final point
    // repeats the first. The repeated closing point is removed only from the
    // validation projection; the caller's payload is left untouched.
    const pointTolerance = 1e-7;
    const crossTolerance = 1e-8;
    const polygonPoints = coordinates.map(point => ({
        x: (point[1] - firstLng) *
            111320 * Math.cos(firstLat * Math.PI / 180),
        y: (point[0] - firstLat) * 111320
    }));
    if (
        polygonPoints.length > 3 &&
        Math.hypot(
            polygonPoints[0].x - polygonPoints[polygonPoints.length - 1].x,
            polygonPoints[0].y - polygonPoints[polygonPoints.length - 1].y
        ) <= pointTolerance
    ) {
        polygonPoints.pop();
    }

    // Reject zero-length edges and self-intersections before accepting the
    // polygon. Coordinates are projected to local metres, so the tolerance
    // is expressed in metres rather than degrees.
    const onSegment = (a, b, point) =>
        Math.abs(
            (b.x - a.x) * (point.y - a.y) -
            (b.y - a.y) * (point.x - a.x)
        ) <= crossTolerance &&
        point.x >= Math.min(a.x, b.x) - pointTolerance &&
        point.x <= Math.max(a.x, b.x) + pointTolerance &&
        point.y >= Math.min(a.y, b.y) - pointTolerance &&
        point.y <= Math.max(a.y, b.y) + pointTolerance;
    const orientation = (a, b, c) => {
        const value =
            (b.x - a.x) * (c.y - a.y) -
            (b.y - a.y) * (c.x - a.x);
        return Math.abs(value) <= crossTolerance ? 0 : Math.sign(value);
    };
    const segmentsIntersect = (a, b, c, d) => {
        const o1 = orientation(a, b, c);
        const o2 = orientation(a, b, d);
        const o3 = orientation(c, d, a);
        const o4 = orientation(c, d, b);
        if (o1 * o2 < 0 && o3 * o4 < 0) return true;
        return (o1 === 0 && onSegment(a, b, c)) ||
            (o2 === 0 && onSegment(a, b, d)) ||
            (o3 === 0 && onSegment(c, d, a)) ||
            (o4 === 0 && onSegment(c, d, b));
    };

    for (let i = 0; i < polygonPoints.length; i++) {
        const a = polygonPoints[i];
        const b = polygonPoints[(i + 1) % polygonPoints.length];
        if (Math.hypot(b.x - a.x, b.y - a.y) <= pointTolerance) {
            return 'Контур парковки содержит повторяющиеся соседние точки';
        }
    }
    for (let i = 0; i < polygonPoints.length; i++) {
        const a = polygonPoints[i];
        const b = polygonPoints[(i + 1) % polygonPoints.length];
        for (let j = i + 1; j < polygonPoints.length; j++) {
            // Adjacent edges are expected to share one endpoint.
            if (j === i + 1 || (i === 0 && j === polygonPoints.length - 1)) {
                continue;
            }
            const c = polygonPoints[j];
            const d = polygonPoints[(j + 1) % polygonPoints.length];
            if (segmentsIntersect(a, b, c, d)) {
                return 'Контур парковки пересекает сам себя';
            }
        }
    }
    let polygonArea = 0;
    for (let i = 0; i < polygonPoints.length; i++) {
        const next = (i + 1) % polygonPoints.length;
        polygonArea +=
            polygonPoints[i].x * polygonPoints[next].y -
            polygonPoints[next].x * polygonPoints[i].y;
    }
    polygonArea = Math.abs(polygonArea) / 2;

    if (
        widthMeters > MAX_ZONE_WIDTH_METERS ||
        lengthMeters > MAX_ZONE_LENGTH_METERS ||
        maxPairDistance > MAX_ZONE_DIAGONAL_METERS ||
        polygonArea <= 0 ||
        polygonArea > MAX_ZONE_WIDTH_METERS * MAX_ZONE_LENGTH_METERS
    ) {
        return 'Парковочная зона превышает допустимый размер 100×100 м или имеет нулевую площадь';
    }
    return null;
}

function validateParkingPutBody(body) {
    if (
        !isPlainObject(body) ||
        Object.keys(body).some(field => !PUT_FIELDS.has(field))
    ) {
        return 'Некорректный формат данных парковки';
    }

    const isText = (value, maxLength, allowEmpty = false) =>
        typeof value === 'string' &&
        value.length <= maxLength &&
        (allowEmpty || value.trim().length > 0);

    if (
        !isText(body.name, 250) ||
        !isText(body.street, 250, true) ||
        !isText(body.houseNumber, 100, true) ||
        !isText(body.description, 1000, true)
    ) {
        return 'Некорректный формат текстовых данных парковки';
    }
    if (!body.name.trim()) {
        return 'Введите название парковки';
    }
    if (!body.street.trim() && !body.houseNumber.trim()) {
        return 'Укажите улицу или номер дома';
    }
    if (
        !Number.isInteger(body.totalSpots) ||
        body.totalSpots < 1 ||
        body.totalSpots > 500
    ) {
        return 'Количество мест должно быть от 1 до 500';
    }
    return null;
}

function validateParkingMetadataPatch(body) {
    if (
        !isPlainObject(body) ||
        Object.keys(body).some(field => !PATCH_FIELDS.has(field))
    ) {
        return { error: 'Некорректный формат данных парковки' };
    }

    const { city, region, coordinates, lat, lng } = body;
    const updates = {};

    if (city !== undefined) {
        if (
            typeof city !== 'string' ||
            city.length > 250 ||
            !city.trim()
        ) {
            return { error: 'Некорректный город' };
        }
        updates.city = city.trim();
    }
    if (region !== undefined) {
        if (typeof region !== 'string' || region.length > 250) {
            return { error: 'Некорректный регион' };
        }
        updates.region = region.trim();
    }
    if (coordinates !== undefined) {
        const coordinatesError = validateParkingCoordinates(coordinates);
        if (coordinatesError) return { error: coordinatesError };
        updates.coordinates = coordinates;
    }
    if (lat !== undefined) {
        if (
            typeof lat !== 'number' ||
            !Number.isFinite(lat) ||
            lat < -90 ||
            lat > 90
        ) {
            return { error: 'Некорректная широта' };
        }
        updates.lat = lat;
    }
    if (lng !== undefined) {
        if (
            typeof lng !== 'number' ||
            !Number.isFinite(lng) ||
            lng < -180 ||
            lng > 180
        ) {
            return { error: 'Некорректная долгота' };
        }
        updates.lng = lng;
    }

    const hasCoordinatesUpdate =
        coordinates !== undefined ||
        lat !== undefined ||
        lng !== undefined;
    if (
        hasCoordinatesUpdate &&
        (
            coordinates === undefined ||
            lat === undefined ||
            lng === undefined
        )
    ) {
        return {
            error: 'Для изменения положения необходимо передать контур и обе координаты центра'
        };
    }
    if (!Object.keys(updates).length) {
        return { error: 'Нет данных для обновления' };
    }
    return { error: null, updates };
}

function validateModerationEditBody(body) {
    if (!isPlainObject(body)) {
        return { error: 'Некорректные данные заявки' };
    }
    if (Object.keys(body).some(field => !MODERATION_FIELDS.has(field))) {
        return { error: 'Переданы недопустимые поля' };
    }

    const updates = {};
    if (body.layoutType !== undefined) {
        if (!['street', 'angled', 'perpendicular'].includes(body.layoutType)) {
            return { error: 'Некорректный тип парковочной зоны' };
        }
        updates.layoutType = body.layoutType;
    }
    for (const [field, maxLength] of Object.entries(TEXT_LIMITS)) {
        if (body[field] === undefined) continue;
        if (
            typeof body[field] !== 'string' ||
            body[field].length > maxLength
        ) {
            return { error: `Некорректное поле: ${field}` };
        }
        updates[field] = body[field].trim();
    }

    if (body.totalSpots !== undefined) {
        if (
            !Number.isInteger(body.totalSpots) ||
            body.totalSpots < 1 ||
            body.totalSpots > 500
        ) {
            return {
                error: 'Количество мест должно быть от 1 до 500'
            };
        }
        updates.totalSpots = body.totalSpots;
    }
    if (body.lat !== undefined) {
        if (
            typeof body.lat !== 'number' ||
            !Number.isFinite(body.lat) ||
            body.lat < -90 ||
            body.lat > 90
        ) {
            return { error: 'Некорректная широта' };
        }
        updates.lat = body.lat;
    }
    if (body.lng !== undefined) {
        if (
            typeof body.lng !== 'number' ||
            !Number.isFinite(body.lng) ||
            body.lng < -180 ||
            body.lng > 180
        ) {
            return { error: 'Некорректная долгота' };
        }
        updates.lng = body.lng;
    }
    if (body.coordinates !== undefined) {
        const coordinatesError = validateParkingCoordinates(body.coordinates);
        if (coordinatesError) return { error: coordinatesError };
        updates.coordinates = body.coordinates;
    }

    const hasCoordinatesUpdate =
        body.coordinates !== undefined ||
        body.lat !== undefined ||
        body.lng !== undefined;
    if (
        hasCoordinatesUpdate &&
        (
            body.coordinates === undefined ||
            body.lat === undefined ||
            body.lng === undefined
        )
    ) {
        return {
            error: 'Для изменения положения необходимо передать контур и обе координаты центра'
        };
    }
    if (!Object.keys(updates).length) {
        return { error: 'Нет данных для изменения' };
    }
    return { error: null, updates };
}

function validateModerationProposedData(data) {
    return Boolean(
        !isPlainObject(data) ||
        typeof data.name !== 'string' ||
        !data.name.trim() ||
        data.name.length > 250 ||
        typeof data.city !== 'string' ||
        !data.city.trim() ||
        data.city.length > 250 ||
        typeof data.street !== 'string' ||
        !data.street.trim() ||
        data.street.length > 250 ||
        (
            data.region !== undefined &&
            (
                typeof data.region !== 'string' ||
                data.region.length > 250
            )
        ) ||
        (
            data.houseNumber !== undefined &&
            (
                typeof data.houseNumber !== 'string' ||
                data.houseNumber.length > 100
            )
        ) ||
        !Number.isInteger(data.totalSpots) ||
        data.totalSpots < 1 ||
        data.totalSpots > 500 ||
        typeof data.lat !== 'number' ||
        !Number.isFinite(data.lat) ||
        data.lat < -90 ||
        data.lat > 90 ||
        typeof data.lng !== 'number' ||
        !Number.isFinite(data.lng) ||
        data.lng < -180 ||
        data.lng > 180 ||
        Boolean(validateParkingCoordinates(data.coordinates)) ||
        (data.layoutType !== undefined &&
            !['street', 'angled', 'perpendicular'].includes(data.layoutType))
    );
}

module.exports = {
    validateParkingCoordinates,
    validateParkingPutBody,
    validateParkingMetadataPatch,
    validateModerationEditBody,
    validateModerationProposedData
};
