const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.PARKNEAR_MODERATOR_USER_ID = 'integration-moderator';
process.env.ONLINE_VISITOR_SECRET = 'integration-online-visitor-secret-at-least-32-bytes';

const { verifyVisitorToken } = require('../online-presence');

const {
    app,
    initializeDatabase,
    cleanupExpiredProcessedOperations,
    cleanupExpiredParkingHistory,
    cleanupExpiredAuthSessions,
    cleanupExpiredLoginTokens,
    cleanupExpiredRateLimits,
    processDueNotificationJobs,
    rescheduleUndeliveredParkingReminder,
    enqueuePushNotification,
    pool
} = require('../app');

const validCoordinates = [
    [52.52000, 13.40500],
    [52.52000, 13.40505],
    [52.52005, 13.40505],
    [52.52005, 13.40500]
];

let server;
let baseUrl;

async function createUser(role = 'user', data = {}, fixedId = null) {
    const id = fixedId || `integration-${crypto.randomUUID()}`;
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    await pool.query(
        'INSERT INTO users (id, data, role) VALUES ($1, $2::jsonb, $3)',
        [id, JSON.stringify(data), role]
    );
    await pool.query(
        `INSERT INTO auth_sessions (id, user_id, token_hash, expires_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '1 hour')`,
        [`session-${id}`, id, tokenHash]
    );

    return { id, token };
}

async function createParking(authorId, overrides = {}) {
    const id = `integration-parking-${crypto.randomUUID()}`;
    const data = {
        name: 'Исходная парковка',
        street: 'Тестовая улица',
        houseNumber: '10',
        city: 'Берлин',
        region: 'Берлин',
        totalSpots: 10,
        occupiedSpots: 0,
        manualOccupiedSpots: 0,
        authorId,
        lat: 52.52,
        lng: 13.405,
        coordinates: validCoordinates,
        ...overrides
    };

    await pool.query(
        'INSERT INTO parkings (id, data) VALUES ($1, $2::jsonb)',
        [id, JSON.stringify(data)]
    );
    return { id, data };
}

async function request(
    path,
    {
        token,
        method = 'GET',
        body,
        headers: extraHeaders = {},
        redirect = 'follow'
    } = {}
) {
    const headers = { ...extraHeaders };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    return fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect
    });
}

async function createYandexHandoff(profile, expiresAt = Date.now() + 2 * 60 * 1000) {
    const code = crypto.randomBytes(32).toString('hex');
    await pool.query(
        `INSERT INTO login_tokens (token, data)
         VALUES ($1, $2::jsonb)`,
        [
            code,
            JSON.stringify({
                provider: 'yandex_handoff',
                yandexProfile: profile,
                expiresAt
            })
        ]
    );
    return code;
}

test.before(async () => {
    assert.equal(process.env.NODE_ENV, 'test');
    await initializeDatabase();
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
    if (server) {
        await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }
    await pool.end();
});

test('public parking detail and list endpoints expose only allowlisted fields', async () => {
    const parking = await createParking('security-audit-author', {
        privateNotes: 'must not be public',
        internalToken: 'secret-token-value',
        moderationData: { reviewerNotes: 'private moderation note' },
        history: [{ action: 'internal-history-entry' }],
        authorName: 'Private Author Name',
        authorUsername: 'private_author',
        manualOccupiedSpots: 4
    });

    try {
        const detailResponse = await request(`/api/parkings/${encodeURIComponent(parking.id)}`);
        assert.equal(detailResponse.status, 200);
        const detailBody = await detailResponse.json();
        assert.equal(detailBody.success, true);

        const listResponse = await request('/api/parkings?city=Берлин&limit=500');
        assert.equal(listResponse.status, 200);
        const listBody = await listResponse.json();
        assert.equal(listBody.success, true);

        const detail = detailBody.parking;
        const listed = listBody.parkings.find(item => item.id === parking.id);
        assert.ok(listed, 'The test parking must be present in the public list');

        const changeRow = await pool.query(
            "SELECT id FROM parking_changes WHERE parking_id = $1 AND operation = 'upsert' ORDER BY id DESC LIMIT 1",
            [parking.id]
        );
        assert.equal(changeRow.rowCount, 1);
        const feedCursor = (BigInt(changeRow.rows[0].id) - 1n).toString();
        const changesResponse = await request(`/api/parking-changes?cursor=${feedCursor}&limit=500`);
        assert.equal(changesResponse.status, 200);
        const changesBody = await changesResponse.json();
        const changedParking = changesBody.changes.find(
            item => item.cursor === String(changeRow.rows[0].id)
        )?.parking;
        assert.ok(changedParking, 'The test parking must be present in the public change feed');

        const expectedPublicKeys = [
            'authorId', 'city', 'coordinates', 'houseNumber', 'id', 'lat', 'lng',
            'name', 'occupiedSpots', 'region', 'street', 'totalSpots'
        ];
        assert.deepEqual(Object.keys(detail).sort(), expectedPublicKeys);
        assert.deepEqual(Object.keys(listed).sort(), expectedPublicKeys);
        assert.deepEqual(Object.keys(changedParking).sort(), expectedPublicKeys);
        assert.equal(detail.name, parking.data.name);
        assert.deepEqual(detail.coordinates, validCoordinates);

        for (const forbiddenField of [
            'privateNotes', 'internalToken', 'moderationData', 'history',
            'authorName', 'authorUsername', 'manualOccupiedSpots'
        ]) {
            assert.equal(Object.hasOwn(detail, forbiddenField), false, `Detail response leaked ${forbiddenField}`);
            assert.equal(Object.hasOwn(listed, forbiddenField), false, `List response leaked ${forbiddenField}`);
            assert.equal(Object.hasOwn(changedParking, forbiddenField), false, `Change feed leaked ${forbiddenField}`);
        }
    } finally {
        await pool.query('DELETE FROM parking_changes WHERE parking_id = $1', [parking.id]);
        await pool.query('DELETE FROM parkings WHERE id = $1', [parking.id]);
        await pool.query('DELETE FROM parking_changes WHERE parking_id = $1', [parking.id]);
    }
});

test('notification preferences default to opt-out and reject invalid values', async () => {
    const user = await createUser();

    const anonymous = await request('/api/users/me/notification-preferences');
    assert.equal(anonymous.status, 401);

    const defaultsResponse = await request('/api/users/me/notification-preferences', {
        token: user.token
    });
    const defaults = await defaultsResponse.json();
    assert.equal(defaultsResponse.status, 200);
    assert.deepEqual(defaults.preferences, {
        parkingReminders: false,
        parkingReminderDelayMinutes: 120
    });

    const invalidBoolean = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: { parkingReminders: 'true' }
    });
    assert.equal(invalidBoolean.status, 400);

    const invalidDelay = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: { parkingReminderDelayMinutes: 90 }
    });
    assert.equal(invalidDelay.status, 400);

    const unknownField = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: { weeklySummary: true }
    });
    assert.equal(unknownField.status, 400);
});

test('enabling parking reminders schedules the active session and disabling cancels it', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, {
        lat: 40.7128,
        lng: -74.0060,
        coordinates: [
            [40.7128, -74.0060],
            [40.7128, -74.0055],
            [40.7133, -74.0055],
            [40.7133, -74.0060]
        ]
    });

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 40.7128,
            longitude: -74.0060,
            accuracy: 10
        }
    });
    const started = await startResponse.json();
    assert.equal(startResponse.status, 200);

    const enableResponse = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 60
        }
    });
    const enabled = await enableResponse.json();
    assert.equal(enableResponse.status, 200);
    assert.deepEqual(enabled.preferences, {
        parkingReminders: true,
        parkingReminderDelayMinutes: 60
    });

    const queued = await pool.query(
        `SELECT user_id, session_id, type, event_key, scheduled_at, status
         FROM notification_jobs
         WHERE user_id = $1 AND session_id = $2`,
        [user.id, started.session.id]
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].type, 'parking_reminder');
    assert.equal(queued.rows[0].event_key, `parking-reminder:${started.session.id}`);
    assert.equal(queued.rows[0].status, 'pending');
    const scheduledAt = new Date(queued.rows[0].scheduled_at).getTime();
    assert.ok(
        scheduledAt >= started.session.startedAt + 60 * 60 * 1000 - 1000,
        'Reminder must not be scheduled earlier than the configured delay'
    );

    const disableResponse = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: { parkingReminders: false }
    });
    assert.equal(disableResponse.status, 200);

    const cancelled = await pool.query(
        'SELECT status FROM notification_jobs WHERE session_id = $1',
        [started.session.id]
    );
    assert.equal(cancelled.rows[0].status, 'cancelled');

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);
});

test('parking reminder is queued on session start when the user opted in', async () => {
    const user = await createUser('user', {
        notificationPreferences: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 120
        }
    });
    const parking = await createParking(user.id, {
        lat: 40.7128,
        lng: -74.0060,
        coordinates: [
            [40.7128, -74.0060],
            [40.7128, -74.0055],
            [40.7133, -74.0055],
            [40.7133, -74.0060]
        ]
    });

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 40.7128,
            longitude: -74.0060,
            accuracy: 10
        }
    });
    const started = await startResponse.json();
    assert.equal(startResponse.status, 200);

    const queued = await pool.query(
        `SELECT status, scheduled_at
         FROM notification_jobs
         WHERE user_id = $1 AND session_id = $2`,
        [user.id, started.session.id]
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].status, 'pending');

    const scheduledAt = new Date(queued.rows[0].scheduled_at).getTime();
    assert.ok(
        scheduledAt >= started.session.startedAt + 120 * 60 * 1000 - 1000
    );

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);

    const cancelled = await pool.query(
        'SELECT status FROM notification_jobs WHERE session_id = $1',
        [started.session.id]
    );
    assert.equal(cancelled.rows[0].status, 'cancelled');
});

test('parking reminder still-here action consumes its capability and schedules the next reminder', async () => {
    const user = await createUser('user', { notificationPreferences: { parkingReminders: true, parkingReminderDelayMinutes: 60 } });
    const parking = await createParking(user.id, { lat: 40.7128, lng: -74.0060, coordinates: [[40.7128,-74.0060],[40.7128,-74.0055],[40.7133,-74.0055],[40.7133,-74.0060]] });
    const start = await request('/api/parking-sessions', { token: user.token, method: 'POST', body: { parkingId: parking.id, latitude: 40.7128, longitude: -74.0060, accuracy: 10 } });
    const started = await start.json();
    assert.equal(start.status, 200);
    await pool.query("UPDATE notification_jobs SET status = 'sent', sent_at = NOW() WHERE session_id = $1", [started.session.id]);
    const actionToken = crypto.randomBytes(32).toString('hex');
    await pool.query('INSERT INTO parking_reminder_action_tokens (id, token_hash, user_id, session_id, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL \'1 hour\')', [crypto.randomUUID(), crypto.createHash('sha256').update(actionToken).digest('hex'), user.id, started.session.id]);
    const response = await request('/api/push/parking-reminder-actions/still-here', { method: 'POST', body: { actionToken } });
    assert.equal(response.status, 200);
    const job = await pool.query('SELECT status, scheduled_at, event_key FROM notification_jobs WHERE session_id = $1', [started.session.id]);
    assert.equal(job.rows[0].status, 'pending');
    assert.match(job.rows[0].event_key, new RegExp('^parking-reminder:' + started.session.id + ':'));
    assert.ok(new Date(job.rows[0].scheduled_at).getTime() > Date.now());
    const duplicate = await request('/api/push/parking-reminder-actions/still-here', { method: 'POST', body: { actionToken } });
    assert.equal(duplicate.status, 410);

    // Re-saving preferences must update the same job, not create a duplicate
    // after the still-here action has rotated its event_key.
    const updatePreferences = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 120
        }
    });
    assert.equal(updatePreferences.status, 200);
    const jobsAfterPreferenceUpdate = await pool.query(
        `SELECT id, status, event_key
         FROM notification_jobs
         WHERE session_id = $1 AND type = 'parking_reminder'`,
        [started.session.id]
    );
    assert.equal(jobsAfterPreferenceUpdate.rowCount, 1);
    assert.equal(jobsAfterPreferenceUpdate.rows[0].status, 'pending');

    await request('/api/parking-sessions/active/' + parking.id, { token: user.token, method: 'DELETE' });
});

test('parking reminder finish capability can only finish its own active session once', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, { lat: 40.7128, lng: -74.0060, coordinates: [[40.7128,-74.0060],[40.7128,-74.0055],[40.7133,-74.0055],[40.7133,-74.0060]] });
    const start = await request('/api/parking-sessions', { token: user.token, method: 'POST', body: { parkingId: parking.id, latitude: 40.7128, longitude: -74.0060, accuracy: 10 } });
    const started = await start.json();
    assert.equal(start.status, 200);
    const actionToken = crypto.randomBytes(32).toString('hex');
    await pool.query('INSERT INTO parking_reminder_action_tokens (id, token_hash, user_id, session_id, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL \'1 hour\')', [crypto.randomUUID(), crypto.createHash('sha256').update(actionToken).digest('hex'), user.id, started.session.id]);
    const response = await request('/api/parking-sessions/active/' + parking.id, { token: actionToken, method: 'DELETE' });
    assert.equal(response.status, 200);
    const session = await pool.query('SELECT data FROM parking_sessions WHERE id = $1', [started.session.id]);
    assert.equal(session.rows[0].data.active, false);
    const duplicate = await request('/api/parking-sessions/active/' + parking.id, { token: actionToken, method: 'DELETE' });
    assert.equal(duplicate.status, 401);
});

test('parking session history requires authentication and validates pagination input', async () => {
    const anonymous = await request('/api/parking-sessions/history');
    assert.equal(anonymous.status, 401);

    const user = await createUser();
    const invalidLimit = await request('/api/parking-sessions/history?limit=51', {
        token: user.token
    });
    assert.equal(invalidLimit.status, 400);

    const invalidCursor = await request('/api/parking-sessions/history?cursor=not-a-valid-json-cursor', {
        token: user.token
    });
    assert.equal(invalidCursor.status, 400);
});

test('parking session history paginates completed sessions and isolates each user', async () => {
    const user = await createUser();
    const anotherUser = await createUser();
    const now = Date.now();

    const insertSession = async (id, ownerId, minutesAgo, active = false) => {
        const createdAt = new Date(now - minutesAgo * 60 * 1000);
        const startedAt = createdAt.getTime() - 60 * 1000;
        const endedAt = active ? null : createdAt.getTime();
        await pool.query(
            `INSERT INTO parking_sessions (id, data, created_at)
             VALUES ($1, $2::jsonb, $3)`,
            [
                id,
                JSON.stringify({
                    userId: ownerId,
                    parkingId: `parking-${id}`,
                    parkingName: `Парковка ${id}`,
                    parkingAddress: 'Тестовая улица, 10',
                    active,
                    startedAt,
                    endedAt,
                    car: { brand: 'Volvo', model: 'XC60', plate: 'A123AA' }
                }),
                createdAt
            ]
        );
    };

    await insertSession('history-oldest', user.id, 3);
    await insertSession('history-middle', user.id, 2);
    await insertSession('history-newest', user.id, 1);
    await insertSession('history-active', user.id, 0, true);
    await insertSession('history-other-user', anotherUser.id, 0.5);

    const firstResponse = await request('/api/parking-sessions/history?limit=2', {
        token: user.token
    });
    const firstPage = await firstResponse.json();

    assert.equal(firstResponse.status, 200);
    assert.equal(firstPage.success, true);
    assert.deepEqual(
        firstPage.sessions.map(session => session.id),
        ['history-newest', 'history-middle']
    );
    assert.equal(firstPage.hasMore, true);
    assert.equal(typeof firstPage.nextCursor, 'string');
    assert.equal(firstPage.sessions[0].parkingName, 'Парковка history-newest');
    assert.equal(firstPage.sessions[0].durationSeconds, 60);
    assert.equal(firstPage.sessions[0].car.brand, 'Volvo');

    const secondResponse = await request(
        `/api/parking-sessions/history?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
        { token: user.token }
    );
    const secondPage = await secondResponse.json();

    assert.equal(secondResponse.status, 200);
    assert.deepEqual(
        secondPage.sessions.map(session => session.id),
        ['history-oldest']
    );
    assert.equal(secondPage.hasMore, false);
    assert.equal(secondPage.nextCursor, null);
    assert.equal(
        [...firstPage.sessions, ...secondPage.sessions]
            .some(session => session.id === 'history-active' || session.id === 'history-other-user'),
        false
    );
});

test('parking session history keeps the parking snapshot after the parking is deleted', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, {
        name: 'Моя тестовая парковка',
        city: 'Ульяновск',
        street: 'Ленина',
        houseNumber: '25'
    });

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    const started = await startResponse.json();

    assert.equal(startResponse.status, 200);
    assert.equal(started.session.parkingName, 'Моя тестовая парковка');
    assert.equal(started.session.parkingAddress, 'Ульяновск, Ленина, 25');

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);

    const deleteResponse = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'DELETE'
    });
    assert.equal(deleteResponse.status, 200);

    const historyResponse = await request('/api/parking-sessions/history', {
        token: user.token
    });
    const history = await historyResponse.json();

    assert.equal(historyResponse.status, 200);
    assert.equal(history.sessions.length, 1);
    assert.equal(history.sessions[0].parkingId, parking.id);
    assert.equal(history.sessions[0].parkingName, 'Моя тестовая парковка');
    assert.equal(history.sessions[0].parkingAddress, 'Ульяновск, Ленина, 25');
    assert.ok(history.sessions[0].endedAt >= history.sessions[0].startedAt);
});

test('database has a city index matching the normalized city filter', async () => {
    const result = await pool.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_parkings_city_normalized'"
    );
    assert.equal(result.rowCount, 1);
    assert.match(result.rows[0].indexdef, /lower/i);
    assert.match(result.rows[0].indexdef, /trim/i);
    assert.match(result.rows[0].indexdef, /data\s*->>\s*'city'/i);
});
test('viewport parking endpoint filters coordinates and paginates by stable cursor', async () => {
    const user = await createUser();
    const first = await createParking(user.id, { lat: 52.5201, lng: 13.4051 });
    const second = await createParking(user.id, { lat: 52.5202, lng: 13.4052 });
    await createParking(user.id, { lat: 53.1, lng: 13.405 });

    const query = '?minLat=52.51&maxLat=52.53&minLng=13.39&maxLng=13.42&limit=1';
    const firstResponse = await request(`/api/parkings${query}`);
    const firstPage = await firstResponse.json();
    assert.equal(firstResponse.status, 200);
    assert.equal(firstPage.success, true);
    assert.equal(firstPage.count, 1);
    assert.equal(firstPage.hasMore, true);
    assert.ok(firstPage.nextCursor);

    const secondResponse = await request(`/api/parkings${query}&cursor=${encodeURIComponent(firstPage.nextCursor)}`);
    const secondPage = await secondResponse.json();
    assert.equal(secondResponse.status, 200);
    assert.equal(secondPage.count, 1);
    assert.equal(secondPage.hasMore, false);
    assert.notEqual(firstPage.parkings[0].id, secondPage.parkings[0].id);
    assert.deepEqual(
        [firstPage.parkings[0].id, secondPage.parkings[0].id].sort(),
        [first.id, second.id].sort()
    );
});

test('full parking snapshot supports keyset pagination without viewport bounds', async () => {
    const user = await createUser();
    const first = await createParking(user.id, {
        city: 'snapshot-keyset-test', lat: 52.5201, lng: 13.4051
    });
    const second = await createParking(user.id, {
        city: 'snapshot-keyset-test', lat: 52.5202, lng: 13.4052
    });

    const firstResponse = await request(
        '/api/parkings?city=snapshot-keyset-test&limit=1&cursor='
    );
    const firstPage = await firstResponse.json();
    assert.equal(firstResponse.status, 200);
    assert.equal(firstPage.success, true);
    assert.equal(firstPage.count, 1);
    assert.equal(firstPage.hasMore, true);
    assert.ok(firstPage.nextCursor);

    const secondResponse = await request(
        `/api/parkings?city=snapshot-keyset-test&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`
    );
    const secondPage = await secondResponse.json();
    assert.equal(secondResponse.status, 200);
    assert.equal(secondPage.count, 1);
    assert.equal(secondPage.hasMore, false);
    assert.notEqual(firstPage.parkings[0].id, secondPage.parkings[0].id);
    assert.deepEqual(
        [firstPage.parkings[0].id, secondPage.parkings[0].id].sort(),
        [first.id, second.id].sort()
    );
});

test('viewport parking endpoint rejects incomplete or invalid bounds', async () => {
    const incomplete = await request('/api/parkings?minLat=52&maxLat=53');
    assert.equal(incomplete.status, 400);
    const invalidCases = [
        '?minLat=-91&maxLat=53&minLng=13&maxLng=14',
        '?minLat=52&maxLat=-91&minLng=13&maxLng=14',
        '?minLat=52&maxLat=53&minLng=181&maxLng=-179',
        '?minLat=52&maxLat=53&minLng=13&maxLng=-181'
    ];
    for (const bounds of invalidCases) {
        const invalid = await request(`/api/parkings${bounds}`);
        assert.equal(invalid.status, 400, `Expected invalid viewport ${bounds} to be rejected`);
    }
});

test('viewport coordinate indexes exist', async () => {
    const result = await pool.query(
        "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[])",
        [['idx_parkings_latitude', 'idx_parkings_longitude']]
    );
    assert.deepEqual(result.rows.map(row => row.indexname).sort(),
        ['idx_parkings_latitude', 'idx_parkings_longitude']);
});
test('PUT creates a moderation proposal and leaves published parking unchanged', async () => {
    const user = await createUser('user', { nickname: 'Автор' });
    const parking = await createParking(user.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'PUT',
        body: {
            name: 'Обновлённая парковка',
            street: 'Новая улица',
            houseNumber: '25',
            totalSpots: 20,
            description: 'Проверка интеграции'
        }
    });
    const result = await response.json();

    assert.equal(response.status, 202);
    assert.equal(result.success, true);
    assert.equal(result.status, 'pending');

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.name, 'Исходная парковка');
    assert.equal(stored.rows[0].data.street, 'Тестовая улица');

    const moderation = await pool.query(
        `SELECT action, proposed_data, original_data, status
         FROM parking_moderation
         WHERE id = $1`,
        [result.moderationId]
    );
    assert.equal(moderation.rows[0].action, 'update');
    assert.equal(moderation.rows[0].status, 'pending');
    assert.equal(moderation.rows[0].proposed_data.street, 'Новая улица');
    assert.equal(moderation.rows[0].original_data.street, 'Тестовая улица');

    const userRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(userRow.rows[0].data.stats?.parkingsUpdated || 0, 0);
});

test('PUT allows another registered user to suggest changes without publishing them', async () => {
    const owner = await createUser();
    const other = await createUser();
    const parking = await createParking(owner.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: other.token,
        method: 'PUT',
        body: {
            name: 'Предложенное название',
            street: 'Улица',
            houseNumber: '1',
            totalSpots: 10,
            description: ''
        }
    });

    assert.equal(response.status, 202);
    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.name, 'Исходная парковка');
    const moderation = await pool.query(
        `SELECT user_id, action FROM parking_moderation WHERE parking_id = $1 AND status = 'pending'`,
        [parking.id]
    );
    assert.equal(moderation.rows[0].user_id, other.id);
    assert.equal(moderation.rows[0].action, 'update');
});

test('PUT cannot reduce capacity below current occupied spots', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, {
        totalSpots: 10,
        occupiedSpots: 1,
        manualOccupiedSpots: 1
    });
    await pool.query(
        'INSERT INTO parking_sessions (id, data) VALUES ($1, $2::jsonb)',
        [
            `session-${crypto.randomUUID()}`,
            JSON.stringify({
                parkingId: parking.id,
                userId: user.id,
                active: true
            })
        ]
    );

    const response = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'PUT',
        body: {
            name: 'Парковка',
            street: 'Улица',
            houseNumber: '1',
            totalSpots: 1,
            description: ''
        }
    });

    assert.equal(response.status, 409);
});

test('PATCH queues metadata changes and ignores client-supplied audit fields', async () => {
    const user = await createUser('user', { nickname: 'Настоящий автор' });
    const parking = await createParking(user.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'PATCH',
        body: {
            city: ' Потсдам ',
            lastUpdatedAt: 1,
            lastUpdatedBy: 'Подделанный автор'
        }
    });
    const result = await response.json();

    assert.equal(response.status, 202);
    assert.equal(result.success, true);
    assert.equal(result.status, 'pending');

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.city, 'Берлин');

    const moderation = await pool.query(
        'SELECT proposed_data FROM parking_moderation WHERE id = $1',
        [result.moderationId]
    );
    assert.equal(moderation.rows[0].proposed_data.city, 'Потсдам');
    assert.equal(moderation.rows[0].proposed_data.lastUpdatedAt, undefined);
    assert.equal(moderation.rows[0].proposed_data.lastUpdatedBy, undefined);
});

test('PATCH rejects geometry changes without the full polygon and center', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'PATCH',
        body: { lat: 52.521 }
    });

    assert.equal(response.status, 400);
});

test('PATCH allows registered users to suggest metadata changes without publishing them', async () => {
    const owner = await createUser();
    const other = await createUser();
    const parking = await createParking(owner.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: other.token,
        method: 'PATCH',
        body: { city: 'Гамбург' }
    });

    assert.equal(response.status, 202);
    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.city, 'Берлин');
    const moderation = await pool.query(
        'SELECT proposed_data FROM parking_moderation WHERE parking_id = $1 AND status = $2',
        [parking.id, 'pending']
    );
    assert.equal(moderation.rows[0].proposed_data.city, 'Гамбург');
});

test('parking edit endpoints reject missing authentication', async () => {
    const response = await request('/api/parkings/not-important', {
        method: 'PATCH',
        body: { city: 'Берлин' }
    });
    assert.equal(response.status, 401);
});

test('registered user can suggest parking boundary changes and approval publishes geometry', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const owner = await createUser('user');
    const submitter = await createUser('user');
    const parking = await createParking(owner.id);
    const proposedCoordinates = [
        [52.52001, 13.40501],
        [52.52001, 13.40507],
        [52.52006, 13.40507],
        [52.52006, 13.40501]
    ];
    const proposalResponse = await request(`/api/parkings/${parking.id}`, {
        token: submitter.token,
        method: 'PATCH',
        body: {
            coordinates: proposedCoordinates,
            lat: 52.520035,
            lng: 13.40504
        }
    });
    const proposal = await proposalResponse.json();
    assert.equal(proposalResponse.status, 202);
    assert.equal(proposal.success, true);

    const beforeApproval = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.deepEqual(beforeApproval.rows[0].data.coordinates, validCoordinates);
    assert.equal(beforeApproval.rows[0].data.lat, 52.52);

    const moderation = await pool.query(
        'SELECT proposed_data, original_data FROM parking_moderation WHERE id = $1',
        [proposal.moderationId]
    );
    assert.deepEqual(moderation.rows[0].proposed_data.coordinates, proposedCoordinates);
    assert.deepEqual(moderation.rows[0].original_data.coordinates, validCoordinates);

    const approvalResponse = await request(
        `/api/moderation/${proposal.moderationId}/approve`,
        { token: moderator.token, method: 'POST', body: {} }
    );
    assert.equal(approvalResponse.status, 200);

    const afterApproval = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.deepEqual(afterApproval.rows[0].data.coordinates, proposedCoordinates);
    assert.equal(afterApproval.rows[0].data.lat, 52.520035);
    assert.equal(afterApproval.rows[0].data.lng, 13.40504);
});


test('registered user can submit a parking change proposal and moderator approval publishes it', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const owner = await createUser('user');
    const submitter = await createUser('user');
    const parking = await createParking(owner.id);
    const proposalResponse = await request(`/api/parkings/${parking.id}/suggestions`, {
        token: submitter.token,
        method: 'POST',
        body: {
            name: 'Исправленное название',
            street: 'Новая улица',
            houseNumber: '15',
            totalSpots: 12,
            description: 'Уточнённое описание'
        }
    });
    const proposal = await proposalResponse.json();
    assert.equal(proposalResponse.status, 202);
    assert.equal(proposal.success, true);

    const beforeApproval = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(beforeApproval.rows[0].data.name, 'Исходная парковка');

    const approvalResponse = await request(
        `/api/moderation/${proposal.moderationId}/approve`,
        { token: moderator.token, method: 'POST', body: {} }
    );
    const approval = await approvalResponse.json();
    assert.equal(approvalResponse.status, 200);
    assert.equal(approval.success, true);
    assert.equal(approval.parkingId, parking.id);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.name, 'Исправленное название');
    assert.equal(stored.rows[0].data.street, 'Новая улица');
    assert.equal(stored.rows[0].data.totalSpots, 12);
    assert.equal(stored.rows[0].data.authorId, owner.id);

    const moderation = await pool.query(
        'SELECT status FROM parking_moderation WHERE id = $1',
        [proposal.moderationId]
    );
    assert.equal(moderation.rows[0].status, 'approved');

    const userRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [submitter.id]
    );
    assert.equal(userRow.rows[0].data.stats.parkingsUpdated, 1);
});


test('moderator capacity approval invalidates previously confirmed availability', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const owner = await createUser();
    const proposer = await createUser();
    const parking = await createParking(owner.id, {
        availableSpots: 4,
        availabilityUpdatedAt: Date.now()
    });

    const reportId = `integration-availability-${crypto.randomUUID()}`;
    await pool.query(
        `INSERT INTO parking_availability_reports
            (id, parking_id, reported_by, free_spots, status)
         VALUES ($1, $2, $3, 4, 'pending')`,
        [reportId, parking.id, proposer.id]
    );

    const proposalResponse = await request(`/api/parkings/${parking.id}/suggestions`, {
        token: proposer.token,
        method: 'POST',
        body: {
            name: 'Исходная парковка',
            street: 'Тестовая улица',
            houseNumber: '10',
            totalSpots: 12,
            description: ''
        }
    });
    const proposal = await proposalResponse.json();
    assert.equal(proposalResponse.status, 202);

    const approvalResponse = await request(
        `/api/moderation/${proposal.moderationId}/approve`,
        { token: moderator.token, method: 'POST', body: {} }
    );
    assert.equal(approvalResponse.status, 200);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.totalSpots, 12);
    assert.equal(Object.hasOwn(stored.rows[0].data, 'availableSpots'), false);
    assert.equal(Object.hasOwn(stored.rows[0].data, 'availabilityUpdatedAt'), false);

    const availabilityReport = await pool.query(
        'SELECT status FROM parking_availability_reports WHERE id = $1',
        [reportId]
    );
    assert.equal(availabilityReport.rows[0].status, 'stale');
});

test('only one pending change proposal is allowed per parking', async () => {
    const owner = await createUser();
    const proposer = await createUser();
    const parking = await createParking(owner.id);
    const body = {
        name: 'Новое название',
        street: 'Улица',
        houseNumber: '1',
        totalSpots: 10,
        description: ''
    };

    const first = await request(`/api/parkings/${parking.id}/suggestions`, {
        token: proposer.token, method: 'POST', body
    });
    const second = await request(`/api/parkings/${parking.id}/suggestions`, {
        token: proposer.token, method: 'POST',
        body: { ...body, name: 'Ещё одно название' }
    });
    assert.equal(first.status, 202);
    assert.equal(second.status, 409);
});

test('moderator cannot approve a change proposal if the parking changed after submission', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const owner = await createUser();
    const proposer = await createUser();
    const parking = await createParking(owner.id);
    const proposalResponse = await request(`/api/parkings/${parking.id}/suggestions`, {
        token: proposer.token,
        method: 'POST',
        body: {
            name: 'Устаревшее предложение',
            street: 'Тестовая улица',
            houseNumber: '10',
            totalSpots: 10,
            description: ''
        }
    });
    const proposal = await proposalResponse.json();
    assert.equal(proposalResponse.status, 202);

    await pool.query(
        'UPDATE parkings SET data = data || $2::jsonb WHERE id = $1',
        [parking.id, JSON.stringify({ name: 'Изменено отдельно' })]
    );

    const response = await request(
        `/api/moderation/${proposal.moderationId}/approve`,
        { token: moderator.token, method: 'POST', body: {} }
    );
    const result = await response.json();
    assert.equal(response.status, 409);
    assert.match(result.error, /изменились после отправки предложения/i);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.name, 'Изменено отдельно');
    const moderation = await pool.query(
        'SELECT status FROM parking_moderation WHERE id = $1',
        [proposal.moderationId]
    );
    assert.equal(moderation.rows[0].status, 'pending');
});

test('moderation queue returns separate before and after data for parking updates', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const owner = await createUser();
    const proposer = await createUser();
    const parking = await createParking(owner.id);

    const submitted = await request(`/api/parkings/${parking.id}/suggestions`, {
        token: proposer.token,
        method: 'POST',
        body: {
            name: 'Новое название',
            street: 'Тестовая улица',
            houseNumber: '10',
            totalSpots: 10,
            description: ''
        }
    });
    const proposal = await submitted.json();
    assert.equal(submitted.status, 202);

    const queueResponse = await request('/api/moderation/queue?limit=50', {
        token: moderator.token
    });
    const queue = await queueResponse.json();
    assert.equal(queueResponse.status, 200);
    const item = queue.items.find(entry => entry.id === proposal.moderationId);
    assert.ok(item);
    assert.equal(item.action, 'update');
    assert.equal(item.originalData.name, 'Исходная парковка');
    assert.equal(item.proposedData.name, 'Новое название');
    assert.equal(item.currentData.name, 'Исходная парковка');
});

test('moderator can edit a pending create proposal and server preserves its state', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const submitter = await createUser('user');
    const moderationId = `integration-moderation-${crypto.randomUUID()}`;
    const proposedData = {
        name: 'Новая парковка',
        city: 'Берлин',
        region: 'Берлин',
        street: 'Улица',
        houseNumber: '2',
        totalSpots: 12,
        lat: 52.52,
        lng: 13.405,
        coordinates: validCoordinates
    };

    await pool.query(
        `INSERT INTO parking_moderation
            (id, user_id, action, proposed_data, status)
         VALUES ($1, $2, 'create', $3::jsonb, 'pending')`,
        [moderationId, submitter.id, JSON.stringify(proposedData)]
    );

    const response = await request(`/api/moderation/${moderationId}`, {
        token: moderator.token,
        method: 'PATCH',
        body: { city: ' Потсдам ' }
    });
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(result.success, true);

    const stored = await pool.query(
        'SELECT proposed_data, status FROM parking_moderation WHERE id = $1',
        [moderationId]
    );
    assert.equal(stored.rows[0].proposed_data.city, 'Потсдам');
    assert.equal(stored.rows[0].status, 'pending');
});

test('moderator endpoint rejects client-supplied workflow fields', async () => {
    const moderator = await createUser('moderator', { nickname: 'Модератор' });
    process.env.PARKNEAR_MODERATOR_USER_ID = moderator.id;
    const response = await request('/api/moderation/some-id', {
        token: moderator.token,
        method: 'PATCH',
        body: { status: 'approved' }
    });
    assert.equal(response.status, 400);
});


test('parking session start requires accurate coordinates near the parking', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    const missingLocation = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: { parkingId: parking.id }
    });
    assert.equal(missingLocation.status, 400);

    const inaccurateLocation = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 101
        }
    });
    assert.equal(inaccurateLocation.status, 400);

    const remoteLocation = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.53,
            longitude: 13.405,
            accuracy: 10
        }
    });
    assert.equal(remoteLocation.status, 403);

    const antipodalLocation = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: -52.52,
            longitude: -166.595,
            accuracy: 10
        }
    });
    assert.equal(antipodalLocation.status, 403);

    const activeSessions = await pool.query(
        `SELECT id FROM parking_sessions
         WHERE data->>'userId' = $1
           AND data->>'active' = 'true'`,
        [user.id]
    );
    assert.equal(activeSessions.rowCount, 0);
});

test('guest cannot submit a parking deletion suggestion, but registered users can', async () => {
    const author = await createUser();
    const guest = await createUser('guest', { isGuest: true });
    const registeredUser = await createUser();
    const parking = await createParking(author.id);
    const body = { reason: 'Парковка больше не существует на указанном месте' };

    const guestResponse = await request(`/api/parkings/${parking.id}/delete-suggestions`, {
        token: guest.token,
        method: 'POST',
        body
    });
    assert.equal(guestResponse.status, 403);

    const guestSuggestions = await pool.query(
        "SELECT id FROM parking_moderation WHERE parking_id = $1 AND action = 'delete' AND user_id = $2",
        [parking.id, guest.id]
    );
    assert.equal(guestSuggestions.rowCount, 0);

    const registeredResponse = await request(`/api/parkings/${parking.id}/delete-suggestions`, {
        token: registeredUser.token,
        method: 'POST',
        body
    });
    const registeredResult = await registeredResponse.json();
    assert.equal(registeredResponse.status, 201);
    assert.equal(registeredResult.success, true);

    const registeredSuggestions = await pool.query(
        "SELECT id, status FROM parking_moderation WHERE parking_id = $1 AND action = 'delete' AND user_id = $2",
        [parking.id, registeredUser.id]
    );
    assert.equal(registeredSuggestions.rowCount, 1);
    assert.equal(registeredSuggestions.rows[0].status, 'pending');
});

test('parking cannot be deleted while an active session exists, but can after it ends', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    const started = await startResponse.json();

    assert.equal(startResponse.status, 200);
    assert.equal(started.success, true);
    assert.equal(started.parking.occupiedSpots, 1);

    const blockedDelete = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'DELETE'
    });
    assert.equal(blockedDelete.status, 409);

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    const finished = await finishResponse.json();

    assert.equal(finishResponse.status, 200);
    assert.equal(finished.success, true);
    assert.equal(finished.parking.occupiedSpots, 0);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.occupiedSpots, 0);
    assert.equal(stored.rows[0].data.manualOccupiedSpots, 0);

    const userRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(userRow.rows[0].data.stats.parkingSessionsCompleted, 1);

    const allowedDelete = await request(`/api/parkings/${parking.id}`, {
        token: user.token,
        method: 'DELETE'
    });
    assert.equal(allowedDelete.status, 200);

    const removed = await pool.query(
        'SELECT id FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(removed.rowCount, 0);
});

test('concurrent finish requests complete one session only once', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    assert.equal(startResponse.status, 200);

    const finishPath = `/api/parking-sessions/active/${parking.id}`;
    const responses = await Promise.all([
        request(finishPath, { token: user.token, method: 'DELETE' }),
        request(finishPath, { token: user.token, method: 'DELETE' })
    ]);
    const statuses = responses.map(response => response.status).sort();

    assert.deepEqual(statuses, [200, 404]);

    const sessions = await pool.query(
        `SELECT data FROM parking_sessions
         WHERE data->>'userId' = $1
           AND data->>'parkingId' = $2`,
        [user.id, parking.id]
    );
    assert.equal(sessions.rowCount, 1);
    assert.equal(sessions.rows[0].data.active, false);

    const storedParking = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(storedParking.rows[0].data.occupiedSpots, 0);
    assert.equal(
        storedParking.rows[0].data.history.filter(
            entry => entry.action === 'freed' && entry.userId === user.id
        ).length,
        1
    );

    const userRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(userRow.rows[0].data.stats.parkingSessionsCompleted, 1);
});

test('parking deletion does not wait for a session row lock', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    assert.equal(startResponse.status, 200);

    const sessionResult = await pool.query(
        `SELECT id FROM parking_sessions
         WHERE data->>'userId' = $1
           AND data->>'parkingId' = $2
           AND data->>'active' = 'true'`,
        [user.id, parking.id]
    );
    assert.equal(sessionResult.rowCount, 1);

    const lockClient = await pool.connect();
    let deletePromise;

    try {
        await lockClient.query('BEGIN');
        await lockClient.query(
            'SELECT id FROM parking_sessions WHERE id = $1 FOR UPDATE',
            [sessionResult.rows[0].id]
        );

        deletePromise = request(`/api/parkings/${parking.id}`, {
            token: user.token,
            method: 'DELETE'
        });

        let timeoutId;
        const outcome = await Promise.race([
            deletePromise.then(response => ({ response })),
            new Promise(resolve => {
                timeoutId = setTimeout(() => resolve({ timedOut: true }), 1000);
            })
        ]);
        clearTimeout(timeoutId);

        assert.equal(
            outcome.timedOut,
            undefined,
            'parking deletion must not block on a session row lock'
        );
        assert.equal(outcome.response.status, 409);
    } finally {
        await lockClient.query('ROLLBACK');
        lockClient.release();
        if (deletePromise) {
            await deletePromise;
        }
    }

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);
});

test('concurrent session starts for one user create only one active session', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);
    const startPath = '/api/parking-sessions';

    const startOptions = {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    };
    const responses = await Promise.all([
        request(startPath, startOptions),
        request(startPath, startOptions)
    ]);
    const statuses = responses.map(response => response.status).sort();

    assert.deepEqual(statuses, [200, 409]);

    const active = await pool.query(
        `SELECT id FROM parking_sessions
         WHERE data->>'userId' = $1
           AND data->>'active' = 'true'`,
        [user.id]
    );
    assert.equal(active.rowCount, 1);

    const storedParking = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(storedParking.rows[0].data.occupiedSpots, 1);

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);
});



test('database prevents a user from having two active parking sessions', async () => {
    const user = await createUser();
    const firstParking = await createParking(user.id);
    const secondParking = await createParking(user.id);
    const firstSessionId = `integration-session-${crypto.randomUUID()}`;
    const secondSessionId = `integration-session-${crypto.randomUUID()}`;

    await pool.query(
        'INSERT INTO parking_sessions (id, data) VALUES ($1, $2::jsonb)',
        [firstSessionId, JSON.stringify({
            userId: user.id,
            parkingId: firstParking.id,
            active: true
        })]
    );

    await assert.rejects(
        pool.query(
            'INSERT INTO parking_sessions (id, data) VALUES ($1, $2::jsonb)',
            [secondSessionId, JSON.stringify({
                userId: user.id,
                parkingId: secondParking.id,
                active: true
            })]
        ),
        error => error.code === '23505'
    );

    await pool.query(
        `UPDATE parking_sessions
         SET data = jsonb_set(data, '{active}', 'false'::jsonb)
         WHERE id = $1`,
        [firstSessionId]
    );
});

test('parking creation limits differ by role', async () => {
    const payload = {
        name: 'Тестовая парковка',
        street: 'Тестовая улица',
        houseNumber: '10',
        city: 'Берлин',
        region: 'Берлин',
        address: 'Тестовая улица, 10',
        totalSpots: 8,
        lat: 52.52,
        lng: 13.405,
        coordinates: validCoordinates,
        layoutType: 'perpendicular',
        occupiedSpots: 0
    };

    for (const [role, limit, expectedStatus] of [
        ['user', 30, 429],
        ['moderator', 15, 201],
        ['admin', 15, 201]
    ]) {
        const user = await createUser(role);
        await pool.query(
            `INSERT INTO api_rate_limits
                (user_id, action, window_started_at, request_count)
             VALUES ($1, 'parking_create', NOW(), $2)`,
            [user.id, limit]
        );

        const response = await request('/api/parkings', {
            token: user.token,
            method: 'POST',
            headers: { 'Idempotency-Key': `role-limit-${role}-${crypto.randomUUID()}` },
            body: payload
        });
        assert.equal(response.status, expectedStatus, `unexpected result for role ${role}`);
    }
});

test('replayed parking creation does not consume the creation rate limit', async () => {
    const user = await createUser();
    const operationId = `parking-replay-${crypto.randomUUID()}`;
    const replayBody = {
        success: true,
        id: 'existing-parking',
        status: 'pending',
        message: 'Парковка отправлена на модерацию'
    };

    await pool.query(
        `INSERT INTO api_rate_limits
            (user_id, action, window_started_at, request_count)
         VALUES ($1, 'parking_create', NOW(), 15)`,
        [user.id]
    );
    await pool.query(
        `INSERT INTO processed_operations
            (user_id, operation_id, operation_type, response)
         VALUES ($1, $2, 'create_parking', $3::jsonb)`,
        [user.id, operationId, JSON.stringify({
            statusCode: 201,
            body: replayBody
        })]
    );

    const response = await request('/api/parkings', {
        token: user.token,
        method: 'POST',
        headers: { 'Idempotency-Key': operationId },
        body: {
            name: 'Тестовая парковка',
            street: 'Тестовая улица',
            houseNumber: '10',
            city: 'Берлин',
            region: 'Берлин',
            totalSpots: 8,
            lat: 52.52,
            lng: 13.405,
            coordinates: validCoordinates,
            layoutType: 'perpendicular'
        }
    });

    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), replayBody);
    const rateLimit = await pool.query(
        `SELECT request_count FROM api_rate_limits
         WHERE user_id = $1 AND action = 'parking_create'`,
        [user.id]
    );
    assert.equal(rateLimit.rows[0].request_count, 15);
});

test('occupancy updates are rate-limited per user and parking', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, { totalSpots: 20 });
    const path = '/api/parkings/' + parking.id + '/occupancy';

    for (let index = 0; index < 5; index++) {
        const response = await request(path, {
            token: user.token,
            method: 'PATCH',
            headers: { 'Idempotency-Key': 'occupancy-limit-' + crypto.randomUUID() },
            body: { delta: 1 }
        });
        assert.equal(response.status, 200);
    }

    const blocked = await request(path, {
        token: user.token,
        method: 'PATCH',
        headers: { 'Idempotency-Key': 'occupancy-limit-' + crypto.randomUUID() },
        body: { delta: 1 }
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.manualOccupiedSpots, 5);
});

test('occupancy rate limit is isolated by parking and user', async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();
    const firstParking = await createParking(firstUser.id, { totalSpots: 20 });
    const secondParking = await createParking(firstUser.id, { totalSpots: 20 });

    for (let index = 0; index < 5; index++) {
        const response = await request('/api/parkings/' + firstParking.id + '/occupancy', {
            token: firstUser.token,
            method: 'PATCH',
            headers: { 'Idempotency-Key': 'occupancy-isolation-' + crypto.randomUUID() },
            body: { delta: 1 }
        });
        assert.equal(response.status, 200);
    }

    const anotherParking = await request('/api/parkings/' + secondParking.id + '/occupancy', {
        token: firstUser.token,
        method: 'PATCH',
        headers: { 'Idempotency-Key': 'occupancy-isolation-' + crypto.randomUUID() },
        body: { delta: 1 }
    });
    assert.equal(anotherParking.status, 200);

    const anotherUser = await request('/api/parkings/' + firstParking.id + '/occupancy', {
        token: secondUser.token,
        method: 'PATCH',
        headers: { 'Idempotency-Key': 'occupancy-isolation-' + crypto.randomUUID() },
        body: { delta: 1 }
    });
    assert.equal(anotherUser.status, 200);
});

test('parking view counter is rate-limited per authenticated user', async () => {
    const author = await createUser();
    const viewer = await createUser();
    const parking = await createParking(author.id);
    const path = '/api/parkings/' + parking.id + '/view';

    for (let index = 0; index < 60; index++) {
        const response = await request(path, {
            token: viewer.token,
            method: 'POST'
        });
        assert.equal(response.status, 200);
    }

    const blocked = await request(path, {
        token: viewer.token,
        method: 'POST'
    });
    assert.equal(blocked.status, 429);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.views, 60);
});

test('guest cannot confirm a parking or increase its author confirmation stats', async () => {
    const author = await createUser();
    const guest = await createUser('guest', { isGuest: true });
    const parking = await createParking(author.id);
    const response = await request('/api/parkings/' + parking.id + '/confirm', {
        token: guest.token,
        method: 'POST'
    });

    assert.equal(response.status, 403);
    const confirmations = await pool.query(
        'SELECT COUNT(*)::int AS count FROM parking_confirmations WHERE parking_id = $1',
        [parking.id]
    );
    assert.equal(confirmations.rows[0].count, 0);

    const authorRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [author.id]
    );
    assert.equal(authorRow.rows[0].data.stats?.confirmations || 0, 0);
});

test('parking confirmations are rate-limited per source IP across accounts', async () => {
    const author = await createUser();
    const parking = await createParking(author.id);
    const confirmationUsers = [];

    for (let index = 0; index < 121; index++) {
        confirmationUsers.push(await createUser());
    }

    for (let index = 0; index < 120; index++) {
        const response = await request('/api/parkings/' + parking.id + '/confirm', {
            token: confirmationUsers[index].token,
            method: 'POST'
        });
        assert.equal(response.status, 200);
    }

    const blocked = await request('/api/parkings/' + parking.id + '/confirm', {
        token: confirmationUsers[120].token,
        method: 'POST'
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);

    const confirmations = await pool.query(
        'SELECT COUNT(*)::int AS count FROM parking_confirmations WHERE parking_id = $1',
        [parking.id]
    );
    assert.equal(confirmations.rows[0].count, 120);

    const authorRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [author.id]
    );
    assert.equal(authorRow.rows[0].data.stats.confirmations, 120);
});

test('occupancy mutation replays the original result for the same idempotency key', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);
    const operationId = `occupancy-${crypto.randomUUID()}`;
    const path = `/api/parkings/${parking.id}/occupancy`;
    const options = {
        token: user.token,
        method: 'PATCH',
        headers: { 'Idempotency-Key': operationId },
        body: { delta: 1 }
    };

    const responses = await Promise.all([
        request(path, options),
        request(path, options)
    ]);
    const results = await Promise.all(responses.map(response => response.json()));

    assert.deepEqual(responses.map(response => response.status), [200, 200]);
    assert.deepEqual(results[0], results[1]);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.manualOccupiedSpots, 1);
    assert.equal(stored.rows[0].data.occupiedSpots, 1);
    assert.equal(
        stored.rows[0].data.history.filter(
            entry => entry.userId === user.id && entry.action === 'occupied'
        ).length,
        1
    );

    const reusedKey = await request(path, {
        ...options,
        body: { delta: -1 }
    });
    assert.equal(reusedKey.status, 409);

    const unchanged = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(unchanged.rows[0].data.manualOccupiedSpots, 1);
});

test('failed session completion rolls back session, occupancy, history and user stats', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);
    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    assert.equal(startResponse.status, 200);

    const changesBeforeFailure = await pool.query(
        'SELECT COUNT(*)::int AS count FROM parking_changes WHERE parking_id = $1',
        [parking.id]
    );

    await pool.query(`
        CREATE OR REPLACE FUNCTION integration_fail_user_update()
        RETURNS trigger AS $$
        BEGIN
            RAISE EXCEPTION 'forced integration failure';
        END;
        $$ LANGUAGE plpgsql
    `);
    await pool.query(`
        CREATE TRIGGER integration_fail_user_update
        BEFORE UPDATE ON users
        FOR EACH ROW
        EXECUTE FUNCTION integration_fail_user_update()
    `);

    try {
        const failedResponse = await request(
            `/api/parking-sessions/active/${parking.id}`,
            { token: user.token, method: 'DELETE' }
        );
        assert.equal(failedResponse.status, 500);

        const session = await pool.query(
            `SELECT data FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'parkingId' = $2`,
            [user.id, parking.id]
        );
        assert.equal(session.rowCount, 1);
        assert.equal(session.rows[0].data.active, true);

        const storedParking = await pool.query(
            'SELECT data FROM parkings WHERE id = $1',
            [parking.id]
        );
        assert.equal(storedParking.rows[0].data.occupiedSpots, 1);
        assert.equal(storedParking.rows[0].data.manualOccupiedSpots, 0);
        assert.equal(
            storedParking.rows[0].data.history.filter(
                entry => entry.action === 'freed'
            ).length,
            0
        );

        const changesAfterFailure = await pool.query(
            'SELECT COUNT(*)::int AS count FROM parking_changes WHERE parking_id = $1',
            [parking.id]
        );
        assert.equal(
            changesAfterFailure.rows[0].count,
            changesBeforeFailure.rows[0].count
        );

        const storedUser = await pool.query(
            'SELECT data FROM users WHERE id = $1',
            [user.id]
        );
        assert.equal(
            storedUser.rows[0].data.stats?.parkingSessionsCompleted || 0,
            0
        );
    } finally {
        await pool.query(
            'DROP TRIGGER IF EXISTS integration_fail_user_update ON users'
        );
        await pool.query(
            'DROP FUNCTION IF EXISTS integration_fail_user_update()'
        );
    }

    const retryResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(retryResponse.status, 200);
    const completed = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(completed.rows[0].data.stats.parkingSessionsCompleted, 1);
});

test('rate limit cleanup removes expired rows and preserves recent rows', async () => {
    const user = await createUser();
    await pool.query(
        "INSERT INTO api_rate_limits (user_id, action, window_started_at, request_count) SELECT $1, 'expired-user-' || sequence_number, NOW() - INTERVAL '2 days', 1 FROM generate_series(1, 1001) AS sequence_number",
        [user.id]
    );
    await pool.query(
        "INSERT INTO api_ip_rate_limits (ip_hash, action, window_started_at, request_count) SELECT 'expired-ip-' || sequence_number, 'parking_list', NOW() - INTERVAL '2 days', 1 FROM generate_series(1, 1001) AS sequence_number"
    );
    await pool.query(
        "INSERT INTO api_rate_limits (user_id, action, window_started_at, request_count) VALUES ($1, 'recent-user', NOW() - INTERVAL '1 hour', 1)",
        [user.id]
    );

    const firstBatch = await cleanupExpiredRateLimits();
    assert.ok(firstBatch >= 2000);

    const remainingExpired = await pool.query(
        "SELECT (SELECT COUNT(*) FROM api_rate_limits WHERE user_id = $1 AND action LIKE 'expired-user-%')::int + (SELECT COUNT(*) FROM api_ip_rate_limits WHERE ip_hash LIKE 'expired-ip-%')::int AS count",
        [user.id]
    );
    assert.equal(remainingExpired.rows[0].count, 0);

    const secondBatch = await cleanupExpiredRateLimits();
    assert.equal(secondBatch, 0);

    const recent = await pool.query(
        "SELECT action FROM api_rate_limits WHERE user_id = $1 AND action = 'recent-user'",
        [user.id]
    );
    assert.equal(recent.rowCount, 1);
});
test('OAuth login token cleanup follows expiresAt and safely handles legacy rows', async () => {
    const tokens = {
        expiredFresh: `expired-fresh-${crypto.randomUUID()}`,
        activeOld: `active-old-${crypto.randomUUID()}`,
        legacyExpired: `legacy-expired-${crypto.randomUUID()}`,
        legacyRecent: `legacy-recent-${crypto.randomUUID()}`,
        malformedOld: `malformed-old-${crypto.randomUUID()}`,
        malformedRecent: `malformed-recent-${crypto.randomUUID()}`
    };
    await pool.query(
        `INSERT INTO login_tokens (token, data, created_at)
         VALUES
            ($1, jsonb_build_object('provider', 'yandex', 'expiresAt', $7::bigint), NOW()),
            ($2, jsonb_build_object('provider', 'yandex_handoff', 'expiresAt', $8::bigint), NOW() - INTERVAL '2 days'),
            ($3, '{}'::jsonb, NOW() - INTERVAL '2 days'),
            ($4, '{}'::jsonb, NOW() - INTERVAL '1 hour'),
            ($5, jsonb_build_object('expiresAt', 'not-a-timestamp'), NOW() - INTERVAL '2 days'),
            ($6, jsonb_build_object('expiresAt', 'not-a-timestamp'), NOW() - INTERVAL '1 hour')`,
        [
            tokens.expiredFresh,
            tokens.activeOld,
            tokens.legacyExpired,
            tokens.legacyRecent,
            tokens.malformedOld,
            tokens.malformedRecent,
            Date.now() - 1000,
            Date.now() + 60 * 60 * 1000
        ]
    );

    const deletedCount = await cleanupExpiredLoginTokens();
    assert.equal(deletedCount, 3);

    const remaining = await pool.query(
        'SELECT token FROM login_tokens WHERE token = ANY($1::text[]) ORDER BY token',
        [Object.values(tokens)]
    );
    assert.deepEqual(
        remaining.rows.map(row => row.token).sort(),
        [
            tokens.activeOld,
            tokens.legacyRecent,
            tokens.malformedRecent
        ].sort()
    );
});
test('expired auth session cleanup removes expired rows and preserves active sessions', async () => {
    const user = await createUser();
    const expiredTokenHash = crypto.createHash('sha256')
        .update(`expired-${crypto.randomUUID()}`)
        .digest('hex');
    await pool.query(
        "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() - INTERVAL '1 hour')",
        [`expired-session-${crypto.randomUUID()}`, user.id, expiredTokenHash]
    );

    const deletedCount = await cleanupExpiredAuthSessions();
    assert.equal(deletedCount, 1);

    const sessions = await pool.query(
        'SELECT expires_at FROM auth_sessions WHERE user_id = $1 ORDER BY expires_at',
        [user.id]
    );
    assert.equal(sessions.rowCount, 1);
    assert.ok(new Date(sessions.rows[0].expires_at).getTime() > Date.now());
});
test('parking history cleanup processes a bounded number of rows and preserves recent history', async () => {
    await pool.query(
        "INSERT INTO parkings (id, data) SELECT 'integration-history-cleanup-' || sequence_number, jsonb_build_object('name', 'История для очистки', 'history', jsonb_build_array(jsonb_build_object('action', 'occupied', 'timestamp', (EXTRACT(EPOCH FROM NOW() - INTERVAL '8 days') * 1000)::bigint), jsonb_build_object('action', 'freed', 'timestamp', (EXTRACT(EPOCH FROM NOW() - INTERVAL '1 day') * 1000)::bigint), jsonb_build_object('action', 'legacy', 'timestamp', 'not-a-date'))) FROM generate_series(1, 1001) AS sequence_number"
    );

    const firstBatch = await cleanupExpiredParkingHistory();
    assert.equal(firstBatch, 1000);

    const remainingExpired = await pool.query(
        "SELECT COUNT(*)::int AS count FROM parkings WHERE id LIKE 'integration-history-cleanup-%' AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'history') AS entry WHERE (entry->>'timestamp')::bigint < (EXTRACT(EPOCH FROM NOW() - INTERVAL '7 days') * 1000)::bigint)"
    );
    assert.equal(remainingExpired.rows[0].count, 1);

    const secondBatch = await cleanupExpiredParkingHistory();
    assert.equal(secondBatch, 1);

    const stored = await pool.query(
        "SELECT COUNT(*)::int AS count FROM parkings WHERE id LIKE 'integration-history-cleanup-%' AND jsonb_array_length(data->'history') = 1 AND data->'history'->0->>'action' = 'freed'"
    );
    assert.equal(stored.rows[0].count, 1001);
});
test('idempotency cleanup deletes expired operation types in bounded batches and preserves recent keys', async () => {
    const user = await createUser();
    await pool.query(
        `INSERT INTO processed_operations
            (user_id, operation_id, operation_type, response, created_at)
         SELECT $1,
                'expired-occupancy-' || sequence_number,
                'parking_occupancy:test:1',
                '{"statusCode":200,"body":{"success":true}}'::jsonb,
                NOW() - INTERVAL '31 days'
         FROM generate_series(1, 1001) AS sequence_number`,
        [user.id]
    );
    await pool.query(
        `INSERT INTO processed_operations
            (user_id, operation_id, operation_type, response, created_at)
         VALUES
            ($1, 'recent-occupancy', 'parking_occupancy:test:1',
             '{"statusCode":200,"body":{"success":true}}'::jsonb,
             NOW() - INTERVAL '1 day'),
            ($1, 'old-create-parking', 'create_parking',
             '{"statusCode":201,"body":{"success":true}}'::jsonb,
             NOW() - INTERVAL '31 days')`,
        [user.id]
    );

    const firstBatch = await cleanupExpiredProcessedOperations();
    assert.equal(firstBatch, 1000);

    const afterFirstBatch = await pool.query(
        `SELECT operation_id, operation_type
         FROM processed_operations
         WHERE user_id = $1`,
        [user.id]
    );
    assert.equal(
        afterFirstBatch.rows.filter(
            row => row.operation_id.startsWith('expired-occupancy-')
        ).length,
        1
    );
    assert.ok(afterFirstBatch.rows.some(
        row => row.operation_id === 'old-create-parking'
    ));
    assert.ok(afterFirstBatch.rows.some(
        row => row.operation_id === 'recent-occupancy'
    ));

    const secondBatch = await cleanupExpiredProcessedOperations();
    assert.equal(secondBatch, 2);

    const remaining = await pool.query(
        `SELECT operation_id
         FROM processed_operations
         WHERE user_id = $1
         ORDER BY operation_id`,
        [user.id]
    );
    assert.deepEqual(
        remaining.rows.map(row => row.operation_id).sort(),
        ['recent-occupancy']
    );
});

test('online heartbeat rejects unsigned visitor identifiers', async () => {
    const response = await request('/api/online/heartbeat', {
        method: 'POST',
        body: { visitorId: 'not-a-uuid' }
    });

    assert.equal(response.status, 401);
    const result = await response.json();
    assert.equal(result.success, false);
});

test('online count is available only to the configured moderator account', async () => {
    const visitorId = crypto.randomUUID();
    const previousModeratorId = process.env.PARKNEAR_MODERATOR_USER_ID;
    const moderatorId = 'integration-moderator-' + crypto.randomUUID();
    let moderator;
    let regularUser;

    // Use an isolated moderator fixture to avoid collisions with other tests.
    process.env.PARKNEAR_MODERATOR_USER_ID = moderatorId;

    try {
        moderator = await createUser('moderator', {}, moderatorId);
        regularUser = await createUser('user');

        await pool.query(
            `INSERT INTO online_visitors (visitor_id, last_seen_at)
             VALUES ($1, NOW())
             ON CONFLICT (visitor_id) DO UPDATE SET last_seen_at = NOW()`,
            [visitorId]
        );

        const anonymousResponse = await request('/api/online/count');
        assert.equal(anonymousResponse.status, 401);

        const regularResponse = await request('/api/online/count', {
            token: regularUser.token
        });
        assert.equal(regularResponse.status, 403);

        const moderatorResponse = await request('/api/online/count', {
            token: moderator.token
        });
        assert.equal(moderatorResponse.status, 200);
        const result = await moderatorResponse.json();
        assert.equal(result.success, true);
        assert.ok(Number.isSafeInteger(result.count));
        assert.ok(result.count >= 1);
    } finally {
        process.env.PARKNEAR_MODERATOR_USER_ID = previousModeratorId;
        await pool.query(
            'DELETE FROM online_visitors WHERE visitor_id = $1',
            [visitorId]
        );
        if (regularUser) {
            await pool.query('DELETE FROM users WHERE id = $1', [regularUser.id]);
        }
        if (moderator) {
            await pool.query('DELETE FROM users WHERE id = $1', [moderator.id]);
        }
    }
});
test('online history is available to moderator and admin roles only', async () => {
    let moderator;
    let admin;
    let regularUser;

    try {
        moderator = await createUser('moderator');
        admin = await createUser('admin');
        regularUser = await createUser('user');

        const anonymousResponse = await request('/api/online/history');
        assert.equal(anonymousResponse.status, 401);

        const regularResponse = await request('/api/online/history', {
            token: regularUser.token
        });
        assert.equal(regularResponse.status, 403);

        for (const account of [moderator, admin]) {
            const response = await request('/api/online/history', {
                token: account.token
            });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            assert.equal(result.days, 7);
            assert.equal(result.metric, 'hourly_peak');
            assert.equal(result.hours.length, 168);
            assert.ok(result.hours.every(hour =>
                Number.isSafeInteger(hour.peakCount) && hour.peakCount >= 0
            ));
        }
    } finally {
        for (const account of [regularUser, moderator, admin]) {
            if (account) {
                await pool.query('DELETE FROM users WHERE id = $1', [account.id]);
            }
        }
    }
});

test('online heartbeat counts one signed browser once and records its hourly peak', async () => {
    let visitorId;
    let moderator;

    try {
        moderator = await createUser('moderator');
        await pool.query(
            `INSERT INTO online_hourly_stats (hour_start, peak_count, sampled_at)
             VALUES (date_trunc('hour', NOW()), 0, NOW() - INTERVAL '2 minutes')
             ON CONFLICT (hour_start) DO UPDATE
             SET peak_count = 0, sampled_at = NOW() - INTERVAL '2 minutes'`
        );

        const tokenResponse = await request('/api/online/visitor-token');
        assert.equal(tokenResponse.status, 200);
        const tokenResult = await tokenResponse.json();
        assert.equal(tokenResult.success, true);
        const token = tokenResult.token;
        const verifiedVisitor = verifyVisitorToken(
            token,
            process.env.ONLINE_VISITOR_SECRET
        );
        assert.ok(verifiedVisitor);
        visitorId = verifiedVisitor.visitorId;

        const firstResponse = await request('/api/online/heartbeat', {
            method: 'POST',
            body: { token }
        });
        assert.equal(firstResponse.status, 200);
        const first = await firstResponse.json();
        assert.equal(first.success, true);
        assert.equal(Object.hasOwn(first, 'count'), false);

        const secondResponse = await request('/api/online/heartbeat', {
            method: 'POST',
            body: { token }
        });
        assert.equal(secondResponse.status, 200);
        const second = await secondResponse.json();
        assert.equal(second.success, true);
        assert.equal(Object.hasOwn(second, 'count'), false);

        const stored = await pool.query(
            'SELECT COUNT(*)::int AS count FROM online_visitors WHERE visitor_id = $1',
            [visitorId]
        );
        assert.equal(stored.rows[0].count, 1);

        const historyResponse = await request('/api/online/history', {
            token: moderator.token
        });
        assert.equal(historyResponse.status, 200);
        const history = await historyResponse.json();
        assert.equal(history.success, true);
        const currentHour = history.hours.find(item =>
            new Date(item.hourStart).getTime() ===
            new Date(history.hours.at(-1).hourStart).getTime()
        );
        assert.ok(currentHour, 'current hour must be present in online history');
        assert.ok(currentHour.peakCount >= 1, 'one active visitor must be recorded in the hourly peak');
    } finally {
        await pool.query(
            'DELETE FROM online_visitors WHERE visitor_id = $1',
            [visitorId]
        );
        if (moderator) {
            await pool.query('DELETE FROM users WHERE id = $1', [moderator.id]);
        }
    }
});


test('moderator analytics is restricted to moderator and admin roles', async () => {
    let moderator;
    let admin;
    let regularUser;
    try {
        moderator = await createUser('moderator', {
            stats: { activeDates: [new Date().toISOString().slice(0, 10)] }
        });
        admin = await createUser('admin');
        regularUser = await createUser('user');

        const anonymousResponse = await request('/api/moderator/analytics');
        assert.equal(anonymousResponse.status, 401);

        const regularResponse = await request('/api/moderator/analytics', {
            token: regularUser.token
        });
        assert.equal(regularResponse.status, 403);

        for (const account of [moderator, admin]) {
            const response = await request('/api/moderator/analytics', {
                token: account.token
            });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            assert.ok(Number.isSafeInteger(result.summary.total_users));
            assert.ok(Number.isSafeInteger(result.summary.dau));
            assert.ok(Number.isSafeInteger(result.summary.wau));
            assert.ok(Number.isSafeInteger(result.summary.mau));
            assert.equal(result.retention.d1.rate === null || Number.isInteger(result.retention.d1.rate), true);
            assert.equal(result.daily.length, 7);
            assert.ok(Array.isArray(result.hourlyOnline));
        }
    } finally {
        for (const account of [regularUser, moderator, admin]) {
            if (account) {
                await pool.query('DELETE FROM users WHERE id = $1', [account.id]);
            }
        }
    }
});


test('account deletion refuses while a parking session is active', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, {
        lat: 52.52,
        lng: 13.405
    });

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    assert.equal(startResponse.status, 200);

    const deleteResponse = await request('/api/users/me/account', {
        token: user.token,
        method: 'DELETE'
    });
    assert.equal(deleteResponse.status, 409);

    const storedUser = await pool.query(
        'SELECT id FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(storedUser.rowCount, 1);

    const activeSession = await pool.query(
        `SELECT id
         FROM parking_sessions
         WHERE data->>'userId' = $1
           AND data->>'active' = 'true'`,
        [user.id]
    );
    assert.equal(activeSession.rowCount, 1);

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);

    const cleanupResponse = await request('/api/users/me/account', {
        token: user.token,
        method: 'DELETE'
    });
    assert.equal(cleanupResponse.status, 200);
});

test('account deletion removes the account and its parking data when no session is active', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    const deleteResponse = await request('/api/users/me/account', {
        token: user.token,
        method: 'DELETE'
    });
    assert.equal(deleteResponse.status, 200);

    const storedUser = await pool.query(
        'SELECT id FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(storedUser.rowCount, 0);

    const storedAuthSession = await pool.query(
        'SELECT id FROM auth_sessions WHERE user_id = $1',
        [user.id]
    );
    assert.equal(storedAuthSession.rowCount, 0);

    const storedParking = await pool.query(
        'SELECT id FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(storedParking.rowCount, 0);

    const storedParkingSessions = await pool.query(
        `SELECT id
         FROM parking_sessions
         WHERE data->>'userId' = $1`,
        [user.id]
    );
    assert.equal(storedParkingSessions.rowCount, 0);
});


test('Yandex OAuth callback rejects malformed state before database lookup', async () => {
    const response = await request(
        '/auth/yandex/callback?code=test-code&state=invalid',
        { redirect: 'manual' }
    );
    assert.equal(response.status, 302);
    assert.match(response.headers.get('location') || '', /yandex_error=invalid_callback/);
});

test('Yandex OAuth callback is rate-limited by source IP', async () => {
    // Use an isolated IP so this test does not inherit requests from other tests.
    const testIp = crypto.randomBytes(16)
        .toString('hex')
        .match(/.{4}/g)
        .join(':');
    const headers = { 'x-forwarded-for': testIp };

    for (let index = 0; index < 10; index++) {
        const response = await request(
            '/auth/yandex/callback?error=access_denied',
            { redirect: 'manual', headers }
        );
        assert.equal(response.status, 302);
    }

    const blocked = await request(
        '/auth/yandex/callback?error=access_denied',
        { redirect: 'manual', headers }
    );
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});

test('logout immediately invalidates the current auth token', async () => {
    const user = await createUser();

    const beforeLogout = await request('/api/users/me/profile', {
        token: user.token
    });
    assert.equal(beforeLogout.status, 200);

    const logout = await request('/auth/logout', {
        token: user.token,
        method: 'POST'
    });
    assert.equal(logout.status, 200);

    const storedSessions = await pool.query(
        'SELECT id FROM auth_sessions WHERE user_id = $1',
        [user.id]
    );
    assert.equal(storedSessions.rowCount, 0);

    const afterLogout = await request('/api/users/me/profile', {
        token: user.token
    });
    assert.equal(afterLogout.status, 401);
});

test('expired auth token is rejected by protected routes', async () => {
    const user = await createUser();

    await pool.query(
        "UPDATE auth_sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE user_id = $1",
        [user.id]
    );

    const response = await request('/api/users/me/profile', {
        token: user.token
    });
    assert.equal(response.status, 401);
});


test('Yandex handoff creates one session only after one-time code exchange', async () => {
    const profileId = `9${Date.now()}${crypto.randomInt(100000, 999999)}`;
    const profile = {
        id: profileId,
        login: `integration_yandex_${profileId}`,
        first_name: 'OAuth',
        last_name: 'Integration',
        default_email: ''
    };
    const userId = `ya_${profileId}`;
    const code = await createYandexHandoff(profile);

    const beforeExchange = await pool.query(
        'SELECT id FROM users WHERE id = $1',
        [userId]
    );
    assert.equal(beforeExchange.rowCount, 0);

    const responses = await Promise.all([
        request('/auth/yandex/complete', {
            method: 'POST',
            body: { code }
        }),
        request('/auth/yandex/complete', {
            method: 'POST',
            body: { code }
        })
    ]);
    const statuses = responses.map(response => response.status).sort();
    assert.deepEqual(statuses, [200, 401]);

    const successfulResponse = responses.find(response => response.status === 200);
    const result = await successfulResponse.json();
    assert.equal(result.success, true);
    assert.equal(result.user.id, userId);
    assert.match(result.sessionToken, /^[a-f0-9]{64}$/);

    const sessions = await pool.query(
        'SELECT id FROM auth_sessions WHERE user_id = $1',
        [userId]
    );
    assert.equal(sessions.rowCount, 1);

    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
});

test('expired Yandex handoff code does not create a user or auth session', async () => {
    const profileId = `8${Date.now()}${crypto.randomInt(100000, 999999)}`;
    const userId = `ya_${profileId}`;
    const code = await createYandexHandoff({
        id: profileId,
        login: `expired_yandex_${profileId}`,
        first_name: 'Expired'
    }, Date.now() - 1000);

    const response = await request('/auth/yandex/complete', {
        method: 'POST',
        body: { code }
    });
    assert.equal(response.status, 401);

    const users = await pool.query(
        'SELECT id FROM users WHERE id = $1',
        [userId]
    );
    const sessions = await pool.query(
        'SELECT id FROM auth_sessions WHERE user_id = $1',
        [userId]
    );
    assert.equal(users.rowCount, 0);
    assert.equal(sessions.rowCount, 0);
});


test('disabling parking reminders cancels queued outbox events and per-device deliveries', async () => {
    const user = await createUser('user', {
        notificationPreferences: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 60
        }
    });
    const sessionId = crypto.randomUUID();
    const eventKey = `parking-reminder:${sessionId}`;
    const endpoint = `https://push.example.test/${crypto.randomUUID()}`;
    const subscriptionId = crypto.createHash('sha256').update(endpoint).digest('hex');
    const outboxId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();

    await pool.query(
        `INSERT INTO parking_sessions (id, data)
         VALUES ($1, $2::jsonb)`,
        [sessionId, JSON.stringify({
            userId: user.id,
            parkingId: 'cancel-test-parking',
            parkingName: 'Тестовая парковка',
            active: true,
            startedAt: Date.now() - 60 * 60 * 1000
        })]
    );
    await pool.query(
        `INSERT INTO push_subscriptions (id, user_id, data)
         VALUES ($1, $2, $3::jsonb)`,
        [subscriptionId, user.id, JSON.stringify({ subscription: { endpoint } })]
    );
    await pool.query(
        `INSERT INTO push_notification_outbox
            (id, user_id, event_key, payload, status)
         VALUES ($1, $2, $3, $4::jsonb, 'pending')`,
        [outboxId, user.id, eventKey, JSON.stringify({
            title: 'Напоминание',
            data: { type: 'parking_reminder', sessionId }
        })]
    );
    await pool.query(
        `INSERT INTO push_notification_deliveries
            (id, outbox_id, subscription_id, status)
         VALUES ($1, $2, $3, 'pending')`,
        [deliveryId, outboxId, subscriptionId]
    );

    const response = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: { parkingReminders: false }
    });
    assert.equal(response.status, 200);

    const outbox = await pool.query(
        'SELECT status FROM push_notification_outbox WHERE id = $1',
        [outboxId]
    );
    const delivery = await pool.query(
        'SELECT status FROM push_notification_deliveries WHERE id = $1',
        [deliveryId]
    );
    assert.equal(outbox.rows[0].status, 'cancelled');
    assert.equal(delivery.rows[0].status, 'cancelled');
});


test('push subscription check is scoped to authenticated user and exact device endpoint', async () => {
    const user = await createUser();
    const anotherUser = await createUser();
    const endpoint = `https://push.example.test/${crypto.randomUUID()}`;
    const subscriptionId = crypto.createHash('sha256').update(endpoint).digest('hex');

    await pool.query(
        `INSERT INTO push_subscriptions (id, user_id, data)
         VALUES ($1, $2, $3::jsonb)`,
        [subscriptionId, user.id, JSON.stringify({ subscription: { endpoint } })]
    );

    const ownResponse = await request('/api/push/subscriptions/check', {
        token: user.token,
        method: 'POST',
        body: { endpoint }
    });
    const own = await ownResponse.json();
    assert.equal(ownResponse.status, 200);
    assert.equal(own.subscribed, true);

    const otherResponse = await request('/api/push/subscriptions/check', {
        token: anotherUser.token,
        method: 'POST',
        body: { endpoint }
    });
    const other = await otherResponse.json();
    assert.equal(otherResponse.status, 200);
    assert.equal(other.subscribed, false);

    const invalid = await request('/api/push/subscriptions/check', {
        token: user.token,
        method: 'POST',
        body: { endpoint: 'http://push.example.test/not-secure' }
    });
    assert.equal(invalid.status, 400);
});

test('push outbox deduplicates event keys and preserves the first payload', async () => {
    const user = await createUser();
    const eventKey = `integration-event:${crypto.randomUUID()}`;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await enqueuePushNotification(client, {
            userId: user.id,
            eventKey,
            payload: {
                title: 'ParkNear test',
                body: 'Первое событие',
                data: { type: 'moderation_approved' }
            }
        });
        await enqueuePushNotification(client, {
            userId: user.id,
            eventKey,
            payload: { title: 'Не должно перезаписать', body: 'Дубликат' }
        });
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }

    const stored = await pool.query(
        `SELECT user_id, event_key, payload, status
         FROM push_notification_outbox
         WHERE event_key = $1`,
        [eventKey]
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].user_id, user.id);
    assert.equal(stored.rows[0].status, 'pending');
    assert.equal(stored.rows[0].payload.body, 'Первое событие');
});

test('due reminder is atomically transferred into push outbox', async () => {
    const user = await createUser('user', {
        notificationPreferences: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 60
        }
    });
    const sessionId = crypto.randomUUID();
    const eventKey = `parking-reminder:${sessionId}`;

    await pool.query(
        `INSERT INTO parking_sessions (id, data)
         VALUES ($1, $2::jsonb)`,
        [sessionId, JSON.stringify({
            userId: user.id,
            parkingId: 'outbox-test-parking',
            parkingName: 'Тестовая парковка',
            active: true,
            startedAt: Date.now() - 2 * 60 * 60 * 1000
        })]
    );
    await pool.query(
        `INSERT INTO notification_jobs
            (id, user_id, session_id, type, event_key, scheduled_at)
         VALUES ($1, $2, $3, 'parking_reminder', $4, NOW() - INTERVAL '1 minute')`,
        [crypto.randomUUID(), user.id, sessionId, eventKey]
    );

    const processed = await processDueNotificationJobs(50);
    assert.ok(processed >= 1);

    const job = await pool.query(
        'SELECT status FROM notification_jobs WHERE event_key = $1',
        [eventKey]
    );
    assert.equal(job.rows[0].status, 'sent');

    const queued = await pool.query(
        'SELECT user_id, event_key, payload, status FROM push_notification_outbox WHERE event_key = $1',
        [eventKey]
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].status, 'pending');
    assert.equal(queued.rows[0].user_id, user.id);
    assert.equal(queued.rows[0].payload.data.sessionId, sessionId);
    assert.equal(queued.rows[0].payload.data.type, 'parking_reminder');

    // Saving a changed interval while the reminder is already in the outbox
    // must not enqueue a second copy of the same session reminder.
    const preferencesResponse = await request('/api/users/me/notification-preferences', {
        token: user.token,
        method: 'PATCH',
        body: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 180
        }
    });
    assert.equal(preferencesResponse.status, 200);
    const jobsAfterResave = await pool.query(
        `SELECT status FROM notification_jobs
         WHERE user_id = $1 AND session_id = $2 AND type = 'parking_reminder'`,
        [user.id, sessionId]
    );
    assert.equal(jobsAfterResave.rowCount, 1);
    assert.equal(jobsAfterResave.rows[0].status, 'sent');
});

test('undelivered parking reminder is rescheduled with a new idempotency key', async () => {
    const user = await createUser('user', {
        notificationPreferences: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 60
        }
    });
    const sessionId = crypto.randomUUID();
    const eventKey = `parking-reminder:${sessionId}:original`;

    await pool.query(
        `INSERT INTO parking_sessions (id, data)
         VALUES ($1, $2::jsonb)`,
        [sessionId, JSON.stringify({
            userId: user.id,
            parkingId: 'reminder-retry-parking',
            active: true,
            startedAt: Date.now() - 60 * 60 * 1000
        })]
    );
    await pool.query(
        `INSERT INTO notification_jobs
            (id, user_id, session_id, type, event_key, scheduled_at, status, attempts)
         VALUES ($1, $2, $3, 'parking_reminder', $4, NOW(), 'sent', 1)`,
        [crypto.randomUUID(), user.id, sessionId, eventKey]
    );

    const retryStatus = await rescheduleUndeliveredParkingReminder({
        userId: user.id,
        sessionId,
        eventKey,
        reason: 'test_delivery_failure'
    });
    assert.equal(retryStatus, 'pending');

    const retried = await pool.query(
        `SELECT status, attempts, event_key, scheduled_at, last_error
         FROM notification_jobs
         WHERE session_id = $1 AND type = 'parking_reminder'`,
        [sessionId]
    );
    assert.equal(retried.rowCount, 1);
    assert.equal(retried.rows[0].status, 'pending');
    assert.equal(retried.rows[0].attempts, 1);
    assert.notEqual(retried.rows[0].event_key, eventKey);
    assert.match(retried.rows[0].event_key, new RegExp('^parking-reminder:' + sessionId + ':retry:'));
    assert.equal(retried.rows[0].last_error, 'test_delivery_failure');
    assert.ok(new Date(retried.rows[0].scheduled_at).getTime() > Date.now());

    // Старое событие не может повторно изменить уже перепланированную задачу.
    const staleRetry = await rescheduleUndeliveredParkingReminder({
        userId: user.id,
        sessionId,
        eventKey,
        reason: 'stale_event'
    });
    assert.equal(staleRetry, false);
});

test('parking reminder delivery retry stops after the configured attempt limit', async () => {
    const user = await createUser('user', {
        notificationPreferences: {
            parkingReminders: true,
            parkingReminderDelayMinutes: 60
        }
    });
    const sessionId = crypto.randomUUID();
    const eventKey = `parking-reminder:${sessionId}:last-attempt`;

    await pool.query(
        `INSERT INTO parking_sessions (id, data)
         VALUES ($1, $2::jsonb)`,
        [sessionId, JSON.stringify({
            userId: user.id,
            parkingId: 'reminder-retry-limit-parking',
            active: true,
            startedAt: Date.now() - 60 * 60 * 1000
        })]
    );
    await pool.query(
        `INSERT INTO notification_jobs
            (id, user_id, session_id, type, event_key, scheduled_at, status, attempts)
         VALUES ($1, $2, $3, 'parking_reminder', $4, NOW(), 'sent', 3)`,
        [crypto.randomUUID(), user.id, sessionId, eventKey]
    );

    const retryStatus = await rescheduleUndeliveredParkingReminder({
        userId: user.id,
        sessionId,
        eventKey
    });
    assert.equal(retryStatus, 'failed');

    const job = await pool.query(
        'SELECT status, attempts FROM notification_jobs WHERE session_id = $1',
        [sessionId]
    );
    assert.equal(job.rows[0].status, 'failed');
    assert.equal(job.rows[0].attempts, 3);
});

test('undelivered reminder is not retried after the session or preference is disabled', async () => {
    const user = await createUser('user', {
        notificationPreferences: {
            parkingReminders: false,
            parkingReminderDelayMinutes: 60
        }
    });
    const sessionId = crypto.randomUUID();
    const eventKey = `parking-reminder:${sessionId}:disabled`;

    await pool.query(
        `INSERT INTO parking_sessions (id, data)
         VALUES ($1, $2::jsonb)`,
        [sessionId, JSON.stringify({
            userId: user.id,
            parkingId: 'reminder-disabled-parking',
            active: true,
            startedAt: Date.now() - 60 * 60 * 1000
        })]
    );
    await pool.query(
        `INSERT INTO notification_jobs
            (id, user_id, session_id, type, event_key, scheduled_at, status, attempts)
         VALUES ($1, $2, $3, 'parking_reminder', $4, NOW(), 'sent', 1)`,
        [crypto.randomUUID(), user.id, sessionId, eventKey]
    );

    const retryStatus = await rescheduleUndeliveredParkingReminder({
        userId: user.id,
        sessionId,
        eventKey
    });
    assert.equal(retryStatus, false);

    const job = await pool.query(
        'SELECT status FROM notification_jobs WHERE session_id = $1',
        [sessionId]
    );
    assert.equal(job.rows[0].status, 'sent');
});

test('moderation notification details are visible only to the owning user', async () => {
    const user = await createUser();
    const anotherUser = await createUser();
    const moderationId = crypto.randomUUID();

    await pool.query(
        `INSERT INTO parking_moderation
            (id, parking_id, user_id, action, proposed_data, status, review_comment, reviewed_at)
         VALUES ($1, $2, $3, 'create', '{}'::jsonb, 'rejected', 'Недостаточно данных', NOW())`,
        [moderationId, 'notification-test-parking', user.id]
    );

    const ownResponse = await request(`/api/users/me/moderation/${moderationId}`, {
        token: user.token
    });
    const own = await ownResponse.json();
    assert.equal(ownResponse.status, 200);
    assert.equal(own.moderation.id, moderationId);
    assert.equal(own.moderation.status, 'rejected');
    assert.equal(own.moderation.reviewComment, 'Недостаточно данных');

    const listResponse = await request('/api/users/me/moderation?limit=10', {
        token: user.token
    });
    const list = await listResponse.json();
    assert.equal(listResponse.status, 200);
    assert.equal(list.moderations.some(item => item.id === moderationId), true);

    const otherListResponse = await request('/api/users/me/moderation', {
        token: anotherUser.token
    });
    const otherList = await otherListResponse.json();
    assert.equal(otherListResponse.status, 200);
    assert.equal(otherList.moderations.some(item => item.id === moderationId), false);

    const otherResponse = await request(`/api/users/me/moderation/${moderationId}`, {
        token: anotherUser.token
    });
    assert.equal(otherResponse.status, 404);
});


test('parking sessions adjust a fresh confirmed free-spots report and restore it on departure', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, {
        totalSpots: 10,
        occupiedSpots: 4,
        manualOccupiedSpots: 4,
        availableSpots: 5,
        availabilityUpdatedAt: Date.now(),
        availabilityVerificationCount: 2
    });

    const startResponse = await request('/api/parking-sessions', {
        token: user.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    const started = await startResponse.json();
    assert.equal(startResponse.status, 200);
    assert.equal(started.parking.occupiedSpots, 5);
    assert.equal(started.parking.availableSpots, 4);

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: user.token, method: 'DELETE' }
    );
    const finished = await finishResponse.json();
    assert.equal(finishResponse.status, 200);
    assert.equal(finished.parking.occupiedSpots, 4);
    assert.equal(finished.parking.availableSpots, 5);
    assert.equal(finished.parking.availabilityVerificationCount, 2);
});

test('manual occupancy changes adjust fresh confirmed availability and stale pending reports', async () => {
    const user = await createUser();
    const reporter = await createUser();
    const parking = await createParking(user.id, {
        totalSpots: 10,
        occupiedSpots: 4,
        manualOccupiedSpots: 4,
        availableSpots: 5,
        availabilityUpdatedAt: Date.now(),
        availabilityVerificationCount: 2
    });

    const pending = await request(
        `/api/parkings/${parking.id}/availability-report`,
        { token: reporter.token, method: 'POST', body: { freeSpots: 6 } }
    );
    assert.equal(pending.status, 201);

    const occupied = await request(`/api/parkings/${parking.id}/occupancy`, {
        token: user.token,
        method: 'PATCH',
        headers: { 'Idempotency-Key': `manual-occupied-${crypto.randomUUID()}` },
        body: { delta: 1 }
    });
    const occupiedBody = await occupied.json();
    assert.equal(occupied.status, 200);
    assert.equal(occupiedBody.parking.occupiedSpots, 5);
    assert.equal(occupiedBody.parking.availableSpots, 4);

    const pendingState = await pool.query(
        'SELECT status FROM parking_availability_reports WHERE parking_id = $1',
        [parking.id]
    );
    assert.equal(pendingState.rows[0].status, 'stale');

    const freed = await request(`/api/parkings/${parking.id}/occupancy`, {
        token: user.token,
        method: 'PATCH',
        headers: { 'Idempotency-Key': `manual-freed-${crypto.randomUUID()}` },
        body: { delta: -1 }
    });
    const freedBody = await freed.json();
    assert.equal(freed.status, 200);
    assert.equal(freedBody.parking.occupiedSpots, 4);
    assert.equal(freedBody.parking.availableSpots, 5);
});

test('confirmed capacity change invalidates the previous free-spots value and pending report', async () => {
    const author = await createUser();
    const capacityConfirmerOne = await createUser();
    const capacityConfirmerTwo = await createUser();
    const availabilityReporter = await createUser();
    const parking = await createParking(author.id, {
        totalSpots: 10,
        occupiedSpots: 4,
        manualOccupiedSpots: 4,
        availableSpots: 5,
        availabilityUpdatedAt: Date.now(),
        availabilityVerificationCount: 2
    });

    const availabilityProposal = await request(
        `/api/parkings/${parking.id}/availability-report`,
        {
            token: availabilityReporter.token,
            method: 'POST',
            body: { freeSpots: 6 }
        }
    );
    assert.equal(availabilityProposal.status, 201);

    const capacityProposal = await request(
        `/api/parkings/${parking.id}/capacity-report`,
        {
            token: author.token,
            method: 'POST',
            body: { totalSpots: 12 }
        }
    );
    assert.equal(capacityProposal.status, 201);

    const firstConfirmation = await request(
        `/api/parkings/${parking.id}/capacity-report/confirm`,
        { token: capacityConfirmerOne.token, method: 'POST' }
    );
    assert.equal(firstConfirmation.status, 200);
    assert.equal((await firstConfirmation.json()).status, 'pending');

    const secondConfirmation = await request(
        `/api/parkings/${parking.id}/capacity-report/confirm`,
        { token: capacityConfirmerTwo.token, method: 'POST' }
    );
    assert.equal(secondConfirmation.status, 200);
    assert.equal((await secondConfirmation.json()).status, 'confirmed');

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.totalSpots, 12);
    assert.equal(stored.rows[0].data.availableSpots, undefined);
    assert.equal(stored.rows[0].data.availabilityUpdatedAt, undefined);

    const pendingState = await pool.query(
        'SELECT status FROM parking_availability_reports WHERE parking_id = $1',
        [parking.id]
    );
    assert.equal(pendingState.rows[0].status, 'stale');
});

test('a parking session makes a pending free-spots report stale', async () => {
    const reporter = await createUser();
    const parker = await createUser();
    const confirmer = await createUser();
    const parking = await createParking(reporter.id, {
        totalSpots: 10,
        occupiedSpots: 4,
        manualOccupiedSpots: 4
    });

    const reportResponse = await request(
        `/api/parkings/${parking.id}/availability-report`,
        {
            token: reporter.token,
            method: 'POST',
            body: { freeSpots: 5 }
        }
    );
    assert.equal(reportResponse.status, 201);

    const startResponse = await request('/api/parking-sessions', {
        token: parker.token,
        method: 'POST',
        body: {
            parkingId: parking.id,
            latitude: 52.52,
            longitude: 13.405,
            accuracy: 10
        }
    });
    assert.equal(startResponse.status, 200);

    const reportState = await pool.query(
        'SELECT status FROM parking_availability_reports WHERE parking_id = $1',
        [parking.id]
    );
    assert.equal(reportState.rows[0].status, 'stale');

    const confirmResponse = await request(
        `/api/parkings/${parking.id}/availability-report/confirm`,
        { token: confirmer.token, method: 'POST' }
    );
    assert.equal(confirmResponse.status, 404);

    const finishResponse = await request(
        `/api/parking-sessions/active/${parking.id}`,
        { token: parker.token, method: 'DELETE' }
    );
    assert.equal(finishResponse.status, 200);
});

test('free-spots reports cannot exceed the parking capacity', async () => {
    const user = await createUser();
    const parking = await createParking(user.id, { totalSpots: 10 });

    const response = await request(
        `/api/parkings/${parking.id}/availability-report`,
        {
            token: user.token,
            method: 'POST',
            body: { freeSpots: 11 }
        }
    );
    assert.equal(response.status, 400);
});


test('availability report becomes public after one other user confirms it', async () => {
    const reporter = await createUser();
    const confirmer = await createUser();
    const parking = await createParking(reporter.id, {
        totalSpots: 10,
        occupiedSpots: 4,
        manualOccupiedSpots: 4
    });

    const reportResponse = await request(
        `/api/parkings/${parking.id}/availability-report`,
        {
            token: reporter.token,
            method: 'POST',
            body: { freeSpots: 5 }
        }
    );
    const submitted = await reportResponse.json();
    assert.equal(reportResponse.status, 201);
    assert.equal(submitted.success, true);
    assert.equal(submitted.status, 'pending');
    assert.equal(submitted.freeSpots, 5);
    assert.equal(submitted.requiredConfirmations, 1);

    // The proposal is public, but the unconfirmed value is not yet applied.
    const pendingStatusResponse = await request(
        `/api/parkings/${parking.id}/availability-report/status`
    );
    const pendingStatus = await pendingStatusResponse.json();
    assert.equal(pendingStatusResponse.status, 200);
    assert.equal(pendingStatus.report.freeSpots, 5);
    assert.equal(pendingStatus.report.confirmationCount, 0);
    assert.equal(pendingStatus.report.requiredConfirmations, 1);

    const beforeConfirmation = await request(`/api/parkings/${parking.id}`);
    const beforeConfirmationBody = await beforeConfirmation.json();
    assert.equal(beforeConfirmation.status, 200);
    assert.equal(beforeConfirmationBody.parking.availableSpots, undefined);

    // The author cannot confirm their own report.
    const authorConfirmation = await request(
        `/api/parkings/${parking.id}/availability-report/confirm`,
        { token: reporter.token, method: 'POST' }
    );
    assert.equal(authorConfirmation.status, 403);

    // One independent confirmation immediately publishes the reported value.
    const confirmationResponse = await request(
        `/api/parkings/${parking.id}/availability-report/confirm`,
        { token: confirmer.token, method: 'POST' }
    );
    const confirmation = await confirmationResponse.json();
    assert.equal(confirmationResponse.status, 200);
    assert.equal(confirmation.status, 'confirmed');
    assert.equal(confirmation.freeSpots, 5);
    assert.equal(confirmation.confirmationCount, 1);
    assert.equal(confirmation.requiredConfirmations, 1);

    const confirmedResponse = await request(`/api/parkings/${parking.id}`);
    const confirmed = await confirmedResponse.json();
    assert.equal(confirmedResponse.status, 200);
    assert.equal(confirmed.parking.availableSpots, 5);
    assert.ok(Number(confirmed.parking.availabilityUpdatedAt) > 0);
    assert.equal(confirmed.parking.availabilityVerificationCount, 2);

    // A confirmed report is no longer exposed as a pending proposal.
    const finalStatusResponse = await request(
        `/api/parkings/${parking.id}/availability-report/status`
    );
    const finalStatus = await finalStatusResponse.json();
    assert.equal(finalStatusResponse.status, 200);
    assert.equal(finalStatus.report, null);
});


test('parking change feed requests a full resync when the cursor is older than retention', async () => {
    const retentionBefore = await pool.query(
        'SELECT min_available_cursor FROM parking_changes_retention WHERE id = 1'
    );
    assert.equal(retentionBefore.rowCount, 1);
    const previousCursor = retentionBefore.rows[0].min_available_cursor;

    try {
        await pool.query(
            'UPDATE parking_changes_retention SET min_available_cursor = 1 WHERE id = 1'
        );

        const response = await request('/api/parking-changes?cursor=0&limit=100');
        const body = await response.json();

        assert.equal(response.status, 200);
        assert.equal(body.success, true);
        assert.equal(body.resyncRequired, true);
        assert.equal(body.minAvailableCursor, '1');

        const snapshot = await pool.query(
            'SELECT COALESCE(MAX(id), 0)::text AS cursor FROM parking_changes'
        );
        assert.equal(body.snapshotCursor, snapshot.rows[0].cursor);
        assert.equal(Array.isArray(body.changes), false);
    } finally {
        await pool.query(
            'UPDATE parking_changes_retention SET min_available_cursor = $1, updated_at = NOW() WHERE id = 1',
            [previousCursor]
        );
    }
});

test('parking deletion writes a delete event to the incremental change feed', async () => {
    const user = await createUser();
    const parking = await createParking(user.id);

    try {
        const response = await request('/api/parkings/' + encodeURIComponent(parking.id), {
            token: user.token,
            method: 'DELETE'
        });
        assert.equal(response.status, 200);

        const event = await pool.query(
            "SELECT id, operation, data FROM parking_changes WHERE parking_id = $1 ORDER BY id DESC LIMIT 1",
            [parking.id]
        );
        assert.equal(event.rowCount, 1);
        assert.equal(event.rows[0].operation, 'delete');
        assert.equal(event.rows[0].data, null);

        const cursor = (BigInt(event.rows[0].id) - 1n).toString();
        const feedResponse = await request(
            '/api/parking-changes?cursor=' + cursor + '&limit=100'
        );
        const feed = await feedResponse.json();
        assert.equal(feedResponse.status, 200);
        assert.equal(feed.success, true);
        assert.ok(feed.changes.some(change =>
            change.parkingId === parking.id &&
            change.operation === 'delete' &&
            change.parking === null
        ));
    } finally {
        await pool.query('DELETE FROM parking_changes WHERE parking_id = $1', [parking.id]);
        await pool.query('DELETE FROM parkings WHERE id = $1', [parking.id]);
        await pool.query('DELETE FROM parking_changes WHERE parking_id = $1', [parking.id]);
        await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
});
