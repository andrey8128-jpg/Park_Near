'use strict';

const crypto = require('crypto');

const VISITOR_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;
const VISITOR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidOnlineVisitorSecret(secret) {
    return typeof secret === 'string' &&
        Buffer.byteLength(secret, 'utf8') >= 32;
}

function signPayload(encodedPayload, secret) {
    return crypto
        .createHmac('sha256', secret)
        .update(encodedPayload)
        .digest('base64url');
}

function createVisitorToken(secret, now = Date.now()) {
    if (!isValidOnlineVisitorSecret(secret)) {
        throw new Error('ONLINE_VISITOR_SECRET must contain at least 32 bytes');
    }

    const issuedAt = Math.floor(now / 1000);
    const payload = {
        v: 1,
        id: crypto.randomUUID(),
        iat: issuedAt,
        exp: issuedAt + VISITOR_TOKEN_TTL_SECONDS
    };
    const encodedPayload = Buffer
        .from(JSON.stringify(payload))
        .toString('base64url');

    return encodedPayload + '.' + signPayload(encodedPayload, secret);
}

function verifyVisitorToken(token, secret, now = Date.now()) {
    if (
        !isValidOnlineVisitorSecret(secret) ||
        typeof token !== 'string' ||
        token.length > 2048
    ) {
        return null;
    }

    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

    const [encodedPayload, suppliedSignature] = parts;
    const expectedSignature = signPayload(encodedPayload, secret);
    const suppliedBuffer = Buffer.from(suppliedSignature, 'base64url');
    const expectedBuffer = Buffer.from(expectedSignature, 'base64url');

    if (
        suppliedBuffer.length !== expectedBuffer.length ||
        !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)
    ) {
        return null;
    }

    try {
        const payload = JSON.parse(
            Buffer.from(encodedPayload, 'base64url').toString('utf8')
        );
        const nowSeconds = Math.floor(now / 1000);

        if (
            !payload ||
            payload.v !== 1 ||
            typeof payload.id !== 'string' ||
            !VISITOR_ID_PATTERN.test(payload.id) ||
            !Number.isSafeInteger(payload.iat) ||
            !Number.isSafeInteger(payload.exp) ||
            payload.iat > nowSeconds + 60 ||
            payload.exp <= nowSeconds ||
            payload.exp <= payload.iat ||
            payload.exp - payload.iat > VISITOR_TOKEN_TTL_SECONDS
        ) {
            return null;
        }

        return {
            visitorId: payload.id.toLowerCase(),
            expiresAt: payload.exp
        };
    } catch (error) {
        return null;
    }
}

async function resolveOnlineVisitorSecret(pool, configuredSecret) {
    if (isValidOnlineVisitorSecret(configuredSecret)) {
        return configuredSecret;
    }

    const generatedSecret = crypto.randomBytes(32).toString('hex');
    await pool.query(
        `INSERT INTO online_presence_settings (id, visitor_secret)
         VALUES (1, $1)
         ON CONFLICT (id) DO NOTHING`,
        [generatedSecret]
    );

    const result = await pool.query(
        `SELECT visitor_secret
         FROM online_presence_settings
         WHERE id = 1`
    );
    const persistedSecret = result.rows[0]?.visitor_secret;

    if (!isValidOnlineVisitorSecret(persistedSecret)) {
        throw new Error('Не удалось получить постоянный ключ онлайн-счётчика');
    }

    return persistedSecret;
}

module.exports = {
    VISITOR_TOKEN_TTL_SECONDS,
    createVisitorToken,
    verifyVisitorToken,
    isValidOnlineVisitorSecret,
    resolveOnlineVisitorSecret
};
