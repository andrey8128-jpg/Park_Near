const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.PARKNEAR_MODERATOR_USER_ID = 'integration-moderator';

const { app, initializeDatabase, pool } = require('../app');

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

async function request(path, { token, method = 'GET', body } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    return fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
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

test('PUT updates parking data for its owner and persists the transaction', async () => {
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

    assert.equal(response.status, 200);
    assert.equal(result.success, true);
    assert.equal(result.parking.name, 'Обновлённая парковка');
    assert.equal(result.parking.totalSpots, 20);
    assert.equal(result.parking.authorId, user.id);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.street, 'Новая улица');

    const userRow = await pool.query(
        'SELECT data FROM users WHERE id = $1',
        [user.id]
    );
    assert.equal(userRow.rows[0].data.stats.parkingsUpdated, 1);
});

test('PUT rejects non-owner edits without changing parking data', async () => {
    const owner = await createUser();
    const other = await createUser();
    const parking = await createParking(owner.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: other.token,
        method: 'PUT',
        body: {
            name: 'Чужое изменение',
            street: 'Улица',
            houseNumber: '1',
            totalSpots: 10,
            description: ''
        }
    });

    assert.equal(response.status, 403);
    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.name, 'Исходная парковка');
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

test('PATCH updates metadata but ignores client-supplied audit fields', async () => {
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

    assert.equal(response.status, 200);
    assert.equal(result.success, true);
    assert.equal(result.parking.city, 'Потсдам');
    assert.equal(result.parking.lastUpdatedBy, 'Настоящий автор');
    assert.ok(result.parking.lastUpdatedAt > 1);

    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.city, 'Потсдам');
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

test('PATCH rejects non-owner edits and preserves stored metadata', async () => {
    const owner = await createUser();
    const other = await createUser();
    const parking = await createParking(owner.id);

    const response = await request(`/api/parkings/${parking.id}`, {
        token: other.token,
        method: 'PATCH',
        body: { city: 'Гамбург' }
    });

    assert.equal(response.status, 403);
    const stored = await pool.query(
        'SELECT data FROM parkings WHERE id = $1',
        [parking.id]
    );
    assert.equal(stored.rows[0].data.city, 'Берлин');
});

test('parking edit endpoints reject missing authentication', async () => {
    const response = await request('/api/parkings/not-important', {
        method: 'PATCH',
        body: { city: 'Берлин' }
    });
    assert.equal(response.status, 401);
});

test('moderator can edit a pending create proposal and server preserves its state', async () => {
    const moderator = await createUser(
        'moderator',
        { nickname: 'Модератор' },
        process.env.PARKNEAR_MODERATOR_USER_ID
    );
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
    const moderator = await createUser(
        'moderator',
        { nickname: 'Модератор' },
        process.env.PARKNEAR_MODERATOR_USER_ID
    );
    const response = await request('/api/moderation/some-id', {
        token: moderator.token,
        method: 'PATCH',
        body: { status: 'approved' }
    });
    assert.equal(response.status, 400);
});
