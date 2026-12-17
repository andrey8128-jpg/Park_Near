const test = require('node:test');
const assert = require('node:assert/strict');
const { readYandexJsonObject } = require('../yandex-oauth-response');

test('accepts a JSON object response', async () => {
    const response = new Response(JSON.stringify({ access_token: 'token' }));
    assert.deepEqual(
        await readYandexJsonObject(response, 'token'),
        { access_token: 'token' }
    );
});

test('rejects malformed JSON responses', async () => {
    const response = new Response('{invalid json');
    await assert.rejects(
        readYandexJsonObject(response, 'token'),
        /Некорректный JSON/
    );
});

test('rejects null, arrays and primitive JSON responses', async () => {
    for (const body of ['null', '[]', '"text"', '42', 'true']) {
        const response = new Response(body);
        await assert.rejects(
            readYandexJsonObject(response, 'profile'),
            /Некорректная структура/
        );
    }
});
