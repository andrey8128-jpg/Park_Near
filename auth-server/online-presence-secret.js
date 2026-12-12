'use strict';

const crypto = require('crypto');
const { isValidOnlineVisitorSecret } = require('./online-presence');

/**
 * Uses the explicitly configured secret when available. Otherwise, creates
 * and reuses a cryptographically random key stored in PostgreSQL so restarts
 * and multiple backend instances keep issuing compatible visitor tokens.
 *
 * The online_presence_settings table must be created by initializeDatabase().
 */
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

module.exports = { resolveOnlineVisitorSecret };
