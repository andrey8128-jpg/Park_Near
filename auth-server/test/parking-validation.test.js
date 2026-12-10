const test = require('node:test');
const assert = require('node:assert/strict');

const {
    validateParkingCoordinates,
    validateParkingPutBody,
    validateParkingMetadataPatch,
    validateModerationEditBody,
    validateModerationProposedData
} = require('../parking-validation');

const validCoordinates = [
    [52.52000, 13.40500],
    [52.52000, 13.40505],
    [52.52005, 13.40505],
    [52.52005, 13.40500]
];

const validModerationData = {
    name: 'Парковка',
    city: 'Берлин',
    street: 'Unter den Linden',
    houseNumber: '1',
    totalSpots: 20,
    lat: 52.52,
    lng: 13.405,
    coordinates: validCoordinates
};

test('geometry accepts a small valid polygon', () => {
    assert.equal(validateParkingCoordinates(validCoordinates), null);
});

test('geometry rejects missing, short and malformed polygons', () => {
    assert.notEqual(validateParkingCoordinates(null), null);
    assert.notEqual(validateParkingCoordinates([[52, 13], [52, 13.1]]), null);
    assert.notEqual(
        validateParkingCoordinates([[52, 13, 1], [52, 13.1], [52.1, 13]]),
        null
    );
});

test('geometry rejects non-finite and out-of-range coordinates', () => {
    assert.notEqual(
        validateParkingCoordinates([[52, 13], [52, 13.1], [NaN, 13]]),
        null
    );
    assert.notEqual(
        validateParkingCoordinates([[91, 13], [52, 13.1], [52.1, 13]]),
        null
    );
    assert.notEqual(
        validateParkingCoordinates([[52, 181], [52, 13.1], [52.1, 13]]),
        null
    );
});

test('geometry rejects self-intersecting polygons with non-zero signed area', () => {
    const metersToLatitude = 1 / 111320;
    const selfIntersecting = [
        [0, 0],
        [4 * metersToLatitude, 4 * metersToLatitude],
        [4 * metersToLatitude, 0],
        [0, 4 * metersToLatitude],
        [0, 5 * metersToLatitude]
    ];
    assert.notEqual(validateParkingCoordinates(selfIntersecting), null);
});

test('geometry accepts a ring with an explicitly repeated closing point', () => {
    assert.equal(
        validateParkingCoordinates([...validCoordinates, validCoordinates[0]]),
        null
    );
});

test('geometry rejects repeated adjacent vertices', () => {
    assert.notEqual(validateParkingCoordinates([
        validCoordinates[0],
        validCoordinates[0],
        validCoordinates[2],
        validCoordinates[3]
    ]), null);
});

test('geometry rejects excessive vertex count and oversized zones', () => {
    const tooManyVertices = Array.from({ length: 201 }, (_, index) => [
        52.52 + index * 0.00000001,
        13.405
    ]);
    assert.notEqual(validateParkingCoordinates(tooManyVertices), null);
    assert.notEqual(
        validateParkingCoordinates([
            [52.52, 13.405],
            [52.52, 13.407],
            [52.522, 13.407],
            [52.522, 13.405]
        ]),
        null
    );
});

test('PUT accepts valid payload and streetless address with house number', () => {
    assert.equal(validateParkingPutBody({
        name: 'Парковка',
        street: '',
        houseNumber: '12',
        totalSpots: 25,
        description: ''
    }), null);
});

test('PUT rejects unknown fields, missing text, excessive text and invalid spot counts', () => {
    const base = {
        name: 'Парковка',
        street: 'Улица',
        houseNumber: '',
        totalSpots: 25,
        description: ''
    };
    assert.notEqual(validateParkingPutBody({ ...base, authorId: 'other' }), null);
    assert.notEqual(validateParkingPutBody({ ...base, name: '' }), null);
    assert.notEqual(validateParkingPutBody({ ...base, description: 'x'.repeat(1001) }), null);
    assert.notEqual(validateParkingPutBody({ ...base, totalSpots: 0 }), null);
    assert.notEqual(validateParkingPutBody({ ...base, totalSpots: 501 }), null);
    assert.notEqual(validateParkingPutBody({ ...base, street: '', houseNumber: '' }), null);
});

test('PATCH accepts city-only update and compatible legacy metadata fields', () => {
    const result = validateParkingMetadataPatch({
        city: ' Берлин ',
        lastUpdatedAt: 123,
        lastUpdatedBy: 'client'
    });
    assert.equal(result.error, null);
    assert.deepEqual(result.updates, { city: 'Берлин' });
});

test('PATCH requires the complete center and polygon when geometry changes', () => {
    assert.notEqual(validateParkingMetadataPatch({ lat: 52.52 }).error, null);
    assert.notEqual(validateParkingMetadataPatch({ coordinates: validCoordinates }).error, null);
    assert.notEqual(
        validateParkingMetadataPatch({
            coordinates: validCoordinates,
            lat: 52.52
        }).error,
        null
    );
    const complete = validateParkingMetadataPatch({
        coordinates: validCoordinates,
        lat: 52.52,
        lng: 13.405
    });
    assert.equal(complete.error, null);
    assert.deepEqual(complete.updates.coordinates, validCoordinates);
});

test('PATCH rejects unknown fields, invalid text and invalid polygons', () => {
    assert.notEqual(validateParkingMetadataPatch({ status: 'approved' }).error, null);
    assert.notEqual(validateParkingMetadataPatch({ city: 'x'.repeat(251) }).error, null);
    assert.notEqual(validateParkingMetadataPatch({ region: 42 }).error, null);
    assert.notEqual(
        validateParkingMetadataPatch({
            coordinates: [[52, 13], [52, 13.1], [52.1, 13]]
        }).error,
        null
    );
});

test('moderation edit accepts valid partial text update', () => {
    const result = validateModerationEditBody({ city: ' Берлин ' });
    assert.equal(result.error, null);
    assert.deepEqual(result.updates, { city: 'Берлин' });
});

test('moderation edit rejects server-controlled fields and invalid values', () => {
    assert.notEqual(validateModerationEditBody({ status: 'approved' }).error, null);
    assert.notEqual(validateModerationEditBody({ authorId: 'user-2' }).error, null);
    assert.notEqual(validateModerationEditBody({ name: 'x'.repeat(251) }).error, null);
    assert.notEqual(validateModerationEditBody({ totalSpots: 501 }).error, null);
    assert.notEqual(validateModerationEditBody({ lat: 91 }).error, null);
    assert.notEqual(validateModerationEditBody({ lng: 181 }).error, null);
    assert.notEqual(validateModerationEditBody({}).error, null);
});

test('moderation edit requires complete geometry when any geometry field changes', () => {
    assert.notEqual(validateModerationEditBody({ lat: 52.52 }).error, null);
    assert.notEqual(validateModerationEditBody({ lng: 13.405 }).error, null);
    assert.notEqual(validateModerationEditBody({ coordinates: validCoordinates }).error, null);
    assert.equal(validateModerationEditBody({
        coordinates: validCoordinates,
        lat: 52.52,
        lng: 13.405
    }).error, null);
});

test('moderation merged proposal accepts valid complete parking data', () => {
    assert.equal(validateModerationProposedData(validModerationData), false);
});

test('moderation merged proposal rejects invalid required fields, limits and geometry', () => {
    assert.equal(
        validateModerationProposedData({ ...validModerationData, name: '' }),
        true
    );
    assert.equal(
        validateModerationProposedData({ ...validModerationData, totalSpots: 501 }),
        true
    );
    assert.equal(
        validateModerationProposedData({ ...validModerationData, lat: 91 }),
        true
    );
    assert.equal(
        validateModerationProposedData({
            ...validModerationData,
            coordinates: [[52, 13], [52, 13.1], [52.1, 13]]
        }),
        true
    );
});
