const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
require('dotenv').config({
    path: require('path').resolve(__dirname, '../.env')
});
const pool = require('./db');
const webpush = require('web-push');
const {
    validateParkingCoordinates,
    validateParkingPutBody,
    validateParkingMetadataPatch,
    validateModerationEditBody,
    validateModerationProposedData
} = require('./parking-validation');
// ============================================
// ЗАПИСЬ ДНЯ ПОЛЕЗНОЙ АКТИВНОСТИ ПОЛЬЗОВАТЕЛЯ
// ============================================
async function recordUserActivity(client, userId) {
    const today = new Date().toISOString().slice(0, 10);
    const normalizedUserId = String(userId);
    // Блокируем запись пользователя до завершения транзакции.
    const result = await client.query(
        `SELECT data #> '{stats,activeDates}' AS active_dates
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [normalizedUserId]
    );
    if (result.rowCount === 0) {
        throw new Error(
            `Пользователь ${normalizedUserId} не найден при записи активности`
        );
    }
    const existingDates = Array.isArray(
        result.rows[0].active_dates
    )
        ? result.rows[0].active_dates
        : [];
    // Одна дата может присутствовать только один раз.
    const activeDates = [
        ...new Set([
            ...existingDates.filter(
                date =>
                    typeof date === 'string' &&
                    /^\d{4}-\d{2}-\d{2}$/.test(date)
            ),
            today
        ])
    ]
        .sort()
        .slice(-365);
    await client.query(
        `UPDATE users
         SET data = jsonb_set(
             COALESCE(data, '{}'::jsonb),
             '{stats}',
             COALESCE(data->'stats', '{}'::jsonb)
             || jsonb_build_object(
                 'activeDates', $2::jsonb,
                 'lastActive', $3::bigint
             ),
             true
         )
         WHERE id = $1`,
        [
            normalizedUserId,
            JSON.stringify(activeDates),
            Date.now()
        ]
    );
}
// ============================================
// ПОДГОТОВКА СТРУКТУРЫ POSTGRESQL
// ============================================
async function initializeDatabase() {
    const statements = [
        `
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
                `
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS role TEXT
        NOT NULL DEFAULT 'user'
        CHECK (
            role IN ('guest', 'user', 'moderator', 'admin')
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS auth_sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            token_hash TEXT NOT NULL UNIQUE,
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
        ON auth_sessions (user_id)
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires_at
        ON auth_sessions (expires_at)
        `,
        `
        CREATE TABLE IF NOT EXISTS login_tokens (
            token TEXT PRIMARY KEY,
            data JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE OR REPLACE FUNCTION parknear_history_entry_is_expired(
            entry JSONB, cutoff_ms BIGINT
        ) RETURNS BOOLEAN AS $parknear_history_expiry$
        DECLARE
            timestamp_text TEXT;
        BEGIN
            timestamp_text := entry->>'timestamp';
            IF timestamp_text IS NULL THEN
                RETURN TRUE;
            END IF;
            IF timestamp_text ~ '^-?[0-9]+([.][0-9]+)?$' THEN
                RETURN timestamp_text::numeric < cutoff_ms;
            END IF;
            BEGIN
                RETURN EXTRACT(EPOCH FROM timestamp_text::timestamptz) * 1000 < cutoff_ms;
            EXCEPTION WHEN OTHERS THEN
                RETURN TRUE;
            END;
        END;
        $parknear_history_expiry$ LANGUAGE plpgsql STABLE
        `,
        `
        CREATE TABLE IF NOT EXISTS parkings (
            id TEXT PRIMARY KEY,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
         `
        CREATE TABLE IF NOT EXISTS parking_changes (
            id BIGSERIAL PRIMARY KEY,
            parking_id TEXT NOT NULL,
            operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
            data JSONB,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_changes_retention (
            id SMALLINT PRIMARY KEY CHECK (id = 1),
            min_available_cursor BIGINT NOT NULL DEFAULT 0,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        INSERT INTO parking_changes_retention (id, min_available_cursor)
        VALUES (1, 0)
        ON CONFLICT (id) DO NOTHING
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_changes_created_id
        ON parking_changes (created_at, id)
        `,
        `
        CREATE OR REPLACE FUNCTION parknear_lock_parking_changes()
        RETURNS TRIGGER AS $parknear_lock$
        BEGIN
            PERFORM pg_advisory_xact_lock(72419031);
            RETURN NULL;
        END;
        $parknear_lock$ LANGUAGE plpgsql
        `,
        `
        DROP TRIGGER IF EXISTS trg_parknear_parking_changes_lock ON parkings
        `,
        `
        CREATE TRIGGER trg_parknear_parking_changes_lock
        BEFORE INSERT OR UPDATE OR DELETE ON parkings
        FOR EACH STATEMENT EXECUTE FUNCTION parknear_lock_parking_changes()
        `,
        `
        CREATE OR REPLACE FUNCTION parknear_log_parking_change()
        RETURNS TRIGGER AS $parknear$
        BEGIN
            IF TG_OP = 'DELETE' THEN
                INSERT INTO parking_changes (parking_id, operation, data)
                VALUES (OLD.id, 'delete', NULL);
                RETURN OLD;
            END IF;
            IF TG_OP = 'UPDATE' AND
               (OLD.data - 'views') IS NOT DISTINCT FROM (NEW.data - 'views') THEN
                RETURN NEW;
            END IF;
            INSERT INTO parking_changes (parking_id, operation, data)
            VALUES (NEW.id, 'upsert', NEW.data);
            RETURN NEW;
        END;
        $parknear$ LANGUAGE plpgsql
        `,
        `
        DROP TRIGGER IF EXISTS trg_parknear_parking_changes ON parkings
        `,
        `
        CREATE TRIGGER trg_parknear_parking_changes
        AFTER INSERT OR UPDATE OR DELETE ON parkings
        FOR EACH ROW EXECUTE FUNCTION parknear_log_parking_change()
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_confirmations (
            parking_id TEXT NOT NULL,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (parking_id, user_id)
        )
        `,
         `
        CREATE TABLE IF NOT EXISTS api_rate_limits (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            request_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, action)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS api_ip_rate_limits (
            ip_hash TEXT NOT NULL,
            action TEXT NOT NULL,
            window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            request_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (ip_hash, action)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_moderation (
            id TEXT PRIMARY KEY,
            parking_id TEXT,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            action TEXT NOT NULL
                CHECK (action IN ('create', 'update', 'delete')),
            proposed_data JSONB NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
            reviewed_by TEXT
                REFERENCES users(id) ON DELETE SET NULL,
            review_comment TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            reviewed_at TIMESTAMPTZ
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_moderation_queue
        ON parking_moderation (status, created_at)
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_moderation_user
        ON parking_moderation (user_id, created_at)
        `,
         `
        CREATE TABLE IF NOT EXISTS processed_operations (
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            operation_id TEXT NOT NULL,
            operation_type TEXT NOT NULL,
            response JSONB,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, operation_id)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_sessions (
            id TEXT PRIMARY KEY,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        
        `
        CREATE TABLE IF NOT EXISTS xp_events (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            event_key TEXT NOT NULL,
            event_type TEXT NOT NULL,
            xp INTEGER NOT NULL CHECK (xp > 0),
            parking_id TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (user_id, event_key)
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_xp_events_user
        ON xp_events (user_id, created_at DESC)
        `,
        `
        CREATE TABLE IF NOT EXISTS favorites (
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            parking_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, parking_id)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parkings_city
        ON parkings ((data->>'city'))
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_sessions_user
        ON parking_sessions ((data->>'userId'))
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_favorites_user
        ON favorites (user_id)
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
        ON push_subscriptions (user_id)
        `
    ];
       let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        for (const statement of statements) {
            await client.query(statement);
        }
        await client.query('COMMIT');
        console.log('Структура PostgreSQL проверена и подготовлена');
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката подготовки PostgreSQL:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка подготовки PostgreSQL:',
            error.message
        );
        throw error;
        } finally {
        if (client) {
            client.release();
        }
    }

    // Строим индекс конкурентно, чтобы не блокировать INSERT/UPDATE/DELETE
    // в processed_operations на время создания индекса.
    const indexClient = await pool.connect();
    try {
        await indexClient.query('SELECT pg_advisory_lock(72419033)');
        const processedOperationsIndex = await indexClient.query(
            `SELECT
                index_relation.relkind,
                index_state.indisvalid,
                index_state.indisready,
                table_relation.relname AS table_name
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace
               ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state
               ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation
               ON table_relation.oid = index_state.indrelid
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_processed_operations_created'`
        );
        if (processedOperationsIndex.rows.length > 0) {
            const existingIndex = processedOperationsIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error(
                    'Имя idx_processed_operations_created занято не индексом'
                );
            }
            if (
                !existingIndex.indisvalid ||
                !existingIndex.indisready ||
                existingIndex.table_name !== 'processed_operations'
            ) {
                await indexClient.query(
                    'DROP INDEX CONCURRENTLY IF EXISTS idx_processed_operations_created'
                );
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS
                idx_processed_operations_created
             ON processed_operations (created_at, user_id, operation_id)`
        );
        // Новый индекс покрывает все типы операций, поэтому старый частичный
        // индекс для occupancy больше не нужен.
        await indexClient.query(
            'DROP INDEX CONCURRENTLY IF EXISTS idx_processed_operations_occupancy_created'
        );
        // CREATE INDEX CONCURRENTLY can leave an INVALID index after a failure.
        // IF NOT EXISTS would then silently skip rebuilding it on the next startup.
        const cityIndex = await indexClient.query(
            `SELECT index_relation.relkind, index_state.indisvalid,
                    index_state.indisready, table_relation.relname AS table_name
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace
               ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state
               ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation
               ON table_relation.oid = index_state.indrelid
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_parkings_city_normalized'`
        );
        if (cityIndex.rows.length > 0) {
            const existingIndex = cityIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error('Имя idx_parkings_city_normalized занято не индексом');
            }
            if (!existingIndex.indisvalid || !existingIndex.indisready || existingIndex.table_name !== 'parkings') {
                await indexClient.query('DROP INDEX CONCURRENTLY IF EXISTS idx_parkings_city_normalized');
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_parkings_city_normalized
             ON parkings ((LOWER(TRIM(data->>'city'))))`
        );
                const activeParkingIndex = await indexClient.query(
            `SELECT
                index_relation.relkind,
                index_namespace.nspname AS index_schema,
                index_state.indisvalid,
                index_state.indisready,
                table_relation.relname AS table_name,
                table_namespace.nspname AS table_schema
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace
               ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state
               ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation
               ON table_relation.oid = index_state.indrelid
             LEFT JOIN pg_namespace AS table_namespace
               ON table_namespace.oid = table_relation.relnamespace
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_parking_sessions_active_parking'`
        );
        if (activeParkingIndex.rows.length > 0) {
            const existingIndex = activeParkingIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error(
                    'Имя idx_parking_sessions_active_parking занято не индексом'
                );
            }
            const isExpectedIndex =
                existingIndex.table_schema === existingIndex.index_schema &&
                existingIndex.table_name === 'parking_sessions';
            if (
                !existingIndex.indisvalid ||
                !existingIndex.indisready ||
                !isExpectedIndex
            ) {
                await indexClient.query(
                    'DROP INDEX CONCURRENTLY IF EXISTS idx_parking_sessions_active_parking'
                );
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS
                idx_parking_sessions_active_parking
             ON parking_sessions ((data->>'parkingId'))
             WHERE data->>'active' = 'true'`
        );
    } finally {
        try {
            await indexClient.query('SELECT pg_advisory_unlock(72419033)');
        } finally {
            indexClient.release();
        }
    }
}
const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
// ============================================
// НАСТРОЙКИ WEB PUSH / VAPID
// ============================================
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT;
const isWebPushConfigured = Boolean(
    VAPID_PUBLIC_KEY &&
    VAPID_PRIVATE_KEY &&
    VAPID_SUBJECT
);
if (isWebPushConfigured) {
    webpush.setVapidDetails(
        VAPID_SUBJECT,
        VAPID_PUBLIC_KEY,
        VAPID_PRIVATE_KEY
    );
    console.log('Web Push / VAPID настроен');
} else {
    console.warn('Web Push не настроен: проверь VAPID-переменные окружения');
}
// ============================================
// SSRF: ПРОВЕРКА PUSH-ENDPOINT
// ============================================
const blockedPushAddresses = new net.BlockList();

[
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
].forEach(([address, prefix]) => {
    blockedPushAddresses.addSubnet(address, prefix, 'ipv4');
});

[
    ['::', 128],
    ['::1', 128],
    ['::ffff:0:0', 96],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
    ['2001:db8::', 32]
].forEach(([address, prefix]) => {
    blockedPushAddresses.addSubnet(address, prefix, 'ipv6');
});

async function isSafePushEndpoint(endpoint) {
    try {
        const url = new URL(endpoint);
        if (
            url.protocol !== 'https:' ||
            url.port && url.port !== '443' ||
            url.username ||
            url.password ||
            !url.hostname
        ) return false;
        const hostname = url.hostname.replace(/^\[|\]$/g, '');
        if (
            hostname === 'localhost' ||
            hostname.endsWith('.localhost') ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.internal')
        ) return false;
        const addresses = net.isIP(hostname)
            ? [{ address: hostname, family: net.isIP(hostname) }]
            : await dns.lookup(hostname, {
                all: true,
                verbatim: true
            });
        if (!addresses.length) return false;
        return addresses.every(({ address, family }) =>
            (family === 4 || family === 6) &&
            !blockedPushAddresses.check(
                address,
                family === 4 ? 'ipv4' : 'ipv6'
            )
        );
    } catch (error) {
        return false;
    }
}
// ============================================
// ОТПРАВКА WEB PUSH ПОЛЬЗОВАТЕЛЮ
// ============================================
async function sendPushToUser(userId, payload) {
    if (!isWebPushConfigured || !userId) return;
    try {
        const result = await pool.query(
            `SELECT id, data
             FROM push_subscriptions
             WHERE user_id = $1`,
            [userId]
        );
        for (const row of result.rows) {
            const subscription = row.data?.subscription;
if (!subscription?.endpoint) continue;
if (!await isSafePushEndpoint(subscription.endpoint)) {
    console.error('Push отклонён: небезопасный endpoint');
    continue;
}
try {
    await webpush.sendNotification(
                    subscription,
                    JSON.stringify(payload)
                );
            } catch (error) {
                if (error.statusCode === 404 || error.statusCode === 410) {
                    await pool.query(
                        `DELETE FROM push_subscriptions
                         WHERE id = $1 AND user_id = $2`,
                        [row.id, userId]
                    );
                } else {
                    console.error(
                        'Ошибка отправки Web Push:',
                        error.statusCode || error.message
                    );
                }
            }
        }
    } catch (error) {
        console.error('Ошибка получения push-подписок:', error.message);
    }
}
// ============================================
// НАСТРОЙКИ
// ============================================
const ALLOWED_ORIGIN =
    process.env.ALLOWED_ORIGIN ||
    'https://andrey8128-jpg.github.io';
// ============================================
// CORS И JSON
// ============================================
app.use(cors({
    origin: ALLOWED_ORIGIN,
    methods: [
        'GET',
        'POST',
        'PATCH',
        'PUT',
        'DELETE',
        'OPTIONS'
    ],
    allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Idempotency-Key'
]
}));
app.use(express.json({
    limit: '100kb'
}));
// ============================================
// YANDEX ID — СОЗДАНИЕ ПОЛЬЗОВАТЕЛЯ И СЕССИИ
// ============================================
async function createYandexPostgresSession(yandexProfile) {
    const yandexId = String(yandexProfile.id || '');
    if (!/^\d+$/.test(yandexId)) {
        throw new Error('Некорректный ID пользователя Яндекса');
    }
    const userId = `ya_${yandexId}`;
    const now = Date.now();
    const user = {
        id: userId,
        yandexId,
        authProvider: 'yandex',
        username: yandexProfile.login || `yandex_${yandexId}`,
        firstName:
            yandexProfile.first_name ||
            yandexProfile.display_name ||
            yandexProfile.login ||
            'Пользователь',
        lastName: yandexProfile.last_name || '',
        photoUrl: yandexProfile.is_avatar_empty
            ? ''
            : yandexProfile.default_avatar_id
                ? `https://avatars.yandex.net/get-yapic/${encodeURIComponent(yandexProfile.default_avatar_id)}/islands-200`
                : '',
        email: yandexProfile.default_email || '',
        isGuest: false,
        lastActive: now
    };
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256')
        .update(sessionToken)
        .digest('hex');
    const sessionId = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const initialStats = {
        registeredAt: now,
        lastActive: now,
        parkingsCreated: 0,
        parkingsUpdated: 0,
        confirmations: 0,
        views: 0,
        favorites: 0,
        activeDates: [new Date().toISOString().split('T')[0]]
    };
        let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query(
            `INSERT INTO users (id, data)
             VALUES ($1, $2::jsonb)
             ON CONFLICT (id)
             DO UPDATE SET data =
                COALESCE(users.data, '{}'::jsonb)
                || EXCLUDED.data
                || jsonb_build_object(
                    'stats',
                    COALESCE(
                        users.data->'stats',
                        EXCLUDED.data->'stats'
                    )
                )`,
            [
                userId,
                JSON.stringify({
                    ...user,
                    stats: initialStats
                })
            ]
        );
        await client.query(
            `INSERT INTO auth_sessions
                (id, user_id, token_hash, expires_at)
             VALUES ($1, $2, $3, $4)`,
            [sessionId, userId, tokenHash, expiresAt]
        );
        await client.query('DELETE FROM auth_sessions WHERE expires_at <= NOW()');
        await client.query('COMMIT');
        return {
            sessionToken,
            user,
            expiresAt: expiresAt.toISOString()
        };
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката создания пользователя:',
                    rollbackError
                );
            }
        }
        throw error;
        } finally {
        if (client) {
            client.release();
        }
    }
}
const yandexStartRateLimiter = createIpRateLimiter(
    'yandex_start',
    10,
    15 * 60 * 1000
);
const yandexCompleteRateLimiter = createIpRateLimiter(
    'yandex_complete',
    10,
    15 * 60 * 1000
);
const parkingListRateLimiter = createIpRateLimiter(
    'parking_list',
    60,
    15 * 60 * 1000
);
const parkingDetailsRateLimiter = createIpRateLimiter(
    'parking_details',
    120,
    15 * 60 * 1000
);
// ============================================
// YANDEX ID — НАЧАЛО АВТОРИЗАЦИИ
// ============================================
app.get('/auth/yandex', yandexStartRateLimiter, async (req, res) => {
    try {
        const clientId = process.env.YANDEX_CLIENT_ID;
        const redirectUri = process.env.YANDEX_REDIRECT_URI;
        if (!clientId || !redirectUri) {
            return res.status(503).send('Яндекс ID не настроен на сервере');
        }
        const state = crypto.randomBytes(32).toString('hex');
        const verifier = crypto.randomBytes(48).toString('base64url');
        const challenge = crypto
            .createHash('sha256')
            .update(verifier)
            .digest('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
        await pool.query(
            `INSERT INTO login_tokens (token, data)
             VALUES ($1, $2::jsonb)`,
            [
                state,
                JSON.stringify({
                    provider: 'yandex',
                    verifier,
                    expiresAt: Date.now() + 10 * 60 * 1000
                })
            ]
        );
        const params = new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: redirectUri,
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256'
        });
        return res.redirect(
            `https://oauth.yandex.ru/authorize?${params.toString()}`
        );
    } catch (error) {
        console.error('Ошибка начала авторизации Яндекс:', error.message);
        return res.status(500).send('Не удалось начать вход через Яндекс');
    }
});
// ============================================
// YANDEX ID — CALLBACK
// ============================================
app.get('/auth/yandex/callback', async (req, res) => {
    const frontendUrl = (
    process.env.FRONTEND_URL ||
    'https://andrey8128-jpg.github.io/Park_Near'
).replace(/\/+$/, '');

    try {
        const { code, state, error } = req.query;
        if (error) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=access_denied`
            );
        }
        if (
            typeof code !== 'string' ||
            typeof state !== 'string'
        ) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=invalid_callback`
            );
        }
        // Получаем и одновременно удаляем одноразовый state.
        const stateResult = await pool.query(
            `DELETE FROM login_tokens
             WHERE token = $1
             RETURNING data`,
            [state]
        );
        if (stateResult.rows.length === 0) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=invalid_state`
            );
        }
        const stateData = stateResult.rows[0].data;
        if (
            stateData.provider !== 'yandex' ||
            Number(stateData.expiresAt) < Date.now()
        ) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=expired_state`
            );
        }
        const clientId = process.env.YANDEX_CLIENT_ID;
        const clientSecret = process.env.YANDEX_CLIENT_SECRET;
        const redirectUri = process.env.YANDEX_REDIRECT_URI;
        if (!clientId || !clientSecret || !redirectUri) {
            throw new Error('Не настроены переменные Яндекс OAuth');
        }
        // Обмениваем код авторизации на OAuth-токен.
        const tokenResponse = await fetch(
            'https://oauth.yandex.ru/token',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    client_id: clientId,
                    client_secret: clientSecret,
                    redirect_uri: redirectUri,
                    code_verifier: stateData.verifier
                })
            }
        );
        const tokenData = await tokenResponse.json();

if (!tokenResponse.ok || !tokenData.access_token) {
    console.error('Ошибка обмена кода Яндекс:', {
        httpStatus: tokenResponse.status,
        error: typeof tokenData.error === 'string'
            ? tokenData.error
            : 'unknown',
        errorDescription:
            typeof tokenData.error_description === 'string'
                ? tokenData.error_description
                : ''
    });
    throw new Error('Яндекс не выдал токен авторизации');
}
        // Получаем подтверждённый профиль пользователя.
        const profileResponse = await fetch(
            'https://login.yandex.ru/info?format=json',
            {
                headers: {
                    'Authorization': `OAuth ${tokenData.access_token}`
                }
            }
        );
        const yandexProfile = await profileResponse.json();
        if (
            !profileResponse.ok ||
            !yandexProfile.id ||
            String(yandexProfile.client_id) !== String(clientId)
        ) {
            throw new Error('Не удалось подтвердить профиль Яндекса');
        }
        const session = await createYandexPostgresSession(yandexProfile);
        // Создаём короткоживущий одноразовый код передачи сессии
        // на frontend. Сам sessionToken не помещается в URL.
        const handoffCode = crypto.randomBytes(32).toString('hex');
        await pool.query(
            `INSERT INTO login_tokens (token, data)
             VALUES ($1, $2::jsonb)`,
            [
                handoffCode,
                JSON.stringify({
                    provider: 'yandex_handoff',
                    sessionToken: session.sessionToken,
                    user: session.user,
                    expiresAt: Date.now() + 2 * 60 * 1000
                })
            ]
        );
        return res.redirect(
            `${frontendUrl}/?yandex_code=${handoffCode}`
        );
    } catch (error) {
        console.error('Ошибка авторизации Яндекс:', error.message);
        return res.redirect(
            `${frontendUrl}/?yandex_error=server_error`
        );
    }
});
// ============================================
// YANDEX ID — ОБМЕН ОДНОРАЗОВОГО КОДА НА СЕССИЮ
// ============================================
app.post('/auth/yandex/complete', yandexCompleteRateLimiter, async (req, res) => {
    try {
        const handoffCode = req.body?.code;
        if (
            typeof handoffCode !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(handoffCode)
        ) {
            return res.status(400).json({
                success: false,
                error: 'Некорректный код авторизации'
            });
        }
        const result = await pool.query(
            `DELETE FROM login_tokens
             WHERE token = $1
             RETURNING data`,
            [handoffCode]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                error: 'Код авторизации уже использован или истёк'
            });
        }
        const data = result.rows[0].data;
        if (
            data.provider !== 'yandex_handoff' ||
            Number(data.expiresAt) < Date.now() ||
            !data.sessionToken ||
            !data.user
        ) {
            return res.status(401).json({
                success: false,
                error: 'Код авторизации недействителен'
            });
        }
        return res.json({
            success: true,
            sessionToken: data.sessionToken,
            user: data.user,
            expiresAt: new Date(
                Date.now() + 30 * 24 * 60 * 60 * 1000
            ).toISOString()
        });
    } catch (error) {
        console.error('Ошибка завершения входа Яндекс:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось завершить вход через Яндекс'
        });
    }
});
// ============================================
// ПРОВЕРКА СЕССИИ PARK NEAR
// ============================================
async function requireAuth(req, res, next) {
    try {
        const authorization = req.headers.authorization || '';
        const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);

        if (!match) {
            return res.status(401).json({
                success: false,
                error: 'Требуется авторизация'
            });
        }
        const tokenHash = crypto
            .createHash('sha256')
            .update(match[1])
            .digest('hex');

       const result = await pool.query(
            `SELECT
                s.id AS session_id,
                u.id AS user_id,
                u.data AS user_data,
                u.role AS user_role
             FROM auth_sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $1
           AND s.expires_at > NOW()
         LIMIT 1`,
        [tokenHash]
);
        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                error: 'Сессия истекла или недействительна'
            });
        }
req.authUser = {
    ...result.rows[0].user_data,
    id: result.rows[0].user_id,
    role: result.rows[0].user_role
};
        req.authSessionId = result.rows[0].session_id;
        next();
    } catch (error) {
        console.error('Ошибка проверки сессии:', error.message);

        return res.status(500).json({
            success: false,
            error: 'Ошибка проверки авторизации'
        });
    }
}
function createUserRateLimiter(action, limit, windowMs) {
    return async (req, res, next) => {
        try {
            const result = await pool.query(
                `INSERT INTO api_rate_limits
                    (user_id, action, window_started_at, request_count)
                 VALUES ($1, $2, NOW(), 1)
                 ON CONFLICT (user_id, action) DO UPDATE SET
                    window_started_at = CASE
                        WHEN api_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN NOW()
                        ELSE api_rate_limits.window_started_at
                    END,
                    request_count = CASE
                        WHEN api_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN 1
                        ELSE api_rate_limits.request_count + 1
                    END
                 RETURNING request_count, window_started_at`,
                [String(req.authUser.id), action, windowMs]
            );
            const row = result.rows[0];
            if (row.request_count > limit) {
                const retryAfter = Math.max(
                    1,
                    Math.ceil(
                        (new Date(row.window_started_at).getTime() + windowMs - Date.now()) / 1000
                    )
                );
                res.set('Retry-After', String(retryAfter));
                return res.status(429).json({
                    success: false,
                    error: 'Слишком много запросов. Попробуйте позже.',
                    retryAfter
                });
            }
            next();
        } catch (error) {
            console.error('Ошибка ограничения запросов:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Сервис временно недоступен'
            });
        }
    };
}
function createIpRateLimiter(action, limit, windowMs) {
    return async (req, res, next) => {
        try {
            if (!req.ip) {
                return res.status(503).json({
                    success: false,
                    error: 'Не удалось определить IP-адрес'
                });
            }
            const ipHash = crypto
                .createHash('sha256')
                .update(req.ip)
                .digest('hex');
            const result = await pool.query(
                `INSERT INTO api_ip_rate_limits
                    (ip_hash, action, window_started_at, request_count)
                 VALUES ($1, $2, NOW(), 1)
                 ON CONFLICT (ip_hash, action) DO UPDATE SET
                    window_started_at = CASE
                        WHEN api_ip_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN NOW()
                        ELSE api_ip_rate_limits.window_started_at
                    END,
                    request_count = CASE
                        WHEN api_ip_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN 1
                        ELSE api_ip_rate_limits.request_count + 1
                    END
                 RETURNING request_count, window_started_at`,
                [ipHash, action, windowMs]
            );
            const row = result.rows[0];
            if (row.request_count > limit) {
                const retryAfter = Math.max(
                    1,
                    Math.ceil(
                        (new Date(row.window_started_at).getTime() + windowMs - Date.now()) / 1000
                    )
                );
                res.set('Retry-After', String(retryAfter));
                return res.status(429).json({
                    success: false,
                    error: 'Слишком много запросов. Попробуйте позже.',
                    retryAfter
                });
            }
            next();
        } catch (error) {
            console.error('Ошибка IP-лимитера:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Сервис временно недоступен'
            });
        }
    };
}
const guestRateLimiter = createIpRateLimiter(
    'guest_session',
    5,
    15 * 60 * 1000
);
const parkingHistoryRateLimiter = createIpRateLimiter(
    'parking_history',
    60,
    15 * 60 * 1000
);
const confirmRateLimiter = createUserRateLimiter(
    'parking_confirm',
    10,
    15 * 60 * 1000
);
const parkingCreateRateLimiter = createUserRateLimiter(
    'parking_create',
    15,
    60 * 60 * 1000
);
const pushSubscriptionRateLimiter = createUserRateLimiter(
    'push_subscription',
    10,
    15 * 60 * 1000
);
const userHistoryRateLimiter = createUserRateLimiter(
    'user_history',
    30,
    15 * 60 * 1000
);
const favoriteMutationRateLimiter = createUserRateLimiter(
    'favorite_mutation',
    30,
    15 * 60 * 1000
);
const profileUpdateRateLimiter = createUserRateLimiter(
    'profile_update',
    20,
    15 * 60 * 1000
);
const accountDeleteRateLimiter = createUserRateLimiter(
    'account_delete',
    3,
    15 * 60 * 1000
);
const pushSubscriptionDeleteRateLimiter = createUserRateLimiter(
    'push_subscription_delete',
    10,
    15 * 60 * 1000
);
const parkingSessionMutationRateLimiter = createUserRateLimiter(
    'parking_session_mutation',
    20,
    15 * 60 * 1000
);
const occupancyUpdateRateLimiter = createUserRateLimiter(
    'occupancy_update',
    30,
    15 * 60 * 1000
);
const parkingManagementRateLimiter = createUserRateLimiter(
    'parking_management',
    20,
    15 * 60 * 1000
);
const moderationActionRateLimiter = createUserRateLimiter(
    'moderation_action',
    20,
    15 * 60 * 1000
);
// ============================================
// ЗАПРЕТ ОПЕРАЦИЙ ДЛЯ ГОСТЕЙ
// ============================================
function requireRegisteredUser(req, res, next) {
    if (
        req.authUser?.isGuest === true ||
        String(req.authUser?.id || '').startsWith('guest_')
    ) {
        return res.status(403).json({
            success: false,
            error: 'Для этой операции необходимо зарегистрироваться'
        });
    }
    next();
}
// ============================================
// ПРОВЕРКА РОЛЕЙ ПОЛЬЗОВАТЕЛЕЙ
// ============================================
function requireRole(...allowedRoles) {
    return (req, res, next) => {
        const userRole = req.authUser?.role;

        if (!userRole || !allowedRoles.includes(userRole)) {
            return res.status(403).json({
                success: false,
                error: 'Недостаточно прав для выполнения операции'
            });
        }
        next();
    };
}
function requireModeratorAccount(req, res, next) {
    const moderatorId = String(
        process.env.PARKNEAR_MODERATOR_USER_ID || ''
    ).trim();
    const currentUserId = String(
        req.authUser?.id || ''
    ).trim();
    const currentUserRole = req.authUser?.role;
    if (
        !moderatorId ||
        currentUserId !== moderatorId ||
        !['moderator', 'admin'].includes(currentUserRole)
    ) {
        return res.status(403).json({
            success: false,
            error: 'Недостаточно прав для выполнения операции'
        });
    }
    next();
}
 // ============================================
 // ПОЛУЧЕНИЕ ОЧЕРЕДИ РУЧНОЙ МОДЕРАЦИИ
 // ============================================
app.get(
    '/api/moderation/queue',
    requireAuth,
    requireModeratorAccount,
    async (req, res) => {
        try {
            const requestedLimit = Number.parseInt(
                req.query.limit,
                10
            );
            const requestedOffset = Number.parseInt(
                req.query.offset,
                10
            );
            const limit =
                Number.isInteger(requestedLimit) &&
                requestedLimit > 0
                    ? Math.min(requestedLimit, 100)
                    : 30;
            const offset =
                Number.isInteger(requestedOffset) &&
                requestedOffset >= 0
                    ? requestedOffset
                    : 0;
            const result = await pool.query(
                `SELECT
                    m.id,
                    m.parking_id,
                    m.user_id,
                    m.action,
                    m.proposed_data,
                    m.status,
                    m.review_comment,
                    m.created_at,
                    u.data AS user_data
                 FROM parking_moderation m
                 LEFT JOIN users u ON u.id = m.user_id
                 WHERE m.status = 'pending'
                 ORDER BY m.created_at ASC
                 LIMIT $1 OFFSET $2`,
                [limit, offset]
            );
            const items = result.rows.map(row => {
                const userData = row.user_data || {};
                return {
                    id: row.id,
                    parkingId: row.parking_id,
                    userId: row.user_id,
                    action: row.action,
                    proposedData: row.proposed_data,
                    status: row.status,
                    reviewComment: row.review_comment,
                    createdAt: row.created_at,
                    author: {
                        firstName: userData.firstName || '',
                        username: userData.username || ''
                    }
                };
            });
            return res.json({
                success: true,
                count: items.length,
                limit,
                offset,
                items
            });
        } catch (error) {
            console.error(
                'Ошибка получения очереди модерации:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось получить очередь модерации'
            });
        }
    }
);
// ============================================
// РЕДАКТИРОВАНИЕ ЗАЯВКИ МОДЕРАТОРОМ
// ============================================
app.patch(
    '/api/moderation/:id',
    requireAuth,
    requireModeratorAccount,
    moderationActionRateLimiter,
    async (req, res) => {
        let client;
        try {
            const moderationId = String(req.params.id || '').trim();
            const body = req.body;
            if (!moderationId) {
                return res.status(400).json({
                    success: false,
                    error: 'Некорректные данные заявки'
                });
            }
            const validation = validateModerationEditBody(body);
            if (validation.error) {
                return res.status(400).json({
                    success: false,
                    error: validation.error
                });
            }
            const updates = validation.updates;
            client = await pool.connect();
            await client.query('BEGIN');
            const result = await client.query(
                `SELECT id, action, proposed_data, status
                 FROM parking_moderation
                 WHERE id = $1
                 FOR UPDATE`,
                [moderationId]
            );
            if (result.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            const moderation = result.rows[0];
            if (
                moderation.status !== 'pending' ||
                moderation.action !== 'create'
            ) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Можно изменять только новые заявки на модерации'
                });
            }
            const currentData = moderation.proposed_data || {};
            const proposedData = {
                ...currentData,
                ...updates
            };
            if (validateModerationProposedData(proposedData)) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    success: false,
                    error: 'После изменений данные заявки не соответствуют требованиям парковки'
                });
            }
            const cleanKeyPart = value =>
                String(value || '')
                    .trim()
                    .replace(/[.#$\/\[\]]/g, '')
                    .replace(/\s+/g, '_')
                    .replace(/_+/g, '_')
                    .replace(/^_|_$/g, '');
            proposedData.groupId =
                cleanKeyPart(proposedData.city) ||
                'Неизвестный_город';
            proposedData.address = [
                proposedData.city,
                proposedData.street,
                proposedData.houseNumber
            ].filter(Boolean).join(', ');
            const now = Date.now();
            proposedData.lastUpdatedAt = now;
            proposedData.lastUpdatedBy =
                req.authUser.nickname ||
                req.authUser.firstName ||
                req.authUser.username ||
                'Модератор';
            proposedData.history = [
                ...(Array.isArray(currentData.history)
                    ? currentData.history
                    : []),
                {
                    action: 'moderator_edited',
                    timestamp: now,
                    userId: req.authUser.id,
                    username: req.authUser.username || ''
                }
            ];
            await client.query(
                `UPDATE parking_moderation
                 SET proposed_data = $2::jsonb
                 WHERE id = $1`,
                [
                    moderationId,
                    JSON.stringify(proposedData)
                ]
            );
            await client.query('COMMIT');
            return res.json({
                success: true,
                message: 'Данные заявки успешно исправлены',
                proposedData
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката редактирования заявки:',
                        rollbackError
                    );
                }
            }
            console.error(
                'Ошибка редактирования заявки модератором:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось исправить заявку'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    }
);
 // ============================================
 // ОДОБРЕНИЕ ЗАЯВКИ НА СОЗДАНИЕ ПАРКОВКИ
 // ============================================
app.post(
    '/api/moderation/:id/approve',
    requireAuth,
    requireModeratorAccount,
    moderationActionRateLimiter,
    async (req, res) => {
        let client;
        try {
            const moderationId = String(req.params.id || '').trim();
            const comment = String(req.body?.comment || '').trim();
            if (!moderationId) {
                return res.status(400).json({
                    success: false,
                    error: 'Не указан идентификатор заявки'
                });
            }
            if (comment.length > 1000) {
                return res.status(400).json({
                    success: false,
                    error: 'Комментарий не должен превышать 1000 символов'
                });
            }
            client = await pool.connect();
            await client.query('BEGIN');
            // Блокируем заявку от параллельной обработки
            const moderationResult = await client.query(
                `SELECT
                    id,
                    parking_id,
                    user_id,
                    action,
                    proposed_data,
                    status
                 FROM parking_moderation
                 WHERE id = $1
                 FOR UPDATE`,
                [moderationId]
            );
            if (moderationResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            const moderation = moderationResult.rows[0];
            if (moderation.status !== 'pending') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Заявка уже была обработана'
                });
            }
            // Пока реализуем публикацию новых парковок.
            // Редактирование и удаление требуют отдельных сценариев.
            if (moderation.action !== 'create') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Для этого типа заявки пока не реализована модерация'
                });
            }
            if (
                !moderation.parking_id ||
                !moderation.proposed_data ||
                typeof moderation.proposed_data !== 'object' ||
                Array.isArray(moderation.proposed_data)
            ) {
                await client.query('ROLLBACK');
                return res.status(422).json({
                    success: false,
                    error: 'Данные заявки некорректны'
                });
            }
            // Публикуем парковку.
            // Конфликт ID не должен перезаписывать существующую парковку.
            const parkingResult = await client.query(
                `INSERT INTO parkings (id, data)
                 VALUES ($1, $2::jsonb)
                 ON CONFLICT (id) DO NOTHING
                 RETURNING id`,
                [
                    moderation.parking_id,
                    JSON.stringify(moderation.proposed_data)
                ]
            );
            if (parkingResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Парковка с таким идентификатором уже существует'
                });
            }
// Засчитываем создание только после публикации парковки.
await client.query(
    `UPDATE users
     SET data = jsonb_set(
         COALESCE(data, '{}'::jsonb),
         '{stats}',
         COALESCE(data->'stats', '{}'::jsonb)
         || jsonb_build_object(
             'parkingsCreated',
             COALESCE(
                 (data #>> '{stats,parkingsCreated}')::integer,
                 0
             ) + 1
         ),
         true
     )
     WHERE id = $1`,
    [moderation.user_id]
);
await recordUserActivity(client, moderation.user_id);
// Переводим заявку в статус одобренной.
await client.query(
    `UPDATE parking_moderation
     SET status = 'approved',
         reviewed_by = $2,
         review_comment = $3,
         reviewed_at = NOW()
     WHERE id = $1
       AND status = 'pending'`,
    [
        moderationId,
        req.authUser.id,
        comment
    ]
);
// Фиксируем публикацию парковки и обработку заявки.
await client.query('COMMIT');
            await sendPushToUser(moderation.user_id, {
               title: 'Park Near',
               body: 'Ваша парковка одобрена и опубликована',
               tag: `moderation-approved-${moderationId}`,
                 data: {
               parkingId: moderation.parking_id
             }
           });
            return res.json({
                success: true,
                message: 'Заявка одобрена, парковка опубликована',
                parkingId: moderation.parking_id,
                moderationId
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката одобрения заявки:',
                        rollbackError
                    );
                }
            }
            console.error('Ошибка одобрения заявки:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось одобрить заявку'
            });
                } finally {
            if (client) client.release();
        }
    }
);
// ============================================
// ОТКЛОНЕНИЕ ЗАЯВКИ НА СОЗДАНИЕ ПАРКОВКИ
// ============================================
app.post(
    '/api/moderation/:id/reject',
    requireAuth,
    requireModeratorAccount,
    moderationActionRateLimiter,
    async (req, res) => {
        let client;
        try {
            const moderationId = String(req.params.id || '').trim();
            const comment = String(req.body?.comment || '').trim();
            if (!moderationId) {
                return res.status(400).json({
                    success: false,
                    error: 'Не указан идентификатор заявки'
                });
            }
            if (!comment) {
                return res.status(400).json({
                    success: false,
                    error: 'Укажи причину отклонения заявки'
                });
            }
            if (comment.length > 1000) {
                return res.status(400).json({
                    success: false,
                    error: 'Комментарий не должен превышать 1000 символов'
                });
            }
            client = await pool.connect();
            await client.query('BEGIN');
            const moderationResult = await client.query(
                `SELECT id, status, user_id
                  FROM parking_moderation
                  WHERE id = $1
                  FOR UPDATE`,
                [moderationId]
            );
            if (moderationResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            if (moderationResult.rows[0].status !== 'pending') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Заявка уже была обработана'
                });
            }
            await client.query(
                `UPDATE parking_moderation
                 SET status = 'rejected',
                     reviewed_by = $2,
                     review_comment = $3,
                     reviewed_at = NOW()
                 WHERE id = $1`,
                [
                    moderationId,
                    req.authUser.id,
                    comment
                ]
            );
            await client.query('COMMIT');
            const moderation = moderationResult.rows[0];
            await sendPushToUser(moderation.user_id, {
                  title: 'Park Near',
                  body: `Ваша заявка отклонена. Причина: ${comment.slice(0, 300)}`,
                  tag: `moderation-rejected-${moderationId}`
       });
            return res.json({
                success: true,
                message: 'Заявка отклонена',
                moderationId
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката отклонения заявки:',
                        rollbackError
                    );
                }
            }
            console.error('Ошибка отклонения заявки:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось отклонить заявку'
            });
                } finally {
            if (client) client.release();
        }
    }
);
// ============================================
// WEB PUSH: ПОЛУЧЕНИЕ ПУБЛИЧНОГО VAPID-КЛЮЧА
// ============================================
app.get('/api/push/vapid-public-key', (req, res) => {
    if (!isWebPushConfigured) {
        return res.status(503).json({
            success: false,
            error: 'Web Push временно не настроен'
        });
    }

    return res.json({
        success: true,
        publicKey: VAPID_PUBLIC_KEY
    });
});
// ============================================
// WEB PUSH: СОХРАНЕНИЕ ПОДПИСКИ
// ============================================
app.post(
    '/api/push/subscriptions',
    requireAuth,
    pushSubscriptionRateLimiter,
    async (req, res) => {
    try {
        if (!isWebPushConfigured) {
            return res.status(503).json({
                success: false,
                error: 'Web Push не настроен на сервере'
            });
        }
        const subscription = req.body?.subscription;
        const p256dh = subscription?.keys?.p256dh;
const auth = subscription?.keys?.auth;
let endpointUrl = null;
try {
    endpointUrl = new URL(subscription?.endpoint);
} catch (error) {
    endpointUrl = null;
}
if (
    !subscription ||
    !endpointUrl ||
    endpointUrl.protocol !== 'https:' ||
    !endpointUrl.hostname ||
    endpointUrl.username ||
    endpointUrl.password ||
    (endpointUrl.port && endpointUrl.port !== '443') ||
    typeof p256dh !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(p256dh) ||
    Buffer.from(p256dh, 'base64url').length !== 65 ||
    typeof auth !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(auth) ||
    Buffer.from(auth, 'base64url').length !== 16
) {
            return res.status(400).json({
                success: false,
                error: 'Некорректная push-подписка'
            });
        }
        const id = crypto
            .createHash('sha256')
            .update(subscription.endpoint)
            .digest('hex');
        const data = {
            subscription,
            userAgent: String(req.headers['user-agent'] || ''),
            updatedAt: new Date().toISOString()
        };
        await pool.query(
            `INSERT INTO push_subscriptions (id, user_id, data)
             VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (id)
             DO UPDATE SET
                user_id = EXCLUDED.user_id,
                data = EXCLUDED.data`,
            [
                id,
                req.authUser.id,
                JSON.stringify(data)
            ]
        );
        return res.json({
            success: true
        });
    } catch (error) {
        console.error('Ошибка сохранения Web Push-подписки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось сохранить подписку'
        });
    }
});
// ============================================
// WEB PUSH: УДАЛЕНИЕ ПОДПИСКИ
// ============================================
app.delete('/api/push/subscriptions', requireAuth, pushSubscriptionDeleteRateLimiter, async (req, res) => {
    try {
        const endpoint = req.body?.endpoint;
        if (
            typeof endpoint !== 'string' ||
            !endpoint.startsWith('https://')
        ) {
            return res.status(400).json({
                success: false,
                error: 'Некорректный endpoint подписки'
            });
        }
        const id = crypto
            .createHash('sha256')
            .update(endpoint)
            .digest('hex');
        await pool.query(
            `DELETE FROM push_subscriptions
             WHERE id = $1 AND user_id = $2`,
            [id, req.authUser.id]
        );
        return res.json({
            success: true
        });
    } catch (error) {
        console.error('Ошибка удаления Web Push-подписки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить подписку'
        });
    }
});
// ============================================
// ПОЛУЧЕНИЕ ТЕКУЩЕГО ПОЛЬЗОВАТЕЛЯ
// ============================================
app.get('/auth/me', requireAuth, (req, res) => {
    const user = req.authUser;
    res.json({
        success: true,
        user: {
            id: user.id,
            role: user.role,
            username: user.username || 'user',
            firstName: user.firstName || 'Пользователь',
            photoUrl: user.photoUrl || '',
            isGuest: Boolean(user.isGuest)
        }
    });
});
// ============================================
// ПОЛУЧЕНИЕ ПРОФИЛЯ ИЗ POSTGRESQL
// ============================================
app.get('/api/users/me/profile', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT data FROM users WHERE id = $1',
            [req.authUser.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Пользователь не найден'
            });
        }
        const profileData = result.rows[0].data || {};
const allowedFields = [
    'nickname',
    'car',
    'cityPreferences',
    'parkingSettings',
    'homeAddresses',
    'stats'
];
const safeProfile = {};
for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(profileData, field)) {
        safeProfile[field] = profileData[field];
    }
}
return res.json({
    success: true,
    profile: safeProfile
});
    } catch (error) {
        console.error('Ошибка получения профиля:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить профиль'
        });
    }
});
// ============================================
// ОБНОВЛЕНИЕ ПРОФИЛЯ В POSTGRESQL
// ============================================
app.patch('/api/users/me/profile', requireAuth, profileUpdateRateLimiter, async (req, res) => {
    try {
        const allowedFields = [
            'nickname',
            'car',
            'cityPreferences',
            'parkingSettings',
            'homeAddresses'
        ];
        const isPlainObject = value =>
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value);
        const hasOnlyKeys = (value, allowedKeys) =>
            Object.keys(value).every(key => allowedKeys.includes(key));
        const isText = (value, maxLength, allowEmpty = false) =>
            typeof value === 'string' &&
            value.length <= maxLength &&
            (allowEmpty || value.trim().length > 0);
        const invalid = message => res.status(400).json({
            success: false,
            error: message
        });

        if (!isPlainObject(req.body)) {
            return invalid('Некорректный формат данных профиля');
        }
        if (!hasOnlyKeys(req.body, allowedFields)) {
            return invalid('Профиль содержит неизвестные поля');
        }

        const updates = {};
        for (const field of allowedFields) {
            if (Object.prototype.hasOwnProperty.call(req.body, field)) {
                updates[field] = req.body[field];
            }
        }
        if (Object.keys(updates).length === 0) {
            return invalid('Нет допустимых полей для обновления');
        }

        if (
            updates.nickname !== undefined &&
            !isText(updates.nickname, 40, true)
        ) {
            return invalid('Некорректный никнейм');
        }

        if (updates.car !== undefined) {
            const car = updates.car;
            const carFields = ['brand', 'model', 'color', 'plate'];
            if (!isPlainObject(car) || !hasOnlyKeys(car, carFields)) {
                return invalid('Некорректные данные автомобиля');
            }
            if (Object.keys(car).length > 0) {
                if (
                    !isText(car.brand, 80) ||
                    !isText(car.model, 100)
                ) {
                    return invalid('У автомобиля должны быть указаны марка и модель');
                }
                if (
                    car.color !== undefined &&
                    car.color !== null &&
                    !isText(car.color, 40, true)
                ) {
                    return invalid('Некорректный цвет автомобиля');
                }
                if (
                    car.plate !== undefined &&
                    car.plate !== null &&
                    !isText(car.plate, 20, true)
                ) {
                    return invalid('Некорректный номер автомобиля');
                }
            }
        }

        if (updates.cityPreferences !== undefined) {
            const preferences = updates.cityPreferences;
            if (
                !isPlainObject(preferences) ||
                !hasOnlyKeys(preferences, ['region', 'city']) ||
                !isText(preferences.region, 120) ||
                !isText(preferences.city, 120)
            ) {
                return invalid('Некорректные настройки города');
            }
        }

        if (updates.parkingSettings !== undefined) {
            const settings = updates.parkingSettings;
            if (
                !isPlainObject(settings) ||
                !hasOnlyKeys(settings, ['spotArea'])
            ) {
                return invalid('Некорректные настройки парковки');
            }
            if (settings.spotArea !== undefined) {
                const spotArea = Number(settings.spotArea);
                if (
                    settings.spotArea === '' ||
                    !Number.isFinite(spotArea) ||
                    spotArea <= 0 ||
                    spotArea > 1000
                ) {
                    return invalid('Площадь парковочного места должна быть больше 0 и не более 1000 м²');
                }
                settings.spotArea = spotArea;
            }
        }

        if (updates.homeAddresses !== undefined) {
            const addresses = updates.homeAddresses;
            const isArray = Array.isArray(addresses);
            const isObject = isPlainObject(addresses);
            const addressEntries = isArray
                ? addresses.map((address, index) => [String(index), address])
                : isObject
                    ? Object.entries(addresses)
                    : null;

            if (!addressEntries || addressEntries.length > 3) {
                return invalid('Некорректный список адресов. Разрешено не более 3 адресов.');
            }

            const addressFields = [
                'id',
                'name',
                'label',
                'address',
                'lat',
                'lng',
                'city',
                'street',
                'houseNumber',
                'timestamp',
                'createdAt'
            ];
            for (const [addressId, address] of addressEntries) {
                if (
                    !addressId ||
                    addressId.length > 128 ||
                    !isPlainObject(address) ||
                    !hasOnlyKeys(address, addressFields) ||
                    !isText(address.name, 40) ||
                    !isText(address.address, 300) ||
                    typeof address.lat !== 'number' ||
                    !Number.isFinite(address.lat) ||
                    address.lat < -90 ||
                    address.lat > 90 ||
                    typeof address.lng !== 'number' ||
                    !Number.isFinite(address.lng) ||
                    address.lng < -180 ||
                    address.lng > 180
                ) {
                    return invalid('Некорректные данные домашнего адреса.');
                }
                if (
                    address.label !== undefined &&
                    !isText(address.label, 40, true)
                ) {
                    return invalid('Некорректная подпись домашнего адреса.');
                }
                if (
                    address.city !== undefined &&
                    !isText(address.city, 120, true)
                ) {
                    return invalid('Некорректный город домашнего адреса.');
                }
                if (
                    address.street !== undefined &&
                    !isText(address.street, 160, true)
                ) {
                    return invalid('Некорректная улица домашнего адреса.');
                }
                if (
                    address.houseNumber !== undefined &&
                    !isText(address.houseNumber, 30, true)
                ) {
                    return invalid('Некорректный номер дома.');
                }
                if (
                    address.id !== undefined &&
                    !isText(address.id, 128)
                ) {
                    return invalid('Некорректный идентификатор домашнего адреса.');
                }
                if (
                    address.timestamp !== undefined &&
                    (
                        !Number.isSafeInteger(address.timestamp) ||
                        address.timestamp < 0
                    )
                ) {
                    return invalid('Некорректная дата домашнего адреса.');
                }
                if (
                    address.createdAt !== undefined &&
                    (
                        !isText(address.createdAt, 40) ||
                        !Number.isFinite(Date.parse(address.createdAt))
                    )
                ) {
                    return invalid('Некорректная дата создания домашнего адреса.');
                }
            }
        }

        if (updates.nickname !== undefined) {
            updates.nickname = updates.nickname.trim();
        }
        const result = await pool.query(
            `UPDATE users
             SET data = COALESCE(data, '{}'::jsonb) || $2::jsonb
             WHERE id = $1
             RETURNING data`,
            [
                req.authUser.id,
                JSON.stringify(updates)
            ]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Пользователь не найден'
            });
        }
       
        const savedProfile = result.rows[0].data || {};
        const safeProfile = {};

        for (const field of allowedFields) {
            if (
                Object.prototype.hasOwnProperty.call(
                    savedProfile,
                    field
                )
            ) {
                safeProfile[field] = savedProfile[field];
            }
        }

        return res.json({
            success: true,
            profile: safeProfile
        });
    } catch (error) {
        console.error('Ошибка сохранения профиля:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось сохранить профиль'
        });
    }
});

// ============================================
// ПОЛУЧЕНИЕ ИЗБРАННЫХ ПАРКОВОК
// ============================================
app.get('/api/users/me/favorites', requireAuth, requireRegisteredUser, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                f.parking_id AS "parkingId",
                f.created_at AS "savedAt",
                p.data AS parking
             FROM favorites f
             LEFT JOIN parkings p ON p.id = f.parking_id
             WHERE f.user_id = $1
             ORDER BY f.created_at DESC`,
            [String(req.authUser.id)]
        );
const PUBLIC_PARKING_FIELDS = [
    'name',
    'description',
    'address',
    'city',
    'addressCity',
    'regionCity',
    'region',
    'street',
    'addressStreet',
    'houseNumber',
    'house',
    'lat',
    'lng',
    'latitude',
    'longitude',
    'coords',
    'coordinates',
    'layoutType',
    'totalSpots',
    'occupiedSpots',
    'isPaid',
    'status',
    'lastUpdatedAt',
    'timestamp',
    'authorId'
];
const favorites = result.rows.map(row => {
    let parking = null;

    if (row.parking) {
        const publicData = {};

        for (const field of PUBLIC_PARKING_FIELDS) {
            if (
                Object.prototype.hasOwnProperty.call(
                    row.parking,
                    field
                )
            ) {
                publicData[field] = row.parking[field];
            }
        }

        parking = {
            ...publicData,
            id: row.parkingId
        };
    }
    return {
        parkingId: row.parkingId,
        savedAt: new Date(row.savedAt).getTime(),
        parking
    };
});
        return res.json({
            success: true,
            count: favorites.length,
            favorites
        });
    } catch (error) {
        console.error('Ошибка загрузки избранного:', error);

        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить избранные парковки'
        });
    }
});

// ============================================
// ДОБАВЛЕНИЕ ПАРКОВКИ В ИЗБРАННОЕ
// ============================================
app.post('/api/users/me/favorites/:parkingId', requireAuth, requireRegisteredUser, favoriteMutationRateLimiter, async (req, res) => {
    let client;

    try {
        client = await pool.connect();
        const userId = String(req.authUser.id);
        const parkingId = String(req.params.parkingId);
        await client.query('BEGIN');
        const parking = await client.query(
            'SELECT id FROM parkings WHERE id = $1',
            [parkingId]
        );

        if (parking.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }

        const inserted = await client.query(
            `INSERT INTO favorites (user_id, parking_id)
             VALUES ($1, $2)
             ON CONFLICT (user_id, parking_id) DO NOTHING
             RETURNING parking_id`,
            [userId, parkingId]
        );
             await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'favorites',
                     (
                         SELECT COUNT(*)::int
                         FROM favorites
                         WHERE user_id = $1
                     )
                 ),
                 true
             )
             WHERE id = $1`,
            [userId]
        );
        await client.query('COMMIT');
        return res.status(200).json({
            success: true,
            added: inserted.rowCount > 0
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката добавления избранного:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка добавления избранного:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось добавить парковку в избранное'
        });
    } finally {
        if (client) {
            client.release();
        }
    }

});
// ============================================
// УДАЛЕНИЕ ПАРКОВКИ ИЗ ИЗБРАННОГО
// ============================================
app.delete('/api/users/me/favorites/:parkingId', requireAuth, requireRegisteredUser, favoriteMutationRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const userId = String(req.authUser.id);
        const parkingId = String(req.params.parkingId);
          await client.query('BEGIN');
        const deleted = await client.query(
            `DELETE FROM favorites
             WHERE user_id = $1 AND parking_id = $2
             RETURNING parking_id`,
            [userId, parkingId]
        );
              await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'favorites',
                     (
                         SELECT COUNT(*)::int
                         FROM favorites
                         WHERE user_id = $1
                     )
                 ),
                 true
             )
             WHERE id = $1`,
            [userId]
        );
         await client.query('COMMIT');
        return res.json({
            success: true,
            removed: deleted.rowCount > 0
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката удаления избранного:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка удаления избранного:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить парковку из избранного'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ПРОВЕРКА, ЕСТЬ ЛИ ПАРКОВКА В ИЗБРАННОМ
// ============================================
app.get('/api/users/me/favorites/:parkingId', requireAuth, requireRegisteredUser, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT 1
             FROM favorites
             WHERE user_id = $1 AND parking_id = $2`,
            [
                String(req.authUser.id),
                String(req.params.parkingId)
            ]
        );
        return res.json({
            success: true,
            favorite: result.rowCount > 0
        });
    } catch (error) {
        console.error('Ошибка проверки избранного:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось проверить избранное'
        });
    }
});
app.delete('/api/users/me/account', requireAuth, accountDeleteRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const userId = String(req.authUser.id);
        const protectedModeratorId = String(
    process.env.PARKNEAR_MODERATOR_USER_ID || ''
).trim();
if (
    protectedModeratorId &&
    userId === protectedModeratorId
) {
    return res.status(409).json({
        success: false,
        error: 'Нельзя удалить основной аккаунт модератора. Сначала назначьте другой аккаунт модератором.'
    });
}
await client.query('BEGIN');
        const activeSession = await client.query(
            `SELECT id
             FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'active' = 'true'
             LIMIT 1
             FOR UPDATE`,
            [userId]
        );
        if (activeSession.rowCount > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'Сначала завершите активную парковку'
            });
        }
        await client.query(
    `DELETE FROM favorites
     WHERE parking_id IN (
         SELECT id FROM parkings
         WHERE data->>'authorId' = $1
     )`,
    [userId]
);
await client.query(
    `DELETE FROM parking_confirmations
     WHERE parking_id IN (
         SELECT id FROM parkings
         WHERE data->>'authorId' = $1
     )`,
    [userId]
);
const deletedParkings = await client.query(
    `DELETE FROM parkings
     WHERE data->>'authorId' = $1`,
    [userId]
);
        await client.query(
            `DELETE FROM parking_sessions
             WHERE data->>'userId' = $1`,
            [userId]
        );
        const foreignParkings = await client.query(
    `SELECT id, data
     FROM parkings
     WHERE data->>'authorId' IS DISTINCT FROM $1
      AND data ? 'history'
     FOR UPDATE`,
    [userId]
);
for (const row of foreignParkings.rows) {
    const parking = row.data || {};
    const history = Array.isArray(parking.history)
        ? parking.history
        : Object.values(parking.history || {});

    const filteredHistory = history.filter(
        entry => String(entry.userId) !== userId
    );
    if (filteredHistory.length !== history.length) {
        await client.query(
            `UPDATE parkings
             SET data = jsonb_set(data, '{history}', $2::jsonb)
             WHERE id = $1`,
            [row.id, JSON.stringify(filteredHistory)]
        );
    }
}
        const deletedUser = await client.query(
            'DELETE FROM users WHERE id = $1 RETURNING id',
            [userId]
        );
        if (deletedUser.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Аккаунт не найден'
            });
        }
        await client.query('COMMIT');
        return res.json({
            success: true,
            deletedParkings: deletedParkings.rowCount
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката удаления аккаунта:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка удаления аккаунта:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить аккаунт'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ЗАВЕРШЕНИЕ СЕССИИ
// ============================================
app.post('/auth/logout', requireAuth, async (req, res) => {
    try {
        await pool.query(
            'DELETE FROM auth_sessions WHERE id = $1',
            [req.authSessionId]
        );

        return res.json({
            success: true
        });
    } catch (error) {
        console.error('Ошибка завершения сессии:', error.message);

        return res.status(500).json({
            success: false,
            error: 'Не удалось завершить сессию'
        });
    }
});
// ============================================
// СОЗДАНИЕ ГОСТЕВОЙ СЕССИИ
// ============================================
app.post('/auth/guest', guestRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const now = Date.now();
        // ID и токен создаются сервером.
        const guestId =
            `guest_${crypto.randomBytes(16).toString('hex')}`;
        const sessionToken =
            crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto
            .createHash('sha256')
            .update(sessionToken)
            .digest('hex');
        const sessionId =
            crypto.randomBytes(16).toString('hex');
        const expiresAt = new Date(
            Date.now() + 30 * 24 * 60 * 60 * 1000
        );
        const user = {
            id: guestId,
            username: 'guest',
            firstName: 'Гость',
            photoUrl: '',
            isGuest: true,
            lastActive: now,
            stats: {
                registeredAt: now,
                lastActive: now,
                parkingsCreated: 0,
                parkingsUpdated: 0,
                confirmations: 0,
                views: 0,
                favorites: 0,
                activeDates: [
                    new Date().toISOString().split('T')[0]
                ]
            }
        };
        await client.query('BEGIN');
        await client.query(
            `INSERT INTO users (id, data)
             VALUES ($1, $2::jsonb)`,
            [guestId, JSON.stringify(user)]
        );
        await client.query(
            `INSERT INTO auth_sessions
                (id, user_id, token_hash, expires_at)
             VALUES ($1, $2, $3, $4)`,
            [sessionId, guestId, tokenHash, expiresAt]
        );
        await client.query('COMMIT');
        return res.json({
            success: true,
            sessionToken,
            expiresAt: expiresAt.toISOString(),
            user
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката создания гостевой сессии:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка создания гостевой сессии:',
            error.message
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось создать гостевую сессию'
        });
    
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ПРОВЕРКА РАБОТОСПОСОБНОСТИ
// ============================================
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Park Near Auth Server'
    });
});
// ============================================
// ПРОВЕРКА ГОТОВНОСТИ POSTGRESQL
// ============================================
app.get('/ready', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        return res.status(200).json({
            status: 'ready',
            service: 'Park Near Auth Server',
            database: 'connected'
        });
    } catch (error) {
        console.error(
            'Проверка готовности PostgreSQL не пройдена:',
            error.message
        );
        return res.status(503).json({
            status: 'not_ready',
            service: 'Park Near Auth Server',
            database: 'unavailable'
        });
    }
});
// ============================================
// АКТИВНАЯ ПАРКОВОЧНАЯ СЕССИЯ: ПОЛУЧЕНИЕ
// ============================================
app.get('/api/parking-sessions/active', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, data
             FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'active' = 'true'
             ORDER BY created_at DESC
             LIMIT 1`,
            [String(req.authUser.id)]
        );
        if (result.rows.length === 0) {
            return res.json({
                success: true,
                session: null
            });
        }
        return res.json({
            success: true,
            session: {
                id: result.rows[0].id,
                ...result.rows[0].data
            }
        });
    } catch (error) {
        console.error('Ошибка получения активной парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось получить активную парковку'
        });
    }
});
// ============================================
// РАЗДЕЛЬНЫЙ УЧЁТ ЗАНЯТОСТИ ПАРКОВКИ
// ============================================
function getDistanceInMeters(lat1, lng1, lat2, lng2) {
    const earthRadiusMeters = 6371000;
    const toRadians = value => value * Math.PI / 180;
    const latitudeDelta = toRadians(lat2 - lat1);
    const longitudeDelta = toRadians(lng2 - lng1);
    const haversine =
        Math.sin(latitudeDelta / 2) ** 2 +
        Math.cos(toRadians(lat1)) *
        Math.cos(toRadians(lat2)) *
        Math.sin(longitudeDelta / 2) ** 2;
    const clampedHaversine = Math.min(1, Math.max(0, haversine));
    return earthRadiusMeters * 2 * Math.atan2(
        Math.sqrt(clampedHaversine),
        Math.sqrt(1 - clampedHaversine)
    );
}
async function getParkingOccupancyBreakdown(client, parkingId, parking) {
    const result = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM parking_sessions
         WHERE data->>'parkingId' = $1
           AND data->>'active' = 'true'`,
        [String(parkingId)]
    );
    const activeSessions = Number(result.rows[0].count) || 0;
    const occupied = Math.max(0, Number(parking.occupiedSpots) || 0);
    const manualOccupied = Number.isInteger(parking.manualOccupiedSpots) &&
        parking.manualOccupiedSpots >= 0
        ? parking.manualOccupiedSpots
        : Math.max(0, occupied - activeSessions);
    return {
        manualOccupied,
        activeSessions,
        totalOccupied: manualOccupied + activeSessions
    };
}
// ============================================
// НАЧАЛО ПАРКОВОЧНОЙ СЕССИИ
// ============================================
app.post(
    '/api/parking-sessions',
     requireAuth,
     requireRegisteredUser,
     parkingSessionMutationRateLimiter,
     async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const parkingId = String(req.body?.parkingId || '');
        const userId = String(req.authUser.id);
        const latitude = req.body?.latitude;
        const longitude = req.body?.longitude;
        const accuracy = req.body?.accuracy;
        if (!parkingId) {
            return res.status(400).json({
                success: false,
                error: 'Не указан идентификатор парковки'
            });
        }
        await client.query('BEGIN');
        // Не допускаем две одновременные активные сессии одного пользователя.
        await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [userId]
        );
        const existing = await client.query(
            `SELECT id
             FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'active' = 'true'
             LIMIT 1`,
            [userId]
        );
        if (existing.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'У вас уже есть активная парковка'
            });
        }
        const parkingResult = await client.query(
            `SELECT id, data
             FROM parkings
             WHERE id = $1
             FOR UPDATE`,
            [parkingId]
        );
        if (parkingResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
const parking = parkingResult.rows[0].data;
        if (
            typeof latitude !== 'number' ||
            !Number.isFinite(latitude) ||
            latitude < -90 ||
            latitude > 90 ||
            typeof longitude !== 'number' ||
            !Number.isFinite(longitude) ||
            longitude < -180 ||
            longitude > 180 ||
            typeof accuracy !== 'number' ||
            !Number.isFinite(accuracy) ||
            accuracy <= 0 ||
            accuracy > 100
        ) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                error: 'Не удалось надёжно определить местоположение. Повторите попытку на открытом месте.'
            });
        }
        const parkingLatitude = Number(parking.lat ?? parking.latitude);
        const parkingLongitude = Number(parking.lng ?? parking.longitude);
        if (
            !Number.isFinite(parkingLatitude) ||
            Math.abs(parkingLatitude) > 90 ||
            !Number.isFinite(parkingLongitude) ||
            Math.abs(parkingLongitude) > 180
        ) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'У парковки некорректно указаны координаты'
            });
        }
        const distance = getDistanceInMeters(
            latitude,
            longitude,
            parkingLatitude,
            parkingLongitude
        );
        if (distance > 170 + accuracy) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                success: false,
                error: 'Вы находитесь слишком далеко от парковки'
            });
        }
const startedAt = Date.now();
const username =
    req.authUser.username ||
    req.authUser.firstName ||
    'Пользователь';
    // Получаем автомобиль пользователя из PostgreSQL
const userProfileResult = await client.query(
    'SELECT data FROM users WHERE id = $1',
    [userId]
);

const userCar = userProfileResult.rows[0]?.data?.car || {};

const carSnapshot = {
    brand: String(userCar.brand || ''),
    model: String(userCar.model || ''),
    plate: String(userCar.plate || '')
};
const occupancyBefore = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const previousOccupied = occupancyBefore.totalOccupied;
const totalSpots = Number(parking.totalSpots);
if (
    !Number.isInteger(totalSpots) ||
    totalSpots < 1 ||
    totalSpots > 500
) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'У парковки некорректно указана вместимость'
    });
}
if (previousOccupied >= totalSpots) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'Свободных мест на парковке больше нет'
    });
}
// Создаём парковочную сессию
const sessionId = require('crypto').randomUUID();

const updatedSession = {
    userId,
    parkingId,
    active: true,
    startedAt,
    lastActivityAt: startedAt,
    lastReminderAt: null,
    car: carSnapshot
};
const sessionRow = await client.query(
    `INSERT INTO parking_sessions (id, data)
     VALUES ($1, $2::jsonb)
     RETURNING id`,
    [sessionId, JSON.stringify(updatedSession)]
);
// ============================================
// НАЧИСЛЕНИЕ XP ЗА ПАРКОВОЧНУЮ СЕССИЮ
// +5 XP один раз за парковку в сутки
// ============================================
const parkingDay = new Date().toISOString().slice(0, 10);

const xpEventKey = `parking-session:${parkingId}:${parkingDay}`;

const xpEventResult = await client.query(
    `INSERT INTO xp_events (
        id,
        user_id,
        event_key,
        event_type,
        xp,
        parking_id
    )
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (user_id, event_key) DO NOTHING
    RETURNING id`,
    [
        crypto.randomUUID(),
        userId,
        xpEventKey,
        'parking_session',
        5,
        parkingId
    ]
);

const parkingXpAwarded = xpEventResult.rows.length > 0;

const occupancyAfter = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const newOccupied = occupancyAfter.totalOccupied;
let status = 'unknown';
if (totalSpots > 0 && newOccupied > 0) {
    const occupancyRatio = newOccupied / totalSpots;
    if (occupancyRatio >= 0.9) {
        status = 'occupied';
    } else if (occupancyRatio >= 0.6) {
        status = 'limited';
    } else {
        status = 'free';
    }
}
const previousHistory = Array.isArray(parking.history)
    ? parking.history
    : Object.values(parking.history || {});
const historyEntry = {
    action: 'occupied',
    timestamp: startedAt,
    userId,
    username,
    previousOccupied,
    newOccupied,
    car: carSnapshot
};
const updatedParking = {
    ...parking,
    manualOccupiedSpots: occupancyAfter.manualOccupied,
    occupiedSpots: newOccupied,
    status,
    lastUpdatedAt: startedAt,
    lastUpdatedBy: username,
    history: pruneParkingHistory([
    ...previousHistory,
    historyEntry
])
};
await client.query(
    `UPDATE parkings
     SET data = $2::jsonb
     WHERE id = $1`,
    [parkingId, JSON.stringify(updatedParking)]
);
            await client.query('COMMIT');
            return res.json({
                success: true,
               session: {
                id: sessionRow.rows[0].id,
                ...updatedSession
            },
                
parking: {
    ...updatedParking,
    id: parkingId
},
xp: {
    awarded: parkingXpAwarded,
    amount: parkingXpAwarded ? 5 : 0,
    reason: 'parking_session'
}
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката начала парковочной сессии:',
                        rollbackError
                    );
                }
            }
            console.error(
                'Ошибка начала парковочной сессии:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось начать парковочную сессию'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    }
);
// ============================================
// ЗАВЕРШЕНИЕ ПАРКОВОЧНОЙ СЕССИИ
// ============================================
app.delete(
    '/api/parking-sessions/active/:parkingId',
       requireAuth,
       requireRegisteredUser,
       parkingSessionMutationRateLimiter,
    async (req, res) => {
        let client;
        try {
            client = await pool.connect();
            const parkingId = String(req.params.parkingId || '');
            const userId = String(req.authUser.id);

            if (!parkingId) {
                return res.status(400).json({
                    success: false,
                    error: 'Не указан идентификатор парковки'
                });
            }
            await client.query('BEGIN');
            // Блокируем параллельные операции пользователя.
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [userId]
            );
            // Находим активную сессию именно этой парковки.
            const sessionResult = await client.query(
                `SELECT id, data
                 FROM parking_sessions
                 WHERE data->>'userId' = $1
                   AND data->>'parkingId' = $2
                   AND data->>'active' = 'true'
                 ORDER BY created_at DESC
                 LIMIT 1
                 FOR UPDATE`,
                [userId, parkingId]
            );
            if (sessionResult.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Активная парковочная сессия не найдена'
                });
            }
            const sessionRow = sessionResult.rows[0];
            const session = sessionRow.data;
            const endedAt = Date.now();
            // Блокируем парковку от параллельного изменения.
            const parkingResult = await client.query(
                `SELECT id, data
                 FROM parkings
                 WHERE id = $1
                 FOR UPDATE`,
                [parkingId]
            );
            if (parkingResult.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(404).json({
                    success: false,
                    error: 'Парковка не найдена'
                });
            }
            const parking = parkingResult.rows[0].data;
const username =
    req.authUser.username ||
    req.authUser.firstName ||
    'Пользователь';

const occupancyBefore = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const previousOccupied = occupancyBefore.totalOccupied;
const updatedSession = {
    ...session,
    active: false,
    endedAt
};
// Сначала завершаем сессию, чтобы helper не учитывал её активной.
await client.query(
    `UPDATE parking_sessions
     SET data = $2::jsonb
     WHERE id = $1`,
    [
        sessionRow.id,
        JSON.stringify(updatedSession)
    ]
);
const occupancyAfter = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const newOccupied =
    occupancyBefore.manualOccupied + occupancyAfter.activeSessions;
const totalSpots = Number(parking.totalSpots) || 0;
let status = 'unknown';
if (totalSpots > 0) {
    if (newOccupied === 0) {
        status = 'free';
    } else {
        const occupancyRatio = newOccupied / totalSpots;
        if (occupancyRatio >= 0.9) {
            status = 'occupied';
        } else if (occupancyRatio >= 0.6) {
            status = 'limited';
        } else {
            status = 'free';
        }
    }
}
const previousHistory = Array.isArray(parking.history)
    ? parking.history
    : Object.values(parking.history || {});
const historyEntry = {
    action: 'freed',
    timestamp: endedAt,
    userId,
    username,
    previousOccupied,
    newOccupied,
    car: session.car || {}
};
const updatedParking = {
    ...parking,
    manualOccupiedSpots: occupancyBefore.manualOccupied,
    occupiedSpots: newOccupied,
    status,
    lastUpdatedAt: endedAt,
    lastUpdatedBy: username,
    history: pruneParkingHistory([
    ...previousHistory,
    historyEntry
])
};
            // Обновляем количество занятых мест и историю.
            await client.query(
                `UPDATE parkings
                 SET data = $2::jsonb
                 WHERE id = $1`,
                [
                    parkingId,
                    JSON.stringify(updatedParking)
                ]
            );
            
await client.query(
    `UPDATE users
     SET data = jsonb_set(
         COALESCE(data, '{}'::jsonb),
         '{stats}',
         COALESCE(data->'stats', '{}'::jsonb)
         || jsonb_build_object(
             'parkingSessionsCompleted',
             COALESCE(
                 (data #>> '{stats,parkingSessionsCompleted}')::integer,
                 0
             ) + 1
         ),
         true
     )
     WHERE id = $1`,
    [userId]
);

await recordUserActivity(client, userId);

            await client.query('COMMIT');
            return res.json({
                success: true,
                session: {
                    id: sessionRow.id,
                    ...updatedSession
                },
                parking: {
                    ...updatedParking,
                    id: parkingId
                }
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката завершения парковочной сессии:',
                        rollbackError
                    );
                }
            }
            console.error(
                'Ошибка завершения парковочной сессии:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось завершить парковочную сессию'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    }
);
// ============================================
// ПОЛУЧЕНИЕ ОДНОЙ ПАРКОВКИ
// ============================================
app.get('/api/parkings/:id', parkingDetailsRateLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT id, data FROM parkings WHERE id = $1',
            [req.params.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const publicData = { ...(result.rows[0].data || {}) };
        delete publicData.history;
        delete publicData.authorName;
        delete publicData.authorUsername;

        return res.json({
            success: true,
            parking: {
            ...publicData,
            id: result.rows[0].id
    }
});
    } catch (error) {
        console.error('Ошибка получения парковки:', error);

        return res.status(500).json({
            success: false,
            error: 'Не удалось получить парковку'
        });
    }
});

// История действий текущего пользователя
app.get(
    '/api/users/me/history',
    requireAuth,
    userHistoryRateLimiter,
    async (req, res) => {
        try {
            const userId = String(req.authUser.id);
            const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
            const result = await pool.query(
                `WITH parking_rows AS (
                    SELECT
                        id,
                        data,
                        CASE
                            WHEN jsonb_typeof(data->'history') = 'array'
                                THEN data->'history'
                            WHEN jsonb_typeof(data->'history') = 'object'
                                THEN COALESCE(
                                    (
                                        SELECT jsonb_agg(item.value)
                                        FROM jsonb_each(data->'history') AS item
                                    ),
                                    '[]'::jsonb
                                )
                            ELSE '[]'::jsonb
                        END AS history_items
                    FROM parkings
                ),
                matching_entries AS (
                    SELECT
                        p.id,
                        p.data,
                        h.entry,
                        CASE
                            WHEN COALESCE(h.entry->>'timestamp', '')
                            ~ '^[0-9]+([.][0-9]+)?$'
                            THEN (h.entry->>'timestamp')::numeric
                            WHEN COALESCE(h.entry->>'timestamp', '')
                            ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                                THEN EXTRACT(
                            EPOCH FROM (h.entry->>'timestamp')::timestamptz
                            ) * 1000
                            ELSE 0
                    END AS timestamp
                    FROM parking_rows p
                    CROSS JOIN LATERAL
                        jsonb_array_elements(p.history_items) AS h(entry)
                    WHERE h.entry->>'userId' = $1
                )
                SELECT
                    id,
                    data->>'name' AS parking_name,
                    COALESCE(data->>'address', '') AS address,
                    entry,
                    timestamp,
                    COUNT(*) OVER() AS total
                FROM matching_entries
                WHERE timestamp >= $2
                ORDER BY timestamp DESC
                LIMIT 100`,
                [userId, weekAgo]
            );
            const entries = result.rows.map(row => ({
    parkingId: String(row.id),
    parkingName: row.parking_name || 'Без названия',
    address: row.address || '',
    action: row.entry.action || 'unknown',
    timestamp: Number(row.timestamp) || 0,

    car: {
        brand: row.entry.car?.brand || '',
        model: row.entry.car?.model || '',
        plate: row.entry.car?.plate || ''
    },

    previousOccupied: row.entry.previousOccupied,
    newOccupied: row.entry.newOccupied
}));
            return res.json({
                success: true,
                total: result.rows.length
                    ? Number(result.rows[0].total)
                    : 0,
                history: entries
            });
        } catch (error) {
            console.error('Ошибка получения истории пользователя:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось загрузить историю'
            });
        }
    }
);
// ============================================
// ПОЛУЧЕНИЕ ИСТОРИИ ПАРКОВКИ
// ============================================
app.get(
    '/api/parkings/:id/history',
    parkingHistoryRateLimiter,
    async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT data FROM parkings WHERE id = $1',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const history = result.rows[0].data?.history || [];

const entries = pruneParkingHistory(history);
        const limit = Math.min(
            100,
            Math.max(1, Number(req.query.limit) || 10)
        );  
const toTimestampMs = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        if (/^[0-9]+(\.[0-9]+)?$/.test(value)) {
            return Number(value);
        }
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
};
        // Публичная история: без персональных данных и госномеров
const publicHistory = entries
    .sort((a, b) =>
        toTimestampMs(b.timestamp) - toTimestampMs(a.timestamp)
    )
    .slice(0, limit)
    .map(entry => ({
        action: entry.action || 'unknown',
        timestamp: toTimestampMs(entry.timestamp),

        previousOccupied:
            Number.isFinite(Number(entry.previousOccupied))
                ? Number(entry.previousOccupied)
                : null,

        newOccupied:
            Number.isFinite(Number(entry.newOccupied))
                ? Number(entry.newOccupied)
                : null,

        car: {
            brand: String(entry.car?.brand || ''),
            model: String(entry.car?.model || '')
        }
    }));
        return res.json({
            success: true,
            total: entries.filter(Boolean).length,
            history: publicHistory
        });
    } catch (error) {
        console.error('Ошибка истории парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить историю'
        });
    }
});
// ============================================
// УЧЁТ ПРОСМОТРОВ ПАРКОВКИ
// ============================================
app.post(
    '/api/parkings/:id/view',
    requireAuth,
    async (req, res) => {
        try {
            const result = await pool.query(
                `UPDATE parkings
                 SET data = jsonb_set(
                     COALESCE(data, '{}'::jsonb),
                     '{views}',
                     to_jsonb(
                         COALESCE((data->>'views')::integer, 0) + 1
                     ),
                     true
                 )
                 WHERE id = $1
                   AND data->>'authorId' <> $2
                 RETURNING data`,
                [req.params.id, String(req.authUser.id)]
            );

            return res.json({
                success: true,
                counted: result.rowCount > 0
            });
        } catch (error) {
            console.error('Ошибка учёта просмот:', error);

            return res.status(500).json({
                success: false,
                error: 'Не удалось учесть просмотр'
            });
        }
    }
);
// ============================================
// ПОДТВЕРЖДЕНИЕ ПАРКОВКИ
// ============================================
app.post('/api/parkings/:id/confirm', requireAuth, confirmRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const parking = result.rows[0].data || {};
        const userId = String(req.authUser.id);
        if (String(parking.authorId) === userId) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                error: 'Нельзя подтверждать собственную парковку'
            });
        }
        const confirmation = await client.query(
            `INSERT INTO parking_confirmations (parking_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT (parking_id, user_id) DO NOTHING`,
            [req.params.id, userId]
        );
        if (confirmation.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'Вы уже подтверждали эту парковку'
            });
        }
        const updated = await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'confirmations',
                     COALESCE(
                         (data #>> '{stats,confirmations}')::integer,
                         0
                     ) + 1
                 ),
                 true
             )
             WHERE id = $1`,
            [parking.authorId]
        );
        if (updated.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Автор парковки не найден'
            });
        }
        
// Активность записываем тому,
// кто действительно подтвердил парковку.
await recordUserActivity(client, userId);
        await client.query('COMMIT');
        return res.json({
            success: true,
            counted: true
        });

    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката подтверждения парковки:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка подтверждения парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось подтвердить парковку'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ПОЛУЧЕНИЕ ПАРКОВОК ИЗ POSTGRESQL
// ============================================
app.get('/api/parkings', parkingListRateLimiter, async (req, res) => {
    try {
        const city = String(req.query.city || '').trim();
        const requestedLimit = Number(req.query.limit);
        const requestedOffset = Number(req.query.offset);
        const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
            ? Math.min(requestedLimit, 500)
            : 500;
        const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
            ? requestedOffset
            : 0;
        const countResult = await pool.query(
            city
                ? `SELECT COUNT(*)::int AS total FROM parkings WHERE LOWER(TRIM(data->>'city')) = LOWER($1)`
                : `SELECT COUNT(*)::int AS total FROM parkings`,
            city ? [city] : []
        );
        const result = await pool.query(
            city
                ? `SELECT id, data FROM parkings
                   WHERE LOWER(TRIM(data->>'city')) = LOWER($1)
                   ORDER BY id LIMIT $2 OFFSET $3`
                : `SELECT id, data FROM parkings
                   ORDER BY id LIMIT $1 OFFSET $2`,
            city ? [city, limit, offset] : [limit, offset]
        );
        const PUBLIC_PARKING_FIELDS = [
    'name',
    'description',
    'address',
    'city',
    'addressCity',
    'regionCity',
    'region',
    'street',
    'addressStreet',
    'houseNumber',
    'house',
    'lat',
    'lng',
    'latitude',
    'longitude',
    'coords',
    'coordinates',
    'layoutType',
    'totalSpots',
    'occupiedSpots',
    'isPaid',
    'status',
    'lastUpdatedAt',
    'timestamp',
    'authorId'
];
const parkings = result.rows.map(row => {
    const source = row.data || {};
    const publicData = {};
    for (const field of PUBLIC_PARKING_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(source, field)) {
            publicData[field] = source[field];
        }
    }
    return {
        ...publicData,
        id: row.id
    };
});
        return res.json({
            success: true,
            count: parkings.length,
            total: countResult.rows[0].total,
            limit,
            offset,
            parkings
        });
    } catch (error) {
        console.error('Ошибка получения парковок:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить парковки'
        });
    }
});
// Инкрементальная синхронизация изменений парковок.
app.get('/api/parking-changes', parkingListRateLimiter, async (req, res) => {
    const cursorRaw = String(req.query.cursor ?? '0');
    const limitRaw = Number(req.query.limit ?? 500);
    if (!/^\d{1,19}$/.test(cursorRaw) ||
        BigInt(cursorRaw) > 9223372036854775807n ||
        !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный курсор или лимит'
        });
    }
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(72419031)');
        const retentionResult = await client.query(
            `SELECT min_available_cursor
             FROM parking_changes_retention
             WHERE id = 1`
        );
        const minAvailableCursor = String(
            retentionResult.rows[0]?.min_available_cursor ?? '0'
        );
        if (BigInt(cursorRaw) < BigInt(minAvailableCursor)) {
            const snapshotResult = await client.query(
                'SELECT COALESCE(MAX(id), 0)::text AS cursor FROM parking_changes'
            );
            const snapshotCursor = snapshotResult.rows[0].cursor;
            await client.query('COMMIT');
            return res.json({
                success: true,
                resyncRequired: true,
                minAvailableCursor,
                snapshotCursor
            });
        }
        const result = await client.query(
            `SELECT id, parking_id, operation, data
             FROM parking_changes
             WHERE id > $1::bigint
             ORDER BY id
             LIMIT $2`,
            [cursorRaw, limitRaw]
        );
        const fields = [
            'name', 'description', 'address', 'city', 'addressCity',
            'regionCity', 'region', 'street', 'addressStreet',
            'houseNumber', 'house', 'lat', 'lng', 'latitude',
            'longitude', 'coords', 'coordinates', 'totalSpots',
            'occupiedSpots', 'isPaid', 'status', 'lastUpdatedAt',
            'timestamp', 'authorId'
        ];
        const changes = result.rows.map(row => {
            let parking = null;
            if (row.operation === 'upsert' && row.data) {
                parking = {};
                for (const field of fields) {
                    if (Object.prototype.hasOwnProperty.call(row.data, field)) {
                        parking[field] = row.data[field];
                    }
                }
                parking.id = row.parking_id;
            }
            return {
                cursor: String(row.id),
                parkingId: row.parking_id,
                operation: row.operation,
                parking
            };
        });
        const nextCursor = changes.length
            ? changes[changes.length - 1].cursor
            : cursorRaw;
        await client.query('COMMIT');
        return res.json({
            success: true,
            changes,
            nextCursor,
            hasMore: changes.length === limitRaw
        });
    } catch (error) {
        if (client) {
            try { await client.query('ROLLBACK'); } catch (rollbackError) {
                console.error('Ошибка отката синхронизации парковок:', rollbackError);
            }
        }
        console.error('Ошибка получения изменений парковок:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось получить изменения парковок'
        });
    } finally {
        if (client) client.release();
    }
});
// ============================================
// СОЗДАНИЕ ПАРКОВКИ В POSTGRESQL
// ============================================
app.post(
    '/api/parkings',
    requireAuth,
    requireRegisteredUser,
    parkingCreateRateLimiter,
    async (req, res) => {
    const parking = req.body;
    const invalid = message => res.status(400).json({
        success: false,
        error: message
    });
    const isPlainObject = value =>
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value);
    const isText = (value, maxLength, allowEmpty = false) =>
        typeof value === 'string' &&
        value.length <= maxLength &&
        (allowEmpty || value.trim().length > 0);

    if (!isPlainObject(parking)) {
        return invalid('Некорректный формат данных парковки');
    }

    const allowedFields = [
        'name',
        'street',
        'houseNumber',
        'city',
        'region',
        'address',
        'totalSpots',
        'lat',
        'lng',
        'coordinates',
        'layoutType',
        'occupiedSpots',
        'groupId',
        'isPaid',
        'authorId',
        'authorName',
        'authorUsername',
        'lastUpdatedAt',
        'lastUpdatedBy',
        'timestamp',
        'status',
        'statusConfirmations'
    ];
    if (Object.keys(parking).some(field => !allowedFields.includes(field))) {
        return invalid('Переданы неизвестные поля парковки');
    }

    const textFields = [
        ['name', 250, false],
        ['street', 250, false],
        ['houseNumber', 100, true],
        ['city', 250, true],
        ['region', 250, true],
        ['address', 500, true]
    ];
    for (const [field, maxLength, allowEmpty] of textFields) {
        if (
            parking[field] !== undefined &&
            !isText(parking[field], maxLength, allowEmpty)
        ) {
            return invalid(`Некорректное поле парковки: ${field}`);
        }
    }
    if (parking.name === undefined || !parking.name.trim()) {
        return invalid('Введите название парковки');
    }
    if (parking.street === undefined || !parking.street.trim()) {
        return invalid('Укажите улицу');
    }

    const city = String(parking.city || '').trim();
    const street = parking.street.trim();
    const houseNumber = String(parking.houseNumber || '').trim();
    const totalSpots = parking.totalSpots;
    const lat = parking.lat;
    const lng = parking.lng;
    const coordinates = parking.coordinates;
    const layoutType = parking.layoutType === undefined
        ? 'perpendicular'
        : parking.layoutType;
    if (!['street', 'angled', 'perpendicular'].includes(layoutType)) {
        return invalid('Некорректный тип парковочной зоны');
    }

    if (
        !Number.isInteger(totalSpots) ||
        totalSpots < 1 ||
        totalSpots > 500
    ) {
        return invalid('Количество мест должно быть от 1 до 500');
    }
    if (
        typeof lat !== 'number' ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        typeof lng !== 'number' ||
        !Number.isFinite(lng) ||
        lng < -180 ||
        lng > 180
    ) {
        return invalid('Некорректные координаты парковки');
    }

    const coordinatesError = validateParkingCoordinates(coordinates);
    if (coordinatesError) {
        return invalid(coordinatesError);
    }
    const cleanKeyPart = value =>
        String(value || '')
            .trim()
            .replace(/[.#$\/\[\]]/g, '')
            .replace(/\s+/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_|_$/g, '');

    const cityKey = cleanKeyPart(city) || 'Неизвестный_город';
    const streetKey = cleanKeyPart(street) || 'Неизвестная_улица';
    const houseKey = cleanKeyPart(houseNumber) || 'Без_дома';
    const baseKey = `${cityKey}_${streetKey}_${houseKey}`;
    const now = Date.now();
    const user = req.authUser;
        const operationId = String(
        req.get('Idempotency-Key') || ''
    ).trim();

    if (operationId.length > 128) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный идентификатор операции'
        });
    }
    const parkingData = {
        lat,
        lng,
        coordinates,
        layoutType,
        totalSpots,
        manualOccupiedSpots: 0,
        occupiedSpots: 0,
        name: String(parking.name || '').trim(),
        groupId: cityKey,
        isPaid: false,
        address: String(parking.address || '').trim(),
        city,
        region: String(parking.region || '').trim(),
        street,
        houseNumber,
        authorId: user.id,
        authorName: user.firstName || user.username || '',
        authorUsername: user.username || '',
        lastUpdatedAt: now,
        lastUpdatedBy:
            user.nickname ||
            user.firstName ||
            user.username ||
            'Пользователь',
        timestamp: now,
        status: 'unknown',
        statusConfirmations: 0,
        history: [{
            action: 'created',
            timestamp: now,
            userId: user.id,
            username: user.username || ''
        }]
    };
      let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        // Защита от одновременного повторного запроса
        if (operationId) {
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [`${user.id}:${operationId}`]
            );
            const previousOperation = await client.query(
                `SELECT operation_type, response
                 FROM processed_operations
                 WHERE user_id = $1 AND operation_id = $2`,
                [user.id, operationId]
            );
            if (previousOperation.rowCount > 0) {
                const previous = previousOperation.rows[0];

                if (previous.operation_type !== 'create_parking') {
                    await client.query('COMMIT');

                    return res.status(409).json({
                        success: false,
                        error: 'Идентификатор уже использован для другой операции'
                    });
                }
                const savedResponse = previous.response;

                await client.query('COMMIT');

                return res
                    .status(savedResponse.statusCode || 201)
                    .json(savedResponse.body);
            }
        }
// Защита от повторных активных заявок одного пользователя
await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    [`parking-duplicate:${user.id}:${baseKey}`]
);
const duplicateRequest = await client.query(
    `SELECT id
     FROM parking_moderation
     WHERE user_id = $1
       AND action = 'create'
       AND status = 'pending'
       AND proposed_data->>'city' = $2
       AND proposed_data->>'street' = $3
       AND proposed_data->>'houseNumber' = $4
       AND proposed_data->>'lat' = $5
       AND proposed_data->>'lng' = $6
     LIMIT 1`,
    [
        user.id,
        city,
        street,
        houseNumber,
        String(lat),
        String(lng)
    ]
);
if (duplicateRequest.rowCount > 0) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'У вас уже есть активная заявка на эту парковку'
    });
}
// Резервируем последовательность ID
await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    [`parking-id:${baseKey}`]
);
        let parkingId = null;
        for (let number = 1; number <= 50; number++) {
            const candidate = `${baseKey}(${number})`;
            const existing = await client.query(
                `SELECT 1
                 FROM parkings
                 WHERE id = $1
                 UNION ALL
                 SELECT 1
                 FROM parking_moderation
                 WHERE parking_id = $1
                   AND status = 'pending'
                 LIMIT 1`,
                [candidate]
            );
            if (existing.rowCount > 0) continue;
            const moderationId = crypto.randomUUID();
            await client.query(
                `INSERT INTO parking_moderation
                    (id, parking_id, user_id, action, proposed_data, status)
                 VALUES ($1, $2, $3, 'create', $4::jsonb, 'pending')`,
                [
                    moderationId,
                    candidate,
                    user.id,
                    JSON.stringify(parkingData)
                ]
            );
            parkingId = candidate;
            break;
        }
        if (!parkingId) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'Не удалось подобрать свободный идентификатор парковки'
            });
        }
        const responseBody = {
    success: true,
    id: parkingId,
    status: 'pending',
    message: 'Парковка отправлена на модерацию',
    parking: {
        ...parkingData,
        id: parkingId
    }
};
        // Запоминаем результат в той же транзакции,
        // что и создание парковки
        if (operationId) {
            await client.query(
                `INSERT INTO processed_operations
                 (user_id, operation_id, operation_type, response)
                 VALUES ($1, $2, $3, $4::jsonb)`,
                [
                    user.id,
                    operationId,
                    'create_parking',
                    JSON.stringify({
                        statusCode: 201,
                        body: responseBody
                    })
                ]
            );
        }
        await client.query('COMMIT');
        return res.status(201).json(responseBody);
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката создания парковки:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка создания парковки:',
            error.message
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось сохранить парковку'
        });
       } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// РЕДАКТИРОВАНИЕ ПАРКОВКИ
// ============================================
app.put('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingManagementRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const validationError = validateParkingPutBody(req.body);
        if (validationError) {
            return res.status(400).json({
                success: false,
                error: validationError
            });
        }
        const { name, street, houseNumber, totalSpots, description } = req.body;
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const parking = result.rows[0].data;
            if (String(parking.authorId) !== String(req.authUser.id)) {
            await client.query('ROLLBACK');
        return res.status(403).json({
             success: false,
            error: 'Редактировать парковку может только её автор'
        });
    }
        const occupancy = await getParkingOccupancyBreakdown(
    client,
    req.params.id,
    parking
);
if (totalSpots < occupancy.totalOccupied) {
    await client.query('ROLLBACK');

    return res.status(409).json({
        success: false,
        error: 'Нельзя уменьшить количество мест ниже текущей занятости'
    });
}
        const updates = {
            name: String(name).trim(),
            street: String(street || '').trim(),
            houseNumber: String(houseNumber || '').trim(),
            totalSpots,
            manualOccupiedSpots: occupancy.manualOccupied,
            occupiedSpots: occupancy.totalOccupied,
            description: String(description || '').trim(),
            address: [
                String(street || '').trim(),
                String(houseNumber || '').trim()
            ].filter(Boolean).join(', ')
        };
        const updated = await client.query(
            `UPDATE parkings
             SET data = data || $2::jsonb
             WHERE id = $1
             RETURNING data`,
            [req.params.id, JSON.stringify(updates)]
        );
        await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'parkingsUpdated',
                     COALESCE((data #>> '{stats,parkingsUpdated}')::int, 0) + 1
                 ),
                 true
             )
             WHERE id = $1`,
            [req.authUser.id]
        );
        // Засчитываем день активности автора.
await recordUserActivity(
    client,
    req.authUser.id
);
        await client.query('COMMIT');
        res.json({
            success: true,
            parking: updated.rows[0].data
        });
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката редактирования парковки:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка редактирования парковки:',
            error
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось обновить парковку'
        });
       } finally {
        if (client) {
            client.release();
        }
    }
});
// Частичное редактирование города и границ парковки
app.patch('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingManagementRateLimiter, async (req, res) => {
    const validation = validateParkingMetadataPatch(req.body);
    if (validation.error) {
        return res.status(400).json({
            success: false,
            error: validation.error
        });
    }
    const updates = validation.updates;
    updates.lastUpdatedAt = Date.now();
    updates.lastUpdatedBy =
    req.authUser.nickname ||
    req.authUser.firstName ||
    req.authUser.username ||
    'Пользователь';
       let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(404).json({ success: false, error: 'Парковка не найдена' });
        }
        const parking = result.rows[0].data;
        if (String(parking.authorId) !== String(req.authUser.id)) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(403).json({ success: false, error: 'Редактировать парковку может только её автор' });
        }
        const updated = await client.query(
            `UPDATE parkings
             SET data = data || $2::jsonb
             WHERE id = $1
             RETURNING data`,
            [req.params.id, JSON.stringify(updates)]
        );
        
// Учитываем частичное редактирование.
await client.query(
    `UPDATE users
     SET data = jsonb_set(
         COALESCE(data, '{}'::jsonb),
         '{stats}',
         COALESCE(data->'stats', '{}'::jsonb)
         || jsonb_build_object(
             'parkingsUpdated',
             COALESCE(
                 (data #>> '{stats,parkingsUpdated}')::integer,
                 0
             ) + 1
         ),
         true
     )
     WHERE id = $1`,
    [req.authUser.id]
);

await recordUserActivity(client, req.authUser.id);

        await client.query('COMMIT');
        transactionStarted = false;
        return res.json({
            success: true,
            parking: updated.rows[0].data
        });
       } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката частичного редактирования парковки:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка частичного редактирования парковки:',
            error
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось обновить парковку'
        });
       } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// УДАЛЕНИЕ ПАРКОВКИ В POSTGRESQL
// ============================================
app.delete('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingManagementRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const parking = result.rows[0].data;
        if (
            String(parking.authorId) !== String(req.authUser.id) &&
            req.authUser.role !== 'admin'
        ) {
            await client.query('ROLLBACK');

            return res.status(403).json({
                success: false,
                error: 'Удалять парковку может только её автор'
            });
        }
        // Не блокируем строки сессий: завершение сессии сначала
        // блокирует session, а затем parking. FOR UPDATE здесь создавал
        // обратный порядок блокировок и мог приводить к deadlock.
        // Строка parking уже заблокирована выше, поэтому создание новой
        // сессии для этой парковки не может пройти параллельно с удалением.
        const activeSessions = await client.query(
    `SELECT id
     FROM parking_sessions
     WHERE data->>'parkingId' = $1
       AND data->>'active' = 'true'
     LIMIT 1`,
    [String(req.params.id)]
);
if (activeSessions.rowCount > 0) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'Нельзя удалить парковку, пока на ней есть активные сессии'
    });
}
       await client.query(
        'DELETE FROM favorites WHERE parking_id = $1',
         [req.params.id]
    );
    await client.query(
        'DELETE FROM parking_confirmations WHERE parking_id = $1',
        [req.params.id]
    );
    await client.query(
        'DELETE FROM parkings WHERE id = $1',
        [req.params.id]
    );
        await client.query('COMMIT');
        return res.json({ success: true });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката удаления парковки:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка удаления парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить парковку'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ИЗМЕНЕНИЕ ЗАНЯТОСТИ ПАРКОВКИ В POSTGRESQL
// ============================================
app.patch('/api/parkings/:id/occupancy', requireAuth, requireRegisteredUser, occupancyUpdateRateLimiter, async (req, res) => {
       const delta = req.body?.delta;
    if (
        typeof delta !== 'number' ||
        !Number.isInteger(delta) ||
        (delta !== 1 && delta !== -1)
    ) {
        return res.status(400).json({
            success: false,
            error: 'Допустимо изменить занятость только на одно место'
        });
    }
    const operationId = String(req.get('Idempotency-Key') || '').trim();
    if (operationId.length > 128) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный идентификатор операции'
        });
    }
    const userId = String(req.authUser.id);
    const operationType =
        `parking_occupancy:${String(req.params.id)}:${delta}`;
    let client;

    try {
        client = await pool.connect();
        await client.query('BEGIN');

        if (operationId) {
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [`${userId}:${operationId}`]
            );
            const previousOperation = await client.query(
                `SELECT operation_type, response
                 FROM processed_operations
                 WHERE user_id = $1 AND operation_id = $2`,
                [userId, operationId]
            );
            if (previousOperation.rowCount > 0) {
                const previous = previousOperation.rows[0];
                await client.query('COMMIT');
                if (previous.operation_type !== operationType) {
                    return res.status(409).json({
                        success: false,
                        error: 'Идентификатор уже использован для другой операции'
                    });
                }
                const savedResponse = previous.response || {};
                return res
                    .status(savedResponse.statusCode || 200)
                    .json(savedResponse.body || {
                        success: false,
                        error: 'Не удалось восстановить результат операции'
                    });
            }
        }

        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
      const parking = result.rows[0].data || {};
const total = Number(parking.totalSpots || 0);
const occupancyBefore = await getParkingOccupancyBreakdown(
    client,
    req.params.id,
    parking
);
const previousOccupied = occupancyBefore.totalOccupied;
const newManualOccupied = occupancyBefore.manualOccupied + delta;
const newOccupied = newManualOccupied + occupancyBefore.activeSessions;
if (
    !Number.isInteger(total) ||
    !Number.isInteger(newManualOccupied) ||
    newManualOccupied < 0 ||
    newOccupied < 0 ||
    newOccupied > total
) {
    await client.query('ROLLBACK');
    return res.status(400).json({
        success: false,
        error: 'Нельзя изменить занятость: достигнут предел мест'
    });
}
const now = Date.now();
const username =
    req.authUser.nickname ||
    req.authUser.firstName ||
    req.authUser.username ||
    'Пользователь';
const userProfileResult = await client.query(
    'SELECT data FROM users WHERE id = $1',
    [String(req.authUser.id)]
);

const userCar = userProfileResult.rows[0]?.data?.car || {};

const carSnapshot = {
    brand: String(userCar.brand || ''),
    model: String(userCar.model || ''),
    plate: String(userCar.plate || '')
};
const historyEntry = {
    action: delta < 0 ? 'freed' : 'occupied',
    timestamp: now,
    userId: String(req.authUser.id),
    username,
    previousOccupied,
    newOccupied,
    car: carSnapshot
};
const previousHistory = Array.isArray(parking.history)
    ? parking.history
    : Object.values(parking.history || {});
const occupancyRatio = total > 0 ? newOccupied / total : 0;
const freeSpots = total - newOccupied;
let status = 'unknown';
if (total > 0) {
    if (newOccupied === 0) {
        status = 'free';
    } else {
        const occupancyRatio = newOccupied / total;
        const freeSpots = total - newOccupied;
        if (freeSpots === 0 || occupancyRatio >= 0.9) {
            status = 'occupied';
        } else if (occupancyRatio >= 0.6) {
            status = 'limited';
        } else {
            status = 'free';
        }
    }
}
const updatedParking = {
    ...parking,
    manualOccupiedSpots: newManualOccupied,
    occupiedSpots: newOccupied,
    status,
    lastUpdatedAt: now,
    lastUpdatedBy: username,
    history: pruneParkingHistory([
    ...previousHistory,
    historyEntry
])
};
        await client.query(
            'UPDATE parkings SET data = $2::jsonb WHERE id = $1',
            [req.params.id, JSON.stringify(updatedParking)]
        );

        const responseParking = { ...updatedParking };
        delete responseParking.history;
        const responseBody = {
            success: true,
            previousOccupied,
            occupiedSpots: newOccupied,
            parking: {
                ...responseParking,
                id: req.params.id
            }
        };

        if (operationId) {
            await client.query(
                `INSERT INTO processed_operations
                 (user_id, operation_id, operation_type, response)
                 VALUES ($1, $2, $3, $4::jsonb)`,
                [
                    userId,
                    operationId,
                    operationType,
                    JSON.stringify({
                        statusCode: 200,
                        body: responseBody
                    })
                ]
            );
        }

        await client.query('COMMIT');
        return res.json(responseBody);
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката изменения занятости:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка изменения занятости:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось изменить занятость парковки'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ОБРАБОТКА НЕИЗВЕСТНЫХ МАРШРУТОВ
// ============================================
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Маршрут не найден'
    });
});
// ============================================
// ОБРАБОТКА ОШИБОК JSON
// ============================================
app.use((error, req, res, next) => {
    console.error('Ошибка сервера:', error.message);
    if (error instanceof SyntaxError && error.status === 400) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный JSON'
        });
    }
    return res.status(500).json({
        success: false,
        error: 'Внутренняя ошибка сервера'
    });
});
// ============================================
// ХРАНЕНИЕ ИСТОРИИ ПАРКОВОК: 7 ДНЕЙ
// ============================================
const PARKING_HISTORY_RETENTION_MS =
    7 * 24 * 60 * 60 * 1000;

function getHistoryTimestampMs(entry) {
    const value = entry?.timestamp;

    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }

    if (typeof value === 'string') {
        if (/^[0-9]+(\.[0-9]+)?$/.test(value)) {
            return Number(value);
        }

        const parsed = Date.parse(value);

        return Number.isFinite(parsed) ? parsed : 0;
    }

    return 0;
}

function pruneParkingHistory(history) {
    const entries = Array.isArray(history)
        ? history
        : Object.values(history || {});

    const cutoff = Date.now() - PARKING_HISTORY_RETENTION_MS;

    return entries.filter(entry => {
        const timestamp = getHistoryTimestampMs(entry);

        return timestamp >= cutoff;
    });
}

// Физическая очистка старой истории в PostgreSQL
const PARKING_HISTORY_CLEANUP_BATCH_SIZE = 250;
const PARKING_HISTORY_CLEANUP_MAX_BATCHES = 4;

// За один запуск обрабатываем не более 1000 парковок.
// Запрос выбирает только парковки, где ещё остались устаревшие события.
async function cleanupExpiredParkingHistory() {
    let lastId = null;
    let cleanedCount = 0;

    for (
        let batchNumber = 0;
        batchNumber < PARKING_HISTORY_CLEANUP_MAX_BATCHES;
        batchNumber += 1
    ) {
        const cutoffTimestampMs = Date.now() - PARKING_HISTORY_RETENTION_MS;
        const result = await pool.query(
            `SELECT id, data
             FROM parkings
             WHERE ($1::text IS NULL OR id > $1)
               AND data ? 'history'
               AND EXISTS (
                   SELECT 1
                   FROM jsonb_array_elements(
                       CASE jsonb_typeof(data->'history')
                           WHEN 'array' THEN data->'history'
                           WHEN 'object' THEN (
                               SELECT COALESCE(jsonb_agg(history_value), '[]'::jsonb)
                               FROM jsonb_each(data->'history')
                                   AS history_entries(history_key, history_value)
                           )
                           ELSE '[]'::jsonb
                       END
                   ) AS history_entries(entry)
                   WHERE parknear_history_entry_is_expired(
                       history_entries.entry, $2::bigint
                   )
               )
             ORDER BY id
             LIMIT $3`,
            [lastId, cutoffTimestampMs, PARKING_HISTORY_CLEANUP_BATCH_SIZE]
        );
        if (result.rows.length === 0) break;

        for (const row of result.rows) {
            lastId = row.id;
            const originalData = row.data || {};
            const oldHistory = Array.isArray(originalData.history)
                ? originalData.history
                : Object.values(originalData.history || {});
            const newHistory = pruneParkingHistory(oldHistory);
            if (newHistory.length === oldHistory.length) continue;

            // Optimistic check protects events written after SELECT.
            const updateResult = await pool.query(
                "UPDATE parkings SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{history}', $2::jsonb, true) WHERE id = $1 AND data = $3::jsonb",
                [row.id, JSON.stringify(newHistory), JSON.stringify(originalData)]
            );
            cleanedCount += updateResult.rowCount;
        }
        if (result.rows.length < PARKING_HISTORY_CLEANUP_BATCH_SIZE) break;
    }

    if (cleanedCount > 0) {
        console.log('Очищена история старше 7 дней:', cleanedCount, 'парковок');
    }
    return cleanedCount;
}
// Очистка журнала изменений включается только явной настройкой Timeweb.
const PARKING_CHANGES_RETENTION_DAYS = Number(
    process.env.PARKING_CHANGES_RETENTION_DAYS || 0
);
async function cleanupExpiredParkingChanges() {
    if (
        !Number.isInteger(PARKING_CHANGES_RETENTION_DAYS) ||
        PARKING_CHANGES_RETENTION_DAYS < 1 ||
        PARKING_CHANGES_RETENTION_DAYS > 3650
    ) {
        return;
    }
    const client = await pool.connect();
    let deletedTotal = 0;
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(72419031)');
        while (true) {
            const result = await client.query(
                `WITH expired AS (
                    SELECT id
                    FROM parking_changes
                    WHERE created_at < NOW() - ($1::integer * INTERVAL '1 day')
                    ORDER BY id
                    LIMIT 5000
                )
                DELETE FROM parking_changes AS changes
                USING expired
                WHERE changes.id = expired.id
                RETURNING changes.id`,
                [PARKING_CHANGES_RETENTION_DAYS]
            );
            if (!result.rowCount) break;
            const deletedMaxId = result.rows.reduce(
                (max, row) => BigInt(row.id) > max ? BigInt(row.id) : max,
                0n
            );
            await client.query(
                `UPDATE parking_changes_retention
                 SET min_available_cursor = GREATEST(min_available_cursor, $1::bigint),
                     updated_at = NOW()
                 WHERE id = 1`,
                [deletedMaxId.toString()]
            );
            deletedTotal += result.rowCount;
            if (result.rowCount < 5000) break;
        }
        await client.query('COMMIT');
        if (deletedTotal) {
            console.log('Очищено старых изменений парковок:', deletedTotal);
        }
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки журнала парковок:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
}
// Очистка всех ключей идемпотентности старше 30 дней.
// За один запуск удаляется только один небольшой пакет.
const PROCESSED_OPERATIONS_RETENTION_DAYS = 30;
const PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE = 1000;
async function cleanupExpiredProcessedOperations() {
    const startedAt = Date.now();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockResult = await client.query(
            'SELECT pg_try_advisory_xact_lock(72419032) AS locked'
        );
        if (!lockResult.rows[0]?.locked) {
            await client.query('COMMIT');
            console.info(
                'Очистка ключей идемпотентности пропущена: другой запуск уже выполняется',
                { durationMs: Date.now() - startedAt }
            );
            return 0;
        }
        const result = await client.query(
            `WITH expired AS (
                SELECT user_id, operation_id
                FROM processed_operations
                WHERE created_at < NOW() - ($1::integer * INTERVAL '1 day')
                ORDER BY created_at, user_id, operation_id
                LIMIT $2
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM processed_operations AS operations
            USING expired
            WHERE operations.user_id = expired.user_id
              AND operations.operation_id = expired.operation_id`,
            [
                PROCESSED_OPERATIONS_RETENTION_DAYS,
                PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE
            ]
        );
        await client.query('COMMIT');
        console.info(
            'Очистка ключей идемпотентности завершена',
            {
                deletedCount: result.rowCount,
                batchLimit: PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE,
                retentionDays: PROCESSED_OPERATIONS_RETENTION_DAYS,
                durationMs: Date.now() - startedAt
            }
        );
        return result.rowCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error(
                'Ошибка отката очистки ключей идемпотентности:',
                rollbackError.message
            );
        }
        console.error(
            'Очистка ключей идемпотентности завершилась ошибкой',
            { durationMs: Date.now() - startedAt, error: error.message }
        );
        throw error;
    } finally {
        client.release();
    }
}
// Удаляем истёкшие сессии небольшими пакетами, не блокируя активные запросы.
const AUTH_SESSION_CLEANUP_BATCH_SIZE = 1000;
async function cleanupExpiredAuthSessions() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockResult = await client.query(
            'SELECT pg_try_advisory_xact_lock(72419034) AS locked'
        );
        if (!lockResult.rows[0]?.locked) {
            await client.query('COMMIT');
            return 0;
        }
        const result = await client.query(
            "WITH expired AS (SELECT id FROM auth_sessions WHERE expires_at <= NOW() ORDER BY expires_at, id LIMIT $1 FOR UPDATE SKIP LOCKED) DELETE FROM auth_sessions AS sessions USING expired WHERE sessions.id = expired.id RETURNING sessions.id",
            [AUTH_SESSION_CLEANUP_BATCH_SIZE]
        );
        await client.query('COMMIT');
        if (result.rowCount > 0) {
            console.info('Удалены истёкшие сессии авторизации:', result.rowCount);
        }
        return result.rowCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки сессий:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
}
// ============================================
// ОЧИСТКА УСТАРЕВШИХ ЗАПИСЕЙ RATE LIMITS
// ============================================
async function cleanupExpiredRateLimits() {
    const results = await Promise.all([
        pool.query(
            `DELETE FROM api_rate_limits
             WHERE window_started_at < NOW() - INTERVAL '24 hours'`
        ),
        pool.query(
            `DELETE FROM api_ip_rate_limits
             WHERE window_started_at < NOW() - INTERVAL '24 hours'`
        )
    ]);
    const deletedCount = results.reduce(
        (sum, result) => sum + result.rowCount,
        0
    );
    if (deletedCount > 0) {
        console.log('Удалено устаревших записей лимитов:', deletedCount);
    }
}
// ============================================
// ЗАПУСК СЕРВЕРА ПОСЛЕ ПРОВЕРКИ POSTGRESQL
// ============================================
async function startServer() {
    try {
 await initializeDatabase();

// Первоначальная очистка при запуске
await cleanupExpiredRateLimits();
await cleanupExpiredParkingHistory();
await cleanupExpiredParkingChanges();
await cleanupExpiredProcessedOperations();
await cleanupExpiredAuthSessions();

// Очистка лимитов каждые 6 часов
const rateLimitCleanupTimer = setInterval(() => {
    cleanupExpiredRateLimits().catch(error => {
        console.error('Ошибка очистки лимитов:', error.message);
    });
}, 6 * 60 * 60 * 1000);

rateLimitCleanupTimer.unref();

// Очистка истории каждые 24 часа
const parkingHistoryCleanupTimer = setInterval(() => {
    cleanupExpiredParkingHistory().catch(error => {
        console.error('Ошибка очистки истории парковок:', error.message);
    });
}, 24 * 60 * 60 * 1000);

parkingHistoryCleanupTimer.unref();

// Очистка журнала изменений каждые 24 часа, если задан срок хранения.
const parkingChangesCleanupTimer = setInterval(() => {
    cleanupExpiredParkingChanges().catch(error => {
        console.error('Ошибка очистки журнала изменений парковок:', error.message);
    });
}, 24 * 60 * 60 * 1000);

parkingChangesCleanupTimer.unref();

// Очистка ключей идемпотентности занятости каждый час.
// Один запуск удаляет не более 1000 записей.
const processedOperationsCleanupTimer = setInterval(() => {
    cleanupExpiredProcessedOperations().catch(error => {
        console.error('Ошибка очистки операций занятости:', error.message);
    });
}, 60 * 60 * 1000);

processedOperationsCleanupTimer.unref();
// Очистка истёкших сессий авторизации каждый час.
const authSessionCleanupTimer = setInterval(() => {
    cleanupExpiredAuthSessions().catch(error => {
        console.error('Ошибка очистки истёкших сессий:', error.message);
    });
}, 60 * 60 * 1000);
authSessionCleanupTimer.unref();

app.listen(PORT, '0.0.0.0', () => {
            console.log(
                `Park Near API запущен на порту ${PORT}`
            );
        });
    } catch (error) {
        console.error(
            'Сервер не запущен: PostgreSQL недоступен:',
            error.message
        );

        process.exit(1);
    }
}
if (require.main === module) {
    startServer();
}

module.exports = {
    app,
    initializeDatabase,
    cleanupExpiredProcessedOperations,
    cleanupExpiredParkingHistory,
    cleanupExpiredAuthSessions,
    pool
};
 THEN
                RETURN timestamp_text::numeric < cutoff_ms;
            END IF;
            BEGIN
                RETURN EXTRACT(EPOCH FROM timestamp_text::timestamptz) * 1000 < cutoff_ms;
            EXCEPTION WHEN OTHERS THEN
                RETURN FALSE;
            END;
        END;
        $parknear_history_expiry$ LANGUAGE plpgsql STABLE
        `,
        `
        CREATE TABLE IF NOT EXISTS parkings (
            id TEXT PRIMARY KEY,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
         `
        CREATE TABLE IF NOT EXISTS parking_changes (
            id BIGSERIAL PRIMARY KEY,
            parking_id TEXT NOT NULL,
            operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
            data JSONB,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_changes_retention (
            id SMALLINT PRIMARY KEY CHECK (id = 1),
            min_available_cursor BIGINT NOT NULL DEFAULT 0,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        INSERT INTO parking_changes_retention (id, min_available_cursor)
        VALUES (1, 0)
        ON CONFLICT (id) DO NOTHING
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_changes_created_id
        ON parking_changes (created_at, id)
        `,
        `
        CREATE OR REPLACE FUNCTION parknear_lock_parking_changes()
        RETURNS TRIGGER AS $parknear_lock$
        BEGIN
            PERFORM pg_advisory_xact_lock(72419031);
            RETURN NULL;
        END;
        $parknear_lock$ LANGUAGE plpgsql
        `,
        `
        DROP TRIGGER IF EXISTS trg_parknear_parking_changes_lock ON parkings
        `,
        `
        CREATE TRIGGER trg_parknear_parking_changes_lock
        BEFORE INSERT OR UPDATE OR DELETE ON parkings
        FOR EACH STATEMENT EXECUTE FUNCTION parknear_lock_parking_changes()
        `,
        `
        CREATE OR REPLACE FUNCTION parknear_log_parking_change()
        RETURNS TRIGGER AS $parknear$
        BEGIN
            IF TG_OP = 'DELETE' THEN
                INSERT INTO parking_changes (parking_id, operation, data)
                VALUES (OLD.id, 'delete', NULL);
                RETURN OLD;
            END IF;
            IF TG_OP = 'UPDATE' AND
               (OLD.data - 'views') IS NOT DISTINCT FROM (NEW.data - 'views') THEN
                RETURN NEW;
            END IF;
            INSERT INTO parking_changes (parking_id, operation, data)
            VALUES (NEW.id, 'upsert', NEW.data);
            RETURN NEW;
        END;
        $parknear$ LANGUAGE plpgsql
        `,
        `
        DROP TRIGGER IF EXISTS trg_parknear_parking_changes ON parkings
        `,
        `
        CREATE TRIGGER trg_parknear_parking_changes
        AFTER INSERT OR UPDATE OR DELETE ON parkings
        FOR EACH ROW EXECUTE FUNCTION parknear_log_parking_change()
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_confirmations (
            parking_id TEXT NOT NULL,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (parking_id, user_id)
        )
        `,
         `
        CREATE TABLE IF NOT EXISTS api_rate_limits (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            request_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, action)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS api_ip_rate_limits (
            ip_hash TEXT NOT NULL,
            action TEXT NOT NULL,
            window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            request_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (ip_hash, action)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_moderation (
            id TEXT PRIMARY KEY,
            parking_id TEXT,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            action TEXT NOT NULL
                CHECK (action IN ('create', 'update', 'delete')),
            proposed_data JSONB NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
            reviewed_by TEXT
                REFERENCES users(id) ON DELETE SET NULL,
            review_comment TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            reviewed_at TIMESTAMPTZ
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_moderation_queue
        ON parking_moderation (status, created_at)
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_moderation_user
        ON parking_moderation (user_id, created_at)
        `,
         `
        CREATE TABLE IF NOT EXISTS processed_operations (
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            operation_id TEXT NOT NULL,
            operation_type TEXT NOT NULL,
            response JSONB,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, operation_id)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_sessions (
            id TEXT PRIMARY KEY,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        
        `
        CREATE TABLE IF NOT EXISTS xp_events (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            event_key TEXT NOT NULL,
            event_type TEXT NOT NULL,
            xp INTEGER NOT NULL CHECK (xp > 0),
            parking_id TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (user_id, event_key)
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_xp_events_user
        ON xp_events (user_id, created_at DESC)
        `,
        `
        CREATE TABLE IF NOT EXISTS favorites (
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            parking_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, parking_id)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parkings_city
        ON parkings ((data->>'city'))
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_sessions_user
        ON parking_sessions ((data->>'userId'))
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_favorites_user
        ON favorites (user_id)
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
        ON push_subscriptions (user_id)
        `
    ];
       let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        for (const statement of statements) {
            await client.query(statement);
        }
        await client.query('COMMIT');
        console.log('Структура PostgreSQL проверена и подготовлена');
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката подготовки PostgreSQL:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка подготовки PostgreSQL:',
            error.message
        );
        throw error;
        } finally {
        if (client) {
            client.release();
        }
    }

    // Строим индекс конкурентно, чтобы не блокировать INSERT/UPDATE/DELETE
    // в processed_operations на время создания индекса.
    const indexClient = await pool.connect();
    try {
        await indexClient.query('SELECT pg_advisory_lock(72419033)');
        const processedOperationsIndex = await indexClient.query(
            `SELECT
                index_relation.relkind,
                index_state.indisvalid,
                index_state.indisready,
                table_relation.relname AS table_name
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace
               ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state
               ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation
               ON table_relation.oid = index_state.indrelid
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_processed_operations_created'`
        );
        if (processedOperationsIndex.rows.length > 0) {
            const existingIndex = processedOperationsIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error(
                    'Имя idx_processed_operations_created занято не индексом'
                );
            }
            if (
                !existingIndex.indisvalid ||
                !existingIndex.indisready ||
                existingIndex.table_name !== 'processed_operations'
            ) {
                await indexClient.query(
                    'DROP INDEX CONCURRENTLY IF EXISTS idx_processed_operations_created'
                );
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS
                idx_processed_operations_created
             ON processed_operations (created_at, user_id, operation_id)`
        );
        // Новый индекс покрывает все типы операций, поэтому старый частичный
        // индекс для occupancy больше не нужен.
        await indexClient.query(
            'DROP INDEX CONCURRENTLY IF EXISTS idx_processed_operations_occupancy_created'
        );
        // CREATE INDEX CONCURRENTLY can leave an INVALID index after a failure.
        // IF NOT EXISTS would then silently skip rebuilding it on the next startup.
        const cityIndex = await indexClient.query(
            `SELECT index_relation.relkind, index_state.indisvalid,
                    index_state.indisready, table_relation.relname AS table_name
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace
               ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state
               ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation
               ON table_relation.oid = index_state.indrelid
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_parkings_city_normalized'`
        );
        if (cityIndex.rows.length > 0) {
            const existingIndex = cityIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error('Имя idx_parkings_city_normalized занято не индексом');
            }
            if (!existingIndex.indisvalid || !existingIndex.indisready || existingIndex.table_name !== 'parkings') {
                await indexClient.query('DROP INDEX CONCURRENTLY IF EXISTS idx_parkings_city_normalized');
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_parkings_city_normalized
             ON parkings ((LOWER(TRIM(data->>'city'))))`
        );
                const activeParkingIndex = await indexClient.query(
            `SELECT
                index_relation.relkind,
                index_namespace.nspname AS index_schema,
                index_state.indisvalid,
                index_state.indisready,
                table_relation.relname AS table_name,
                table_namespace.nspname AS table_schema
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace
               ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state
               ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation
               ON table_relation.oid = index_state.indrelid
             LEFT JOIN pg_namespace AS table_namespace
               ON table_namespace.oid = table_relation.relnamespace
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_parking_sessions_active_parking'`
        );
        if (activeParkingIndex.rows.length > 0) {
            const existingIndex = activeParkingIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error(
                    'Имя idx_parking_sessions_active_parking занято не индексом'
                );
            }
            const isExpectedIndex =
                existingIndex.table_schema === existingIndex.index_schema &&
                existingIndex.table_name === 'parking_sessions';
            if (
                !existingIndex.indisvalid ||
                !existingIndex.indisready ||
                !isExpectedIndex
            ) {
                await indexClient.query(
                    'DROP INDEX CONCURRENTLY IF EXISTS idx_parking_sessions_active_parking'
                );
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS
                idx_parking_sessions_active_parking
             ON parking_sessions ((data->>'parkingId'))
             WHERE data->>'active' = 'true'`
        );
    } finally {
        try {
            await indexClient.query('SELECT pg_advisory_unlock(72419033)');
        } finally {
            indexClient.release();
        }
    }
}
const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
// ============================================
// НАСТРОЙКИ WEB PUSH / VAPID
// ============================================
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT;
const isWebPushConfigured = Boolean(
    VAPID_PUBLIC_KEY &&
    VAPID_PRIVATE_KEY &&
    VAPID_SUBJECT
);
if (isWebPushConfigured) {
    webpush.setVapidDetails(
        VAPID_SUBJECT,
        VAPID_PUBLIC_KEY,
        VAPID_PRIVATE_KEY
    );
    console.log('Web Push / VAPID настроен');
} else {
    console.warn('Web Push не настроен: проверь VAPID-переменные окружения');
}
// ============================================
// SSRF: ПРОВЕРКА PUSH-ENDPOINT
// ============================================
const blockedPushAddresses = new net.BlockList();

[
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
].forEach(([address, prefix]) => {
    blockedPushAddresses.addSubnet(address, prefix, 'ipv4');
});

[
    ['::', 128],
    ['::1', 128],
    ['::ffff:0:0', 96],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
    ['2001:db8::', 32]
].forEach(([address, prefix]) => {
    blockedPushAddresses.addSubnet(address, prefix, 'ipv6');
});

async function isSafePushEndpoint(endpoint) {
    try {
        const url = new URL(endpoint);
        if (
            url.protocol !== 'https:' ||
            url.port && url.port !== '443' ||
            url.username ||
            url.password ||
            !url.hostname
        ) return false;
        const hostname = url.hostname.replace(/^\[|\]$/g, '');
        if (
            hostname === 'localhost' ||
            hostname.endsWith('.localhost') ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.internal')
        ) return false;
        const addresses = net.isIP(hostname)
            ? [{ address: hostname, family: net.isIP(hostname) }]
            : await dns.lookup(hostname, {
                all: true,
                verbatim: true
            });
        if (!addresses.length) return false;
        return addresses.every(({ address, family }) =>
            (family === 4 || family === 6) &&
            !blockedPushAddresses.check(
                address,
                family === 4 ? 'ipv4' : 'ipv6'
            )
        );
    } catch (error) {
        return false;
    }
}
// ============================================
// ОТПРАВКА WEB PUSH ПОЛЬЗОВАТЕЛЮ
// ============================================
async function sendPushToUser(userId, payload) {
    if (!isWebPushConfigured || !userId) return;
    try {
        const result = await pool.query(
            `SELECT id, data
             FROM push_subscriptions
             WHERE user_id = $1`,
            [userId]
        );
        for (const row of result.rows) {
            const subscription = row.data?.subscription;
if (!subscription?.endpoint) continue;
if (!await isSafePushEndpoint(subscription.endpoint)) {
    console.error('Push отклонён: небезопасный endpoint');
    continue;
}
try {
    await webpush.sendNotification(
                    subscription,
                    JSON.stringify(payload)
                );
            } catch (error) {
                if (error.statusCode === 404 || error.statusCode === 410) {
                    await pool.query(
                        `DELETE FROM push_subscriptions
                         WHERE id = $1 AND user_id = $2`,
                        [row.id, userId]
                    );
                } else {
                    console.error(
                        'Ошибка отправки Web Push:',
                        error.statusCode || error.message
                    );
                }
            }
        }
    } catch (error) {
        console.error('Ошибка получения push-подписок:', error.message);
    }
}
// ============================================
// НАСТРОЙКИ
// ============================================
const ALLOWED_ORIGIN =
    process.env.ALLOWED_ORIGIN ||
    'https://andrey8128-jpg.github.io';
// ============================================
// CORS И JSON
// ============================================
app.use(cors({
    origin: ALLOWED_ORIGIN,
    methods: [
        'GET',
        'POST',
        'PATCH',
        'PUT',
        'DELETE',
        'OPTIONS'
    ],
    allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Idempotency-Key'
]
}));
app.use(express.json({
    limit: '100kb'
}));
// ============================================
// YANDEX ID — СОЗДАНИЕ ПОЛЬЗОВАТЕЛЯ И СЕССИИ
// ============================================
async function createYandexPostgresSession(yandexProfile) {
    const yandexId = String(yandexProfile.id || '');
    if (!/^\d+$/.test(yandexId)) {
        throw new Error('Некорректный ID пользователя Яндекса');
    }
    const userId = `ya_${yandexId}`;
    const now = Date.now();
    const user = {
        id: userId,
        yandexId,
        authProvider: 'yandex',
        username: yandexProfile.login || `yandex_${yandexId}`,
        firstName:
            yandexProfile.first_name ||
            yandexProfile.display_name ||
            yandexProfile.login ||
            'Пользователь',
        lastName: yandexProfile.last_name || '',
        photoUrl: yandexProfile.is_avatar_empty
            ? ''
            : yandexProfile.default_avatar_id
                ? `https://avatars.yandex.net/get-yapic/${encodeURIComponent(yandexProfile.default_avatar_id)}/islands-200`
                : '',
        email: yandexProfile.default_email || '',
        isGuest: false,
        lastActive: now
    };
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256')
        .update(sessionToken)
        .digest('hex');
    const sessionId = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const initialStats = {
        registeredAt: now,
        lastActive: now,
        parkingsCreated: 0,
        parkingsUpdated: 0,
        confirmations: 0,
        views: 0,
        favorites: 0,
        activeDates: [new Date().toISOString().split('T')[0]]
    };
        let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query(
            `INSERT INTO users (id, data)
             VALUES ($1, $2::jsonb)
             ON CONFLICT (id)
             DO UPDATE SET data =
                COALESCE(users.data, '{}'::jsonb)
                || EXCLUDED.data
                || jsonb_build_object(
                    'stats',
                    COALESCE(
                        users.data->'stats',
                        EXCLUDED.data->'stats'
                    )
                )`,
            [
                userId,
                JSON.stringify({
                    ...user,
                    stats: initialStats
                })
            ]
        );
        await client.query(
            `INSERT INTO auth_sessions
                (id, user_id, token_hash, expires_at)
             VALUES ($1, $2, $3, $4)`,
            [sessionId, userId, tokenHash, expiresAt]
        );
        await client.query('DELETE FROM auth_sessions WHERE expires_at <= NOW()');
        await client.query('COMMIT');
        return {
            sessionToken,
            user,
            expiresAt: expiresAt.toISOString()
        };
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката создания пользователя:',
                    rollbackError
                );
            }
        }
        throw error;
        } finally {
        if (client) {
            client.release();
        }
    }
}
const yandexStartRateLimiter = createIpRateLimiter(
    'yandex_start',
    10,
    15 * 60 * 1000
);
const yandexCompleteRateLimiter = createIpRateLimiter(
    'yandex_complete',
    10,
    15 * 60 * 1000
);
const parkingListRateLimiter = createIpRateLimiter(
    'parking_list',
    60,
    15 * 60 * 1000
);
const parkingDetailsRateLimiter = createIpRateLimiter(
    'parking_details',
    120,
    15 * 60 * 1000
);
// ============================================
// YANDEX ID — НАЧАЛО АВТОРИЗАЦИИ
// ============================================
app.get('/auth/yandex', yandexStartRateLimiter, async (req, res) => {
    try {
        const clientId = process.env.YANDEX_CLIENT_ID;
        const redirectUri = process.env.YANDEX_REDIRECT_URI;
        if (!clientId || !redirectUri) {
            return res.status(503).send('Яндекс ID не настроен на сервере');
        }
        const state = crypto.randomBytes(32).toString('hex');
        const verifier = crypto.randomBytes(48).toString('base64url');
        const challenge = crypto
            .createHash('sha256')
            .update(verifier)
            .digest('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
        await pool.query(
            `INSERT INTO login_tokens (token, data)
             VALUES ($1, $2::jsonb)`,
            [
                state,
                JSON.stringify({
                    provider: 'yandex',
                    verifier,
                    expiresAt: Date.now() + 10 * 60 * 1000
                })
            ]
        );
        const params = new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: redirectUri,
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256'
        });
        return res.redirect(
            `https://oauth.yandex.ru/authorize?${params.toString()}`
        );
    } catch (error) {
        console.error('Ошибка начала авторизации Яндекс:', error.message);
        return res.status(500).send('Не удалось начать вход через Яндекс');
    }
});
// ============================================
// YANDEX ID — CALLBACK
// ============================================
app.get('/auth/yandex/callback', async (req, res) => {
    const frontendUrl = (
    process.env.FRONTEND_URL ||
    'https://andrey8128-jpg.github.io/Park_Near'
).replace(/\/+$/, '');

    try {
        const { code, state, error } = req.query;
        if (error) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=access_denied`
            );
        }
        if (
            typeof code !== 'string' ||
            typeof state !== 'string'
        ) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=invalid_callback`
            );
        }
        // Получаем и одновременно удаляем одноразовый state.
        const stateResult = await pool.query(
            `DELETE FROM login_tokens
             WHERE token = $1
             RETURNING data`,
            [state]
        );
        if (stateResult.rows.length === 0) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=invalid_state`
            );
        }
        const stateData = stateResult.rows[0].data;
        if (
            stateData.provider !== 'yandex' ||
            Number(stateData.expiresAt) < Date.now()
        ) {
            return res.redirect(
                `${frontendUrl}/?yandex_error=expired_state`
            );
        }
        const clientId = process.env.YANDEX_CLIENT_ID;
        const clientSecret = process.env.YANDEX_CLIENT_SECRET;
        const redirectUri = process.env.YANDEX_REDIRECT_URI;
        if (!clientId || !clientSecret || !redirectUri) {
            throw new Error('Не настроены переменные Яндекс OAuth');
        }
        // Обмениваем код авторизации на OAuth-токен.
        const tokenResponse = await fetch(
            'https://oauth.yandex.ru/token',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    client_id: clientId,
                    client_secret: clientSecret,
                    redirect_uri: redirectUri,
                    code_verifier: stateData.verifier
                })
            }
        );
        const tokenData = await tokenResponse.json();

if (!tokenResponse.ok || !tokenData.access_token) {
    console.error('Ошибка обмена кода Яндекс:', {
        httpStatus: tokenResponse.status,
        error: typeof tokenData.error === 'string'
            ? tokenData.error
            : 'unknown',
        errorDescription:
            typeof tokenData.error_description === 'string'
                ? tokenData.error_description
                : ''
    });
    throw new Error('Яндекс не выдал токен авторизации');
}
        // Получаем подтверждённый профиль пользователя.
        const profileResponse = await fetch(
            'https://login.yandex.ru/info?format=json',
            {
                headers: {
                    'Authorization': `OAuth ${tokenData.access_token}`
                }
            }
        );
        const yandexProfile = await profileResponse.json();
        if (
            !profileResponse.ok ||
            !yandexProfile.id ||
            String(yandexProfile.client_id) !== String(clientId)
        ) {
            throw new Error('Не удалось подтвердить профиль Яндекса');
        }
        const session = await createYandexPostgresSession(yandexProfile);
        // Создаём короткоживущий одноразовый код передачи сессии
        // на frontend. Сам sessionToken не помещается в URL.
        const handoffCode = crypto.randomBytes(32).toString('hex');
        await pool.query(
            `INSERT INTO login_tokens (token, data)
             VALUES ($1, $2::jsonb)`,
            [
                handoffCode,
                JSON.stringify({
                    provider: 'yandex_handoff',
                    sessionToken: session.sessionToken,
                    user: session.user,
                    expiresAt: Date.now() + 2 * 60 * 1000
                })
            ]
        );
        return res.redirect(
            `${frontendUrl}/?yandex_code=${handoffCode}`
        );
    } catch (error) {
        console.error('Ошибка авторизации Яндекс:', error.message);
        return res.redirect(
            `${frontendUrl}/?yandex_error=server_error`
        );
    }
});
// ============================================
// YANDEX ID — ОБМЕН ОДНОРАЗОВОГО КОДА НА СЕССИЮ
// ============================================
app.post('/auth/yandex/complete', yandexCompleteRateLimiter, async (req, res) => {
    try {
        const handoffCode = req.body?.code;
        if (
            typeof handoffCode !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(handoffCode)
        ) {
            return res.status(400).json({
                success: false,
                error: 'Некорректный код авторизации'
            });
        }
        const result = await pool.query(
            `DELETE FROM login_tokens
             WHERE token = $1
             RETURNING data`,
            [handoffCode]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                error: 'Код авторизации уже использован или истёк'
            });
        }
        const data = result.rows[0].data;
        if (
            data.provider !== 'yandex_handoff' ||
            Number(data.expiresAt) < Date.now() ||
            !data.sessionToken ||
            !data.user
        ) {
            return res.status(401).json({
                success: false,
                error: 'Код авторизации недействителен'
            });
        }
        return res.json({
            success: true,
            sessionToken: data.sessionToken,
            user: data.user,
            expiresAt: new Date(
                Date.now() + 30 * 24 * 60 * 60 * 1000
            ).toISOString()
        });
    } catch (error) {
        console.error('Ошибка завершения входа Яндекс:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось завершить вход через Яндекс'
        });
    }
});
// ============================================
// ПРОВЕРКА СЕССИИ PARK NEAR
// ============================================
async function requireAuth(req, res, next) {
    try {
        const authorization = req.headers.authorization || '';
        const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);

        if (!match) {
            return res.status(401).json({
                success: false,
                error: 'Требуется авторизация'
            });
        }
        const tokenHash = crypto
            .createHash('sha256')
            .update(match[1])
            .digest('hex');

       const result = await pool.query(
            `SELECT
                s.id AS session_id,
                u.id AS user_id,
                u.data AS user_data,
                u.role AS user_role
             FROM auth_sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $1
           AND s.expires_at > NOW()
         LIMIT 1`,
        [tokenHash]
);
        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                error: 'Сессия истекла или недействительна'
            });
        }
req.authUser = {
    ...result.rows[0].user_data,
    id: result.rows[0].user_id,
    role: result.rows[0].user_role
};
        req.authSessionId = result.rows[0].session_id;
        next();
    } catch (error) {
        console.error('Ошибка проверки сессии:', error.message);

        return res.status(500).json({
            success: false,
            error: 'Ошибка проверки авторизации'
        });
    }
}
function createUserRateLimiter(action, limit, windowMs) {
    return async (req, res, next) => {
        try {
            const result = await pool.query(
                `INSERT INTO api_rate_limits
                    (user_id, action, window_started_at, request_count)
                 VALUES ($1, $2, NOW(), 1)
                 ON CONFLICT (user_id, action) DO UPDATE SET
                    window_started_at = CASE
                        WHEN api_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN NOW()
                        ELSE api_rate_limits.window_started_at
                    END,
                    request_count = CASE
                        WHEN api_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN 1
                        ELSE api_rate_limits.request_count + 1
                    END
                 RETURNING request_count, window_started_at`,
                [String(req.authUser.id), action, windowMs]
            );
            const row = result.rows[0];
            if (row.request_count > limit) {
                const retryAfter = Math.max(
                    1,
                    Math.ceil(
                        (new Date(row.window_started_at).getTime() + windowMs - Date.now()) / 1000
                    )
                );
                res.set('Retry-After', String(retryAfter));
                return res.status(429).json({
                    success: false,
                    error: 'Слишком много запросов. Попробуйте позже.',
                    retryAfter
                });
            }
            next();
        } catch (error) {
            console.error('Ошибка ограничения запросов:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Сервис временно недоступен'
            });
        }
    };
}
function createIpRateLimiter(action, limit, windowMs) {
    return async (req, res, next) => {
        try {
            if (!req.ip) {
                return res.status(503).json({
                    success: false,
                    error: 'Не удалось определить IP-адрес'
                });
            }
            const ipHash = crypto
                .createHash('sha256')
                .update(req.ip)
                .digest('hex');
            const result = await pool.query(
                `INSERT INTO api_ip_rate_limits
                    (ip_hash, action, window_started_at, request_count)
                 VALUES ($1, $2, NOW(), 1)
                 ON CONFLICT (ip_hash, action) DO UPDATE SET
                    window_started_at = CASE
                        WHEN api_ip_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN NOW()
                        ELSE api_ip_rate_limits.window_started_at
                    END,
                    request_count = CASE
                        WHEN api_ip_rate_limits.window_started_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                        THEN 1
                        ELSE api_ip_rate_limits.request_count + 1
                    END
                 RETURNING request_count, window_started_at`,
                [ipHash, action, windowMs]
            );
            const row = result.rows[0];
            if (row.request_count > limit) {
                const retryAfter = Math.max(
                    1,
                    Math.ceil(
                        (new Date(row.window_started_at).getTime() + windowMs - Date.now()) / 1000
                    )
                );
                res.set('Retry-After', String(retryAfter));
                return res.status(429).json({
                    success: false,
                    error: 'Слишком много запросов. Попробуйте позже.',
                    retryAfter
                });
            }
            next();
        } catch (error) {
            console.error('Ошибка IP-лимитера:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Сервис временно недоступен'
            });
        }
    };
}
const guestRateLimiter = createIpRateLimiter(
    'guest_session',
    5,
    15 * 60 * 1000
);
const parkingHistoryRateLimiter = createIpRateLimiter(
    'parking_history',
    60,
    15 * 60 * 1000
);
const confirmRateLimiter = createUserRateLimiter(
    'parking_confirm',
    10,
    15 * 60 * 1000
);
const parkingCreateRateLimiter = createUserRateLimiter(
    'parking_create',
    15,
    60 * 60 * 1000
);
const pushSubscriptionRateLimiter = createUserRateLimiter(
    'push_subscription',
    10,
    15 * 60 * 1000
);
const userHistoryRateLimiter = createUserRateLimiter(
    'user_history',
    30,
    15 * 60 * 1000
);
const favoriteMutationRateLimiter = createUserRateLimiter(
    'favorite_mutation',
    30,
    15 * 60 * 1000
);
const profileUpdateRateLimiter = createUserRateLimiter(
    'profile_update',
    20,
    15 * 60 * 1000
);
const accountDeleteRateLimiter = createUserRateLimiter(
    'account_delete',
    3,
    15 * 60 * 1000
);
const pushSubscriptionDeleteRateLimiter = createUserRateLimiter(
    'push_subscription_delete',
    10,
    15 * 60 * 1000
);
const parkingSessionMutationRateLimiter = createUserRateLimiter(
    'parking_session_mutation',
    20,
    15 * 60 * 1000
);
const occupancyUpdateRateLimiter = createUserRateLimiter(
    'occupancy_update',
    30,
    15 * 60 * 1000
);
const parkingManagementRateLimiter = createUserRateLimiter(
    'parking_management',
    20,
    15 * 60 * 1000
);
const moderationActionRateLimiter = createUserRateLimiter(
    'moderation_action',
    20,
    15 * 60 * 1000
);
// ============================================
// ЗАПРЕТ ОПЕРАЦИЙ ДЛЯ ГОСТЕЙ
// ============================================
function requireRegisteredUser(req, res, next) {
    if (
        req.authUser?.isGuest === true ||
        String(req.authUser?.id || '').startsWith('guest_')
    ) {
        return res.status(403).json({
            success: false,
            error: 'Для этой операции необходимо зарегистрироваться'
        });
    }
    next();
}
// ============================================
// ПРОВЕРКА РОЛЕЙ ПОЛЬЗОВАТЕЛЕЙ
// ============================================
function requireRole(...allowedRoles) {
    return (req, res, next) => {
        const userRole = req.authUser?.role;

        if (!userRole || !allowedRoles.includes(userRole)) {
            return res.status(403).json({
                success: false,
                error: 'Недостаточно прав для выполнения операции'
            });
        }
        next();
    };
}
function requireModeratorAccount(req, res, next) {
    const moderatorId = String(
        process.env.PARKNEAR_MODERATOR_USER_ID || ''
    ).trim();
    const currentUserId = String(
        req.authUser?.id || ''
    ).trim();
    const currentUserRole = req.authUser?.role;
    if (
        !moderatorId ||
        currentUserId !== moderatorId ||
        !['moderator', 'admin'].includes(currentUserRole)
    ) {
        return res.status(403).json({
            success: false,
            error: 'Недостаточно прав для выполнения операции'
        });
    }
    next();
}
 // ============================================
 // ПОЛУЧЕНИЕ ОЧЕРЕДИ РУЧНОЙ МОДЕРАЦИИ
 // ============================================
app.get(
    '/api/moderation/queue',
    requireAuth,
    requireModeratorAccount,
    async (req, res) => {
        try {
            const requestedLimit = Number.parseInt(
                req.query.limit,
                10
            );
            const requestedOffset = Number.parseInt(
                req.query.offset,
                10
            );
            const limit =
                Number.isInteger(requestedLimit) &&
                requestedLimit > 0
                    ? Math.min(requestedLimit, 100)
                    : 30;
            const offset =
                Number.isInteger(requestedOffset) &&
                requestedOffset >= 0
                    ? requestedOffset
                    : 0;
            const result = await pool.query(
                `SELECT
                    m.id,
                    m.parking_id,
                    m.user_id,
                    m.action,
                    m.proposed_data,
                    m.status,
                    m.review_comment,
                    m.created_at,
                    u.data AS user_data
                 FROM parking_moderation m
                 LEFT JOIN users u ON u.id = m.user_id
                 WHERE m.status = 'pending'
                 ORDER BY m.created_at ASC
                 LIMIT $1 OFFSET $2`,
                [limit, offset]
            );
            const items = result.rows.map(row => {
                const userData = row.user_data || {};
                return {
                    id: row.id,
                    parkingId: row.parking_id,
                    userId: row.user_id,
                    action: row.action,
                    proposedData: row.proposed_data,
                    status: row.status,
                    reviewComment: row.review_comment,
                    createdAt: row.created_at,
                    author: {
                        firstName: userData.firstName || '',
                        username: userData.username || ''
                    }
                };
            });
            return res.json({
                success: true,
                count: items.length,
                limit,
                offset,
                items
            });
        } catch (error) {
            console.error(
                'Ошибка получения очереди модерации:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось получить очередь модерации'
            });
        }
    }
);
// ============================================
// РЕДАКТИРОВАНИЕ ЗАЯВКИ МОДЕРАТОРОМ
// ============================================
app.patch(
    '/api/moderation/:id',
    requireAuth,
    requireModeratorAccount,
    moderationActionRateLimiter,
    async (req, res) => {
        let client;
        try {
            const moderationId = String(req.params.id || '').trim();
            const body = req.body;
            if (!moderationId) {
                return res.status(400).json({
                    success: false,
                    error: 'Некорректные данные заявки'
                });
            }
            const validation = validateModerationEditBody(body);
            if (validation.error) {
                return res.status(400).json({
                    success: false,
                    error: validation.error
                });
            }
            const updates = validation.updates;
            client = await pool.connect();
            await client.query('BEGIN');
            const result = await client.query(
                `SELECT id, action, proposed_data, status
                 FROM parking_moderation
                 WHERE id = $1
                 FOR UPDATE`,
                [moderationId]
            );
            if (result.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            const moderation = result.rows[0];
            if (
                moderation.status !== 'pending' ||
                moderation.action !== 'create'
            ) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Можно изменять только новые заявки на модерации'
                });
            }
            const currentData = moderation.proposed_data || {};
            const proposedData = {
                ...currentData,
                ...updates
            };
            if (validateModerationProposedData(proposedData)) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    success: false,
                    error: 'После изменений данные заявки не соответствуют требованиям парковки'
                });
            }
            const cleanKeyPart = value =>
                String(value || '')
                    .trim()
                    .replace(/[.#$\/\[\]]/g, '')
                    .replace(/\s+/g, '_')
                    .replace(/_+/g, '_')
                    .replace(/^_|_$/g, '');
            proposedData.groupId =
                cleanKeyPart(proposedData.city) ||
                'Неизвестный_город';
            proposedData.address = [
                proposedData.city,
                proposedData.street,
                proposedData.houseNumber
            ].filter(Boolean).join(', ');
            const now = Date.now();
            proposedData.lastUpdatedAt = now;
            proposedData.lastUpdatedBy =
                req.authUser.nickname ||
                req.authUser.firstName ||
                req.authUser.username ||
                'Модератор';
            proposedData.history = [
                ...(Array.isArray(currentData.history)
                    ? currentData.history
                    : []),
                {
                    action: 'moderator_edited',
                    timestamp: now,
                    userId: req.authUser.id,
                    username: req.authUser.username || ''
                }
            ];
            await client.query(
                `UPDATE parking_moderation
                 SET proposed_data = $2::jsonb
                 WHERE id = $1`,
                [
                    moderationId,
                    JSON.stringify(proposedData)
                ]
            );
            await client.query('COMMIT');
            return res.json({
                success: true,
                message: 'Данные заявки успешно исправлены',
                proposedData
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката редактирования заявки:',
                        rollbackError
                    );
                }
            }
            console.error(
                'Ошибка редактирования заявки модератором:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось исправить заявку'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    }
);
 // ============================================
 // ОДОБРЕНИЕ ЗАЯВКИ НА СОЗДАНИЕ ПАРКОВКИ
 // ============================================
app.post(
    '/api/moderation/:id/approve',
    requireAuth,
    requireModeratorAccount,
    moderationActionRateLimiter,
    async (req, res) => {
        let client;
        try {
            const moderationId = String(req.params.id || '').trim();
            const comment = String(req.body?.comment || '').trim();
            if (!moderationId) {
                return res.status(400).json({
                    success: false,
                    error: 'Не указан идентификатор заявки'
                });
            }
            if (comment.length > 1000) {
                return res.status(400).json({
                    success: false,
                    error: 'Комментарий не должен превышать 1000 символов'
                });
            }
            client = await pool.connect();
            await client.query('BEGIN');
            // Блокируем заявку от параллельной обработки
            const moderationResult = await client.query(
                `SELECT
                    id,
                    parking_id,
                    user_id,
                    action,
                    proposed_data,
                    status
                 FROM parking_moderation
                 WHERE id = $1
                 FOR UPDATE`,
                [moderationId]
            );
            if (moderationResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            const moderation = moderationResult.rows[0];
            if (moderation.status !== 'pending') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Заявка уже была обработана'
                });
            }
            // Пока реализуем публикацию новых парковок.
            // Редактирование и удаление требуют отдельных сценариев.
            if (moderation.action !== 'create') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Для этого типа заявки пока не реализована модерация'
                });
            }
            if (
                !moderation.parking_id ||
                !moderation.proposed_data ||
                typeof moderation.proposed_data !== 'object' ||
                Array.isArray(moderation.proposed_data)
            ) {
                await client.query('ROLLBACK');
                return res.status(422).json({
                    success: false,
                    error: 'Данные заявки некорректны'
                });
            }
            // Публикуем парковку.
            // Конфликт ID не должен перезаписывать существующую парковку.
            const parkingResult = await client.query(
                `INSERT INTO parkings (id, data)
                 VALUES ($1, $2::jsonb)
                 ON CONFLICT (id) DO NOTHING
                 RETURNING id`,
                [
                    moderation.parking_id,
                    JSON.stringify(moderation.proposed_data)
                ]
            );
            if (parkingResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Парковка с таким идентификатором уже существует'
                });
            }
// Засчитываем создание только после публикации парковки.
await client.query(
    `UPDATE users
     SET data = jsonb_set(
         COALESCE(data, '{}'::jsonb),
         '{stats}',
         COALESCE(data->'stats', '{}'::jsonb)
         || jsonb_build_object(
             'parkingsCreated',
             COALESCE(
                 (data #>> '{stats,parkingsCreated}')::integer,
                 0
             ) + 1
         ),
         true
     )
     WHERE id = $1`,
    [moderation.user_id]
);
await recordUserActivity(client, moderation.user_id);
// Переводим заявку в статус одобренной.
await client.query(
    `UPDATE parking_moderation
     SET status = 'approved',
         reviewed_by = $2,
         review_comment = $3,
         reviewed_at = NOW()
     WHERE id = $1
       AND status = 'pending'`,
    [
        moderationId,
        req.authUser.id,
        comment
    ]
);
// Фиксируем публикацию парковки и обработку заявки.
await client.query('COMMIT');
            await sendPushToUser(moderation.user_id, {
               title: 'Park Near',
               body: 'Ваша парковка одобрена и опубликована',
               tag: `moderation-approved-${moderationId}`,
                 data: {
               parkingId: moderation.parking_id
             }
           });
            return res.json({
                success: true,
                message: 'Заявка одобрена, парковка опубликована',
                parkingId: moderation.parking_id,
                moderationId
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката одобрения заявки:',
                        rollbackError
                    );
                }
            }
            console.error('Ошибка одобрения заявки:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось одобрить заявку'
            });
                } finally {
            if (client) client.release();
        }
    }
);
// ============================================
// ОТКЛОНЕНИЕ ЗАЯВКИ НА СОЗДАНИЕ ПАРКОВКИ
// ============================================
app.post(
    '/api/moderation/:id/reject',
    requireAuth,
    requireModeratorAccount,
    moderationActionRateLimiter,
    async (req, res) => {
        let client;
        try {
            const moderationId = String(req.params.id || '').trim();
            const comment = String(req.body?.comment || '').trim();
            if (!moderationId) {
                return res.status(400).json({
                    success: false,
                    error: 'Не указан идентификатор заявки'
                });
            }
            if (!comment) {
                return res.status(400).json({
                    success: false,
                    error: 'Укажи причину отклонения заявки'
                });
            }
            if (comment.length > 1000) {
                return res.status(400).json({
                    success: false,
                    error: 'Комментарий не должен превышать 1000 символов'
                });
            }
            client = await pool.connect();
            await client.query('BEGIN');
            const moderationResult = await client.query(
                `SELECT id, status, user_id
                  FROM parking_moderation
                  WHERE id = $1
                  FOR UPDATE`,
                [moderationId]
            );
            if (moderationResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            if (moderationResult.rows[0].status !== 'pending') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    error: 'Заявка уже была обработана'
                });
            }
            await client.query(
                `UPDATE parking_moderation
                 SET status = 'rejected',
                     reviewed_by = $2,
                     review_comment = $3,
                     reviewed_at = NOW()
                 WHERE id = $1`,
                [
                    moderationId,
                    req.authUser.id,
                    comment
                ]
            );
            await client.query('COMMIT');
            const moderation = moderationResult.rows[0];
            await sendPushToUser(moderation.user_id, {
                  title: 'Park Near',
                  body: `Ваша заявка отклонена. Причина: ${comment.slice(0, 300)}`,
                  tag: `moderation-rejected-${moderationId}`
       });
            return res.json({
                success: true,
                message: 'Заявка отклонена',
                moderationId
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката отклонения заявки:',
                        rollbackError
                    );
                }
            }
            console.error('Ошибка отклонения заявки:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось отклонить заявку'
            });
                } finally {
            if (client) client.release();
        }
    }
);
// ============================================
// WEB PUSH: ПОЛУЧЕНИЕ ПУБЛИЧНОГО VAPID-КЛЮЧА
// ============================================
app.get('/api/push/vapid-public-key', (req, res) => {
    if (!isWebPushConfigured) {
        return res.status(503).json({
            success: false,
            error: 'Web Push временно не настроен'
        });
    }

    return res.json({
        success: true,
        publicKey: VAPID_PUBLIC_KEY
    });
});
// ============================================
// WEB PUSH: СОХРАНЕНИЕ ПОДПИСКИ
// ============================================
app.post(
    '/api/push/subscriptions',
    requireAuth,
    pushSubscriptionRateLimiter,
    async (req, res) => {
    try {
        if (!isWebPushConfigured) {
            return res.status(503).json({
                success: false,
                error: 'Web Push не настроен на сервере'
            });
        }
        const subscription = req.body?.subscription;
        const p256dh = subscription?.keys?.p256dh;
const auth = subscription?.keys?.auth;
let endpointUrl = null;
try {
    endpointUrl = new URL(subscription?.endpoint);
} catch (error) {
    endpointUrl = null;
}
if (
    !subscription ||
    !endpointUrl ||
    endpointUrl.protocol !== 'https:' ||
    !endpointUrl.hostname ||
    endpointUrl.username ||
    endpointUrl.password ||
    (endpointUrl.port && endpointUrl.port !== '443') ||
    typeof p256dh !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(p256dh) ||
    Buffer.from(p256dh, 'base64url').length !== 65 ||
    typeof auth !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(auth) ||
    Buffer.from(auth, 'base64url').length !== 16
) {
            return res.status(400).json({
                success: false,
                error: 'Некорректная push-подписка'
            });
        }
        const id = crypto
            .createHash('sha256')
            .update(subscription.endpoint)
            .digest('hex');
        const data = {
            subscription,
            userAgent: String(req.headers['user-agent'] || ''),
            updatedAt: new Date().toISOString()
        };
        await pool.query(
            `INSERT INTO push_subscriptions (id, user_id, data)
             VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (id)
             DO UPDATE SET
                user_id = EXCLUDED.user_id,
                data = EXCLUDED.data`,
            [
                id,
                req.authUser.id,
                JSON.stringify(data)
            ]
        );
        return res.json({
            success: true
        });
    } catch (error) {
        console.error('Ошибка сохранения Web Push-подписки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось сохранить подписку'
        });
    }
});
// ============================================
// WEB PUSH: УДАЛЕНИЕ ПОДПИСКИ
// ============================================
app.delete('/api/push/subscriptions', requireAuth, pushSubscriptionDeleteRateLimiter, async (req, res) => {
    try {
        const endpoint = req.body?.endpoint;
        if (
            typeof endpoint !== 'string' ||
            !endpoint.startsWith('https://')
        ) {
            return res.status(400).json({
                success: false,
                error: 'Некорректный endpoint подписки'
            });
        }
        const id = crypto
            .createHash('sha256')
            .update(endpoint)
            .digest('hex');
        await pool.query(
            `DELETE FROM push_subscriptions
             WHERE id = $1 AND user_id = $2`,
            [id, req.authUser.id]
        );
        return res.json({
            success: true
        });
    } catch (error) {
        console.error('Ошибка удаления Web Push-подписки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить подписку'
        });
    }
});
// ============================================
// ПОЛУЧЕНИЕ ТЕКУЩЕГО ПОЛЬЗОВАТЕЛЯ
// ============================================
app.get('/auth/me', requireAuth, (req, res) => {
    const user = req.authUser;
    res.json({
        success: true,
        user: {
            id: user.id,
            role: user.role,
            username: user.username || 'user',
            firstName: user.firstName || 'Пользователь',
            photoUrl: user.photoUrl || '',
            isGuest: Boolean(user.isGuest)
        }
    });
});
// ============================================
// ПОЛУЧЕНИЕ ПРОФИЛЯ ИЗ POSTGRESQL
// ============================================
app.get('/api/users/me/profile', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT data FROM users WHERE id = $1',
            [req.authUser.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Пользователь не найден'
            });
        }
        const profileData = result.rows[0].data || {};
const allowedFields = [
    'nickname',
    'car',
    'cityPreferences',
    'parkingSettings',
    'homeAddresses',
    'stats'
];
const safeProfile = {};
for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(profileData, field)) {
        safeProfile[field] = profileData[field];
    }
}
return res.json({
    success: true,
    profile: safeProfile
});
    } catch (error) {
        console.error('Ошибка получения профиля:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить профиль'
        });
    }
});
// ============================================
// ОБНОВЛЕНИЕ ПРОФИЛЯ В POSTGRESQL
// ============================================
app.patch('/api/users/me/profile', requireAuth, profileUpdateRateLimiter, async (req, res) => {
    try {
        const allowedFields = [
            'nickname',
            'car',
            'cityPreferences',
            'parkingSettings',
            'homeAddresses'
        ];
        const isPlainObject = value =>
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value);
        const hasOnlyKeys = (value, allowedKeys) =>
            Object.keys(value).every(key => allowedKeys.includes(key));
        const isText = (value, maxLength, allowEmpty = false) =>
            typeof value === 'string' &&
            value.length <= maxLength &&
            (allowEmpty || value.trim().length > 0);
        const invalid = message => res.status(400).json({
            success: false,
            error: message
        });

        if (!isPlainObject(req.body)) {
            return invalid('Некорректный формат данных профиля');
        }
        if (!hasOnlyKeys(req.body, allowedFields)) {
            return invalid('Профиль содержит неизвестные поля');
        }

        const updates = {};
        for (const field of allowedFields) {
            if (Object.prototype.hasOwnProperty.call(req.body, field)) {
                updates[field] = req.body[field];
            }
        }
        if (Object.keys(updates).length === 0) {
            return invalid('Нет допустимых полей для обновления');
        }

        if (
            updates.nickname !== undefined &&
            !isText(updates.nickname, 40, true)
        ) {
            return invalid('Некорректный никнейм');
        }

        if (updates.car !== undefined) {
            const car = updates.car;
            const carFields = ['brand', 'model', 'color', 'plate'];
            if (!isPlainObject(car) || !hasOnlyKeys(car, carFields)) {
                return invalid('Некорректные данные автомобиля');
            }
            if (Object.keys(car).length > 0) {
                if (
                    !isText(car.brand, 80) ||
                    !isText(car.model, 100)
                ) {
                    return invalid('У автомобиля должны быть указаны марка и модель');
                }
                if (
                    car.color !== undefined &&
                    car.color !== null &&
                    !isText(car.color, 40, true)
                ) {
                    return invalid('Некорректный цвет автомобиля');
                }
                if (
                    car.plate !== undefined &&
                    car.plate !== null &&
                    !isText(car.plate, 20, true)
                ) {
                    return invalid('Некорректный номер автомобиля');
                }
            }
        }

        if (updates.cityPreferences !== undefined) {
            const preferences = updates.cityPreferences;
            if (
                !isPlainObject(preferences) ||
                !hasOnlyKeys(preferences, ['region', 'city']) ||
                !isText(preferences.region, 120) ||
                !isText(preferences.city, 120)
            ) {
                return invalid('Некорректные настройки города');
            }
        }

        if (updates.parkingSettings !== undefined) {
            const settings = updates.parkingSettings;
            if (
                !isPlainObject(settings) ||
                !hasOnlyKeys(settings, ['spotArea'])
            ) {
                return invalid('Некорректные настройки парковки');
            }
            if (settings.spotArea !== undefined) {
                const spotArea = Number(settings.spotArea);
                if (
                    settings.spotArea === '' ||
                    !Number.isFinite(spotArea) ||
                    spotArea <= 0 ||
                    spotArea > 1000
                ) {
                    return invalid('Площадь парковочного места должна быть больше 0 и не более 1000 м²');
                }
                settings.spotArea = spotArea;
            }
        }

        if (updates.homeAddresses !== undefined) {
            const addresses = updates.homeAddresses;
            const isArray = Array.isArray(addresses);
            const isObject = isPlainObject(addresses);
            const addressEntries = isArray
                ? addresses.map((address, index) => [String(index), address])
                : isObject
                    ? Object.entries(addresses)
                    : null;

            if (!addressEntries || addressEntries.length > 3) {
                return invalid('Некорректный список адресов. Разрешено не более 3 адресов.');
            }

            const addressFields = [
                'id',
                'name',
                'label',
                'address',
                'lat',
                'lng',
                'city',
                'street',
                'houseNumber',
                'timestamp',
                'createdAt'
            ];
            for (const [addressId, address] of addressEntries) {
                if (
                    !addressId ||
                    addressId.length > 128 ||
                    !isPlainObject(address) ||
                    !hasOnlyKeys(address, addressFields) ||
                    !isText(address.name, 40) ||
                    !isText(address.address, 300) ||
                    typeof address.lat !== 'number' ||
                    !Number.isFinite(address.lat) ||
                    address.lat < -90 ||
                    address.lat > 90 ||
                    typeof address.lng !== 'number' ||
                    !Number.isFinite(address.lng) ||
                    address.lng < -180 ||
                    address.lng > 180
                ) {
                    return invalid('Некорректные данные домашнего адреса.');
                }
                if (
                    address.label !== undefined &&
                    !isText(address.label, 40, true)
                ) {
                    return invalid('Некорректная подпись домашнего адреса.');
                }
                if (
                    address.city !== undefined &&
                    !isText(address.city, 120, true)
                ) {
                    return invalid('Некорректный город домашнего адреса.');
                }
                if (
                    address.street !== undefined &&
                    !isText(address.street, 160, true)
                ) {
                    return invalid('Некорректная улица домашнего адреса.');
                }
                if (
                    address.houseNumber !== undefined &&
                    !isText(address.houseNumber, 30, true)
                ) {
                    return invalid('Некорректный номер дома.');
                }
                if (
                    address.id !== undefined &&
                    !isText(address.id, 128)
                ) {
                    return invalid('Некорректный идентификатор домашнего адреса.');
                }
                if (
                    address.timestamp !== undefined &&
                    (
                        !Number.isSafeInteger(address.timestamp) ||
                        address.timestamp < 0
                    )
                ) {
                    return invalid('Некорректная дата домашнего адреса.');
                }
                if (
                    address.createdAt !== undefined &&
                    (
                        !isText(address.createdAt, 40) ||
                        !Number.isFinite(Date.parse(address.createdAt))
                    )
                ) {
                    return invalid('Некорректная дата создания домашнего адреса.');
                }
            }
        }

        if (updates.nickname !== undefined) {
            updates.nickname = updates.nickname.trim();
        }
        const result = await pool.query(
            `UPDATE users
             SET data = COALESCE(data, '{}'::jsonb) || $2::jsonb
             WHERE id = $1
             RETURNING data`,
            [
                req.authUser.id,
                JSON.stringify(updates)
            ]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Пользователь не найден'
            });
        }
       
        const savedProfile = result.rows[0].data || {};
        const safeProfile = {};

        for (const field of allowedFields) {
            if (
                Object.prototype.hasOwnProperty.call(
                    savedProfile,
                    field
                )
            ) {
                safeProfile[field] = savedProfile[field];
            }
        }

        return res.json({
            success: true,
            profile: safeProfile
        });
    } catch (error) {
        console.error('Ошибка сохранения профиля:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось сохранить профиль'
        });
    }
});

// ============================================
// ПОЛУЧЕНИЕ ИЗБРАННЫХ ПАРКОВОК
// ============================================
app.get('/api/users/me/favorites', requireAuth, requireRegisteredUser, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                f.parking_id AS "parkingId",
                f.created_at AS "savedAt",
                p.data AS parking
             FROM favorites f
             LEFT JOIN parkings p ON p.id = f.parking_id
             WHERE f.user_id = $1
             ORDER BY f.created_at DESC`,
            [String(req.authUser.id)]
        );
const PUBLIC_PARKING_FIELDS = [
    'name',
    'description',
    'address',
    'city',
    'addressCity',
    'regionCity',
    'region',
    'street',
    'addressStreet',
    'houseNumber',
    'house',
    'lat',
    'lng',
    'latitude',
    'longitude',
    'coords',
    'coordinates',
    'layoutType',
    'totalSpots',
    'occupiedSpots',
    'isPaid',
    'status',
    'lastUpdatedAt',
    'timestamp',
    'authorId'
];
const favorites = result.rows.map(row => {
    let parking = null;

    if (row.parking) {
        const publicData = {};

        for (const field of PUBLIC_PARKING_FIELDS) {
            if (
                Object.prototype.hasOwnProperty.call(
                    row.parking,
                    field
                )
            ) {
                publicData[field] = row.parking[field];
            }
        }

        parking = {
            ...publicData,
            id: row.parkingId
        };
    }
    return {
        parkingId: row.parkingId,
        savedAt: new Date(row.savedAt).getTime(),
        parking
    };
});
        return res.json({
            success: true,
            count: favorites.length,
            favorites
        });
    } catch (error) {
        console.error('Ошибка загрузки избранного:', error);

        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить избранные парковки'
        });
    }
});

// ============================================
// ДОБАВЛЕНИЕ ПАРКОВКИ В ИЗБРАННОЕ
// ============================================
app.post('/api/users/me/favorites/:parkingId', requireAuth, requireRegisteredUser, favoriteMutationRateLimiter, async (req, res) => {
    let client;

    try {
        client = await pool.connect();
        const userId = String(req.authUser.id);
        const parkingId = String(req.params.parkingId);
        await client.query('BEGIN');
        const parking = await client.query(
            'SELECT id FROM parkings WHERE id = $1',
            [parkingId]
        );

        if (parking.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }

        const inserted = await client.query(
            `INSERT INTO favorites (user_id, parking_id)
             VALUES ($1, $2)
             ON CONFLICT (user_id, parking_id) DO NOTHING
             RETURNING parking_id`,
            [userId, parkingId]
        );
             await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'favorites',
                     (
                         SELECT COUNT(*)::int
                         FROM favorites
                         WHERE user_id = $1
                     )
                 ),
                 true
             )
             WHERE id = $1`,
            [userId]
        );
        await client.query('COMMIT');
        return res.status(200).json({
            success: true,
            added: inserted.rowCount > 0
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката добавления избранного:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка добавления избранного:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось добавить парковку в избранное'
        });
    } finally {
        if (client) {
            client.release();
        }
    }

});
// ============================================
// УДАЛЕНИЕ ПАРКОВКИ ИЗ ИЗБРАННОГО
// ============================================
app.delete('/api/users/me/favorites/:parkingId', requireAuth, requireRegisteredUser, favoriteMutationRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const userId = String(req.authUser.id);
        const parkingId = String(req.params.parkingId);
          await client.query('BEGIN');
        const deleted = await client.query(
            `DELETE FROM favorites
             WHERE user_id = $1 AND parking_id = $2
             RETURNING parking_id`,
            [userId, parkingId]
        );
              await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'favorites',
                     (
                         SELECT COUNT(*)::int
                         FROM favorites
                         WHERE user_id = $1
                     )
                 ),
                 true
             )
             WHERE id = $1`,
            [userId]
        );
         await client.query('COMMIT');
        return res.json({
            success: true,
            removed: deleted.rowCount > 0
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката удаления избранного:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка удаления избранного:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить парковку из избранного'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ПРОВЕРКА, ЕСТЬ ЛИ ПАРКОВКА В ИЗБРАННОМ
// ============================================
app.get('/api/users/me/favorites/:parkingId', requireAuth, requireRegisteredUser, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT 1
             FROM favorites
             WHERE user_id = $1 AND parking_id = $2`,
            [
                String(req.authUser.id),
                String(req.params.parkingId)
            ]
        );
        return res.json({
            success: true,
            favorite: result.rowCount > 0
        });
    } catch (error) {
        console.error('Ошибка проверки избранного:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось проверить избранное'
        });
    }
});
app.delete('/api/users/me/account', requireAuth, accountDeleteRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const userId = String(req.authUser.id);
        const protectedModeratorId = String(
    process.env.PARKNEAR_MODERATOR_USER_ID || ''
).trim();
if (
    protectedModeratorId &&
    userId === protectedModeratorId
) {
    return res.status(409).json({
        success: false,
        error: 'Нельзя удалить основной аккаунт модератора. Сначала назначьте другой аккаунт модератором.'
    });
}
await client.query('BEGIN');
        const activeSession = await client.query(
            `SELECT id
             FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'active' = 'true'
             LIMIT 1
             FOR UPDATE`,
            [userId]
        );
        if (activeSession.rowCount > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'Сначала завершите активную парковку'
            });
        }
        await client.query(
    `DELETE FROM favorites
     WHERE parking_id IN (
         SELECT id FROM parkings
         WHERE data->>'authorId' = $1
     )`,
    [userId]
);
await client.query(
    `DELETE FROM parking_confirmations
     WHERE parking_id IN (
         SELECT id FROM parkings
         WHERE data->>'authorId' = $1
     )`,
    [userId]
);
const deletedParkings = await client.query(
    `DELETE FROM parkings
     WHERE data->>'authorId' = $1`,
    [userId]
);
        await client.query(
            `DELETE FROM parking_sessions
             WHERE data->>'userId' = $1`,
            [userId]
        );
        const foreignParkings = await client.query(
    `SELECT id, data
     FROM parkings
     WHERE data->>'authorId' IS DISTINCT FROM $1
      AND data ? 'history'
     FOR UPDATE`,
    [userId]
);
for (const row of foreignParkings.rows) {
    const parking = row.data || {};
    const history = Array.isArray(parking.history)
        ? parking.history
        : Object.values(parking.history || {});

    const filteredHistory = history.filter(
        entry => String(entry.userId) !== userId
    );
    if (filteredHistory.length !== history.length) {
        await client.query(
            `UPDATE parkings
             SET data = jsonb_set(data, '{history}', $2::jsonb)
             WHERE id = $1`,
            [row.id, JSON.stringify(filteredHistory)]
        );
    }
}
        const deletedUser = await client.query(
            'DELETE FROM users WHERE id = $1 RETURNING id',
            [userId]
        );
        if (deletedUser.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Аккаунт не найден'
            });
        }
        await client.query('COMMIT');
        return res.json({
            success: true,
            deletedParkings: deletedParkings.rowCount
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката удаления аккаунта:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка удаления аккаунта:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить аккаунт'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ЗАВЕРШЕНИЕ СЕССИИ
// ============================================
app.post('/auth/logout', requireAuth, async (req, res) => {
    try {
        await pool.query(
            'DELETE FROM auth_sessions WHERE id = $1',
            [req.authSessionId]
        );

        return res.json({
            success: true
        });
    } catch (error) {
        console.error('Ошибка завершения сессии:', error.message);

        return res.status(500).json({
            success: false,
            error: 'Не удалось завершить сессию'
        });
    }
});
// ============================================
// СОЗДАНИЕ ГОСТЕВОЙ СЕССИИ
// ============================================
app.post('/auth/guest', guestRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const now = Date.now();
        // ID и токен создаются сервером.
        const guestId =
            `guest_${crypto.randomBytes(16).toString('hex')}`;
        const sessionToken =
            crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto
            .createHash('sha256')
            .update(sessionToken)
            .digest('hex');
        const sessionId =
            crypto.randomBytes(16).toString('hex');
        const expiresAt = new Date(
            Date.now() + 30 * 24 * 60 * 60 * 1000
        );
        const user = {
            id: guestId,
            username: 'guest',
            firstName: 'Гость',
            photoUrl: '',
            isGuest: true,
            lastActive: now,
            stats: {
                registeredAt: now,
                lastActive: now,
                parkingsCreated: 0,
                parkingsUpdated: 0,
                confirmations: 0,
                views: 0,
                favorites: 0,
                activeDates: [
                    new Date().toISOString().split('T')[0]
                ]
            }
        };
        await client.query('BEGIN');
        await client.query(
            `INSERT INTO users (id, data)
             VALUES ($1, $2::jsonb)`,
            [guestId, JSON.stringify(user)]
        );
        await client.query(
            `INSERT INTO auth_sessions
                (id, user_id, token_hash, expires_at)
             VALUES ($1, $2, $3, $4)`,
            [sessionId, guestId, tokenHash, expiresAt]
        );
        await client.query('COMMIT');
        return res.json({
            success: true,
            sessionToken,
            expiresAt: expiresAt.toISOString(),
            user
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката создания гостевой сессии:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка создания гостевой сессии:',
            error.message
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось создать гостевую сессию'
        });
    
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ПРОВЕРКА РАБОТОСПОСОБНОСТИ
// ============================================
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Park Near Auth Server'
    });
});
// ============================================
// ПРОВЕРКА ГОТОВНОСТИ POSTGRESQL
// ============================================
app.get('/ready', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        return res.status(200).json({
            status: 'ready',
            service: 'Park Near Auth Server',
            database: 'connected'
        });
    } catch (error) {
        console.error(
            'Проверка готовности PostgreSQL не пройдена:',
            error.message
        );
        return res.status(503).json({
            status: 'not_ready',
            service: 'Park Near Auth Server',
            database: 'unavailable'
        });
    }
});
// ============================================
// АКТИВНАЯ ПАРКОВОЧНАЯ СЕССИЯ: ПОЛУЧЕНИЕ
// ============================================
app.get('/api/parking-sessions/active', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, data
             FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'active' = 'true'
             ORDER BY created_at DESC
             LIMIT 1`,
            [String(req.authUser.id)]
        );
        if (result.rows.length === 0) {
            return res.json({
                success: true,
                session: null
            });
        }
        return res.json({
            success: true,
            session: {
                id: result.rows[0].id,
                ...result.rows[0].data
            }
        });
    } catch (error) {
        console.error('Ошибка получения активной парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось получить активную парковку'
        });
    }
});
// ============================================
// РАЗДЕЛЬНЫЙ УЧЁТ ЗАНЯТОСТИ ПАРКОВКИ
// ============================================
function getDistanceInMeters(lat1, lng1, lat2, lng2) {
    const earthRadiusMeters = 6371000;
    const toRadians = value => value * Math.PI / 180;
    const latitudeDelta = toRadians(lat2 - lat1);
    const longitudeDelta = toRadians(lng2 - lng1);
    const haversine =
        Math.sin(latitudeDelta / 2) ** 2 +
        Math.cos(toRadians(lat1)) *
        Math.cos(toRadians(lat2)) *
        Math.sin(longitudeDelta / 2) ** 2;
    const clampedHaversine = Math.min(1, Math.max(0, haversine));
    return earthRadiusMeters * 2 * Math.atan2(
        Math.sqrt(clampedHaversine),
        Math.sqrt(1 - clampedHaversine)
    );
}
async function getParkingOccupancyBreakdown(client, parkingId, parking) {
    const result = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM parking_sessions
         WHERE data->>'parkingId' = $1
           AND data->>'active' = 'true'`,
        [String(parkingId)]
    );
    const activeSessions = Number(result.rows[0].count) || 0;
    const occupied = Math.max(0, Number(parking.occupiedSpots) || 0);
    const manualOccupied = Number.isInteger(parking.manualOccupiedSpots) &&
        parking.manualOccupiedSpots >= 0
        ? parking.manualOccupiedSpots
        : Math.max(0, occupied - activeSessions);
    return {
        manualOccupied,
        activeSessions,
        totalOccupied: manualOccupied + activeSessions
    };
}
// ============================================
// НАЧАЛО ПАРКОВОЧНОЙ СЕССИИ
// ============================================
app.post(
    '/api/parking-sessions',
     requireAuth,
     requireRegisteredUser,
     parkingSessionMutationRateLimiter,
     async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const parkingId = String(req.body?.parkingId || '');
        const userId = String(req.authUser.id);
        const latitude = req.body?.latitude;
        const longitude = req.body?.longitude;
        const accuracy = req.body?.accuracy;
        if (!parkingId) {
            return res.status(400).json({
                success: false,
                error: 'Не указан идентификатор парковки'
            });
        }
        await client.query('BEGIN');
        // Не допускаем две одновременные активные сессии одного пользователя.
        await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [userId]
        );
        const existing = await client.query(
            `SELECT id
             FROM parking_sessions
             WHERE data->>'userId' = $1
               AND data->>'active' = 'true'
             LIMIT 1`,
            [userId]
        );
        if (existing.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'У вас уже есть активная парковка'
            });
        }
        const parkingResult = await client.query(
            `SELECT id, data
             FROM parkings
             WHERE id = $1
             FOR UPDATE`,
            [parkingId]
        );
        if (parkingResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
const parking = parkingResult.rows[0].data;
        if (
            typeof latitude !== 'number' ||
            !Number.isFinite(latitude) ||
            latitude < -90 ||
            latitude > 90 ||
            typeof longitude !== 'number' ||
            !Number.isFinite(longitude) ||
            longitude < -180 ||
            longitude > 180 ||
            typeof accuracy !== 'number' ||
            !Number.isFinite(accuracy) ||
            accuracy <= 0 ||
            accuracy > 100
        ) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                error: 'Не удалось надёжно определить местоположение. Повторите попытку на открытом месте.'
            });
        }
        const parkingLatitude = Number(parking.lat ?? parking.latitude);
        const parkingLongitude = Number(parking.lng ?? parking.longitude);
        if (
            !Number.isFinite(parkingLatitude) ||
            Math.abs(parkingLatitude) > 90 ||
            !Number.isFinite(parkingLongitude) ||
            Math.abs(parkingLongitude) > 180
        ) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'У парковки некорректно указаны координаты'
            });
        }
        const distance = getDistanceInMeters(
            latitude,
            longitude,
            parkingLatitude,
            parkingLongitude
        );
        if (distance > 170 + accuracy) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                success: false,
                error: 'Вы находитесь слишком далеко от парковки'
            });
        }
const startedAt = Date.now();
const username =
    req.authUser.username ||
    req.authUser.firstName ||
    'Пользователь';
    // Получаем автомобиль пользователя из PostgreSQL
const userProfileResult = await client.query(
    'SELECT data FROM users WHERE id = $1',
    [userId]
);

const userCar = userProfileResult.rows[0]?.data?.car || {};

const carSnapshot = {
    brand: String(userCar.brand || ''),
    model: String(userCar.model || ''),
    plate: String(userCar.plate || '')
};
const occupancyBefore = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const previousOccupied = occupancyBefore.totalOccupied;
const totalSpots = Number(parking.totalSpots);
if (
    !Number.isInteger(totalSpots) ||
    totalSpots < 1 ||
    totalSpots > 500
) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'У парковки некорректно указана вместимость'
    });
}
if (previousOccupied >= totalSpots) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'Свободных мест на парковке больше нет'
    });
}
// Создаём парковочную сессию
const sessionId = require('crypto').randomUUID();

const updatedSession = {
    userId,
    parkingId,
    active: true,
    startedAt,
    lastActivityAt: startedAt,
    lastReminderAt: null,
    car: carSnapshot
};
const sessionRow = await client.query(
    `INSERT INTO parking_sessions (id, data)
     VALUES ($1, $2::jsonb)
     RETURNING id`,
    [sessionId, JSON.stringify(updatedSession)]
);
// ============================================
// НАЧИСЛЕНИЕ XP ЗА ПАРКОВОЧНУЮ СЕССИЮ
// +5 XP один раз за парковку в сутки
// ============================================
const parkingDay = new Date().toISOString().slice(0, 10);

const xpEventKey = `parking-session:${parkingId}:${parkingDay}`;

const xpEventResult = await client.query(
    `INSERT INTO xp_events (
        id,
        user_id,
        event_key,
        event_type,
        xp,
        parking_id
    )
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (user_id, event_key) DO NOTHING
    RETURNING id`,
    [
        crypto.randomUUID(),
        userId,
        xpEventKey,
        'parking_session',
        5,
        parkingId
    ]
);

const parkingXpAwarded = xpEventResult.rows.length > 0;

const occupancyAfter = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const newOccupied = occupancyAfter.totalOccupied;
let status = 'unknown';
if (totalSpots > 0 && newOccupied > 0) {
    const occupancyRatio = newOccupied / totalSpots;
    if (occupancyRatio >= 0.9) {
        status = 'occupied';
    } else if (occupancyRatio >= 0.6) {
        status = 'limited';
    } else {
        status = 'free';
    }
}
const previousHistory = Array.isArray(parking.history)
    ? parking.history
    : Object.values(parking.history || {});
const historyEntry = {
    action: 'occupied',
    timestamp: startedAt,
    userId,
    username,
    previousOccupied,
    newOccupied,
    car: carSnapshot
};
const updatedParking = {
    ...parking,
    manualOccupiedSpots: occupancyAfter.manualOccupied,
    occupiedSpots: newOccupied,
    status,
    lastUpdatedAt: startedAt,
    lastUpdatedBy: username,
    history: pruneParkingHistory([
    ...previousHistory,
    historyEntry
])
};
await client.query(
    `UPDATE parkings
     SET data = $2::jsonb
     WHERE id = $1`,
    [parkingId, JSON.stringify(updatedParking)]
);
            await client.query('COMMIT');
            return res.json({
                success: true,
               session: {
                id: sessionRow.rows[0].id,
                ...updatedSession
            },
                
parking: {
    ...updatedParking,
    id: parkingId
},
xp: {
    awarded: parkingXpAwarded,
    amount: parkingXpAwarded ? 5 : 0,
    reason: 'parking_session'
}
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката начала парковочной сессии:',
                        rollbackError
                    );
                }
            }
            console.error(
                'Ошибка начала парковочной сессии:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось начать парковочную сессию'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    }
);
// ============================================
// ЗАВЕРШЕНИЕ ПАРКОВОЧНОЙ СЕССИИ
// ============================================
app.delete(
    '/api/parking-sessions/active/:parkingId',
       requireAuth,
       requireRegisteredUser,
       parkingSessionMutationRateLimiter,
    async (req, res) => {
        let client;
        try {
            client = await pool.connect();
            const parkingId = String(req.params.parkingId || '');
            const userId = String(req.authUser.id);

            if (!parkingId) {
                return res.status(400).json({
                    success: false,
                    error: 'Не указан идентификатор парковки'
                });
            }
            await client.query('BEGIN');
            // Блокируем параллельные операции пользователя.
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [userId]
            );
            // Находим активную сессию именно этой парковки.
            const sessionResult = await client.query(
                `SELECT id, data
                 FROM parking_sessions
                 WHERE data->>'userId' = $1
                   AND data->>'parkingId' = $2
                   AND data->>'active' = 'true'
                 ORDER BY created_at DESC
                 LIMIT 1
                 FOR UPDATE`,
                [userId, parkingId]
            );
            if (sessionResult.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Активная парковочная сессия не найдена'
                });
            }
            const sessionRow = sessionResult.rows[0];
            const session = sessionRow.data;
            const endedAt = Date.now();
            // Блокируем парковку от параллельного изменения.
            const parkingResult = await client.query(
                `SELECT id, data
                 FROM parkings
                 WHERE id = $1
                 FOR UPDATE`,
                [parkingId]
            );
            if (parkingResult.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(404).json({
                    success: false,
                    error: 'Парковка не найдена'
                });
            }
            const parking = parkingResult.rows[0].data;
const username =
    req.authUser.username ||
    req.authUser.firstName ||
    'Пользователь';

const occupancyBefore = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const previousOccupied = occupancyBefore.totalOccupied;
const updatedSession = {
    ...session,
    active: false,
    endedAt
};
// Сначала завершаем сессию, чтобы helper не учитывал её активной.
await client.query(
    `UPDATE parking_sessions
     SET data = $2::jsonb
     WHERE id = $1`,
    [
        sessionRow.id,
        JSON.stringify(updatedSession)
    ]
);
const occupancyAfter = await getParkingOccupancyBreakdown(
    client,
    parkingId,
    parking
);
const newOccupied =
    occupancyBefore.manualOccupied + occupancyAfter.activeSessions;
const totalSpots = Number(parking.totalSpots) || 0;
let status = 'unknown';
if (totalSpots > 0) {
    if (newOccupied === 0) {
        status = 'free';
    } else {
        const occupancyRatio = newOccupied / totalSpots;
        if (occupancyRatio >= 0.9) {
            status = 'occupied';
        } else if (occupancyRatio >= 0.6) {
            status = 'limited';
        } else {
            status = 'free';
        }
    }
}
const previousHistory = Array.isArray(parking.history)
    ? parking.history
    : Object.values(parking.history || {});
const historyEntry = {
    action: 'freed',
    timestamp: endedAt,
    userId,
    username,
    previousOccupied,
    newOccupied,
    car: session.car || {}
};
const updatedParking = {
    ...parking,
    manualOccupiedSpots: occupancyBefore.manualOccupied,
    occupiedSpots: newOccupied,
    status,
    lastUpdatedAt: endedAt,
    lastUpdatedBy: username,
    history: pruneParkingHistory([
    ...previousHistory,
    historyEntry
])
};
            // Обновляем количество занятых мест и историю.
            await client.query(
                `UPDATE parkings
                 SET data = $2::jsonb
                 WHERE id = $1`,
                [
                    parkingId,
                    JSON.stringify(updatedParking)
                ]
            );
            
await client.query(
    `UPDATE users
     SET data = jsonb_set(
         COALESCE(data, '{}'::jsonb),
         '{stats}',
         COALESCE(data->'stats', '{}'::jsonb)
         || jsonb_build_object(
             'parkingSessionsCompleted',
             COALESCE(
                 (data #>> '{stats,parkingSessionsCompleted}')::integer,
                 0
             ) + 1
         ),
         true
     )
     WHERE id = $1`,
    [userId]
);

await recordUserActivity(client, userId);

            await client.query('COMMIT');
            return res.json({
                success: true,
                session: {
                    id: sessionRow.id,
                    ...updatedSession
                },
                parking: {
                    ...updatedParking,
                    id: parkingId
                }
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'Ошибка отката завершения парковочной сессии:',
                        rollbackError
                    );
                }
            }
            console.error(
                'Ошибка завершения парковочной сессии:',
                error
            );
            return res.status(500).json({
                success: false,
                error: 'Не удалось завершить парковочную сессию'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    }
);
// ============================================
// ПОЛУЧЕНИЕ ОДНОЙ ПАРКОВКИ
// ============================================
app.get('/api/parkings/:id', parkingDetailsRateLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT id, data FROM parkings WHERE id = $1',
            [req.params.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const publicData = { ...(result.rows[0].data || {}) };
        delete publicData.history;
        delete publicData.authorName;
        delete publicData.authorUsername;

        return res.json({
            success: true,
            parking: {
            ...publicData,
            id: result.rows[0].id
    }
});
    } catch (error) {
        console.error('Ошибка получения парковки:', error);

        return res.status(500).json({
            success: false,
            error: 'Не удалось получить парковку'
        });
    }
});

// История действий текущего пользователя
app.get(
    '/api/users/me/history',
    requireAuth,
    userHistoryRateLimiter,
    async (req, res) => {
        try {
            const userId = String(req.authUser.id);
            const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
            const result = await pool.query(
                `WITH parking_rows AS (
                    SELECT
                        id,
                        data,
                        CASE
                            WHEN jsonb_typeof(data->'history') = 'array'
                                THEN data->'history'
                            WHEN jsonb_typeof(data->'history') = 'object'
                                THEN COALESCE(
                                    (
                                        SELECT jsonb_agg(item.value)
                                        FROM jsonb_each(data->'history') AS item
                                    ),
                                    '[]'::jsonb
                                )
                            ELSE '[]'::jsonb
                        END AS history_items
                    FROM parkings
                ),
                matching_entries AS (
                    SELECT
                        p.id,
                        p.data,
                        h.entry,
                        CASE
                            WHEN COALESCE(h.entry->>'timestamp', '')
                            ~ '^[0-9]+([.][0-9]+)?$'
                            THEN (h.entry->>'timestamp')::numeric
                            WHEN COALESCE(h.entry->>'timestamp', '')
                            ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                                THEN EXTRACT(
                            EPOCH FROM (h.entry->>'timestamp')::timestamptz
                            ) * 1000
                            ELSE 0
                    END AS timestamp
                    FROM parking_rows p
                    CROSS JOIN LATERAL
                        jsonb_array_elements(p.history_items) AS h(entry)
                    WHERE h.entry->>'userId' = $1
                )
                SELECT
                    id,
                    data->>'name' AS parking_name,
                    COALESCE(data->>'address', '') AS address,
                    entry,
                    timestamp,
                    COUNT(*) OVER() AS total
                FROM matching_entries
                WHERE timestamp >= $2
                ORDER BY timestamp DESC
                LIMIT 100`,
                [userId, weekAgo]
            );
            const entries = result.rows.map(row => ({
    parkingId: String(row.id),
    parkingName: row.parking_name || 'Без названия',
    address: row.address || '',
    action: row.entry.action || 'unknown',
    timestamp: Number(row.timestamp) || 0,

    car: {
        brand: row.entry.car?.brand || '',
        model: row.entry.car?.model || '',
        plate: row.entry.car?.plate || ''
    },

    previousOccupied: row.entry.previousOccupied,
    newOccupied: row.entry.newOccupied
}));
            return res.json({
                success: true,
                total: result.rows.length
                    ? Number(result.rows[0].total)
                    : 0,
                history: entries
            });
        } catch (error) {
            console.error('Ошибка получения истории пользователя:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось загрузить историю'
            });
        }
    }
);
// ============================================
// ПОЛУЧЕНИЕ ИСТОРИИ ПАРКОВКИ
// ============================================
app.get(
    '/api/parkings/:id/history',
    parkingHistoryRateLimiter,
    async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT data FROM parkings WHERE id = $1',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const history = result.rows[0].data?.history || [];

const entries = pruneParkingHistory(history);
        const limit = Math.min(
            100,
            Math.max(1, Number(req.query.limit) || 10)
        );  
const toTimestampMs = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        if (/^[0-9]+(\.[0-9]+)?$/.test(value)) {
            return Number(value);
        }
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
};
        // Публичная история: без персональных данных и госномеров
const publicHistory = entries
    .sort((a, b) =>
        toTimestampMs(b.timestamp) - toTimestampMs(a.timestamp)
    )
    .slice(0, limit)
    .map(entry => ({
        action: entry.action || 'unknown',
        timestamp: toTimestampMs(entry.timestamp),

        previousOccupied:
            Number.isFinite(Number(entry.previousOccupied))
                ? Number(entry.previousOccupied)
                : null,

        newOccupied:
            Number.isFinite(Number(entry.newOccupied))
                ? Number(entry.newOccupied)
                : null,

        car: {
            brand: String(entry.car?.brand || ''),
            model: String(entry.car?.model || '')
        }
    }));
        return res.json({
            success: true,
            total: entries.filter(Boolean).length,
            history: publicHistory
        });
    } catch (error) {
        console.error('Ошибка истории парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить историю'
        });
    }
});
// ============================================
// УЧЁТ ПРОСМОТРОВ ПАРКОВКИ
// ============================================
app.post(
    '/api/parkings/:id/view',
    requireAuth,
    async (req, res) => {
        try {
            const result = await pool.query(
                `UPDATE parkings
                 SET data = jsonb_set(
                     COALESCE(data, '{}'::jsonb),
                     '{views}',
                     to_jsonb(
                         COALESCE((data->>'views')::integer, 0) + 1
                     ),
                     true
                 )
                 WHERE id = $1
                   AND data->>'authorId' <> $2
                 RETURNING data`,
                [req.params.id, String(req.authUser.id)]
            );

            return res.json({
                success: true,
                counted: result.rowCount > 0
            });
        } catch (error) {
            console.error('Ошибка учёта просмот:', error);

            return res.status(500).json({
                success: false,
                error: 'Не удалось учесть просмотр'
            });
        }
    }
);
// ============================================
// ПОДТВЕРЖДЕНИЕ ПАРКОВКИ
// ============================================
app.post('/api/parkings/:id/confirm', requireAuth, confirmRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const parking = result.rows[0].data || {};
        const userId = String(req.authUser.id);
        if (String(parking.authorId) === userId) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                error: 'Нельзя подтверждать собственную парковку'
            });
        }
        const confirmation = await client.query(
            `INSERT INTO parking_confirmations (parking_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT (parking_id, user_id) DO NOTHING`,
            [req.params.id, userId]
        );
        if (confirmation.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'Вы уже подтверждали эту парковку'
            });
        }
        const updated = await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'confirmations',
                     COALESCE(
                         (data #>> '{stats,confirmations}')::integer,
                         0
                     ) + 1
                 ),
                 true
             )
             WHERE id = $1`,
            [parking.authorId]
        );
        if (updated.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Автор парковки не найден'
            });
        }
        
// Активность записываем тому,
// кто действительно подтвердил парковку.
await recordUserActivity(client, userId);
        await client.query('COMMIT');
        return res.json({
            success: true,
            counted: true
        });

    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката подтверждения парковки:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка подтверждения парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось подтвердить парковку'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ПОЛУЧЕНИЕ ПАРКОВОК ИЗ POSTGRESQL
// ============================================
app.get('/api/parkings', parkingListRateLimiter, async (req, res) => {
    try {
        const city = String(req.query.city || '').trim();
        const requestedLimit = Number(req.query.limit);
        const requestedOffset = Number(req.query.offset);
        const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
            ? Math.min(requestedLimit, 500)
            : 500;
        const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
            ? requestedOffset
            : 0;
        const countResult = await pool.query(
            city
                ? `SELECT COUNT(*)::int AS total FROM parkings WHERE LOWER(TRIM(data->>'city')) = LOWER($1)`
                : `SELECT COUNT(*)::int AS total FROM parkings`,
            city ? [city] : []
        );
        const result = await pool.query(
            city
                ? `SELECT id, data FROM parkings
                   WHERE LOWER(TRIM(data->>'city')) = LOWER($1)
                   ORDER BY id LIMIT $2 OFFSET $3`
                : `SELECT id, data FROM parkings
                   ORDER BY id LIMIT $1 OFFSET $2`,
            city ? [city, limit, offset] : [limit, offset]
        );
        const PUBLIC_PARKING_FIELDS = [
    'name',
    'description',
    'address',
    'city',
    'addressCity',
    'regionCity',
    'region',
    'street',
    'addressStreet',
    'houseNumber',
    'house',
    'lat',
    'lng',
    'latitude',
    'longitude',
    'coords',
    'coordinates',
    'layoutType',
    'totalSpots',
    'occupiedSpots',
    'isPaid',
    'status',
    'lastUpdatedAt',
    'timestamp',
    'authorId'
];
const parkings = result.rows.map(row => {
    const source = row.data || {};
    const publicData = {};
    for (const field of PUBLIC_PARKING_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(source, field)) {
            publicData[field] = source[field];
        }
    }
    return {
        ...publicData,
        id: row.id
    };
});
        return res.json({
            success: true,
            count: parkings.length,
            total: countResult.rows[0].total,
            limit,
            offset,
            parkings
        });
    } catch (error) {
        console.error('Ошибка получения парковок:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить парковки'
        });
    }
});
// Инкрементальная синхронизация изменений парковок.
app.get('/api/parking-changes', parkingListRateLimiter, async (req, res) => {
    const cursorRaw = String(req.query.cursor ?? '0');
    const limitRaw = Number(req.query.limit ?? 500);
    if (!/^\d{1,19}$/.test(cursorRaw) ||
        BigInt(cursorRaw) > 9223372036854775807n ||
        !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный курсор или лимит'
        });
    }
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(72419031)');
        const retentionResult = await client.query(
            `SELECT min_available_cursor
             FROM parking_changes_retention
             WHERE id = 1`
        );
        const minAvailableCursor = String(
            retentionResult.rows[0]?.min_available_cursor ?? '0'
        );
        if (BigInt(cursorRaw) < BigInt(minAvailableCursor)) {
            const snapshotResult = await client.query(
                'SELECT COALESCE(MAX(id), 0)::text AS cursor FROM parking_changes'
            );
            const snapshotCursor = snapshotResult.rows[0].cursor;
            await client.query('COMMIT');
            return res.json({
                success: true,
                resyncRequired: true,
                minAvailableCursor,
                snapshotCursor
            });
        }
        const result = await client.query(
            `SELECT id, parking_id, operation, data
             FROM parking_changes
             WHERE id > $1::bigint
             ORDER BY id
             LIMIT $2`,
            [cursorRaw, limitRaw]
        );
        const fields = [
            'name', 'description', 'address', 'city', 'addressCity',
            'regionCity', 'region', 'street', 'addressStreet',
            'houseNumber', 'house', 'lat', 'lng', 'latitude',
            'longitude', 'coords', 'coordinates', 'totalSpots',
            'occupiedSpots', 'isPaid', 'status', 'lastUpdatedAt',
            'timestamp', 'authorId'
        ];
        const changes = result.rows.map(row => {
            let parking = null;
            if (row.operation === 'upsert' && row.data) {
                parking = {};
                for (const field of fields) {
                    if (Object.prototype.hasOwnProperty.call(row.data, field)) {
                        parking[field] = row.data[field];
                    }
                }
                parking.id = row.parking_id;
            }
            return {
                cursor: String(row.id),
                parkingId: row.parking_id,
                operation: row.operation,
                parking
            };
        });
        const nextCursor = changes.length
            ? changes[changes.length - 1].cursor
            : cursorRaw;
        await client.query('COMMIT');
        return res.json({
            success: true,
            changes,
            nextCursor,
            hasMore: changes.length === limitRaw
        });
    } catch (error) {
        if (client) {
            try { await client.query('ROLLBACK'); } catch (rollbackError) {
                console.error('Ошибка отката синхронизации парковок:', rollbackError);
            }
        }
        console.error('Ошибка получения изменений парковок:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось получить изменения парковок'
        });
    } finally {
        if (client) client.release();
    }
});
// ============================================
// СОЗДАНИЕ ПАРКОВКИ В POSTGRESQL
// ============================================
app.post(
    '/api/parkings',
    requireAuth,
    requireRegisteredUser,
    parkingCreateRateLimiter,
    async (req, res) => {
    const parking = req.body;
    const invalid = message => res.status(400).json({
        success: false,
        error: message
    });
    const isPlainObject = value =>
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value);
    const isText = (value, maxLength, allowEmpty = false) =>
        typeof value === 'string' &&
        value.length <= maxLength &&
        (allowEmpty || value.trim().length > 0);

    if (!isPlainObject(parking)) {
        return invalid('Некорректный формат данных парковки');
    }

    const allowedFields = [
        'name',
        'street',
        'houseNumber',
        'city',
        'region',
        'address',
        'totalSpots',
        'lat',
        'lng',
        'coordinates',
        'layoutType',
        'occupiedSpots',
        'groupId',
        'isPaid',
        'authorId',
        'authorName',
        'authorUsername',
        'lastUpdatedAt',
        'lastUpdatedBy',
        'timestamp',
        'status',
        'statusConfirmations'
    ];
    if (Object.keys(parking).some(field => !allowedFields.includes(field))) {
        return invalid('Переданы неизвестные поля парковки');
    }

    const textFields = [
        ['name', 250, false],
        ['street', 250, false],
        ['houseNumber', 100, true],
        ['city', 250, true],
        ['region', 250, true],
        ['address', 500, true]
    ];
    for (const [field, maxLength, allowEmpty] of textFields) {
        if (
            parking[field] !== undefined &&
            !isText(parking[field], maxLength, allowEmpty)
        ) {
            return invalid(`Некорректное поле парковки: ${field}`);
        }
    }
    if (parking.name === undefined || !parking.name.trim()) {
        return invalid('Введите название парковки');
    }
    if (parking.street === undefined || !parking.street.trim()) {
        return invalid('Укажите улицу');
    }

    const city = String(parking.city || '').trim();
    const street = parking.street.trim();
    const houseNumber = String(parking.houseNumber || '').trim();
    const totalSpots = parking.totalSpots;
    const lat = parking.lat;
    const lng = parking.lng;
    const coordinates = parking.coordinates;
    const layoutType = parking.layoutType === undefined
        ? 'perpendicular'
        : parking.layoutType;
    if (!['street', 'angled', 'perpendicular'].includes(layoutType)) {
        return invalid('Некорректный тип парковочной зоны');
    }

    if (
        !Number.isInteger(totalSpots) ||
        totalSpots < 1 ||
        totalSpots > 500
    ) {
        return invalid('Количество мест должно быть от 1 до 500');
    }
    if (
        typeof lat !== 'number' ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        typeof lng !== 'number' ||
        !Number.isFinite(lng) ||
        lng < -180 ||
        lng > 180
    ) {
        return invalid('Некорректные координаты парковки');
    }

    const coordinatesError = validateParkingCoordinates(coordinates);
    if (coordinatesError) {
        return invalid(coordinatesError);
    }
    const cleanKeyPart = value =>
        String(value || '')
            .trim()
            .replace(/[.#$\/\[\]]/g, '')
            .replace(/\s+/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_|_$/g, '');

    const cityKey = cleanKeyPart(city) || 'Неизвестный_город';
    const streetKey = cleanKeyPart(street) || 'Неизвестная_улица';
    const houseKey = cleanKeyPart(houseNumber) || 'Без_дома';
    const baseKey = `${cityKey}_${streetKey}_${houseKey}`;
    const now = Date.now();
    const user = req.authUser;
        const operationId = String(
        req.get('Idempotency-Key') || ''
    ).trim();

    if (operationId.length > 128) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный идентификатор операции'
        });
    }
    const parkingData = {
        lat,
        lng,
        coordinates,
        layoutType,
        totalSpots,
        manualOccupiedSpots: 0,
        occupiedSpots: 0,
        name: String(parking.name || '').trim(),
        groupId: cityKey,
        isPaid: false,
        address: String(parking.address || '').trim(),
        city,
        region: String(parking.region || '').trim(),
        street,
        houseNumber,
        authorId: user.id,
        authorName: user.firstName || user.username || '',
        authorUsername: user.username || '',
        lastUpdatedAt: now,
        lastUpdatedBy:
            user.nickname ||
            user.firstName ||
            user.username ||
            'Пользователь',
        timestamp: now,
        status: 'unknown',
        statusConfirmations: 0,
        history: [{
            action: 'created',
            timestamp: now,
            userId: user.id,
            username: user.username || ''
        }]
    };
      let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        // Защита от одновременного повторного запроса
        if (operationId) {
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [`${user.id}:${operationId}`]
            );
            const previousOperation = await client.query(
                `SELECT operation_type, response
                 FROM processed_operations
                 WHERE user_id = $1 AND operation_id = $2`,
                [user.id, operationId]
            );
            if (previousOperation.rowCount > 0) {
                const previous = previousOperation.rows[0];

                if (previous.operation_type !== 'create_parking') {
                    await client.query('COMMIT');

                    return res.status(409).json({
                        success: false,
                        error: 'Идентификатор уже использован для другой операции'
                    });
                }
                const savedResponse = previous.response;

                await client.query('COMMIT');

                return res
                    .status(savedResponse.statusCode || 201)
                    .json(savedResponse.body);
            }
        }
// Защита от повторных активных заявок одного пользователя
await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    [`parking-duplicate:${user.id}:${baseKey}`]
);
const duplicateRequest = await client.query(
    `SELECT id
     FROM parking_moderation
     WHERE user_id = $1
       AND action = 'create'
       AND status = 'pending'
       AND proposed_data->>'city' = $2
       AND proposed_data->>'street' = $3
       AND proposed_data->>'houseNumber' = $4
       AND proposed_data->>'lat' = $5
       AND proposed_data->>'lng' = $6
     LIMIT 1`,
    [
        user.id,
        city,
        street,
        houseNumber,
        String(lat),
        String(lng)
    ]
);
if (duplicateRequest.rowCount > 0) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'У вас уже есть активная заявка на эту парковку'
    });
}
// Резервируем последовательность ID
await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    [`parking-id:${baseKey}`]
);
        let parkingId = null;
        for (let number = 1; number <= 50; number++) {
            const candidate = `${baseKey}(${number})`;
            const existing = await client.query(
                `SELECT 1
                 FROM parkings
                 WHERE id = $1
                 UNION ALL
                 SELECT 1
                 FROM parking_moderation
                 WHERE parking_id = $1
                   AND status = 'pending'
                 LIMIT 1`,
                [candidate]
            );
            if (existing.rowCount > 0) continue;
            const moderationId = crypto.randomUUID();
            await client.query(
                `INSERT INTO parking_moderation
                    (id, parking_id, user_id, action, proposed_data, status)
                 VALUES ($1, $2, $3, 'create', $4::jsonb, 'pending')`,
                [
                    moderationId,
                    candidate,
                    user.id,
                    JSON.stringify(parkingData)
                ]
            );
            parkingId = candidate;
            break;
        }
        if (!parkingId) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                error: 'Не удалось подобрать свободный идентификатор парковки'
            });
        }
        const responseBody = {
    success: true,
    id: parkingId,
    status: 'pending',
    message: 'Парковка отправлена на модерацию',
    parking: {
        ...parkingData,
        id: parkingId
    }
};
        // Запоминаем результат в той же транзакции,
        // что и создание парковки
        if (operationId) {
            await client.query(
                `INSERT INTO processed_operations
                 (user_id, operation_id, operation_type, response)
                 VALUES ($1, $2, $3, $4::jsonb)`,
                [
                    user.id,
                    operationId,
                    'create_parking',
                    JSON.stringify({
                        statusCode: 201,
                        body: responseBody
                    })
                ]
            );
        }
        await client.query('COMMIT');
        return res.status(201).json(responseBody);
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката создания парковки:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка создания парковки:',
            error.message
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось сохранить парковку'
        });
       } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// РЕДАКТИРОВАНИЕ ПАРКОВКИ
// ============================================
app.put('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingManagementRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        const validationError = validateParkingPutBody(req.body);
        if (validationError) {
            return res.status(400).json({
                success: false,
                error: validationError
            });
        }
        const { name, street, houseNumber, totalSpots, description } = req.body;
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const parking = result.rows[0].data;
            if (String(parking.authorId) !== String(req.authUser.id)) {
            await client.query('ROLLBACK');
        return res.status(403).json({
             success: false,
            error: 'Редактировать парковку может только её автор'
        });
    }
        const occupancy = await getParkingOccupancyBreakdown(
    client,
    req.params.id,
    parking
);
if (totalSpots < occupancy.totalOccupied) {
    await client.query('ROLLBACK');

    return res.status(409).json({
        success: false,
        error: 'Нельзя уменьшить количество мест ниже текущей занятости'
    });
}
        const updates = {
            name: String(name).trim(),
            street: String(street || '').trim(),
            houseNumber: String(houseNumber || '').trim(),
            totalSpots,
            manualOccupiedSpots: occupancy.manualOccupied,
            occupiedSpots: occupancy.totalOccupied,
            description: String(description || '').trim(),
            address: [
                String(street || '').trim(),
                String(houseNumber || '').trim()
            ].filter(Boolean).join(', ')
        };
        const updated = await client.query(
            `UPDATE parkings
             SET data = data || $2::jsonb
             WHERE id = $1
             RETURNING data`,
            [req.params.id, JSON.stringify(updates)]
        );
        await client.query(
            `UPDATE users
             SET data = jsonb_set(
                 COALESCE(data, '{}'::jsonb),
                 '{stats}',
                 COALESCE(data->'stats', '{}'::jsonb) ||
                 jsonb_build_object(
                     'parkingsUpdated',
                     COALESCE((data #>> '{stats,parkingsUpdated}')::int, 0) + 1
                 ),
                 true
             )
             WHERE id = $1`,
            [req.authUser.id]
        );
        // Засчитываем день активности автора.
await recordUserActivity(
    client,
    req.authUser.id
);
        await client.query('COMMIT');
        res.json({
            success: true,
            parking: updated.rows[0].data
        });
       } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката редактирования парковки:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка редактирования парковки:',
            error
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось обновить парковку'
        });
       } finally {
        if (client) {
            client.release();
        }
    }
});
// Частичное редактирование города и границ парковки
app.patch('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingManagementRateLimiter, async (req, res) => {
    const validation = validateParkingMetadataPatch(req.body);
    if (validation.error) {
        return res.status(400).json({
            success: false,
            error: validation.error
        });
    }
    const updates = validation.updates;
    updates.lastUpdatedAt = Date.now();
    updates.lastUpdatedBy =
    req.authUser.nickname ||
    req.authUser.firstName ||
    req.authUser.username ||
    'Пользователь';
       let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(404).json({ success: false, error: 'Парковка не найдена' });
        }
        const parking = result.rows[0].data;
        if (String(parking.authorId) !== String(req.authUser.id)) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(403).json({ success: false, error: 'Редактировать парковку может только её автор' });
        }
        const updated = await client.query(
            `UPDATE parkings
             SET data = data || $2::jsonb
             WHERE id = $1
             RETURNING data`,
            [req.params.id, JSON.stringify(updates)]
        );
        
// Учитываем частичное редактирование.
await client.query(
    `UPDATE users
     SET data = jsonb_set(
         COALESCE(data, '{}'::jsonb),
         '{stats}',
         COALESCE(data->'stats', '{}'::jsonb)
         || jsonb_build_object(
             'parkingsUpdated',
             COALESCE(
                 (data #>> '{stats,parkingsUpdated}')::integer,
                 0
             ) + 1
         ),
         true
     )
     WHERE id = $1`,
    [req.authUser.id]
);

await recordUserActivity(client, req.authUser.id);

        await client.query('COMMIT');
        transactionStarted = false;
        return res.json({
            success: true,
            parking: updated.rows[0].data
        });
       } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката частичного редактирования парковки:',
                    rollbackError
                );
            }
        }
        console.error(
            'Ошибка частичного редактирования парковки:',
            error
        );
        return res.status(500).json({
            success: false,
            error: 'Не удалось обновить парковку'
        });
       } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// УДАЛЕНИЕ ПАРКОВКИ В POSTGRESQL
// ============================================
app.delete('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingManagementRateLimiter, async (req, res) => {
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        const parking = result.rows[0].data;
        if (
            String(parking.authorId) !== String(req.authUser.id) &&
            req.authUser.role !== 'admin'
        ) {
            await client.query('ROLLBACK');

            return res.status(403).json({
                success: false,
                error: 'Удалять парковку может только её автор'
            });
        }
        // Не блокируем строки сессий: завершение сессии сначала
        // блокирует session, а затем parking. FOR UPDATE здесь создавал
        // обратный порядок блокировок и мог приводить к deadlock.
        // Строка parking уже заблокирована выше, поэтому создание новой
        // сессии для этой парковки не может пройти параллельно с удалением.
        const activeSessions = await client.query(
    `SELECT id
     FROM parking_sessions
     WHERE data->>'parkingId' = $1
       AND data->>'active' = 'true'
     LIMIT 1`,
    [String(req.params.id)]
);
if (activeSessions.rowCount > 0) {
    await client.query('ROLLBACK');
    return res.status(409).json({
        success: false,
        error: 'Нельзя удалить парковку, пока на ней есть активные сессии'
    });
}
       await client.query(
        'DELETE FROM favorites WHERE parking_id = $1',
         [req.params.id]
    );
    await client.query(
        'DELETE FROM parking_confirmations WHERE parking_id = $1',
        [req.params.id]
    );
    await client.query(
        'DELETE FROM parkings WHERE id = $1',
        [req.params.id]
    );
        await client.query('COMMIT');
        return res.json({ success: true });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката удаления парковки:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка удаления парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось удалить парковку'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ИЗМЕНЕНИЕ ЗАНЯТОСТИ ПАРКОВКИ В POSTGRESQL
// ============================================
app.patch('/api/parkings/:id/occupancy', requireAuth, requireRegisteredUser, occupancyUpdateRateLimiter, async (req, res) => {
       const delta = req.body?.delta;
    if (
        typeof delta !== 'number' ||
        !Number.isInteger(delta) ||
        (delta !== 1 && delta !== -1)
    ) {
        return res.status(400).json({
            success: false,
            error: 'Допустимо изменить занятость только на одно место'
        });
    }
    const operationId = String(req.get('Idempotency-Key') || '').trim();
    if (operationId.length > 128) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный идентификатор операции'
        });
    }
    const userId = String(req.authUser.id);
    const operationType =
        `parking_occupancy:${String(req.params.id)}:${delta}`;
    let client;

    try {
        client = await pool.connect();
        await client.query('BEGIN');

        if (operationId) {
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [`${userId}:${operationId}`]
            );
            const previousOperation = await client.query(
                `SELECT operation_type, response
                 FROM processed_operations
                 WHERE user_id = $1 AND operation_id = $2`,
                [userId, operationId]
            );
            if (previousOperation.rowCount > 0) {
                const previous = previousOperation.rows[0];
                await client.query('COMMIT');
                if (previous.operation_type !== operationType) {
                    return res.status(409).json({
                        success: false,
                        error: 'Идентификатор уже использован для другой операции'
                    });
                }
                const savedResponse = previous.response || {};
                return res
                    .status(savedResponse.statusCode || 200)
                    .json(savedResponse.body || {
                        success: false,
                        error: 'Не удалось восстановить результат операции'
                    });
            }
        }

        const result = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
      const parking = result.rows[0].data || {};
const total = Number(parking.totalSpots || 0);
const occupancyBefore = await getParkingOccupancyBreakdown(
    client,
    req.params.id,
    parking
);
const previousOccupied = occupancyBefore.totalOccupied;
const newManualOccupied = occupancyBefore.manualOccupied + delta;
const newOccupied = newManualOccupied + occupancyBefore.activeSessions;
if (
    !Number.isInteger(total) ||
    !Number.isInteger(newManualOccupied) ||
    newManualOccupied < 0 ||
    newOccupied < 0 ||
    newOccupied > total
) {
    await client.query('ROLLBACK');
    return res.status(400).json({
        success: false,
        error: 'Нельзя изменить занятость: достигнут предел мест'
    });
}
const now = Date.now();
const username =
    req.authUser.nickname ||
    req.authUser.firstName ||
    req.authUser.username ||
    'Пользователь';
const userProfileResult = await client.query(
    'SELECT data FROM users WHERE id = $1',
    [String(req.authUser.id)]
);

const userCar = userProfileResult.rows[0]?.data?.car || {};

const carSnapshot = {
    brand: String(userCar.brand || ''),
    model: String(userCar.model || ''),
    plate: String(userCar.plate || '')
};
const historyEntry = {
    action: delta < 0 ? 'freed' : 'occupied',
    timestamp: now,
    userId: String(req.authUser.id),
    username,
    previousOccupied,
    newOccupied,
    car: carSnapshot
};
const previousHistory = Array.isArray(parking.history)
    ? parking.history
    : Object.values(parking.history || {});
const occupancyRatio = total > 0 ? newOccupied / total : 0;
const freeSpots = total - newOccupied;
let status = 'unknown';
if (total > 0) {
    if (newOccupied === 0) {
        status = 'free';
    } else {
        const occupancyRatio = newOccupied / total;
        const freeSpots = total - newOccupied;
        if (freeSpots === 0 || occupancyRatio >= 0.9) {
            status = 'occupied';
        } else if (occupancyRatio >= 0.6) {
            status = 'limited';
        } else {
            status = 'free';
        }
    }
}
const updatedParking = {
    ...parking,
    manualOccupiedSpots: newManualOccupied,
    occupiedSpots: newOccupied,
    status,
    lastUpdatedAt: now,
    lastUpdatedBy: username,
    history: pruneParkingHistory([
    ...previousHistory,
    historyEntry
])
};
        await client.query(
            'UPDATE parkings SET data = $2::jsonb WHERE id = $1',
            [req.params.id, JSON.stringify(updatedParking)]
        );

        const responseParking = { ...updatedParking };
        delete responseParking.history;
        const responseBody = {
            success: true,
            previousOccupied,
            occupiedSpots: newOccupied,
            parking: {
                ...responseParking,
                id: req.params.id
            }
        };

        if (operationId) {
            await client.query(
                `INSERT INTO processed_operations
                 (user_id, operation_id, operation_type, response)
                 VALUES ($1, $2, $3, $4::jsonb)`,
                [
                    userId,
                    operationId,
                    operationType,
                    JSON.stringify({
                        statusCode: 200,
                        body: responseBody
                    })
                ]
            );
        }

        await client.query('COMMIT');
        return res.json(responseBody);
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error(
                    'Ошибка отката изменения занятости:',
                    rollbackError
                );
            }
        }
        console.error('Ошибка изменения занятости:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось изменить занятость парковки'
        });
    } finally {
        if (client) {
            client.release();
        }
    }
});
// ============================================
// ОБРАБОТКА НЕИЗВЕСТНЫХ МАРШРУТОВ
// ============================================
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Маршрут не найден'
    });
});
// ============================================
// ОБРАБОТКА ОШИБОК JSON
// ============================================
app.use((error, req, res, next) => {
    console.error('Ошибка сервера:', error.message);
    if (error instanceof SyntaxError && error.status === 400) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный JSON'
        });
    }
    return res.status(500).json({
        success: false,
        error: 'Внутренняя ошибка сервера'
    });
});
// ============================================
// ХРАНЕНИЕ ИСТОРИИ ПАРКОВОК: 7 ДНЕЙ
// ============================================
const PARKING_HISTORY_RETENTION_MS =
    7 * 24 * 60 * 60 * 1000;

function getHistoryTimestampMs(entry) {
    const value = entry?.timestamp;

    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }

    if (typeof value === 'string') {
        if (/^[0-9]+(\.[0-9]+)?$/.test(value)) {
            return Number(value);
        }

        const parsed = Date.parse(value);

        return Number.isFinite(parsed) ? parsed : 0;
    }

    return 0;
}

function pruneParkingHistory(history) {
    const entries = Array.isArray(history)
        ? history
        : Object.values(history || {});

    const cutoff = Date.now() - PARKING_HISTORY_RETENTION_MS;

    return entries.filter(entry => {
        const timestamp = getHistoryTimestampMs(entry);

        return timestamp >= cutoff;
    });
}

// Физическая очистка старой истории в PostgreSQL
const PARKING_HISTORY_CLEANUP_BATCH_SIZE = 250;
const PARKING_HISTORY_CLEANUP_MAX_BATCHES = 4;

// За один запуск обрабатываем не более 1000 парковок.
// Курсор по id не загружает всю таблицу в память и не использует OFFSET.
async function cleanupExpiredParkingHistory() {
    let lastId = null;
    let cleanedCount = 0;

    for (
        let batchNumber = 0;
        batchNumber < PARKING_HISTORY_CLEANUP_MAX_BATCHES;
        batchNumber += 1
    ) {
        const result = await pool.query(
            "SELECT id, data FROM parkings WHERE ($1::text IS NULL OR id > $1) AND data ? 'history' ORDER BY id LIMIT $2",
            [lastId, PARKING_HISTORY_CLEANUP_BATCH_SIZE]
        );
        if (result.rows.length === 0) break;

        for (const row of result.rows) {
            lastId = row.id;
            const originalData = row.data || {};
            const oldHistory = Array.isArray(originalData.history)
                ? originalData.history
                : Object.values(originalData.history || {});
            const newHistory = pruneParkingHistory(oldHistory);
            if (newHistory.length === oldHistory.length) continue;

            // Optimistic check protects events written after SELECT.
            const updateResult = await pool.query(
                "UPDATE parkings SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{history}', $2::jsonb, true) WHERE id = $1 AND data = $3::jsonb",
                [row.id, JSON.stringify(newHistory), JSON.stringify(originalData)]
            );
            cleanedCount += updateResult.rowCount;
        }
        if (result.rows.length < PARKING_HISTORY_CLEANUP_BATCH_SIZE) break;
    }

    if (cleanedCount > 0) {
        console.log('Очищена история старше 7 дней:', cleanedCount, 'парковок');
    }
    return cleanedCount;
}
// Очистка журнала изменений включается только явной настройкой Timeweb.
const PARKING_CHANGES_RETENTION_DAYS = Number(
    process.env.PARKING_CHANGES_RETENTION_DAYS || 0
);
async function cleanupExpiredParkingChanges() {
    if (
        !Number.isInteger(PARKING_CHANGES_RETENTION_DAYS) ||
        PARKING_CHANGES_RETENTION_DAYS < 1 ||
        PARKING_CHANGES_RETENTION_DAYS > 3650
    ) {
        return;
    }
    const client = await pool.connect();
    let deletedTotal = 0;
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(72419031)');
        while (true) {
            const result = await client.query(
                `WITH expired AS (
                    SELECT id
                    FROM parking_changes
                    WHERE created_at < NOW() - ($1::integer * INTERVAL '1 day')
                    ORDER BY id
                    LIMIT 5000
                )
                DELETE FROM parking_changes AS changes
                USING expired
                WHERE changes.id = expired.id
                RETURNING changes.id`,
                [PARKING_CHANGES_RETENTION_DAYS]
            );
            if (!result.rowCount) break;
            const deletedMaxId = result.rows.reduce(
                (max, row) => BigInt(row.id) > max ? BigInt(row.id) : max,
                0n
            );
            await client.query(
                `UPDATE parking_changes_retention
                 SET min_available_cursor = GREATEST(min_available_cursor, $1::bigint),
                     updated_at = NOW()
                 WHERE id = 1`,
                [deletedMaxId.toString()]
            );
            deletedTotal += result.rowCount;
            if (result.rowCount < 5000) break;
        }
        await client.query('COMMIT');
        if (deletedTotal) {
            console.log('Очищено старых изменений парковок:', deletedTotal);
        }
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки журнала парковок:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
}
// Очистка всех ключей идемпотентности старше 30 дней.
// За один запуск удаляется только один небольшой пакет.
const PROCESSED_OPERATIONS_RETENTION_DAYS = 30;
const PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE = 1000;
async function cleanupExpiredProcessedOperations() {
    const startedAt = Date.now();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockResult = await client.query(
            'SELECT pg_try_advisory_xact_lock(72419032) AS locked'
        );
        if (!lockResult.rows[0]?.locked) {
            await client.query('COMMIT');
            console.info(
                'Очистка ключей идемпотентности пропущена: другой запуск уже выполняется',
                { durationMs: Date.now() - startedAt }
            );
            return 0;
        }
        const result = await client.query(
            `WITH expired AS (
                SELECT user_id, operation_id
                FROM processed_operations
                WHERE created_at < NOW() - ($1::integer * INTERVAL '1 day')
                ORDER BY created_at, user_id, operation_id
                LIMIT $2
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM processed_operations AS operations
            USING expired
            WHERE operations.user_id = expired.user_id
              AND operations.operation_id = expired.operation_id`,
            [
                PROCESSED_OPERATIONS_RETENTION_DAYS,
                PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE
            ]
        );
        await client.query('COMMIT');
        console.info(
            'Очистка ключей идемпотентности завершена',
            {
                deletedCount: result.rowCount,
                batchLimit: PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE,
                retentionDays: PROCESSED_OPERATIONS_RETENTION_DAYS,
                durationMs: Date.now() - startedAt
            }
        );
        return result.rowCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error(
                'Ошибка отката очистки ключей идемпотентности:',
                rollbackError.message
            );
        }
        console.error(
            'Очистка ключей идемпотентности завершилась ошибкой',
            { durationMs: Date.now() - startedAt, error: error.message }
        );
        throw error;
    } finally {
        client.release();
    }
}
// Удаляем истёкшие сессии небольшими пакетами, не блокируя активные запросы.
const AUTH_SESSION_CLEANUP_BATCH_SIZE = 1000;
async function cleanupExpiredAuthSessions() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockResult = await client.query(
            'SELECT pg_try_advisory_xact_lock(72419034) AS locked'
        );
        if (!lockResult.rows[0]?.locked) {
            await client.query('COMMIT');
            return 0;
        }
        const result = await client.query(
            "WITH expired AS (SELECT id FROM auth_sessions WHERE expires_at <= NOW() ORDER BY expires_at, id LIMIT $1 FOR UPDATE SKIP LOCKED) DELETE FROM auth_sessions AS sessions USING expired WHERE sessions.id = expired.id RETURNING sessions.id",
            [AUTH_SESSION_CLEANUP_BATCH_SIZE]
        );
        await client.query('COMMIT');
        if (result.rowCount > 0) {
            console.info('Удалены истёкшие сессии авторизации:', result.rowCount);
        }
        return result.rowCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки сессий:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
}
// ============================================
// ОЧИСТКА УСТАРЕВШИХ ЗАПИСЕЙ RATE LIMITS
// ============================================
async function cleanupExpiredRateLimits() {
    const results = await Promise.all([
        pool.query(
            `DELETE FROM api_rate_limits
             WHERE window_started_at < NOW() - INTERVAL '24 hours'`
        ),
        pool.query(
            `DELETE FROM api_ip_rate_limits
             WHERE window_started_at < NOW() - INTERVAL '24 hours'`
        )
    ]);
    const deletedCount = results.reduce(
        (sum, result) => sum + result.rowCount,
        0
    );
    if (deletedCount > 0) {
        console.log('Удалено устаревших записей лимитов:', deletedCount);
    }
}
// ============================================
// ЗАПУСК СЕРВЕРА ПОСЛЕ ПРОВЕРКИ POSTGRESQL
// ============================================
async function startServer() {
    try {
 await initializeDatabase();

// Первоначальная очистка при запуске
await cleanupExpiredRateLimits();
await cleanupExpiredParkingHistory();
await cleanupExpiredParkingChanges();
await cleanupExpiredProcessedOperations();
await cleanupExpiredAuthSessions();

// Очистка лимитов каждые 6 часов
const rateLimitCleanupTimer = setInterval(() => {
    cleanupExpiredRateLimits().catch(error => {
        console.error('Ошибка очистки лимитов:', error.message);
    });
}, 6 * 60 * 60 * 1000);

rateLimitCleanupTimer.unref();

// Очистка истории каждые 24 часа
const parkingHistoryCleanupTimer = setInterval(() => {
    cleanupExpiredParkingHistory().catch(error => {
        console.error('Ошибка очистки истории парковок:', error.message);
    });
}, 24 * 60 * 60 * 1000);

parkingHistoryCleanupTimer.unref();

// Очистка журнала изменений каждые 24 часа, если задан срок хранения.
const parkingChangesCleanupTimer = setInterval(() => {
    cleanupExpiredParkingChanges().catch(error => {
        console.error('Ошибка очистки журнала изменений парковок:', error.message);
    });
}, 24 * 60 * 60 * 1000);

parkingChangesCleanupTimer.unref();

// Очистка ключей идемпотентности занятости каждый час.
// Один запуск удаляет не более 1000 записей.
const processedOperationsCleanupTimer = setInterval(() => {
    cleanupExpiredProcessedOperations().catch(error => {
        console.error('Ошибка очистки операций занятости:', error.message);
    });
}, 60 * 60 * 1000);

processedOperationsCleanupTimer.unref();
// Очистка истёкших сессий авторизации каждый час.
const authSessionCleanupTimer = setInterval(() => {
    cleanupExpiredAuthSessions().catch(error => {
        console.error('Ошибка очистки истёкших сессий:', error.message);
    });
}, 60 * 60 * 1000);
authSessionCleanupTimer.unref();

app.listen(PORT, '0.0.0.0', () => {
            console.log(
                `Park Near API запущен на порту ${PORT}`
            );
        });
    } catch (error) {
        console.error(
            'Сервер не запущен: PostgreSQL недоступен:',
            error.message
        );

        process.exit(1);
    }
}
if (require.main === module) {
    startServer();
}

module.exports = {
    app,
    initializeDatabase,
    cleanupExpiredProcessedOperations,
    cleanupExpiredParkingHistory,
    cleanupExpiredAuthSessions,
    pool
};
