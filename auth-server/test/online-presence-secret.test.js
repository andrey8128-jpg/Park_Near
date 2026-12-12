const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { resolveOnlineVisitorSecret } = require('../online-presence-secret');

test('uses a configured secret when it is strong enough', async () => {
    const configuredSecret = 'configured-secret-with-at-least-32-bytes';
    const pool = {
        query: async () => {
            throw new Error('Database should not be queried for a valid env secret');
        }
    };

    assert.equal(
        await resolveOnlineVisitorSecret(pool, configuredSecret),
        configuredSecret
    );
});

test('creates and persists a secret when configuration is missing', async () => {
    const calls = [];
    let storedSecret;
    const pool = {
        query: async (sql, params = []) => {
            calls.push(sql);
            if (sql.includes('INSERT INTO online_presence_settings')) {
                storedSecret ||= params[0];
                return { rowCount: 1, rows: [] };
            }
            if (sql.includes('SELECT visitor_secret')) {
                return { rowCount: 1, rows: [{ visitor_secret: storedSecret }] };
            }
            throw new Error('Unexpected SQL query');
        }
    };

    const secret = await resolveOnlineVisitorSecret(pool, '');

    assert.equal(typeof secret, 'string');
    assert.equal(Buffer.byteLength(secret, 'utf8'), 64);
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(storedSecret)), true);
    assert.equal(calls.length, 2);
});

test('reuses the existing persisted secret instead of rotating it', async () => {
    const existingSecret = 'a'.repeat(64);
    const pool = {
        query: async sql => {
            if (sql.includes('INSERT INTO online_presence_settings')) {
                return { rowCount: 0, rows: [] };
            }
            return { rowCount: 1, rows: [{ visitor_secret: existingSecret }] };
        }
    };

    assert.equal(await resolveOnlineVisitorSecret(pool, undefined), existingSecret);
});

test('fails closed if the persisted secret cannot be read', async () => {
    const pool = {
        query: async sql => sql.includes('INSERT INTO online_presence_settings')
            ? { rowCount: 0, rows: [] }
            : { rowCount: 0, rows: [] }
    };

    await assert.rejects(
        resolveOnlineVisitorSecret(pool, null),
        /Не удалось получить постоянный ключ онлайн-счётчика/
    );
});
