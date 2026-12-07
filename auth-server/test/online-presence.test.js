const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';

const { app, initializeDatabase, pool } = require('../app');

let server;
let baseUrl;
const visitorIds = [];

async function requestHeartbeat(visitorId) {
    return fetch(`${baseUrl}/api/online/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visitorId })
    });
}

test.before(async () => {
    await initializeDatabase();
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (visitorIds.length) {
        await pool.query(
            'DELETE FROM online_visitors WHERE visitor_id = ANY($1::text[])',
            [visitorIds]
        );
    }
    if (server) {
        await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }
});

test('online heartbeat rejects invalid visitor identifiers', async () => {
    const response = await requestHeartbeat('not-a-uuid');
    assert.equal(response.status, 400);
    const result = await response.json();
    assert.equal(result.success, false);
});

test('online heartbeat counts one visitor only once across repeated tabs', async () => {
    const visitorId = crypto.randomUUID();
    visitorIds.push(visitorId);

    const firstResponse = await requestHeartbeat(visitorId);
    assert.equal(firstResponse.status, 200);
    const first = await firstResponse.json();
    assert.equal(first.success, true);
    assert.ok(Number.isSafeInteger(first.count));
    assert.ok(first.count >= 1);

    const secondResponse = await requestHeartbeat(visitorId);
    assert.equal(secondResponse.status, 200);
    const second = await secondResponse.json();
    assert.equal(second.success, true);
    assert.ok(second.count >= 1);

    const stored = await pool.query(
        'SELECT COUNT(*)::int AS count FROM online_visitors WHERE visitor_id = $1',
        [visitorId]
    );
    assert.equal(stored.rows[0].count, 1);
});
