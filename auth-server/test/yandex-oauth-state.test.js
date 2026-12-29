const test = require('node:test');
const assert = require('node:assert/strict');
const { isValidYandexBrowserNonce } = require('../yandex-oauth-state');

test('accepts a 256-bit hexadecimal browser nonce', () => {
    assert.equal(isValidYandexBrowserNonce('a'.repeat(64)), true);
    assert.equal(isValidYandexBrowserNonce('A'.repeat(64)), true);
});

test('rejects missing, malformed and wrong-length browser nonces', () => {
    for (const value of [undefined, null, '', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 123]) {
        assert.equal(isValidYandexBrowserNonce(value), false);
    }
});
