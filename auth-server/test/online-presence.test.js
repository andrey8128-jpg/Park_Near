const test = require('node:test');
const assert = require('node:assert/strict');

const {
    VISITOR_TOKEN_TTL_SECONDS,
    createVisitorToken,
    verifyVisitorToken,
    isValidOnlineVisitorSecret
} = require('../online-presence');

const secret = 'test-secret-with-at-least-32-bytes-long';
const now = Date.UTC(2026, 11, 10, 12, 0, 0);

test('visitor token is signed and returns its stable visitor ID', () => {
    const token = createVisitorToken(secret, now);
    const verified = verifyVisitorToken(token, secret, now);

    assert.ok(verified);
    assert.match(
        verified.visitorId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    assert.equal(
        verified.expiresAt,
        Math.floor(now / 1000) + VISITOR_TOKEN_TTL_SECONDS
    );
});

test('visitor token rejects a modified payload or signature', () => {
    const token = createVisitorToken(secret, now);
    const [payload, signature] = token.split('.');
    const modifiedPayload = (payload[0] === 'a' ? 'b' : 'a') + payload.slice(1);
    const modifiedSignature = signature.slice(0, -1) +
        (signature.endsWith('a') ? 'b' : 'a');

    assert.equal(
        verifyVisitorToken(modifiedPayload + '.' + signature, secret, now),
        null
    );
    assert.equal(
        verifyVisitorToken(payload + '.' + modifiedSignature, secret, now),
        null
    );
});

test('visitor token rejects expiration and a different secret', () => {
    const token = createVisitorToken(secret, now);

    assert.equal(
        verifyVisitorToken(token, secret, now + (VISITOR_TOKEN_TTL_SECONDS + 1) * 1000),
        null
    );
    assert.equal(
        verifyVisitorToken(token, 'another-secret-with-at-least-32-bytes', now),
        null
    );
});

test('visitor token rejects malformed input and weak secrets', () => {
    assert.equal(isValidOnlineVisitorSecret('short'), false);
    assert.throws(() => createVisitorToken('short', now));
    assert.equal(verifyVisitorToken('not-a-token', secret, now), null);
    assert.equal(verifyVisitorToken(createVisitorToken(secret, now), 'short', now), null);
});
