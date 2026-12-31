const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
require('dotenv').config({
    path: require('path').resolve(__dirname, '../.env')
});
const pool = require('./db');
const {
    ACHIEVEMENTS,
    calculateAchievementProgress,
    awardCompletedAchievements
} = require('./achievements');
const {
    getOrCreateDailyTask,
    recordDailyTaskAction
} = require('./daily-tasks');
const { createGracefulShutdown } = require('./graceful-shutdown');
const { readYandexJsonObject } = require('./yandex-oauth-response');
const { isValidYandexBrowserNonce } = require('./yandex-oauth-state');
const webpush = require('web-push');
const {
    resolveSafePushEndpoint,
    createPinnedHttpsAgent
} = require('./push-endpoint-security');
const {
    validateParkingCoordinates,
    validateParkingPutBody,
    validateParkingMetadataPatch,
    validateModerationEditBody,
    validateModerationProposedData
} = require('./parking-validation');
const {
    createVisitorToken,
    verifyVisitorToken,
    isValidOnlineVisitorSecret,
    resolveOnlineVisitorSecret
} = require('./online-presence');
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
    await awardAndNotifyAchievements(client, normalizedUserId);
}
// ============================================
// ПОДГОТОВКА СТРУКТУРЫ POSTGRESQL
// ============================================
async function initializeDatabase() {
    const statements = [
        `
        CREATE TABLE IF NOT EXISTS online_visitors (
            visitor_id TEXT PRIMARY KEY
                CHECK (visitor_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
            last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_online_visitors_last_seen
        ON online_visitors (last_seen_at)
        `,
        `
        CREATE TABLE IF NOT EXISTS online_hourly_stats (
            hour_start TIMESTAMPTZ PRIMARY KEY,
            peak_count INTEGER NOT NULL DEFAULT 0 CHECK (peak_count >= 0),
            sampled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS online_presence_settings (
            id SMALLINT PRIMARY KEY CHECK (id = 1),
            visitor_secret TEXT NOT NULL
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS user_achievements (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            achievement_id TEXT NOT NULL,
            reward_xp INTEGER NOT NULL DEFAULT 0 CHECK (reward_xp >= 0),
            awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, achievement_id)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS user_daily_tasks (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            task_date DATE NOT NULL,
            task_id TEXT NOT NULL,
            progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0),
            completed_at TIMESTAMPTZ,
            reward_xp_awarded_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, task_date)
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
        CREATE INDEX IF NOT EXISTS idx_login_tokens_created_at
        ON login_tokens (created_at)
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
        CREATE TABLE IF NOT EXISTS parking_capacity_reports (
            id TEXT PRIMARY KEY,
            parking_id TEXT NOT NULL REFERENCES parkings(id) ON DELETE CASCADE,
            reported_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            total_spots INTEGER NOT NULL CHECK (total_spots BETWEEN 1 AND 500),
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE UNIQUE INDEX IF NOT EXISTS idx_capacity_reports_one_pending
        ON parking_capacity_reports (parking_id) WHERE status = 'pending'
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_capacity_report_confirmations (
            report_id TEXT NOT NULL REFERENCES parking_capacity_reports(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (report_id, user_id)
        )
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_availability_reports (
            id TEXT PRIMARY KEY,
            parking_id TEXT NOT NULL REFERENCES parkings(id) ON DELETE CASCADE,
            reported_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            free_spots INTEGER NOT NULL CHECK (free_spots BETWEEN 0 AND 500),
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'confirmed', 'rejected', 'stale')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        ALTER TABLE parking_availability_reports
        DROP CONSTRAINT IF EXISTS parking_availability_reports_status_check
        `,
        `
        ALTER TABLE parking_availability_reports
        ADD CONSTRAINT parking_availability_reports_status_check
        CHECK (status IN ('pending', 'confirmed', 'rejected', 'stale'))
        `,
        `
        CREATE UNIQUE INDEX IF NOT EXISTS idx_availability_reports_one_pending
        ON parking_availability_reports (parking_id) WHERE status = 'pending'
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_availability_report_confirmations (
            report_id TEXT NOT NULL REFERENCES parking_availability_reports(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (report_id, user_id)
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
        CREATE INDEX IF NOT EXISTS idx_api_rate_limits_window
        ON api_rate_limits (window_started_at)
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_api_ip_rate_limits_window
        ON api_ip_rate_limits (window_started_at)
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
            reviewed_at TIMESTAMPTZ,
            original_data JSONB
        )
        `,
        `
        ALTER TABLE parking_moderation
        ADD COLUMN IF NOT EXISTS original_data JSONB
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
        CREATE TABLE IF NOT EXISTS push_notification_outbox (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            event_key TEXT NOT NULL UNIQUE,
            payload JSONB NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'skipped', 'cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            locked_at TIMESTAMPTZ,
            sent_at TIMESTAMPTZ,
            last_error TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_push_notification_outbox_due
        ON push_notification_outbox (next_attempt_at, created_at)
        WHERE status IN ('pending', 'processing')
        `,
        `
        CREATE TABLE IF NOT EXISTS push_notification_deliveries (
            id TEXT PRIMARY KEY,
            outbox_id TEXT NOT NULL
                REFERENCES push_notification_outbox(id) ON DELETE CASCADE,
            subscription_id TEXT NOT NULL
                REFERENCES push_subscriptions(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            locked_at TIMESTAMPTZ,
            sent_at TIMESTAMPTZ,
            last_error TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (outbox_id, subscription_id)
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_push_notification_deliveries_due
        ON push_notification_deliveries (outbox_id, status, next_attempt_at)
        `,
        `
        CREATE TABLE IF NOT EXISTS notification_jobs (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL
                REFERENCES users(id) ON DELETE CASCADE,
            session_id TEXT NOT NULL
                REFERENCES parking_sessions(id) ON DELETE CASCADE,
            type TEXT NOT NULL CHECK (type IN ('parking_reminder')),
            event_key TEXT NOT NULL UNIQUE,
            scheduled_at TIMESTAMPTZ NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'processing', 'sent', 'cancelled', 'skipped', 'failed')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            locked_at TIMESTAMPTZ,
            sent_at TIMESTAMPTZ,
            last_error TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_notification_jobs_due
        ON notification_jobs (scheduled_at, id)
        WHERE status IN ('pending', 'processing')
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_notification_jobs_user
        ON notification_jobs (user_id, status, scheduled_at DESC)
        `,
        `
        CREATE TABLE IF NOT EXISTS parking_reminder_action_tokens (
            id TEXT PRIMARY KEY,
            token_hash TEXT NOT NULL UNIQUE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            session_id TEXT NOT NULL REFERENCES parking_sessions(id) ON DELETE CASCADE,
            expires_at TIMESTAMPTZ NOT NULL,
            used_at TIMESTAMPTZ,
            response TEXT CHECK (response IN ('still_here', 'finish_parking')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `,
        `
        CREATE INDEX IF NOT EXISTS idx_parking_reminder_action_tokens_expiry
        ON parking_reminder_action_tokens (expires_at)
        `,
        `
        CREATE OR REPLACE FUNCTION parknear_json_coordinate(
            source JSONB, primary_key TEXT, secondary_key TEXT,
            min_value DOUBLE PRECISION, max_value DOUBLE PRECISION
        ) RETURNS DOUBLE PRECISION
        LANGUAGE SQL IMMUTABLE PARALLEL SAFE
        AS $parknear_coordinate$
            SELECT CASE
                WHEN length(COALESCE(source->>primary_key, '')) <= 32
                 AND COALESCE(source->>primary_key, '') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$'
                THEN CASE WHEN (source->>primary_key)::numeric BETWEEN min_value::numeric AND max_value::numeric
                          THEN (source->>primary_key)::double precision ELSE NULL END
                WHEN length(COALESCE(source->>secondary_key, '')) <= 32
                 AND COALESCE(source->>secondary_key, '') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$'
                THEN CASE WHEN (source->>secondary_key)::numeric BETWEEN min_value::numeric AND max_value::numeric
                          THEN (source->>secondary_key)::double precision ELSE NULL END
                ELSE NULL
            END
        $parknear_coordinate$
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
        CREATE INDEX IF NOT EXISTS idx_parking_sessions_user_history
        ON parking_sessions (
            (data->>'userId'),
            created_at DESC,
            id DESC
        )
        WHERE data->>'active' = 'false'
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
               AND index_relation.relname = 'idx_processed_operations_created'`
        );
        if (processedOperationsIndex.rows.length > 0) {
            const existingIndex = processedOperationsIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error('Имя idx_processed_operations_created занято не индексом');
            }
            if (!existingIndex.indisvalid || !existingIndex.indisready || existingIndex.table_name !== 'processed_operations') {
                await indexClient.query('DROP INDEX CONCURRENTLY IF EXISTS idx_processed_operations_created');
            }
        }
        await indexClient.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS
                idx_processed_operations_created
             ON processed_operations (created_at, user_id, operation_id)`
        );
        await indexClient.query(
            'DROP INDEX CONCURRENTLY IF EXISTS idx_processed_operations_occupancy_created'
        );
        
        // CREATE INDEX CONCURRENTLY can leave an INVALID index after a failure.        // CREATE INDEX CONCURRENTLY can leave an INVALID index after a failure.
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
        
        const coordinateIndexes = [
            { name: 'idx_parkings_latitude', expression: "parknear_json_coordinate(data, 'lat', 'latitude', -90, 90)" },
            { name: 'idx_parkings_longitude', expression: "parknear_json_coordinate(data, 'lng', 'longitude', -180, 180)" }
        ];
        for (const coordinateIndex of coordinateIndexes) {
            const existing = await indexClient.query(
                `SELECT index_relation.relkind, index_state.indisvalid,
                        index_state.indisready, table_relation.relname AS table_name
                 FROM pg_class AS index_relation
                 JOIN pg_namespace AS index_namespace ON index_namespace.oid = index_relation.relnamespace
                 LEFT JOIN pg_index AS index_state ON index_state.indexrelid = index_relation.oid
                 LEFT JOIN pg_class AS table_relation ON table_relation.oid = index_state.indrelid
                 WHERE index_namespace.nspname = current_schema() AND index_relation.relname = $1`,
                [coordinateIndex.name]
            );
            if (existing.rows.length > 0) {
                const current = existing.rows[0];
                if (!['i', 'I'].includes(current.relkind)) throw new Error('Имя индекса занято не индексом: ' + coordinateIndex.name);
                if (!current.indisvalid || !current.indisready || current.table_name !== 'parkings') {
                    await indexClient.query('DROP INDEX CONCURRENTLY IF EXISTS ' + coordinateIndex.name);
                }
            }
            await indexClient.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS ' + coordinateIndex.name + ' ON parkings (' + coordinateIndex.expression + ')');
        }
        // Защита инварианта: у пользователя может быть не более одной активной сессии.
        // Сначала проверяем legacy-данные. Не удаляем и не меняем сессии автоматически.
        const duplicateActiveSessions = await indexClient.query(
            `SELECT data->>'userId' AS user_id, COUNT(*)::int AS session_count
             FROM parking_sessions
             WHERE data->>'active' = 'true'
               AND NULLIF(data->>'userId', '') IS NOT NULL
             GROUP BY data->>'userId'
             HAVING COUNT(*) > 1
             LIMIT 10`
        );
        if (duplicateActiveSessions.rowCount > 0) {
            throw new Error(
                'Невозможно создать idx_parking_sessions_one_active_per_user: найдены пользователи с несколькими активными сессиями: ' +
                duplicateActiveSessions.rows.map(row => row.user_id + ' (' + row.session_count + ')').join(', ')
            );
        }
        const activeUserIndex = await indexClient.query(
            `SELECT index_relation.relkind, index_namespace.nspname AS index_schema,
                    index_state.indisvalid, index_state.indisready,
                    table_relation.relname AS table_name,
                    table_namespace.nspname AS table_schema
             FROM pg_class AS index_relation
             JOIN pg_namespace AS index_namespace ON index_namespace.oid = index_relation.relnamespace
             LEFT JOIN pg_index AS index_state ON index_state.indexrelid = index_relation.oid
             LEFT JOIN pg_class AS table_relation ON table_relation.oid = index_state.indrelid
             LEFT JOIN pg_namespace AS table_namespace ON table_namespace.oid = table_relation.relnamespace
             WHERE index_namespace.nspname = current_schema()
               AND index_relation.relname = 'idx_parking_sessions_one_active_per_user'`
        );
        if (activeUserIndex.rows.length > 0) {
            const existingIndex = activeUserIndex.rows[0];
            if (!['i', 'I'].includes(existingIndex.relkind)) {
                throw new Error('Имя idx_parking_sessions_one_active_per_user занято не индексом');
            }
            const isExpectedIndex =
                existingIndex.table_schema === existingIndex.index_schema &&
                existingIndex.table_name === 'parking_sessions';
            if (!existingIndex.indisvalid || !existingIndex.indisready || !isExpectedIndex) {
                await indexClient.query(
                    'DROP INDEX CONCURRENTLY IF EXISTS idx_parking_sessions_one_active_per_user'
                );
            }
        }
        await indexClient.query(
            `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS
                idx_parking_sessions_one_active_per_user
             ON parking_sessions ((data->>'userId'))
             WHERE data->>'active' = 'true'
               AND NULLIF(data->>'userId', '') IS NOT NULL`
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
let ONLINE_VISITOR_SECRET = process.env.ONLINE_VISITOR_SECRET || '';
const PORT = process.env.PORT || 3000;
let httpServer = null;
const backgroundTimers = [];
const shutdownServer = createGracefulShutdown({
    getServer: () => httpServer,
    pool,
    timers: backgroundTimers,
    timeoutMs: 10_000
});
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
// ОТПРАВКА WEB PUSH ПОЛЬЗОВАТЕЛЮ
// ============================================
async function sendPushToSubscription(subscription, payload) {
    if (!isWebPushConfigured) {
        return { status: 'retry', reason: 'web_push_not_configured' };
    }
    if (!subscription?.endpoint) {
        return { status: 'expired', reason: 'invalid_subscription' };
    }

    let endpoint;
    try {
        endpoint = await resolveSafePushEndpoint(subscription.endpoint);
    } catch (error) {
        if (error.code === 'EAI_AGAIN' || error.code === 'ETIMEDOUT') {
            return { status: 'retry', reason: `push_dns_${error.code.toLowerCase()}` };
        }
        return { status: 'expired', reason: 'unsafe_or_invalid_endpoint' };
    }

    const agent = createPinnedHttpsAgent(endpoint);
    try {
        await webpush.sendNotification(
            subscription,
            JSON.stringify(payload || {}),
            { agent, timeout: 10000 }
        );
        return { status: 'sent' };
    } catch (error) {
        const statusCode = Number(error.statusCode || 0);
        if (statusCode === 404 || statusCode === 410) {
            return { status: 'expired', reason: `push_endpoint_${statusCode}` };
        }
        const retryable =
            !statusCode ||
            statusCode === 408 ||
            statusCode === 425 ||
            statusCode === 429 ||
            statusCode >= 500;
        return {
            status: retryable ? 'retry' : 'failed',
            reason: statusCode ? `push_http_${statusCode}` : 'push_network_error'
        };
    } finally {
        agent.destroy();
    }
}
const DEFAULT_NOTIFICATION_PREFERENCES = Object.freeze({
    parkingReminders: false,
    parkingReminderDelayMinutes: 120
});
const ALLOWED_PARKING_REMINDER_DELAYS = new Set([60, 120, 180, 240]);

function normalizeNotificationPreferences(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
    const delay = Number(source.parkingReminderDelayMinutes);
    return {
        parkingReminders: source.parkingReminders === true,
        parkingReminderDelayMinutes: ALLOWED_PARKING_REMINDER_DELAYS.has(delay)
            ? delay
            : DEFAULT_NOTIFICATION_PREFERENCES.parkingReminderDelayMinutes
    };
}

async function enqueuePushNotification(client, { userId, eventKey, payload }) {
    const normalizedUserId = String(userId || '').trim();
    const normalizedEventKey = String(eventKey || '').trim();
    if (!normalizedUserId || !normalizedEventKey || normalizedEventKey.length > 200) {
        throw new Error('Некорректные данные события Push-уведомления');
    }
    await client.query(
        `INSERT INTO push_notification_outbox
            (id, user_id, event_key, payload)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
            crypto.randomUUID(),
            normalizedUserId,
            normalizedEventKey,
            JSON.stringify(payload || {})
        ]
    );
}


async function awardAndNotifyAchievements(client, userId) {
    const awarded = await awardCompletedAchievements(client, userId);
    for (const achievement of awarded) {
        // Achievement metadata is resolved from the server-owned catalogue.
        const definition = ACHIEVEMENTS.find(
            item => item.id === achievement.achievement_id
        );
        if (!definition) continue;

        const rewardXp = Math.max(0, Number(achievement.reward_xp) || 0);
        await enqueuePushNotification(client, {
            userId,
            eventKey: `achievement-unlocked:${String(userId)}:${definition.id}`,
            payload: {
                title: 'Новое достижение!',
                body: rewardXp > 0
                    ? `«${definition.title}». Награда: +${rewardXp} XP.`
                    : `Вы получили достижение «${definition.title}».`,
                tag: `achievement-${definition.id}`,
                data: {
                    type: 'achievement_unlocked',
                    achievementId: definition.id,
                    url: '/#profile'
                }
            }
        });
    }
    return awarded;
}

async function isParkingReminderEligible(userId, sessionId) {
    const result = await pool.query(
        `SELECT users.data AS user_data, sessions.data AS session_data
         FROM parking_sessions AS sessions
         JOIN users ON users.id = sessions.data->>'userId'
         WHERE sessions.id = $1
           AND sessions.data->>'userId' = $2`,
        [String(sessionId), String(userId)]
    );
    const row = result.rows[0];
    if (!row) return false;
    const active =
        row.session_data?.active === true ||
        row.session_data?.active === 'true';
    const preferences = normalizeNotificationPreferences(
        row.user_data?.notificationPreferences
    );
    return active && preferences.parkingReminders;
}

// Повторно планируем напоминание только если ни одно устройство не получило
// событие. Ограничение по attempts предотвращает бесконечный цикл при
// отсутствующей или постоянно недоступной Push-подписке.
const PARKING_REMINDER_DELIVERY_RETRY_DELAY_MINUTES = 15;
const MAX_PARKING_REMINDER_DELIVERY_ATTEMPTS = 3;

async function rescheduleUndeliveredParkingReminder({
    userId,
    sessionId,
    eventKey,
    reason = 'push_delivery_not_confirmed'
}) {
    if (!userId || !sessionId || !eventKey) return false;
    if (!(await isParkingReminderEligible(userId, sessionId))) return false;

    const nextEventKey =
        `parking-reminder:${String(sessionId)}:retry:${crypto.randomUUID()}`;
    const result = await pool.query(
        `UPDATE notification_jobs
         SET event_key = $4,
             scheduled_at = NOW() + ($5::integer * INTERVAL '1 minute'),
             status = CASE
                 WHEN attempts < $6 THEN 'pending'
                 ELSE 'failed'
             END,
             locked_at = NULL,
             sent_at = NULL,
             last_error = $7,
             updated_at = NOW()
         WHERE user_id = $1
           AND session_id = $2
           AND type = 'parking_reminder'
           AND event_key = $3
           AND status = 'sent'
         RETURNING status`,
        [
            String(userId),
            String(sessionId),
            String(eventKey),
            nextEventKey,
            PARKING_REMINDER_DELIVERY_RETRY_DELAY_MINUTES,
            MAX_PARKING_REMINDER_DELIVERY_ATTEMPTS,
            String(reason).slice(0, 250)
        ]
    );

    return result.rows[0]?.status || false;
}

async function processPushNotificationOutbox(batchSize = 10) {
    if (!isWebPushConfigured) return 0;
    const safeBatchSize = Number.isInteger(batchSize)
        ? Math.min(Math.max(batchSize, 1), 50)
        : 10;
    const client = await pool.connect();
    let jobs = [];
    try {
        await client.query('BEGIN');
        const claimed = await client.query(
            `WITH due_events AS (
                SELECT id
                FROM push_notification_outbox
                WHERE (
                    status = 'pending'
                    AND next_attempt_at <= NOW()
                ) OR (
                    status = 'processing'
                    AND locked_at < NOW() - INTERVAL '2 minutes'
                )
                ORDER BY next_attempt_at ASC, created_at ASC, id ASC
                LIMIT $1
                FOR UPDATE SKIP LOCKED
            )
            UPDATE push_notification_outbox AS events
            SET status = 'processing',
                attempts = events.attempts + 1,
                locked_at = NOW(),
                updated_at = NOW()
            FROM due_events
            WHERE events.id = due_events.id
            RETURNING events.id, events.user_id, events.payload, events.attempts, events.event_key`,
            [safeBatchSize]
        );
        jobs = claimed.rows;
        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката захвата Push outbox:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }

    for (const job of jobs) {
        try {
            const currentResult = await pool.query(
                `SELECT payload, status, event_key
                 FROM push_notification_outbox
                 WHERE id = $1`,
                [job.id]
            );
            const current = currentResult.rows[0];
            if (!current || current.status !== 'processing') continue;
            const payload = current.payload || {};
            const isReminder = payload.data?.type === 'parking_reminder';
            const sessionId = String(payload.data?.sessionId || '');

            if (
                isReminder &&
                (!sessionId || !(await isParkingReminderEligible(job.user_id, sessionId)))
            ) {
                await pool.query(
                    `UPDATE push_notification_outbox
                     SET status = 'cancelled', locked_at = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'processing'`,
                    [job.id]
                );
                await pool.query(
                    `UPDATE push_notification_deliveries
                     SET status = 'cancelled', locked_at = NULL, updated_at = NOW()
                     WHERE outbox_id = $1 AND status IN ('pending', 'processing')`,
                    [job.id]
                );
                continue;
            }

            const subscriptions = await pool.query(
                `SELECT id
                 FROM push_subscriptions
                 WHERE user_id = $1
                 ORDER BY created_at ASC, id ASC`,
                [job.user_id]
            );
            if (!subscriptions.rows.length) {
                await pool.query(
                    `UPDATE push_notification_outbox
                     SET status = 'skipped',
                         locked_at = NULL,
                         last_error = 'no_active_push_subscription',
                         updated_at = NOW()
                     WHERE id = $1 AND status = 'processing'`,
                    [job.id]
                );
                if (isReminder && sessionId) {
                    await rescheduleUndeliveredParkingReminder({
                        userId: job.user_id,
                        sessionId,
                        eventKey: current.event_key,
                        reason: 'no_active_push_subscription'
                    });
                }
                continue;
            }

            for (const subscriptionRow of subscriptions.rows) {
                await pool.query(
                    `INSERT INTO push_notification_deliveries
                        (id, outbox_id, subscription_id)
                     VALUES ($1, $2, $3)
                     ON CONFLICT (outbox_id, subscription_id) DO NOTHING`,
                    [crypto.randomUUID(), job.id, subscriptionRow.id]
                );
            }

            const deliveries = await pool.query(
                `SELECT
                    deliveries.id,
                    deliveries.subscription_id,
                    subscriptions.data AS subscription_data
                 FROM push_notification_deliveries AS deliveries
                 JOIN push_subscriptions AS subscriptions
                   ON subscriptions.id = deliveries.subscription_id
                  AND subscriptions.user_id = $2
                 WHERE deliveries.outbox_id = $1
                   AND (
                       (deliveries.status = 'pending'
                        AND deliveries.next_attempt_at <= NOW())
                       OR
                       (deliveries.status = 'processing'
                        AND deliveries.locked_at < NOW() - INTERVAL '2 minutes')
                   )
                 ORDER BY deliveries.created_at ASC, deliveries.id ASC`,
                [job.id, job.user_id]
            );

            for (const item of deliveries.rows) {
                const eventState = await pool.query(
                    'SELECT status FROM push_notification_outbox WHERE id = $1',
                    [job.id]
                );
                if (eventState.rows[0]?.status !== 'processing') break;

                if (
                    isReminder &&
                    !(await isParkingReminderEligible(job.user_id, sessionId))
                ) {
                    await pool.query(
                        `UPDATE push_notification_outbox
                         SET status = 'cancelled', locked_at = NULL, updated_at = NOW()
                         WHERE id = $1 AND status = 'processing'`,
                        [job.id]
                    );
                    await pool.query(
                        `UPDATE push_notification_deliveries
                         SET status = 'cancelled', locked_at = NULL, updated_at = NOW()
                         WHERE outbox_id = $1 AND status IN ('pending', 'processing')`,
                        [job.id]
                    );
                    break;
                }

                const claimedDelivery = await pool.query(
                    `UPDATE push_notification_deliveries
                     SET status = 'processing',
                         attempts = attempts + 1,
                         locked_at = NOW(),
                         updated_at = NOW()
                     WHERE id = $1
                       AND (
                           (status = 'pending' AND next_attempt_at <= NOW())
                           OR
                           (status = 'processing'
                            AND locked_at < NOW() - INTERVAL '2 minutes')
                       )
                     RETURNING attempts`,
                    [item.id]
                );
                if (!claimedDelivery.rowCount) continue;

                await pool.query(
                    `UPDATE push_notification_outbox
                     SET locked_at = NOW(), updated_at = NOW()
                     WHERE id = $1 AND status = 'processing'`,
                    [job.id]
                );

                const subscription = item.subscription_data?.subscription;
                const result = await sendPushToSubscription(subscription, payload);
                const attempts = claimedDelivery.rows[0].attempts;

                if (result.status === 'sent') {
                    await pool.query(
                        `UPDATE push_notification_deliveries
                         SET status = 'sent',
                             sent_at = NOW(),
                             locked_at = NULL,
                             last_error = NULL,
                             updated_at = NOW()
                         WHERE id = $1 AND status = 'processing'`,
                        [item.id]
                    );
                } else if (result.status === 'expired') {
                    // FK ON DELETE CASCADE удаляет и связанную delivery-запись.
                    // Если это была последняя подписка, итоговая outbox-сводка
                    // станет skipped и планировщик ограниченно повторит напоминание.
                    await pool.query(
                        `DELETE FROM push_subscriptions
                         WHERE id = $1 AND user_id = $2`,
                        [item.subscription_id, job.user_id]
                    );
                } else if (result.status === 'retry' && attempts < 5) {
                    const retryMinutes = Math.min(60, 2 ** attempts);
                    await pool.query(
                        `UPDATE push_notification_deliveries
                         SET status = 'pending',
                             next_attempt_at = NOW() + ($2::integer * INTERVAL '1 minute'),
                             locked_at = NULL,
                             last_error = $3,
                             updated_at = NOW()
                         WHERE id = $1 AND status = 'processing'`,
                        [item.id, retryMinutes, String(result.reason || 'push_delivery_failed')]
                    );
                } else {
                    await pool.query(
                        `UPDATE push_notification_deliveries
                         SET status = 'failed',
                             locked_at = NULL,
                             last_error = $2,
                             updated_at = NOW()
                         WHERE id = $1 AND status = 'processing'`,
                        [item.id, String(result.reason || 'push_delivery_failed').slice(0, 250)]
                    );
                }
            }

            const totalsResult = await pool.query(
                `SELECT
                    COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS outstanding,
                    COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
                    COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
                    MIN(next_attempt_at) FILTER (WHERE status = 'pending') AS next_attempt_at
                 FROM push_notification_deliveries
                 WHERE outbox_id = $1`,
                [job.id]
            );
            const totals = totalsResult.rows[0] || {};
            if (Number(totals.outstanding) > 0) {
                await pool.query(
                    `UPDATE push_notification_outbox
                     SET status = 'pending',
                         next_attempt_at = COALESCE($2, NOW() + INTERVAL '1 minute'),
                         locked_at = NULL,
                         updated_at = NOW()
                     WHERE id = $1 AND status = 'processing'`,
                    [job.id, totals.next_attempt_at]
                );
            } else {
                // Частичная доставка считается успехом: хотя бы одно устройство
                // уже получило уведомление, поэтому не создаём дубликат повторно.
                const sentCount = Number(totals.sent) || 0;
                const failedCount = Number(totals.failed) || 0;
                const finalStatus = sentCount > 0
                    ? 'sent'
                    : failedCount > 0
                        ? 'failed'
                        : 'skipped';
                await pool.query(
                    `UPDATE push_notification_outbox
                     SET status = $2,
                         sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE sent_at END,
                         locked_at = NULL,
                         last_error = CASE WHEN $2 = 'failed' THEN 'all_device_deliveries_failed' ELSE NULL END,
                         updated_at = NOW()
                     WHERE id = $1 AND status = 'processing'`,
                    [job.id, finalStatus]
                );
                if (isReminder && sessionId && sentCount === 0) {
                    await rescheduleUndeliveredParkingReminder({
                        userId: job.user_id,
                        sessionId,
                        eventKey: current.event_key,
                        reason: finalStatus === 'skipped'
                            ? 'push_delivery_skipped'
                            : 'all_device_deliveries_failed'
                    });
                }
            }
        } catch (error) {
            console.error('Ошибка обработки Push outbox:', job.id, error.message);
            const failedOutbox = await pool.query(
                `UPDATE push_notification_outbox
                 SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END,
                     next_attempt_at = NOW() + INTERVAL '5 minutes',
                     locked_at = NULL,
                     last_error = $2,
                     updated_at = NOW()
                 WHERE id = $1 AND status = 'processing'
                 RETURNING status`,
                [job.id, String(error.message || 'push_outbox_failed').slice(0, 250)]
            );
            const failedPayload = job.payload || {};
            if (
                failedOutbox.rows[0]?.status === 'failed' &&
                failedPayload.data?.type === 'parking_reminder' &&
                failedPayload.data?.sessionId
            ) {
                await rescheduleUndeliveredParkingReminder({
                    userId: job.user_id,
                    sessionId: String(failedPayload.data.sessionId),
                    eventKey: job.event_key,
                    reason: 'push_outbox_retries_exhausted'
                });
            }
        }
    }
    return jobs.length;
}

async function scheduleParkingReminder(
    client,
    { userId, sessionId, startedAt, delayMinutes }
) {
    const delay = ALLOWED_PARKING_REMINDER_DELAYS.has(Number(delayMinutes))
        ? Number(delayMinutes)
        : DEFAULT_NOTIFICATION_PREFERENCES.parkingReminderDelayMinutes;
    const startedAtMs = Number(startedAt);
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
        throw new Error('Некорректное время начала парковочной сессии');
    }
    const normalizedUserId = String(userId);
    const normalizedSessionId = String(sessionId);
    const scheduledAt = new Date(
        Math.max(Date.now(), startedAtMs + delay * 60 * 1000)
    );

    // Один parking_reminder job на сессию. Ранее повторное включение
    // напоминаний после ответа "Я ещё здесь" могло создать вторую строку,
    // потому что event_key у существующей задачи уже менялся.
    const existing = await client.query(
        `SELECT id, status
         FROM notification_jobs
         WHERE user_id = $1
           AND session_id = $2
           AND type = 'parking_reminder'
         ORDER BY
             CASE WHEN status IN ('pending', 'processing', 'sent') THEN 0 ELSE 1 END,
             created_at DESC,
             id DESC
         LIMIT 1
         FOR UPDATE`,
        [normalizedUserId, normalizedSessionId]
    );

    if (existing.rowCount > 0) {
        const keepId = existing.rows[0].id;
        // Уже отправленное в outbox или обрабатываемое напоминание не нужно
        // ставить второй раз только потому, что пользователь сохранил настройки.
        if (['sent', 'processing'].includes(existing.rows[0].status)) return;

        await client.query(
            `UPDATE notification_jobs
             SET event_key = $2,
                 scheduled_at = $3,
                 status = 'pending',
                 attempts = 0,
                 locked_at = NULL,
                 sent_at = NULL,
                 last_error = NULL,
                 updated_at = NOW()
             WHERE id = $1`,
            [
                keepId,
                `parking-reminder:${normalizedSessionId}:schedule:${crypto.randomUUID()}`,
                scheduledAt
            ]
        );
        await client.query(
            `UPDATE notification_jobs
             SET status = 'cancelled',
                 locked_at = NULL,
                 updated_at = NOW()
             WHERE user_id = $1
               AND session_id = $2
               AND type = 'parking_reminder'
               AND id <> $3
               AND status IN ('pending', 'processing')`,
            [normalizedUserId, normalizedSessionId, keepId]
        );
        return;
    }

    await client.query(
        `INSERT INTO notification_jobs (
            id, user_id, session_id, type, event_key, scheduled_at
         )
         VALUES ($1, $2, $3, 'parking_reminder', $4, $5)`,
        [
            crypto.randomUUID(),
            normalizedUserId,
            normalizedSessionId,
            `parking-reminder:${normalizedSessionId}`,
            scheduledAt
        ]
    );
}

async function processDueNotificationJobs(batchSize = 50) {
    const safeBatchSize = Number.isInteger(batchSize)
        ? Math.min(Math.max(batchSize, 1), 100)
        : 50;
    const client = await pool.connect();
    let jobs = [];
    try {
        await client.query('BEGIN');
        const claimed = await client.query(
            `WITH due_jobs AS (
                SELECT id
                FROM notification_jobs
                WHERE (
                    status = 'pending'
                    AND scheduled_at <= NOW()
                ) OR (
                    status = 'processing'
                    AND locked_at < NOW() - INTERVAL '5 minutes'
                )
                ORDER BY scheduled_at ASC, id ASC
                LIMIT $1
                FOR UPDATE SKIP LOCKED
            )
            UPDATE notification_jobs AS jobs
            SET status = 'processing',
                attempts = jobs.attempts + 1,
                locked_at = NOW(),
                updated_at = NOW()
            FROM due_jobs
            WHERE jobs.id = due_jobs.id
            RETURNING jobs.id, jobs.user_id, jobs.session_id,
                      jobs.type, jobs.event_key, jobs.attempts`,
            [safeBatchSize]
        );
        jobs = claimed.rows;
        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката захвата notification jobs:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }

    for (const job of jobs) {
        let jobClient;
        try {
            jobClient = await pool.connect();
            await jobClient.query('BEGIN');

            // Keep a consistent lock order with preference/session mutations.
            const userResult = await jobClient.query(
                'SELECT data FROM users WHERE id = $1 FOR UPDATE',
                [job.user_id]
            );
            const sessionResult = await jobClient.query(
                `SELECT data
                 FROM parking_sessions
                 WHERE id = $1 AND data->>'userId' = $2
                 FOR UPDATE`,
                [job.session_id, job.user_id]
            );
            const currentJobResult = await jobClient.query(
                'SELECT status FROM notification_jobs WHERE id = $1 FOR UPDATE',
                [job.id]
            );
            const userData = userResult.rows[0]?.data;
            const sessionData = sessionResult.rows[0]?.data;
            const preferences = normalizeNotificationPreferences(
                userData?.notificationPreferences
            );
            const sessionIsActive =
                sessionData?.active === true ||
                sessionData?.active === 'true';

            if (
                currentJobResult.rows[0]?.status !== 'processing' ||
                !userResult.rowCount ||
                !sessionIsActive ||
                job.type !== 'parking_reminder' ||
                !preferences.parkingReminders
            ) {
                await jobClient.query(
                    `UPDATE notification_jobs
                     SET status = 'cancelled',
                         locked_at = NULL,
                         updated_at = NOW()
                     WHERE id = $1 AND status = 'processing'`,
                    [job.id]
                );
                await jobClient.query('COMMIT');
                continue;
            }

            const parkingName = String(
                sessionData.parkingName || 'текущей парковке'
            ).slice(0, 120);
            const actionToken = crypto.randomBytes(32).toString('hex');
            await jobClient.query(
                `INSERT INTO parking_reminder_action_tokens
                    (id, token_hash, user_id, session_id, expires_at)
                 VALUES ($1, $2, $3, $4, NOW() + INTERVAL '24 hours')`,
                [crypto.randomUUID(), crypto.createHash('sha256').update(actionToken).digest('hex'), String(job.user_id), String(job.session_id)]
            );
            await enqueuePushNotification(jobClient, {
                userId: job.user_id,
                eventKey: job.event_key,
                payload: {
                    title: 'ParkNear: напоминание о парковке',
                    body: `Вы уже ${preferences.parkingReminderDelayMinutes / 60} ч на парковке «${parkingName}». Не забудьте отметить отъезд, когда уедете.`,
                    tag: `parking-reminder-${job.session_id}`,
                    actions: [
                        { action: 'still_here', title: 'Я ещё здесь' },
                        { action: 'finish_parking', title: 'Завершить парковку' }
                    ],
                    data: {
                        parkingId: String(sessionData.parkingId || ''),
                        sessionId: String(job.session_id),
                        actionToken,
                        type: 'parking_reminder'
                    }
                }
            });
            await jobClient.query(
                `UPDATE notification_jobs
                 SET status = 'sent',
                     sent_at = NOW(),
                     locked_at = NULL,
                     last_error = NULL,
                     updated_at = NOW()
                 WHERE id = $1 AND status = 'processing'`,
                [job.id]
            );
            await jobClient.query('COMMIT');
        } catch (error) {
            if (jobClient) {
                try { await jobClient.query('ROLLBACK'); } catch (rollbackError) {
                    console.error('Ошибка отката постановки Push в очередь:', rollbackError.message);
                }
            }
            console.error('Ошибка постановки напоминания в Push outbox:', job.id, error.message);
            await pool.query(
                `UPDATE notification_jobs
                 SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END,
                     scheduled_at = NOW() + INTERVAL '5 minutes',
                     locked_at = NULL,
                     last_error = $2,
                     updated_at = NOW()
                 WHERE id = $1 AND status = 'processing'`,
                [job.id, String(error.message || 'notification_job_failed').slice(0, 250)]
            );
        } finally {
            if (jobClient) jobClient.release();
        }
    }
    return jobs.length;
}

async function cleanupOldPushNotificationOutbox(batchSize = 1000) {
    const safeBatchSize = Number.isInteger(batchSize)
        ? Math.min(Math.max(batchSize, 1), 5000)
        : 1000;
    const result = await pool.query(
        `WITH expired_events AS (
            SELECT id
            FROM push_notification_outbox
            WHERE status IN ('sent', 'failed', 'skipped', 'cancelled')
              AND updated_at < NOW() - INTERVAL '30 days'
            ORDER BY updated_at ASC, id ASC
            LIMIT $1
        )
        DELETE FROM push_notification_outbox AS events
        USING expired_events
        WHERE events.id = expired_events.id
        RETURNING events.id`,
        [safeBatchSize]
    );
    return result.rowCount;
}

async function cleanupOldNotificationJobs(batchSize = 1000) {
    const safeBatchSize = Number.isInteger(batchSize)
        ? Math.min(Math.max(batchSize, 1), 5000)
        : 1000;
    const result = await pool.query(
        `WITH expired_jobs AS (
            SELECT id
            FROM notification_jobs
            WHERE status IN ('sent', 'cancelled', 'skipped', 'failed')
              AND updated_at < NOW() - INTERVAL '30 days'
            ORDER BY updated_at ASC, id ASC
            LIMIT $1
        )
        DELETE FROM notification_jobs AS jobs
        USING expired_jobs
        WHERE jobs.id = expired_jobs.id
        RETURNING jobs.id`,
        [safeBatchSize]
    );
    return result.rowCount;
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
async function createYandexPostgresSession(yandexProfile, transactionClient = null) {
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
    const ownsTransaction = !transactionClient;
    let client = transactionClient;
    try {
        if (ownsTransaction) {
            client = await pool.connect();
            await client.query('BEGIN');
        }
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
        if (ownsTransaction) {
            await client.query('COMMIT');
        }
        return {
            sessionToken,
            user,
            expiresAt: expiresAt.toISOString()
        };
    } catch (error) {
        if (ownsTransaction && client) {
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
        if (ownsTransaction && client) {
            client.release();
        }
    }
}
const yandexStartRateLimiter = createIpRateLimiter(
    'yandex_start',
    10,
    15 * 60 * 1000
);
const yandexCallbackRateLimiter = createIpRateLimiter(
    'yandex_callback',
    10,
    15 * 60 * 1000
);
const yandexCompleteRateLimiter = createIpRateLimiter(
    'yandex_complete',
    10,
    15 * 60 * 1000
);
// Чтение парковок и журнала изменений вызывается при перемещении карты.
 // Лимит выше лимитов операций записи, чтобы активная карта не блокировалась
 // после нескольких перемещений; клиент дополнительно ограничивает частоту запросов.
const parkingListRateLimiter = createIpRateLimiter(
    'parking_list',
    300,
    15 * 60 * 1000
);
const parkingDetailsRateLimiter = createIpRateLimiter(
    'parking_details',
    120,
    15 * 60 * 1000
);
const onlineVisitorTokenRateLimiter = createIpRateLimiter(
    'online_visitor_token',
    300,
    15 * 60 * 1000
);
const onlinePresenceRateLimiter = createIpRateLimiter(
    'online_presence',
    30000,
    15 * 60 * 1000
);
// ============================================
// ONLINE: ВЫДАЧА ПОДПИСАННОГО ID И УЧЁТ ПОСЕТИТЕЛЕЙ
// ============================================
app.get(
    '/api/online/visitor-token',
    onlineVisitorTokenRateLimiter,
    (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!isValidOnlineVisitorSecret(ONLINE_VISITOR_SECRET)) {
            return res.status(503).json({
                success: false,
                error: 'Счётчик онлайн временно не настроен'
            });
        }

        try {
            return res.json({
                success: true,
                token: createVisitorToken(ONLINE_VISITOR_SECRET)
            });
        } catch (error) {
            console.error('Ошибка выдачи токена онлайн-посетителя:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Не удалось создать токен посетителя'
            });
        }
    }
);
app.post(
    '/api/online/heartbeat',
    onlinePresenceRateLimiter,
    async (req, res) => {
        if (!isValidOnlineVisitorSecret(ONLINE_VISITOR_SECRET)) {
            return res.status(503).json({
                success: false,
                error: 'Счётчик онлайн временно не настроен'
            });
        }

        const verifiedVisitor = verifyVisitorToken(
            req.body?.token,
            ONLINE_VISITOR_SECRET
        );
        if (!verifiedVisitor) {
            return res.status(401).json({
                success: false,
                error: 'Недействительный токен посетителя'
            });
        }

        try {
            await pool.query(
                `INSERT INTO online_visitors (visitor_id, last_seen_at)
                 VALUES ($1, NOW())
                 ON CONFLICT (visitor_id) DO UPDATE
                 SET last_seen_at = NOW()`,
                [verifiedVisitor.visitorId]
            );

            // Сначала резервируем слот измерения. Не объединяем INSERT/UPSERT
            // и UPDATE той же строки в один SQL statement: PostgreSQL не гарантирует,
            // что два изменения одной строки через data-modifying CTE применятся
            // последовательно в рамках одного снимка данных.
            const sampleResult = await pool.query(
                `INSERT INTO online_hourly_stats
                    (hour_start, peak_count, sampled_at)
                 VALUES (date_trunc('hour', NOW()), 0, NOW())
                 ON CONFLICT (hour_start) DO UPDATE
                 SET sampled_at = NOW()
                 WHERE online_hourly_stats.sampled_at <= NOW() - INTERVAL '1 minute'
                 RETURNING hour_start`
            );

            if (sampleResult.rowCount > 0) {
                const activeResult = await pool.query(
                    `SELECT COUNT(DISTINCT visitor_id)::int AS count
                     FROM online_visitors
                     WHERE last_seen_at > NOW() - INTERVAL '60 seconds'`
                );
                await pool.query(
                    `UPDATE online_hourly_stats
                     SET peak_count = GREATEST(peak_count, $2)
                     WHERE hour_start = $1`,
                    [sampleResult.rows[0].hour_start, activeResult.rows[0].count]
                );

                await pool.query(
                    `DELETE FROM online_hourly_stats
                     WHERE hour_start < NOW() - INTERVAL '7 days'`
                );
            }

            return res.json({ success: true });
        } catch (error) {
            console.error('Ошибка обновления онлайн-счётчика:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Счётчик онлайн временно недоступен'
            });
        }
    }
);
// ============================================
const YANDEX_OAUTH_REQUEST_TIMEOUT_MS = 10_000;
// YANDEX ID — НАЧАЛО АВТОРИЗАЦИИ
// ============================================
app.get('/auth/yandex', yandexStartRateLimiter, async (req, res) => {
    try {
        const clientId = process.env.YANDEX_CLIENT_ID;
        const redirectUri = process.env.YANDEX_REDIRECT_URI;
        if (!clientId || !redirectUri) {
            return res.status(503).send('Яндекс ID не настроен на сервере');
        }
        const browserNonce = req.query.browser_nonce;
        if (!isValidYandexBrowserNonce(browserNonce)) {
            return res.status(400).send('Некорректная OAuth-транзакция браузера');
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
                    browserNonce,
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
app.get('/auth/yandex/callback', yandexCallbackRateLimiter, async (req, res) => {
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
            typeof state !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(state)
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
            !isValidYandexBrowserNonce(stateData.browserNonce) ||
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
                }),
                signal: AbortSignal.timeout(YANDEX_OAUTH_REQUEST_TIMEOUT_MS)
            }
        );
        const tokenData = await readYandexJsonObject(
            tokenResponse,
            'token'
        );

if (
    !tokenResponse.ok ||
    typeof tokenData.access_token !== 'string' ||
    tokenData.access_token.length === 0
) {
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
                },
                signal: AbortSignal.timeout(YANDEX_OAUTH_REQUEST_TIMEOUT_MS)
            }
        );
        const yandexProfile = await readYandexJsonObject(
            profileResponse,
            'profile'
        );
        if (
            !profileResponse.ok ||
            !['string', 'number'].includes(typeof yandexProfile.id) ||
            String(yandexProfile.id).length === 0 ||
            String(yandexProfile.client_id) !== String(clientId)
        ) {
            throw new Error('Не удалось подтвердить профиль Яндекса');
        }
        // До завершения handoff не создаём пользователя или auth-сессию.
        // Сохраняем только поля профиля, нужные для создания аккаунта.
        const handoffProfile = {
            id: String(yandexProfile.id),
            login: typeof yandexProfile.login === 'string' ? yandexProfile.login : '',
            first_name: typeof yandexProfile.first_name === 'string' ? yandexProfile.first_name : '',
            display_name: typeof yandexProfile.display_name === 'string' ? yandexProfile.display_name : '',
            last_name: typeof yandexProfile.last_name === 'string' ? yandexProfile.last_name : '',
            default_email: typeof yandexProfile.default_email === 'string' ? yandexProfile.default_email : '',
            is_avatar_empty: yandexProfile.is_avatar_empty === true,
            default_avatar_id: typeof yandexProfile.default_avatar_id === 'string'
                ? yandexProfile.default_avatar_id
                : ''
        };
        const handoffCode = crypto.randomBytes(32).toString('hex');
        await pool.query(
            `INSERT INTO login_tokens (token, data)
             VALUES ($1, $2::jsonb)`,
            [
                handoffCode,
                JSON.stringify({
                    provider: 'yandex_handoff',
                    yandexProfile: handoffProfile,
                    expiresAt: Date.now() + 2 * 60 * 1000
                })
            ]
        );
        const callbackParams = new URLSearchParams({
            yandex_code: handoffCode,
            yandex_nonce: stateData.browserNonce
        });
        return res.redirect(`${frontendUrl}/?${callbackParams.toString()}`);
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

    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            `DELETE FROM login_tokens
             WHERE token = $1
             RETURNING data`,
            [handoffCode]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(401).json({
                success: false,
                error: 'Код авторизации уже использован или истёк'
            });
        }

        const data = result.rows[0].data;
        if (
            data.provider !== 'yandex_handoff' ||
            Number(data.expiresAt) < Date.now() ||
            !data.yandexProfile ||
            !/^\d+$/.test(String(data.yandexProfile.id || ''))
        ) {
            await client.query('COMMIT');
            return res.status(401).json({
                success: false,
                error: 'Код авторизации недействителен'
            });
        }

        // Удаление handoff-кода и создание полноценной сессии атомарны.
        const session = await createYandexPostgresSession(
            data.yandexProfile,
            client
        );
        await client.query('COMMIT');
        return res.json({
            success: true,
            sessionToken: session.sessionToken,
            user: session.user,
            expiresAt: session.expiresAt
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Ошибка отката завершения входа Яндекс:', rollbackError.message);
            }
        }
        console.error('Ошибка завершения входа Яндекс:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Не удалось завершить вход через Яндекс'
        });
    } finally {
        if (client) {
            client.release();
        }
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

        // Push capability разрешён только для завершения конкретной сессии.
        const isParkingFinishAction = req.method === 'DELETE' &&
            /^\/api\/parking-sessions\/active\/[^/]+$/.test(req.path);
        if (isParkingFinishAction) {
            const capability = await pool.query(
                `SELECT tokens.id, users.id AS user_id,
                        users.data AS user_data, users.role AS user_role
                 FROM parking_reminder_action_tokens AS tokens
                 JOIN users ON users.id = tokens.user_id
                 JOIN parking_sessions AS sessions
                   ON sessions.id = tokens.session_id
                  AND sessions.data->>'userId' = tokens.user_id
                  AND sessions.data->>'parkingId' = $2
                 WHERE tokens.token_hash = $1
                   AND tokens.expires_at > NOW()
                   AND tokens.used_at IS NULL
                   AND sessions.data->>'active' = 'true'
                 LIMIT 1`,
                [tokenHash, String(req.params.parkingId || '')]
            );
            if (capability.rowCount) {
                req.authUser = { ...capability.rows[0].user_data, id: capability.rows[0].user_id, role: capability.rows[0].user_role };
                req.pushReminderActionTokenId = capability.rows[0].id;
                return next();
            }
        }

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
            const actionKey = typeof action === 'function' ? action(req) : action;
            const requestLimit = typeof limit === 'function' ? limit(req) : limit;
            if (!Number.isInteger(requestLimit) || requestLimit < 1) {
                return res.status(503).json({
                    success: false,
                    error: 'Некорректная настройка ограничения запросов'
                });
            }
            if (typeof actionKey !== 'string' || !actionKey || actionKey.length > 200) {
                return res.status(400).json({
                    success: false,
                    error: 'Некорректный тип операции'
                });
            }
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
                [String(req.authUser.id), actionKey, windowMs]
            );
            const row = result.rows[0];
            if (row.request_count > requestLimit) {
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
const parkingConfirmIpRateLimiter = createIpRateLimiter(
    'parking_confirm',
    120,
    15 * 60 * 1000
);
const parkingCreateRateLimiter = async (req, res, next) => {
    try {
        // Повтор уже завершённой операции с тем же ключом не должен
        // расходовать лимит создания парковок.
        const operationId = String(req.get('Idempotency-Key') || '').trim();
        if (operationId && operationId.length <= 128) {
            const previousOperation = await pool.query(
                `SELECT operation_type
                 FROM processed_operations
                 WHERE user_id = $1 AND operation_id = $2`,
                [String(req.authUser.id), operationId]
            );
            if (
                previousOperation.rowCount > 0 &&
                previousOperation.rows[0].operation_type === 'create_parking'
            ) {
                return next();
            }
        }

        const role = req.authUser?.role;
        const limit = role === 'admin'
            ? 300
            : role === 'moderator'
                ? 150
                : 30;

        return createUserRateLimiter(
            'parking_create',
            limit,
            60 * 60 * 1000
        )(req, res, next);
    } catch (error) {
        console.error('Ошибка проверки лимита создания парковок:', error.message);
        return res.status(503).json({
            success: false,
            error: 'Сервис временно недоступен'
        });
    }
};
const pushSubscriptionRateLimiter = createUserRateLimiter(
    'push_subscription',
    10,
    15 * 60 * 1000
);
const pushSubscriptionCheckRateLimiter = createUserRateLimiter(
    'push_subscription_check',
    60,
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
const parkingOccupancyUserRateLimiter = createUserRateLimiter(
    req => 'occupancy_update:' + String(req.params.id),
    5,
    15 * 60 * 1000
);
const parkingViewRateLimiter = createUserRateLimiter(
    'parking_view',
    60,
    15 * 60 * 1000
);
async function parkingOccupancyRateLimiter(req, res, next) {
    const parkingId = String(req.params.id || '');
    if (!parkingId || parkingId.length > 128) {
        return res.status(400).json({
            success: false,
            error: 'Некорректный идентификатор парковки'
        });
    }
    try {
        const parking = await pool.query(
            'SELECT 1 FROM parkings WHERE id = $1',
            [parkingId]
        );
        if (parking.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }
        return parkingOccupancyUserRateLimiter(req, res, next);
    } catch (error) {
        console.error('Ошибка проверки лимита занятости парковки:', error.message);
        return res.status(503).json({
            success: false,
            error: 'Сервис временно недоступен'
        });
    }
}
// Read-only management endpoints must not consume the write-operation budget.
const parkingManagementReadRateLimiter = createUserRateLimiter(
    'parking_management_read',
    60,
    15 * 60 * 1000
);
const parkingCapacityMutationRateLimiter = createUserRateLimiter(
    'parking_capacity_mutation',
    20,
    15 * 60 * 1000
);
const parkingAvailabilityMutationRateLimiter = createUserRateLimiter(
    'parking_availability_mutation',
    20,
    15 * 60 * 1000
);
const parkingSuggestionMutationRateLimiter = createUserRateLimiter(
    'parking_suggestion_mutation',
    20,
    15 * 60 * 1000
);
const parkingDeleteSuggestionRateLimiter = createUserRateLimiter(
    'parking_delete_suggestion',
    20,
    15 * 60 * 1000
);
const parkingDeleteRateLimiter = createUserRateLimiter(
    'parking_delete',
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
app.get(
    '/api/online/count',
    requireAuth,
    requireRole('moderator', 'admin'),
    async (req, res) => {
        try {
            const result = await pool.query(
                `SELECT COUNT(DISTINCT visitor_id)::int AS count
                 FROM online_visitors
                 WHERE last_seen_at > NOW() - INTERVAL '60 seconds'`
            );
            return res.json({ success: true, count: result.rows[0].count });
        } catch (error) {
            console.error('Ошибка получения статистики онлайн:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Статистика онлайн временно недоступна'
            });
        }
    }
);
app.get(
    '/api/online/history',
    requireAuth,
    requireRole('moderator', 'admin'),
    async (req, res) => {
        try {
            const result = await pool.query(
                `WITH hours AS (
                    SELECT generate_series(
                        date_trunc('hour', NOW()) - INTERVAL '167 hours',
                        date_trunc('hour', NOW()),
                        INTERVAL '1 hour'
                    ) AS hour_start
                )
                SELECT
                    hours.hour_start,
                    COALESCE(stats.peak_count, 0)::int AS peak_count
                FROM hours
                LEFT JOIN online_hourly_stats AS stats
                    ON stats.hour_start = hours.hour_start
                ORDER BY hours.hour_start ASC`
            );
            return res.json({
                success: true,
                days: 7,
                metric: 'hourly_peak',
                hours: result.rows.map(row => ({
                    hourStart: row.hour_start,
                    peakCount: row.peak_count
                }))
            });
        } catch (error) {
            console.error('Ошибка получения почасовой истории онлайна:', error.message);
            return res.status(503).json({
                success: false,
                error: 'История онлайна временно недоступна'
            });
        }
    }
);

 // ============================================
 // АНАЛИТИКА ДЛЯ МОДЕРАТОРОВ
 // ============================================
app.get(
    '/api/moderator/analytics',
    requireAuth,
    requireRole('moderator', 'admin'),
    async (req, res) => {
        try {
            const [summaryResult, retentionResult, dailyResult, onlineResult] = await Promise.all([
                pool.query(`
                    SELECT
                        COUNT(*)::int AS total_users,
                        COUNT(*) FILTER (
                            WHERE created_at::date = CURRENT_DATE
                        )::int AS registrations_today,
                        COUNT(*) FILTER (
                            WHERE created_at >= NOW() - INTERVAL '7 days'
                        )::int AS registrations_7d,
                        COUNT(*) FILTER (
                            WHERE EXISTS (
                                SELECT 1
                                FROM jsonb_array_elements_text(
                                    CASE
                                        WHEN jsonb_typeof(data #> '{stats,activeDates}') = 'array'
                                        THEN data #> '{stats,activeDates}'
                                        ELSE '[]'::jsonb
                                    END
                                ) AS active_date(value)
                                WHERE active_date.value = TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')
                            )
                        )::int AS dau,
                        COUNT(*) FILTER (
                            WHERE EXISTS (
                                SELECT 1
                                FROM jsonb_array_elements_text(
                                    CASE
                                        WHEN jsonb_typeof(data #> '{stats,activeDates}') = 'array'
                                        THEN data #> '{stats,activeDates}'
                                        ELSE '[]'::jsonb
                                    END
                                ) AS active_date(value)
                                WHERE active_date.value >= TO_CHAR(CURRENT_DATE - 6, 'YYYY-MM-DD')
                                  AND active_date.value <= TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')
                            )
                        )::int AS wau,
                        COUNT(*) FILTER (
                            WHERE EXISTS (
                                SELECT 1
                                FROM jsonb_array_elements_text(
                                    CASE
                                        WHEN jsonb_typeof(data #> '{stats,activeDates}') = 'array'
                                        THEN data #> '{stats,activeDates}'
                                        ELSE '[]'::jsonb
                                    END
                                ) AS active_date(value)
                                WHERE active_date.value >= TO_CHAR(CURRENT_DATE - 29, 'YYYY-MM-DD')
                                  AND active_date.value <= TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')
                            )
                        )::int AS mau
                    FROM users
                    WHERE id NOT LIKE 'guest_%'
                `),
                pool.query(`
                    WITH cohort_users AS (
                        SELECT
                            created_at::date AS signup_date,
                            CASE
                                WHEN jsonb_typeof(data #> '{stats,activeDates}') = 'array'
                                THEN data #> '{stats,activeDates}'
                                ELSE '[]'::jsonb
                            END AS active_dates
                        FROM users
                        WHERE id NOT LIKE 'guest_%'
                          AND created_at >= CURRENT_DATE - INTERVAL '90 days'
                    )
                    SELECT
                        COUNT(*) FILTER (
                            WHERE signup_date <= CURRENT_DATE - 1
                        )::int AS d1_eligible,
                        COUNT(*) FILTER (
                            WHERE signup_date <= CURRENT_DATE - 1
                              AND active_dates ? TO_CHAR(signup_date + 1, 'YYYY-MM-DD')
                        )::int AS d1_returned,
                        COUNT(*) FILTER (
                            WHERE signup_date <= CURRENT_DATE - 7
                        )::int AS d7_eligible,
                        COUNT(*) FILTER (
                            WHERE signup_date <= CURRENT_DATE - 7
                              AND active_dates ? TO_CHAR(signup_date + 7, 'YYYY-MM-DD')
                        )::int AS d7_returned,
                        COUNT(*) FILTER (
                            WHERE signup_date <= CURRENT_DATE - 30
                        )::int AS d30_eligible,
                        COUNT(*) FILTER (
                            WHERE signup_date <= CURRENT_DATE - 30
                              AND active_dates ? TO_CHAR(signup_date + 30, 'YYYY-MM-DD')
                        )::int AS d30_returned
                    FROM cohort_users
                `),
                pool.query(`
                    WITH days AS (
                        SELECT generate_series(
                            CURRENT_DATE - 6,
                            CURRENT_DATE,
                            INTERVAL '1 day'
                        )::date AS day
                    )
                    SELECT
                        TO_CHAR(days.day, 'YYYY-MM-DD') AS day,
                        COUNT(DISTINCT users.id)::int AS registrations,
                        (
                            SELECT COUNT(*)::int
                            FROM parking_sessions
                            WHERE created_at >= days.day
                              AND created_at < days.day + INTERVAL '1 day'
                        ) AS parking_sessions
                    FROM days
                    LEFT JOIN users
                      ON users.created_at >= days.day
                     AND users.created_at < days.day + INTERVAL '1 day'
                     AND users.id NOT LIKE 'guest_%'
                    GROUP BY days.day
                    ORDER BY days.day
                `),
                pool.query(`
                    SELECT
                        hour_start,
                        peak_count::int AS peak_count
                    FROM online_hourly_stats
                    WHERE hour_start >= date_trunc('hour', NOW()) - INTERVAL '167 hours'
                    ORDER BY hour_start
                `)
            ]);

            const operationalResult = await pool.query(`
                SELECT
                    (SELECT COUNT(*)::int FROM parkings) AS total_parkings,
                    (SELECT COUNT(*)::int FROM parking_sessions) AS total_sessions,
                    (SELECT COUNT(*)::int FROM parking_sessions WHERE data->>'active' = 'true') AS active_sessions,
                    (SELECT COUNT(*)::int FROM parking_sessions WHERE created_at >= NOW() - INTERVAL '7 days') AS sessions_7d,
                    (SELECT COUNT(*)::int FROM parking_moderation WHERE status = 'pending') AS pending_moderation
            `);

            const retention = retentionResult.rows[0];
            const toRate = (returned, eligible) => ({
                returned: Number(returned || 0),
                eligible: Number(eligible || 0),
                rate: Number(eligible) > 0
                    ? Math.round(Number(returned) / Number(eligible) * 100)
                    : null
            });

            res.set('Cache-Control', 'no-store');
            return res.json({
                success: true,
                generatedAt: new Date().toISOString(),
                summary: {
                    ...summaryResult.rows[0],
                    ...operationalResult.rows[0]
                },
                retention: {
                    d1: toRate(retention.d1_returned, retention.d1_eligible),
                    d7: toRate(retention.d7_returned, retention.d7_eligible),
                    d30: toRate(retention.d30_returned, retention.d30_eligible)
                },
                daily: dailyResult.rows.map(row => ({
                    date: row.day,
                    registrations: row.registrations,
                    parkingSessions: row.parking_sessions
                })),
                hourlyOnline: onlineResult.rows.map(row => ({
                    hourStart: row.hour_start,
                    peakCount: row.peak_count
                }))
            });
        } catch (error) {
            console.error('Ошибка получения аналитики модератора:', error.message);
            return res.status(503).json({
                success: false,
                error: 'Аналитика временно недоступна'
            });
        }
    }
);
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
                    m.original_data,
                    m.status,
                    m.review_comment,
                    m.created_at,
                    u.data AS user_data,
                    p.data AS current_data
                 FROM parking_moderation m
                 LEFT JOIN users u ON u.id = m.user_id
                 LEFT JOIN parkings p ON p.id = m.parking_id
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
                    originalData: row.original_data || {},
                    currentData: row.current_data || {},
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
                    original_data,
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
            if (moderation.action === 'update') {
                if (
                    !moderation.parking_id ||
                    !moderation.proposed_data ||
                    typeof moderation.proposed_data !== 'object' ||
                    Array.isArray(moderation.proposed_data) ||
                    !moderation.original_data ||
                    typeof moderation.original_data !== 'object' ||
                    Array.isArray(moderation.original_data)
                ) {
                    await client.query('ROLLBACK');
                    return res.status(422).json({
                        success: false,
                        error: 'Данные предложения изменений некорректны'
                    });
                }

                const parkingResult = await client.query(
                    'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
                    [moderation.parking_id]
                );
                if (parkingResult.rowCount === 0) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({
                        success: false,
                        error: 'Исходная парковка больше не существует'
                    });
                }

                const currentData = parkingResult.rows[0].data || {};
                const proposedData = moderation.proposed_data;
                const originalData = moderation.original_data;
                const proposedFields = Object.keys(proposedData);
                const allowedFields = new Set([
                    'name', 'street', 'houseNumber', 'totalSpots',
                    'description', 'city', 'region', 'coordinates',
                    'lat', 'lng'
                ]);
                if (
                    !proposedFields.length ||
                    proposedFields.some(field => !allowedFields.has(field)) ||
                    proposedFields.some(field =>
                        JSON.stringify(currentData[field] ?? null) !==
                        JSON.stringify(originalData[field] ?? null)
                    )
                ) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({
                        success: false,
                        error: 'Данные парковки изменились после отправки предложения. Попросите пользователя отправить его заново.'
                    });
                }

                const updates = { ...proposedData };
                if (updates.totalSpots !== undefined) {
                    const occupancy = await getParkingOccupancyBreakdown(
                        client,
                        moderation.parking_id,
                        currentData
                    );
                    if (updates.totalSpots < occupancy.totalOccupied) {
                        await client.query('ROLLBACK');
                        return res.status(409).json({
                            success: false,
                            error: 'Нельзя уменьшить вместимость ниже текущего количества занятых мест'
                        });
                    }
                    updates.manualOccupiedSpots = occupancy.manualOccupied;
                    updates.occupiedSpots = occupancy.totalOccupied;
                    // Вместимость изменилась: прежнее подтверждение свободных мест больше недостоверно.
                    delete updates.availableSpots;
                    delete updates.availabilityUpdatedAt;
                    await client.query(
                        "UPDATE parking_availability_reports SET status = 'stale', updated_at = NOW() WHERE parking_id = $1 AND status = 'pending'",
                        [moderation.parking_id]
                    );
                }
                if (
                    updates.street !== undefined ||
                    updates.houseNumber !== undefined
                ) {
                    const nextStreet = updates.street ?? currentData.street ?? '';
                    const nextHouse = updates.houseNumber ?? currentData.houseNumber ?? '';
                    updates.address = [nextStreet, nextHouse]
                        .filter(Boolean)
                        .join(', ');
                }
                const proposerResult = await client.query(
                    'SELECT data FROM users WHERE id = $1',
                    [moderation.user_id]
                );
                const proposerData = proposerResult.rows[0]?.data || {};
                updates.lastUpdatedAt = Date.now();
                updates.lastUpdatedBy =
                    proposerData.nickname ||
                    proposerData.firstName ||
                    proposerData.username ||
                    'Пользователь';

                if (updates.totalSpots !== undefined) {
                    await client.query(
                        `UPDATE parkings
                         SET data = (
                             COALESCE(data, '{}'::jsonb)
                             - 'availableSpots'
                             - 'availabilityUpdatedAt'
                         ) || $2::jsonb
                         WHERE id = $1`,
                        [moderation.parking_id, JSON.stringify(updates)]
                    );
                } else {
                    await client.query(
                        `UPDATE parkings
                         SET data = data || $2::jsonb
                         WHERE id = $1`,
                        [moderation.parking_id, JSON.stringify(updates)]
                    );
                }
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
                    [moderation.user_id]
                );
                await recordUserActivity(client, moderation.user_id);
                await client.query(
                    `UPDATE parking_moderation
                     SET status = 'approved',
                         reviewed_by = $2,
                         review_comment = $3,
                         reviewed_at = NOW()
                     WHERE id = $1
                       AND status = 'pending'`,
                    [moderationId, req.authUser.id, comment]
                );
                await enqueuePushNotification(client, {
                    userId: moderation.user_id,
                    eventKey: `moderation-approved:${moderationId}`,
                    payload: {
                        title: 'Park Near',
                        body: 'Ваше предложение изменений парковки одобрено',
                        tag: `moderation-approved-${moderationId}`,
                        data: {
                            parkingId: moderation.parking_id,
                            moderationId,
                            type: 'moderation_approved'
                        }
                    }
                });
                await client.query('COMMIT');
                return res.json({
                    success: true,
                    message: 'Предложенные изменения опубликованы',
                    parkingId: moderation.parking_id,
                    moderationId
                });
            }

            if (moderation.action === 'delete') {
                const reason = String(moderation.proposed_data?.reason || '').trim();
                if (!moderation.parking_id || reason.length < 10 || reason.length > 1000) {
                    await client.query('ROLLBACK');
                    return res.status(422).json({ success: false, error: 'Данные предложения удаления некорректны' });
                }
                const parkingResult = await client.query('SELECT data FROM parkings WHERE id = $1 FOR UPDATE', [moderation.parking_id]);
                if (parkingResult.rowCount === 0) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ success: false, error: 'Парковка уже не существует' });
                }
                const activeSessions = await client.query(
                    "SELECT id FROM parking_sessions WHERE data->>'parkingId' = $1 AND data->>'active' = 'true' LIMIT 1",
                    [String(moderation.parking_id)]
                );
                if (activeSessions.rowCount > 0) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ success: false, error: 'Нельзя удалить парковку, пока на ней есть активные сессии' });
                }
                await client.query('DELETE FROM favorites WHERE parking_id = $1', [moderation.parking_id]);
                await client.query('DELETE FROM parking_confirmations WHERE parking_id = $1', [moderation.parking_id]);
                await client.query('DELETE FROM parkings WHERE id = $1', [moderation.parking_id]);
                await client.query(
                    "UPDATE parking_moderation SET status = 'approved', reviewed_by = $2, review_comment = $3, reviewed_at = NOW() WHERE id = $1 AND status = 'pending'",
                    [moderationId, req.authUser.id, comment]
                );
                await enqueuePushNotification(client, {
                    userId: moderation.user_id,
                    eventKey: `moderation-delete-approved:${moderationId}`,
                    payload: {
                        title: 'Park Near',
                        body: 'Предложение об удалении парковки одобрено',
                        tag: `moderation-delete-approved-${moderationId}`,
                        data: {
                            moderationId,
                            parkingId: moderation.parking_id,
                            type: 'moderation_approved'
                        }
                    }
                });
                await client.query('COMMIT');
                return res.json({ success: true, message: 'Парковочная зона удалена', parkingId: moderation.parking_id, moderationId });
            }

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
// Фиксируем публикацию парковки и уведомление в одной транзакции.
await enqueuePushNotification(client, {
    userId: moderation.user_id,
    eventKey: `moderation-approved:${moderationId}`,
    payload: {
        title: 'Park Near',
        body: 'Ваша парковка одобрена и опубликована',
        tag: `moderation-approved-${moderationId}`,
        data: {
            parkingId: moderation.parking_id,
            moderationId,
            type: 'moderation_approved'
        }
    }
});
await client.query('COMMIT');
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
                `SELECT id, status, user_id, action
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
            const moderation = moderationResult.rows[0];
            await enqueuePushNotification(client, {
                userId: moderation.user_id,
                eventKey: `moderation-rejected:${moderationId}`,
                payload: {
                    title: 'Park Near',
                    body: `${moderation.action === 'update' ? 'Ваше предложение изменений отклонено' : 'Ваша заявка отклонена'}. Причина: ${comment.slice(0, 300)}`,
                    tag: `moderation-rejected-${moderationId}`,
                    data: {
                        moderationId,
                        type: 'moderation_rejected',
                        action: moderation.action
                    }
                }
            });
            await client.query('COMMIT');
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
// СПИСОК СОБСТВЕННЫХ ЗАЯВОК ДЛЯ ИСТОРИИ УВЕДОМЛЕНИЙ
app.get(
    '/api/users/me/moderation',
    requireAuth,
    requireRegisteredUser,
    userHistoryRateLimiter,
    async (req, res) => {
        try {
            const requestedLimit = Number(req.query?.limit || 20);
            const limit = Number.isInteger(requestedLimit)
                ? Math.min(Math.max(requestedLimit, 1), 50)
                : 20;
            const result = await pool.query(
                `SELECT id, parking_id, action, status, review_comment,
                        created_at, reviewed_at
                 FROM parking_moderation
                 WHERE user_id = $1
                 ORDER BY created_at DESC, id DESC
                 LIMIT $2`,
                [String(req.authUser.id), limit]
            );
            return res.json({
                success: true,
                count: result.rows.length,
                moderations: result.rows.map(item => ({
                    id: item.id,
                    parkingId: item.parking_id,
                    action: item.action,
                    status: item.status,
                    reviewComment: item.review_comment,
                    createdAt: item.created_at,
                    reviewedAt: item.reviewed_at
                }))
            });
        } catch (error) {
            console.error('Ошибка получения истории заявок пользователя:', error.message);
            return res.status(500).json({
                success: false,
                error: 'Не удалось загрузить историю заявок'
            });
        }
    }
);

// ИНФОРМАЦИЯ О СОБСТВЕННОЙ ЗАЯВКЕ ИЗ PUSH-УВЕДОМЛЕНИЯ
// ============================================
app.get(
    '/api/users/me/moderation/:id',
    requireAuth,
    requireRegisteredUser,
    userHistoryRateLimiter,
    async (req, res) => {
        try {
            const moderationId = String(req.params.id || '').trim();
            if (!moderationId || moderationId.length > 128) {
                return res.status(400).json({
                    success: false,
                    error: 'Некорректный идентификатор заявки'
                });
            }
            const result = await pool.query(
                `SELECT id, parking_id, action, status, review_comment,
                        created_at, reviewed_at
                 FROM parking_moderation
                 WHERE id = $1 AND user_id = $2`,
                [moderationId, String(req.authUser.id)]
            );
            if (!result.rows.length) {
                return res.status(404).json({
                    success: false,
                    error: 'Заявка не найдена'
                });
            }
            const item = result.rows[0];
            return res.json({
                success: true,
                moderation: {
                    id: item.id,
                    parkingId: item.parking_id,
                    action: item.action,
                    status: item.status,
                    reviewComment: item.review_comment,
                    createdAt: item.created_at,
                    reviewedAt: item.reviewed_at
                }
            });
        } catch (error) {
            console.error('Ошибка получения собственной заявки:', error.message);
            return res.status(500).json({
                success: false,
                error: 'Не удалось загрузить заявку'
            });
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
            `DELETE FROM push_notification_deliveries
             WHERE subscription_id = $1
               AND outbox_id IN (
                   SELECT id
                   FROM push_notification_outbox
                   WHERE user_id <> $2
                     AND status IN ('pending', 'processing')
               )`,
            [id, String(req.authUser.id)]
        );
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

        // Если пользователь подключил Push уже во время парковки,
        // возвращаем ожидающее напоминание в очередь.
        const activeSession = await pool.query(
            `SELECT sessions.id, sessions.data, users.data AS user_data
             FROM parking_sessions AS sessions
             JOIN users ON users.id = sessions.data->>'userId'
             WHERE sessions.data->>'userId' = $1
               AND sessions.data->>'active' = 'true'
             ORDER BY sessions.created_at DESC
             LIMIT 1`,
            [String(req.authUser.id)]
        );
        if (activeSession.rows.length) {
            const active = activeSession.rows[0];
            const preferences = normalizeNotificationPreferences(
                active.user_data?.notificationPreferences
            );
            if (preferences.parkingReminders) {
                await scheduleParkingReminder(pool, {
                    userId: req.authUser.id,
                    sessionId: active.id,
                    startedAt: active.data?.startedAt,
                    delayMinutes: preferences.parkingReminderDelayMinutes
                });
            }
        }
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
// WEB PUSH: ПРОВЕРКА ПОДПИСКИ ТЕКУЩЕГО УСТРОЙСТВА
// ============================================
app.post(
    '/api/push/subscriptions/check',
    requireAuth,
    requireRegisteredUser,
    pushSubscriptionCheckRateLimiter,
    async (req, res) => {
        const endpoint = req.body?.endpoint;
        let parsedEndpoint = null;
        try {
            parsedEndpoint = new URL(endpoint);
        } catch (error) {
            parsedEndpoint = null;
        }
        if (
            typeof endpoint !== 'string' ||
            endpoint.length > 4096 ||
            !parsedEndpoint ||
            parsedEndpoint.protocol !== 'https:' ||
            !parsedEndpoint.hostname ||
            parsedEndpoint.username ||
            parsedEndpoint.password ||
            (parsedEndpoint.port && parsedEndpoint.port !== '443')
        ) {
            return res.status(400).json({
                success: false,
                error: 'Некорректный endpoint подписки'
            });
        }
        try {
            const id = crypto.createHash('sha256').update(endpoint).digest('hex');
            const result = await pool.query(
                `SELECT 1
                 FROM push_subscriptions
                 WHERE id = $1 AND user_id = $2
                 LIMIT 1`,
                [id, String(req.authUser.id)]
            );
            return res.json({
                success: true,
                subscribed: result.rowCount > 0
            });
        } catch (error) {
            console.error('Ошибка проверки Push-подписки:', error.message);
            return res.status(500).json({
                success: false,
                error: 'Не удалось проверить Push-подписку'
            });
        }
    }
);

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
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT data FROM users WHERE id = $1 FOR UPDATE',
            [req.authUser.id]
        );

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Пользователь не найден'
            });
        }

        // Backfill eligible achievements for existing accounts and read awards
        // in the same transaction so the profile never shows partial state.
        await awardAndNotifyAchievements(client, req.authUser.id);
        const dailyTask = await getOrCreateDailyTask(client, req.authUser.id);
        const refreshedUserResult = await client.query(
            'SELECT data FROM users WHERE id = $1',
            [req.authUser.id]
        );
        const awardsResult = await client.query(
            `SELECT achievement_id, reward_xp, awarded_at
             FROM user_achievements
             WHERE user_id = $1`,
            [req.authUser.id]
        );
        await client.query('COMMIT');

        const profileData = refreshedUserResult.rows[0]?.data || {};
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

        const awardsById = new Map(
            awardsResult.rows.map(award => [
                award.achievement_id,
                {
                    awardedAt: award.awarded_at,
                    rewardXpAwarded: Number(award.reward_xp) || 0
                }
            ])
        );
        safeProfile.achievements = calculateAchievementProgress(
            safeProfile.stats || {}
        ).map(achievement => ({
            ...achievement,
            completed: awardsById.has(achievement.id),
            ...(awardsById.get(achievement.id) || {})
        }));
        safeProfile.dailyTask = dailyTask;

        return res.json({
            success: true,
            profile: safeProfile
        });
    } catch (error) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Ошибка отката загрузки достижений:', rollbackError);
            }
        }
        console.error('Ошибка получения профиля:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось загрузить профиль'
        });
    } finally {
        if (client) client.release();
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
                'building',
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
                // Старый и текущий frontend используют имя building.
                // Поддерживаем его как совместимый алиас houseNumber.
                if (
                    address.building !== undefined &&
                    !isText(address.building, 30, true)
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
// НАСТРОЙКИ PUSH-УВЕДОМЛЕНИЙ ПОЛЬЗОВАТЕЛЯ
// ============================================
app.get(
    '/api/users/me/notification-preferences',
    requireAuth,
    requireRegisteredUser,
    async (req, res) => {
        try {
            const result = await pool.query(
                'SELECT data FROM users WHERE id = $1',
                [String(req.authUser.id)]
            );
            if (!result.rows.length) {
                return res.status(404).json({
                    success: false,
                    error: 'Пользователь не найден'
                });
            }
            return res.json({
                success: true,
                preferences: normalizeNotificationPreferences(
                    result.rows[0].data?.notificationPreferences
                )
            });
        } catch (error) {
            console.error('Ошибка получения настроек уведомлений:', error.message);
            return res.status(500).json({
                success: false,
                error: 'Не удалось загрузить настройки уведомлений'
            });
        }
    }
);

app.patch(
    '/api/users/me/notification-preferences',
    requireAuth,
    requireRegisteredUser,
    profileUpdateRateLimiter,
    async (req, res) => {
        let client;
        try {
            const body = req.body;
            const allowedKeys = [
                'parkingReminders',
                'parkingReminderDelayMinutes'
            ];
            if (
                !body ||
                typeof body !== 'object' ||
                Array.isArray(body) ||
                Object.keys(body).length === 0 ||
                Object.keys(body).some(key => !allowedKeys.includes(key))
            ) {
                return res.status(400).json({
                    success: false,
                    error: 'Некорректный формат настроек уведомлений'
                });
            }
            if (
                Object.prototype.hasOwnProperty.call(body, 'parkingReminders') &&
                typeof body.parkingReminders !== 'boolean'
            ) {
                return res.status(400).json({
                    success: false,
                    error: 'Флаг напоминаний должен быть логическим значением'
                });
            }
            if (
                Object.prototype.hasOwnProperty.call(body, 'parkingReminderDelayMinutes') &&
                !ALLOWED_PARKING_REMINDER_DELAYS.has(body.parkingReminderDelayMinutes)
            ) {
                return res.status(400).json({
                    success: false,
                    error: 'Интервал напоминания должен быть 60, 120, 180 или 240 минут'
                });
            }

            client = await pool.connect();
            await client.query('BEGIN');
            const userResult = await client.query(
                'SELECT data FROM users WHERE id = $1 FOR UPDATE',
                [String(req.authUser.id)]
            );
            if (!userResult.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    error: 'Пользователь не найден'
                });
            }

            const currentPreferences = normalizeNotificationPreferences(
                userResult.rows[0].data?.notificationPreferences
            );
            const preferences = {
                ...currentPreferences,
                ...body
            };
            await client.query(
                `UPDATE users
                 SET data = jsonb_set(
                     COALESCE(data, '{}'::jsonb),
                     '{notificationPreferences}',
                     $2::jsonb,
                     true
                 )
                 WHERE id = $1`,
                [String(req.authUser.id), JSON.stringify(preferences)]
            );

            if (!preferences.parkingReminders) {
                await client.query(
                    `UPDATE notification_jobs
                     SET status = 'cancelled',
                         locked_at = NULL,
                         updated_at = NOW()
                     WHERE user_id = $1
                       AND type = 'parking_reminder'
                       AND status IN ('pending', 'processing')`,
                    [String(req.authUser.id)]
                );
                await client.query(
                    `UPDATE push_notification_outbox
                     SET status = 'cancelled',
                         locked_at = NULL,
                         updated_at = NOW()
                     WHERE user_id = $1
                       AND payload #>> '{data,type}' = 'parking_reminder'
                       AND status IN ('pending', 'processing')`,
                    [String(req.authUser.id)]
                );
                await client.query(
                    `UPDATE push_notification_deliveries
                     SET status = 'cancelled',
                         locked_at = NULL,
                         updated_at = NOW()
                     WHERE outbox_id IN (
                         SELECT id FROM push_notification_outbox
                         WHERE user_id = $1
                           AND payload #>> '{data,type}' = 'parking_reminder'
                           AND status = 'cancelled'
                     )
                       AND status IN ('pending', 'processing')`,
                    [String(req.authUser.id)]
                );
            } else {
                const activeSession = await client.query(
                    `SELECT id, data
                     FROM parking_sessions
                     WHERE data->>'userId' = $1
                       AND data->>'active' = 'true'
                     ORDER BY created_at DESC
                     LIMIT 1
                     FOR UPDATE`,
                    [String(req.authUser.id)]
                );
                if (activeSession.rows.length) {
                    const session = activeSession.rows[0];
                    await scheduleParkingReminder(client, {
                        userId: req.authUser.id,
                        sessionId: session.id,
                        startedAt: session.data?.startedAt,
                        delayMinutes: preferences.parkingReminderDelayMinutes
                    });
                }
            }

            await client.query('COMMIT');
            return res.json({
                success: true,
                preferences
            });
        } catch (error) {
            if (client) {
                try { await client.query('ROLLBACK'); } catch (rollbackError) {
                    console.error('Ошибка отката настроек уведомлений:', rollbackError.message);
                }
            }
            console.error('Ошибка сохранения настроек уведомлений:', error.message);
            return res.status(500).json({
                success: false,
                error: 'Не удалось сохранить настройки уведомлений'
            });
        } finally {
            if (client) client.release();
        }
    }
);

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
        // Сериализуем удаление с началом и завершением парковки этого пользователя.
        await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [userId]
        );
        // Повторно проверяем пользователя после ожидания блокировки.
        const existingUser = await client.query(
            'SELECT id FROM users WHERE id = $1 FOR UPDATE',
            [userId]
        );
        if (existingUser.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                error: 'Аккаунт не найден'
            });
        }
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

// Сдвигаем подтверждённое значение на одну единицу при въезде/выезде.
// Исходный срок актуальности (30 минут) не продлеваем: это не новое подтверждение.
async function applyParkingAvailabilitySessionDelta(client, parkingId, parking, delta) {
    const updatedParking = { ...parking };
    const totalSpots = Number(parking.totalSpots);
    const availableSpots = Number(parking.availableSpots);
    const updatedAt = Number(parking.availabilityUpdatedAt);
    const now = Date.now();
    const isFresh =
        Number.isInteger(totalSpots) && totalSpots > 0 &&
        Number.isInteger(availableSpots) &&
        availableSpots >= 0 && availableSpots <= totalSpots &&
        Number.isFinite(updatedAt) && updatedAt > 0 &&
        updatedAt <= now && now - updatedAt <= 30 * 60 * 1000;

    if (isFresh) {
        updatedParking.availableSpots = Math.max(
            0,
            Math.min(totalSpots, availableSpots + delta)
        );
    }

    // Абсолютное предложение больше не соответствует парковке после въезда/выезда.
    await client.query(
        `UPDATE parking_availability_reports
         SET status = 'stale', updated_at = NOW()
         WHERE parking_id = $1 AND status = 'pending'`,
        [String(parkingId)]
    );

    return updatedParking;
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
        // Авторизация могла пройти до удаления аккаунта, пока запрос ждал lock.
        // Проверяем пользователя уже внутри транзакции и удерживаем row lock до commit.
        const userProfileResult = await client.query(
            'SELECT data FROM users WHERE id = $1 FOR SHARE',
            [userId]
        );
        if (userProfileResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(401).json({
                success: false,
                error: 'Сессия пользователя недействительна. Войдите снова.'
            });
        }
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
    parkingName: String(parking.name || 'Парковка').slice(0, 250),
    parkingAddress: String(
        parking.address ||
        [parking.city, parking.street, parking.houseNumber]
            .filter(Boolean)
            .join(', ')
    ).slice(0, 300),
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
const notificationPreferences = normalizeNotificationPreferences(
    userProfileResult.rows[0]?.data?.notificationPreferences
);
if (notificationPreferences.parkingReminders) {
    await scheduleParkingReminder(client, {
        userId,
        sessionId,
        startedAt,
        delayMinutes: notificationPreferences.parkingReminderDelayMinutes
    });
}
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
const updatedParking = await applyParkingAvailabilitySessionDelta(
    client,
    parkingId,
    {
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
    },
    -1
);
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
// ДЕЙСТВИЕ ИЗ PUSH: ПОДТВЕРЖДЕНИЕ ПРОДОЛЖЕНИЯ ПАРКОВКИ
// ============================================
app.post('/api/push/parking-reminder-actions/still-here', async (req, res) => {
    const rawToken = String(req.body?.actionToken || '');
    if (!/^[a-f0-9]{64}$/i.test(rawToken)) return res.status(401).json({ success: false, error: 'Действие недействительно или истекло' });
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Единый порядок блокировок для операций пользователя: advisory -> user -> session -> action token.
        const tokenOwner = await client.query(
            `SELECT user_id FROM parking_reminder_action_tokens
             WHERE token_hash = $1 AND expires_at > NOW() AND used_at IS NULL`,
            [tokenHash]
        );
        if (!tokenOwner.rowCount) {
            await client.query('ROLLBACK');
            return res.status(410).json({ success: false, error: 'Действие уже использовано или истекло' });
        }
        const userId = String(tokenOwner.rows[0].user_id);
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
        const userResult = await client.query(
            'SELECT data FROM users WHERE id = $1 FOR SHARE',
            [userId]
        );
        if (!userResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(410).json({ success: false, error: 'Действие уже использовано или истекло' });
        }
        const sessionResult = await client.query(
            `SELECT id, data FROM parking_sessions
             WHERE id = (
                 SELECT session_id FROM parking_reminder_action_tokens
                 WHERE token_hash = $1 AND user_id = $2
                   AND expires_at > NOW() AND used_at IS NULL
             )
               AND data->>'userId' = $2
             FOR UPDATE`,
            [tokenHash, userId]
        );
        if (!sessionResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(410).json({ success: false, error: 'Действие уже использовано или истекло' });
        }
        const capability = await client.query(
            `SELECT id, session_id FROM parking_reminder_action_tokens
             WHERE token_hash = $1 AND user_id = $2
               AND expires_at > NOW() AND used_at IS NULL
             FOR UPDATE`,
            [tokenHash, userId]
        );
        if (!capability.rowCount || capability.rows[0].session_id !== sessionResult.rows[0].id) {
            await client.query('ROLLBACK');
            return res.status(410).json({ success: false, error: 'Действие уже использовано или истекло' });
        }
        const row = {
            id: capability.rows[0].id,
            session_id: sessionResult.rows[0].id,
            session_data: sessionResult.rows[0].data,
            user_data: userResult.rows[0].data
        };
        const active = row.session_data?.active === true || row.session_data?.active === 'true';
        const preferences = normalizeNotificationPreferences(row.user_data?.notificationPreferences);
        if (!active || !preferences.parkingReminders) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, error: 'Парковочная сессия завершена или напоминания отключены' }); }
        const nextEventKey = 'parking-reminder:' + row.session_id + ':' + crypto.randomUUID();
        const updated = await client.query(
            `UPDATE notification_jobs SET event_key = $2, scheduled_at = NOW() + ($3::integer * INTERVAL '1 minute'), status = 'pending', attempts = 0, locked_at = NULL, sent_at = NULL, last_error = NULL, updated_at = NOW()
             WHERE session_id = $1 AND type = 'parking_reminder' AND status = 'sent' RETURNING id`,
            [row.session_id, nextEventKey, preferences.parkingReminderDelayMinutes]
        );
        if (!updated.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, error: 'Напоминание уже обработано' }); }
        await client.query("UPDATE parking_reminder_action_tokens SET used_at = NOW(), response = 'still_here' WHERE id = $1 AND used_at IS NULL", [row.id]);
        await client.query('COMMIT');
        return res.json({ success: true });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('Ошибка отката действия Push:', rollbackError.message); }
        console.error('Ошибка подтверждения парковки из Push:', error.message);
        return res.status(500).json({ success: false, error: 'Не удалось обработать действие' });
    } finally { client.release(); }
});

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
            // Единый порядок блокировок: advisory -> user -> session -> action token.
            await client.query(
                'SELECT pg_advisory_xact_lock(hashtext($1))',
                [userId]
            );
            const userResult = await client.query(
                'SELECT id FROM users WHERE id = $1 FOR SHARE',
                [userId]
            );
            if (!userResult.rowCount) {
                await client.query('ROLLBACK');
                return res.status(401).json({ success: false, error: 'Сессия пользователя недействительна. Войдите снова.' });
            }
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
            if (req.pushReminderActionTokenId) {
                const tokenResult = await client.query(
                    `SELECT id FROM parking_reminder_action_tokens
                     WHERE id = $1 AND user_id = $2 AND session_id = $3
                       AND expires_at > NOW() AND used_at IS NULL
                     FOR UPDATE`,
                    [req.pushReminderActionTokenId, userId, sessionRow.id]
                );
                if (!tokenResult.rowCount) {
                    await client.query('ROLLBACK');
                    return res.status(410).json({ success: false, error: 'Кнопка уже использована или истекла' });
                }
            }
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
await client.query(
    `UPDATE notification_jobs
     SET status = 'cancelled',
         locked_at = NULL,
         updated_at = NOW()
     WHERE session_id = $1
       AND type = 'parking_reminder'
       AND status IN ('pending', 'processing')`,
    [sessionRow.id]
);
await client.query(
    `UPDATE push_notification_outbox
     SET status = 'cancelled',
         locked_at = NULL,
         updated_at = NOW()
     WHERE user_id = $1
       AND payload #>> '{data,type}' = 'parking_reminder'
       AND payload #>> '{data,sessionId}' = $2
       AND status IN ('pending', 'processing')`,
    [userId, sessionRow.id]
);
await client.query(
    `UPDATE push_notification_deliveries
     SET status = 'cancelled',
         locked_at = NULL,
         updated_at = NOW()
     WHERE outbox_id IN (
         SELECT id FROM push_notification_outbox
         WHERE user_id = $1
           AND payload #>> '{data,type}' = 'parking_reminder'
           AND payload #>> '{data,sessionId}' = $2
           AND status = 'cancelled'
     )
       AND status IN ('pending', 'processing')`,
    [userId, sessionRow.id]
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
const updatedParking = await applyParkingAvailabilitySessionDelta(
    client,
    parkingId,
    {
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
    },
    1
);
            // Обновляем количество занятых и свободных мест, а также историю.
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
            await recordDailyTaskAction(client, userId, 'parking_session_completed');

            if (req.pushReminderActionTokenId) {
                await client.query("UPDATE parking_reminder_action_tokens SET used_at = NOW(), response = 'finish_parking' WHERE id = $1 AND user_id = $2 AND used_at IS NULL", [req.pushReminderActionTokenId, userId]);
            }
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
// Единый allowlist для всех публичных ответов с данными парковки.
// Новые поля JSONB не становятся публичными автоматически.
const PUBLIC_PARKING_FIELDS = [
    'name', 'description', 'address', 'city', 'addressCity', 'regionCity',
    'region', 'street', 'addressStreet', 'houseNumber', 'house',
    'lat', 'lng', 'latitude', 'longitude', 'coords', 'coordinates',
    'layoutType', 'totalSpots', 'occupiedSpots', 'isPaid', 'status',
    'lastUpdatedAt', 'timestamp', 'capacityVerifiedAt',
    'capacityVerificationCount', 'availableSpots', 'availabilityUpdatedAt',
    'availabilityVerificationCount', 'authorId'
];

function serializePublicParking(row) {
    const source = row?.data && typeof row.data === 'object' ? row.data : {};
    const publicData = {};
    for (const field of PUBLIC_PARKING_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(source, field)) {
            publicData[field] = source[field];
        }
    }
    return { ...publicData, id: row.id };
}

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
        return res.json({
            success: true,
            parking: serializePublicParking(result.rows[0])
        });
    } catch (error) {
        console.error('Ошибка получения парковки:', error);

        return res.status(500).json({
            success: false,
            error: 'Не удалось получить парковку'
        });
    }
});

// История завершённых парковочных сессий текущего пользователя.
app.get(
    '/api/parking-sessions/history',
    requireAuth,
    userHistoryRateLimiter,
    async (req, res) => {
        try {
            const rawLimit = req.query.limit === undefined
                ? 20
                : Number(req.query.limit);
            if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
                return res.status(400).json({
                    success: false,
                    error: 'Лимит должен быть целым числом от 1 до 50'
                });
            }

            let cursor = null;
            if (req.query.cursor !== undefined) {
                const rawCursor = req.query.cursor;
                if (
                    typeof rawCursor !== 'string' ||
                    rawCursor.length > 512 ||
                    !/^[A-Za-z0-9_-]+$/.test(rawCursor)
                ) {
                    return res.status(400).json({
                        success: false,
                        error: 'Некорректный курсор истории парковок'
                    });
                }

                try {
                    const decoded = JSON.parse(
                        Buffer.from(rawCursor, 'base64url').toString('utf8')
                    );
                    const cursorDate = new Date(decoded?.createdAt);
                    if (
                        !decoded ||
                        typeof decoded.id !== 'string' ||
                        !decoded.id.trim() ||
                        decoded.id.length > 128 ||
                        typeof decoded.createdAt !== 'string' ||
                        !Number.isFinite(cursorDate.getTime())
                    ) {
                        throw new Error('Invalid cursor payload');
                    }
                    cursor = {
                        createdAt: cursorDate.toISOString(),
                        id: decoded.id
                    };
                } catch (error) {
                    return res.status(400).json({
                        success: false,
                        error: 'Некорректный курсор истории парковок'
                    });
                }
            }

            const userId = String(req.authUser.id);
            const params = [userId];
            let cursorCondition = '';
            if (cursor) {
                params.push(cursor.createdAt, cursor.id);
                cursorCondition = `
                    AND (ps.created_at, ps.id)
                        < ($2::timestamptz, $3::text)
                `;
            }
            params.push(rawLimit + 1);

            const result = await pool.query(
                `SELECT
                    ps.id,
                    ps.data,
                    ps.created_at,
                    COALESCE(
                        ps.data->>'parkingName',
                        parking.data->>'name',
                        'Парковка'
                    ) AS parking_name,
                    COALESCE(
                        ps.data->>'parkingAddress',
                        parking.data->>'address',
                        CONCAT_WS(
                            ', ',
                            NULLIF(parking.data->>'city', ''),
                            NULLIF(parking.data->>'street', ''),
                            NULLIF(parking.data->>'houseNumber', '')
                        ),
                        ''
                    ) AS parking_address
                 FROM parking_sessions AS ps
                 LEFT JOIN parkings AS parking
                   ON parking.id = ps.data->>'parkingId'
                 WHERE ps.data->>'userId' = $1
                   AND ps.data->>'active' = 'false'
                   ${cursorCondition}
                 ORDER BY ps.created_at DESC, ps.id DESC
                 LIMIT $${params.length}`,
                params
            );

            const hasMore = result.rows.length > rawLimit;
            const pageRows = result.rows.slice(0, rawLimit);
            const toTimestampMs = value => {
                if (typeof value === 'number' && Number.isFinite(value)) {
                    return value;
                }
                if (typeof value === 'string') {
                    const numericValue = Number(value);
                    if (value.trim() !== '' && Number.isFinite(numericValue)) {
                        return numericValue;
                    }
                    const parsed = Date.parse(value);
                    return Number.isFinite(parsed) ? parsed : 0;
                }
                return 0;
            };

            const sessions = pageRows.map(row => {
                const data = row.data || {};
                const startedAt = toTimestampMs(data.startedAt);
                const endedAt = toTimestampMs(data.endedAt);
                const durationSeconds = (
                    startedAt > 0 &&
                    endedAt >= startedAt
                )
                    ? Math.floor((endedAt - startedAt) / 1000)
                    : null;
                const car = data.car && typeof data.car === 'object'
                    ? data.car
                    : {};

                return {
                    id: String(row.id),
                    parkingId: String(data.parkingId || ''),
                    parkingName: String(row.parking_name || 'Парковка'),
                    parkingAddress: String(row.parking_address || ''),
                    startedAt: startedAt || null,
                    endedAt: endedAt || null,
                    durationSeconds,
                    createdAt: new Date(row.created_at).toISOString(),
                    car: {
                        brand: String(car.brand || ''),
                        model: String(car.model || ''),
                        color: String(car.color || ''),
                        plate: String(car.plate || '')
                    }
                };
            });

            const lastRow = pageRows[pageRows.length - 1];
            const nextCursor = hasMore && lastRow
                ? Buffer.from(JSON.stringify({
                    createdAt: new Date(lastRow.created_at).toISOString(),
                    id: String(lastRow.id)
                }), 'utf8').toString('base64url')
                : null;

            return res.json({
                success: true,
                sessions,
                hasMore,
                nextCursor
            });
        } catch (error) {
            console.error('Ошибка получения истории парковочных сессий:', error);
            return res.status(500).json({
                success: false,
                error: 'Не удалось загрузить историю парковок'
            });
        }
    }
);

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
    parkingViewRateLimiter,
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
app.post('/api/parkings/:id/confirm', requireAuth, requireRegisteredUser, parkingConfirmIpRateLimiter, confirmRateLimiter, async (req, res) => {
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
        await awardAndNotifyAchievements(client, parking.authorId);

// Активность записываем тому,
// кто действительно подтвердил парковку.
await recordUserActivity(client, userId);
        await recordDailyTaskAction(client, userId, 'parking_confirmed');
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
// ПРЕДЛОЖЕНИЕ И ПОДТВЕРЖДЕНИЕ ВМЕСТИМОСТИ ПАРКОВКИ
// ============================================
app.get('/api/parkings/:id/capacity-report', requireAuth, requireRegisteredUser, parkingManagementReadRateLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT r.id, r.total_spots, r.reported_by, r.created_at, COUNT(c.user_id)::int AS confirmation_count FROM parking_capacity_reports r LEFT JOIN parking_capacity_report_confirmations c ON c.report_id = r.id WHERE r.parking_id = $1 AND r.status = 'pending' GROUP BY r.id ORDER BY r.created_at DESC LIMIT 1",
            [req.params.id]
        );
        if (!result.rows.length) return res.json({ success: true, report: null });
        const report = result.rows[0];
        return res.json({
            success: true,
            report: {
                id: report.id,
                totalSpots: report.total_spots,
                confirmationCount: report.confirmation_count,
                requiredConfirmations: 2,
                isMine: String(report.reported_by) === String(req.authUser.id),
                createdAt: report.created_at
            }
        });
    } catch (error) {
        console.error('Ошибка получения предложения вместимости:', error);
        return res.status(500).json({ success: false, error: 'Не удалось получить статус предложения' });
    }
});

app.post('/api/parkings/:id/capacity-report', requireAuth, requireRegisteredUser, parkingCapacityMutationRateLimiter, async (req, res) => {
    const totalSpots = Number(req.body?.totalSpots);
    const parkingId = String(req.params.id || '').trim();
    if (!Number.isInteger(totalSpots) || totalSpots < 1 || totalSpots > 500) {
        return res.status(400).json({ success: false, error: 'Укажите целое число мест от 1 до 500' });
    }
    if (!parkingId || parkingId.length > 128) {
        return res.status(400).json({ success: false, error: 'Некорректный идентификатор парковки' });
    }
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const parkingResult = await client.query('SELECT data FROM parkings WHERE id = $1 FOR UPDATE', [parkingId]);
        if (!parkingResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Парковка не найдена' });
        }
        const parking = parkingResult.rows[0].data || {};
        const occupancy = await getParkingOccupancyBreakdown(client, parkingId, parking);
        if (totalSpots < occupancy.totalOccupied) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, error: 'Количество мест не может быть меньше числа активных парковочных сессий' });
        }
        if (Number(parking.totalSpots) === totalSpots) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, error: 'Такое количество уже указано' });
        }
        const pending = await client.query("SELECT id FROM parking_capacity_reports WHERE parking_id = $1 AND status = 'pending' LIMIT 1", [parkingId]);
        if (pending.rowCount) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, error: 'Для этой парковки уже ожидает подтверждения другое предложение' });
        }
        const reportId = crypto.randomUUID();
        await client.query(
            'INSERT INTO parking_capacity_reports (id, parking_id, reported_by, total_spots) VALUES ($1, $2, $3, $4)',
            [reportId, parkingId, String(req.authUser.id), totalSpots]
        );
        await client.query('COMMIT');
        return res.status(201).json({
            success: true,
            status: 'pending',
            reportId,
            totalSpots,
            requiredConfirmations: 2,
            message: 'Предложение сохранено и ожидает двух подтверждений других пользователей'
        });
    } catch (error) {
        if (client) { try { await client.query('ROLLBACK'); } catch (rollbackError) {} }
        if (error.code === '23505') {
            return res.status(409).json({ success: false, error: 'Предложение для этой парковки уже ожидает подтверждения' });
        }
        console.error('Ошибка создания предложения вместимости:', error);
        return res.status(500).json({ success: false, error: 'Не удалось сохранить предложение' });
    } finally {
        if (client) client.release();
    }
});

app.post('/api/parkings/:id/capacity-report/confirm', requireAuth, requireRegisteredUser, parkingCapacityMutationRateLimiter, async (req, res) => {
    const parkingId = String(req.params.id || '').trim();
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const parkingResult = await client.query('SELECT data FROM parkings WHERE id = $1 FOR UPDATE', [parkingId]);
        if (!parkingResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Парковка не найдена' });
        }
        const reportResult = await client.query(
            "SELECT id, total_spots, reported_by FROM parking_capacity_reports WHERE parking_id = $1 AND status = 'pending' FOR UPDATE",
            [parkingId]
        );
        if (!reportResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Нет предложения, ожидающего подтверждения' });
        }
        const report = reportResult.rows[0];
        const userId = String(req.authUser.id);
        if (String(report.reported_by) === userId) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, error: 'Нельзя подтверждать собственное предложение' });
        }
        const inserted = await client.query(
            'INSERT INTO parking_capacity_report_confirmations (report_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING report_id',
            [report.id, userId]
        );
        if (!inserted.rowCount) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, error: 'Вы уже подтверждали это предложение' });
        }
        const countResult = await client.query('SELECT COUNT(*)::int AS count FROM parking_capacity_report_confirmations WHERE report_id = $1', [report.id]);
        const confirmationCount = Number(countResult.rows[0].count) || 0;
        let status = 'pending';
        if (confirmationCount >= 2) {
            const parking = parkingResult.rows[0].data || {};
            const occupancy = await getParkingOccupancyBreakdown(client, parkingId, parking);
            if (report.total_spots < occupancy.totalOccupied) {
                await client.query("UPDATE parking_capacity_reports SET status = 'rejected', updated_at = NOW() WHERE id = $1", [report.id]);
                await client.query('COMMIT');
                return res.status(409).json({
                    success: false,
                    status: 'rejected',
                    error: 'Предложение отклонено: количество мест меньше числа активных парковочных сессий'
                });
            }
            // Изменение вместимости делает прежнее подтверждение свободных мест
            // недостоверным. Не пересчитываем его из occupancy: это разные источники данных.
            await client.query(
                "UPDATE parkings SET data = ((COALESCE(data, '{}'::jsonb) - 'availableSpots' - 'availabilityUpdatedAt') || jsonb_build_object('totalSpots', $2::integer, 'capacityVerifiedAt', NOW(), 'capacityVerificationCount', $3::integer)) WHERE id = $1",
                [parkingId, report.total_spots, confirmationCount + 1]
            );
            await client.query(
                "UPDATE parking_availability_reports SET status = 'stale', updated_at = NOW() WHERE parking_id = $1 AND status = 'pending'",
                [parkingId]
            );
            await client.query("UPDATE parking_capacity_reports SET status = 'confirmed', updated_at = NOW() WHERE id = $1", [report.id]);
            status = 'confirmed';
        }
        await client.query('COMMIT');
        return res.json({ success: true, status, totalSpots: report.total_spots, confirmationCount, requiredConfirmations: 2 });
    } catch (error) {
        if (client) { try { await client.query('ROLLBACK'); } catch (rollbackError) {} }
        console.error('Ошибка подтверждения вместимости:', error);
        return res.status(500).json({ success: false, error: 'Не удалось подтвердить количество мест' });
    } finally {
        if (client) client.release();
    }
});

// ============================================
 // АКТУАЛЬНОЕ КОЛИЧЕСТВО СВОБОДНЫХ МЕСТ
 // ============================================
// Публичный статус предложения нужен для отображения в карточке даже гостям.
app.get('/api/parkings/:id/availability-report/status', parkingListRateLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT r.free_spots, COUNT(c.user_id)::int AS confirmation_count, r.created_at FROM parking_availability_reports r LEFT JOIN parking_availability_report_confirmations c ON c.report_id = r.id WHERE r.parking_id = $1 AND r.status = 'pending' GROUP BY r.id ORDER BY r.created_at DESC LIMIT 1",
            [req.params.id]
        );
        if (!result.rows.length) return res.json({ success: true, report: null });
        const report = result.rows[0];
        return res.json({
            success: true,
            report: {
                freeSpots: report.free_spots,
                confirmationCount: report.confirmation_count,
                requiredConfirmations: 1,
                createdAt: report.created_at
            }
        });
    } catch (error) {
        console.error('Ошибка получения публичного статуса предложения свободных мест:', error);
        return res.status(500).json({ success: false, error: 'Не удалось получить статус предложения' });
    }
});

app.get('/api/parkings/:id/availability-report', requireAuth, requireRegisteredUser, parkingManagementReadRateLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT r.id, r.free_spots, r.reported_by, r.created_at, COUNT(c.user_id)::int AS confirmation_count FROM parking_availability_reports r LEFT JOIN parking_availability_report_confirmations c ON c.report_id = r.id WHERE r.parking_id = $1 AND r.status = 'pending' GROUP BY r.id ORDER BY r.created_at DESC LIMIT 1",
            [req.params.id]
        );
        if (!result.rows.length) return res.json({ success: true, report: null });
        const report = result.rows[0];
        return res.json({
            success: true,
            report: {
                id: report.id,
                freeSpots: report.free_spots,
                confirmationCount: report.confirmation_count,
                requiredConfirmations: 1,
                isMine: String(report.reported_by) === String(req.authUser.id),
                createdAt: report.created_at
            }
        });
    } catch (error) {
        console.error('Ошибка получения предложения свободных мест:', error);
        return res.status(500).json({ success: false, error: 'Не удалось получить статус предложения' });
    }
});

app.post('/api/parkings/:id/availability-report', requireAuth, requireRegisteredUser, parkingAvailabilityMutationRateLimiter, async (req, res) => {
    const freeSpots = Number(req.body?.freeSpots);
    const parkingId = String(req.params.id || '').trim();
    if (!Number.isInteger(freeSpots) || freeSpots < 0 || freeSpots > 500) {
        return res.status(400).json({ success: false, error: 'Укажите целое число свободных мест от 0 до 500' });
    }
    if (!parkingId || parkingId.length > 128) {
        return res.status(400).json({ success: false, error: 'Некорректный идентификатор парковки' });
    }
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const parkingResult = await client.query('SELECT data FROM parkings WHERE id = $1 FOR UPDATE', [parkingId]);
        if (!parkingResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Парковка не найдена' });
        }
        if (freeSpots > Number(parkingResult.rows[0].data?.totalSpots)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                error: 'Количество свободных мест не может превышать общую вместимость парковки'
            });
        }
        const pending = await client.query(
            "SELECT id FROM parking_availability_reports WHERE parking_id = $1 AND status = 'pending'",
            [parkingId]
        );
        if (pending.rowCount) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, error: 'Для этой парковки уже ожидается подтверждение другого значения' });
        }
        const reportId = crypto.randomUUID();
        await client.query(
            "INSERT INTO parking_availability_reports (id, parking_id, reported_by, free_spots) VALUES ($1, $2, $3, $4)",
            [reportId, parkingId, String(req.authUser.id), freeSpots]
        );
        await client.query('COMMIT');
        return res.status(201).json({
            success: true,
            status: 'pending',
            reportId,
            freeSpots,
            requiredConfirmations: 1,
            message: 'Предложение сохранено и ожидает подтверждения другого пользователя'
        });
    } catch (error) {
        if (client) { try { await client.query('ROLLBACK'); } catch (rollbackError) {} }
        if (error.code === '23505') {
            return res.status(409).json({ success: false, error: 'Предложение для этой парковки уже ожидает подтверждения' });
        }
        console.error('Ошибка создания предложения свободных мест:', error);
        return res.status(500).json({ success: false, error: 'Не удалось сохранить предложение' });
    } finally {
        if (client) client.release();
    }
});

app.post('/api/parkings/:id/availability-report/confirm', requireAuth, requireRegisteredUser, parkingAvailabilityMutationRateLimiter, async (req, res) => {
    const parkingId = String(req.params.id || '').trim();
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const parkingResult = await client.query('SELECT data FROM parkings WHERE id = $1 FOR UPDATE', [parkingId]);
        if (!parkingResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Парковка не найдена' });
        }
        const reportResult = await client.query(
            "SELECT id, free_spots, reported_by FROM parking_availability_reports WHERE parking_id = $1 AND status = 'pending' FOR UPDATE",
            [parkingId]
        );
        if (!reportResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Нет предложения, ожидающего подтверждения' });
        }
        const report = reportResult.rows[0];
        const totalSpots = Number(parkingResult.rows[0].data?.totalSpots);
        if (!Number.isInteger(totalSpots) || report.free_spots > totalSpots) {
            await client.query(
                "UPDATE parking_availability_reports SET status = 'stale', updated_at = NOW() WHERE id = $1",
                [report.id]
            );
            await client.query('COMMIT');
            return res.status(409).json({
                success: false,
                status: 'stale',
                error: 'Предложение устарело: вместимость парковки изменилась'
            });
        }
        const userId = String(req.authUser.id);
        if (String(report.reported_by) === userId) {
            await client.query('ROLLBACK');
            return res.status(403).json({ success: false, error: 'Нельзя подтверждать собственное предложение' });
        }
        const inserted = await client.query(
            'INSERT INTO parking_availability_report_confirmations (report_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING report_id',
            [report.id, userId]
        );
        if (!inserted.rowCount) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, error: 'Вы уже подтверждали это предложение' });
        }
        const countResult = await client.query(
            'SELECT COUNT(*)::int AS count FROM parking_availability_report_confirmations WHERE report_id = $1',
            [report.id]
        );
        const confirmationCount = Number(countResult.rows[0].count) || 0;
        let status = 'pending';
        if (confirmationCount >= 1) {
            await client.query(
                "UPDATE parkings SET data = jsonb_set(jsonb_set(jsonb_set(COALESCE(data, '{}'::jsonb), '{availableSpots}', to_jsonb($2::integer), true), '{availabilityUpdatedAt}', to_jsonb((EXTRACT(EPOCH FROM NOW()) * 1000)::bigint), true), '{availabilityVerificationCount}', to_jsonb($3::integer), true) WHERE id = $1",
                [parkingId, report.free_spots, confirmationCount + 1]
            );
            await client.query("UPDATE parking_availability_reports SET status = 'confirmed', updated_at = NOW() WHERE id = $1", [report.id]);
            status = 'confirmed';
        }
        await client.query('COMMIT');
        return res.json({
            success: true,
            status,
            freeSpots: report.free_spots,
            confirmationCount,
            requiredConfirmations: 1
        });
    } catch (error) {
        if (client) { try { await client.query('ROLLBACK'); } catch (rollbackError) {} }
        console.error('Ошибка подтверждения свободных мест:', error);
        return res.status(500).json({ success: false, error: 'Не удалось подтвердить свободные места' });
    } finally {
        if (client) client.release();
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
        const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 500) : 500;
        const hasBounds = ['minLat', 'maxLat', 'minLng', 'maxLng'].some(key => req.query[key] !== undefined);
        const serializeParkings = rows => rows.map(serializePublicParking);
        const hasCursor = req.query.cursor !== undefined;
        if (hasBounds || hasCursor) {
            const cursor = String(req.query.cursor || '');
            if (cursor.length > 256) {
                return res.status(400).json({ success: false, error: 'Некорректный курсор парковок' });
            }
            let result;
            if (hasBounds) {
                const minLat = Number(req.query.minLat), maxLat = Number(req.query.maxLat);
                const minLng = Number(req.query.minLng), maxLng = Number(req.query.maxLng);
                if (![minLat,maxLat,minLng,maxLng].every(Number.isFinite) ||
                    minLat < -90 || minLat > 90 || maxLat < -90 || maxLat > 90 ||
                    minLat >= maxLat || minLng < -180 || minLng > 180 ||
                    maxLng < -180 || maxLng > 180) {
                    return res.status(400).json({ success: false, error: 'Некорректные границы области карты' });
                }
                result = await pool.query(
                    `SELECT id, data FROM parkings
                     WHERE parknear_json_coordinate(data, 'lat', 'latitude', -90, 90) BETWEEN $1::double precision AND $2::double precision
                       AND (($3::double precision <= $4::double precision AND parknear_json_coordinate(data, 'lng', 'longitude', -180, 180) BETWEEN $3::double precision AND $4::double precision)
                         OR ($3::double precision > $4::double precision AND (parknear_json_coordinate(data, 'lng', 'longitude', -180, 180) >= $3::double precision OR parknear_json_coordinate(data, 'lng', 'longitude', -180, 180) <= $4::double precision)))
                       AND ($5 = '' OR LOWER(TRIM(data->>'city')) = LOWER($5))
                       AND id > $6
                     ORDER BY id LIMIT $7`,
                    [minLat,maxLat,minLng,maxLng,city,cursor,limit+1]
                );
            } else {
                result = await pool.query(
                    `SELECT id, data FROM parkings
                     WHERE ($1 = '' OR LOWER(TRIM(data->>'city')) = LOWER($1))
                       AND id > $2
                     ORDER BY id LIMIT $3`,
                    [city,cursor,limit+1]
                );
            }
            const hasMore = result.rows.length > limit;
            const pageRows = hasMore ? result.rows.slice(0,limit) : result.rows;
            return res.json({
                success: true,
                count: pageRows.length,
                limit,
                nextCursor: pageRows.length ? pageRows[pageRows.length-1].id : cursor,
                hasMore,
                parkings: serializeParkings(pageRows)
            });
        }
        const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 ? requestedOffset : 0;
        const countResult = await pool.query(city ? `SELECT COUNT(*)::int AS total FROM parkings WHERE LOWER(TRIM(data->>'city')) = LOWER($1)` : 'SELECT COUNT(*)::int AS total FROM parkings', city ? [city] : []);
        const result = await pool.query(city ? "SELECT id,data FROM parkings WHERE LOWER(TRIM(data->>'city')) = LOWER($1) ORDER BY id LIMIT $2 OFFSET $3" : 'SELECT id,data FROM parkings ORDER BY id LIMIT $1 OFFSET $2', city ? [city,limit,offset] : [limit,offset]);
        const parkings = serializeParkings(result.rows);
        return res.json({ success:true,count:parkings.length,total:countResult.rows[0].total,limit,offset,parkings });
    } catch (error) {
        console.error('Ошибка получения парковок:', error.message);
        return res.status(500).json({ success:false,error:'Не удалось загрузить парковки' });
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
        const changes = result.rows.map(row => ({
            cursor: String(row.id),
            parkingId: row.parking_id,
            operation: row.operation,
            parking: row.operation === 'upsert' && row.data
                ? serializePublicParking({ id: row.parking_id, data: row.data })
                : null
        }));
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
// ============================================
// ПРЕДЛОЖЕНИЯ ИЗМЕНЕНИЙ СУЩЕСТВУЮЩИХ ПАРКОВОК
// ============================================
async function createParkingUpdateSuggestion(req, res, parkingId, updates) {
    let client;
    let transactionStarted = false;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;

        // Сериализуем предложения для одной парковки, чтобы избежать
        // нескольких одновременно ожидающих друг друга версий данных.
        await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [`parking-update:${parkingId}`]
        );

        const parkingResult = await client.query(
            'SELECT data FROM parkings WHERE id = $1 FOR UPDATE',
            [parkingId]
        );
        if (parkingResult.rowCount === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(404).json({
                success: false,
                error: 'Парковка не найдена'
            });
        }

        const parking = parkingResult.rows[0].data || {};
        if (updates.totalSpots !== undefined) {
            const occupancy = await getParkingOccupancyBreakdown(
                client,
                parkingId,
                parking
            );
            if (updates.totalSpots < occupancy.totalOccupied) {
                await client.query('ROLLBACK');
                transactionStarted = false;
                return res.status(409).json({
                    success: false,
                    error: 'Нельзя предложить вместимость ниже текущего количества занятых мест'
                });
            }
        }

        const changedFields = Object.keys(updates).filter(field =>
            JSON.stringify(parking[field] ?? null) !==
            JSON.stringify(updates[field] ?? null)
        );
        if (!changedFields.length) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(400).json({
                success: false,
                error: 'Нет изменений для отправки'
            });
        }

        const pendingResult = await client.query(
            `SELECT id
             FROM parking_moderation
             WHERE parking_id = $1
               AND action = 'update'
               AND status = 'pending'
             LIMIT 1`,
            [parkingId]
        );
        if (pendingResult.rowCount > 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(409).json({
                success: false,
                error: 'Для этой парковки уже есть предложение изменений на проверке'
            });
        }

        const originalData = {};
        const proposedData = {};
        changedFields.forEach(field => {
            originalData[field] = parking[field] ?? null;
            proposedData[field] = updates[field];
        });

        const moderationId = crypto.randomUUID();
        await client.query(
            `INSERT INTO parking_moderation
                (id, parking_id, user_id, action, proposed_data, original_data, status)
             VALUES ($1, $2, $3, 'update', $4::jsonb, $5::jsonb, 'pending')`,
            [
                moderationId,
                parkingId,
                req.authUser.id,
                JSON.stringify(proposedData),
                JSON.stringify(originalData)
            ]
        );

        await client.query('COMMIT');
        transactionStarted = false;
        return res.status(202).json({
            success: true,
            status: 'pending',
            moderationId,
            parking,
            message: 'Предложение отправлено на модерацию'
        });
    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Ошибка отката предложения изменений:', rollbackError);
            }
        }
        console.error('Ошибка создания предложения изменений парковки:', error);
        return res.status(500).json({
            success: false,
            error: 'Не удалось отправить предложение изменений'
        });
    } finally {
        if (client) client.release();
    }
}

app.post(
    '/api/parkings/:id/suggestions',
    requireAuth,
    requireRegisteredUser,
    parkingSuggestionMutationRateLimiter,
    async (req, res) => {
        const validationError = validateParkingPutBody(req.body);
        if (validationError) {
            return res.status(400).json({
                success: false,
                error: validationError
            });
        }
        const updates = {
            name: String(req.body.name).trim(),
            street: String(req.body.street || '').trim(),
            houseNumber: String(req.body.houseNumber || '').trim(),
            totalSpots: req.body.totalSpots,
            description: String(req.body.description || '').trim()
        };
        return createParkingUpdateSuggestion(req, res, req.params.id, updates);
    }
);

// Старые клиенты с PUT тоже создают предложение и не могут менять
// опубликованную парковку в обход очереди модерации.
app.put('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingSuggestionMutationRateLimiter, async (req, res) => {
    const validationError = validateParkingPutBody(req.body);
    if (validationError) {
        return res.status(400).json({
            success: false,
            error: validationError
        });
    }
    const updates = {
        name: String(req.body.name).trim(),
        street: String(req.body.street || '').trim(),
        houseNumber: String(req.body.houseNumber || '').trim(),
        totalSpots: req.body.totalSpots,
        description: String(req.body.description || '').trim()
    };
    return createParkingUpdateSuggestion(req, res, req.params.id, updates);
});

// Частичное редактирование города и границ также проходит через модерацию.
app.patch('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingSuggestionMutationRateLimiter, async (req, res) => {
    const validation = validateParkingMetadataPatch(req.body);
    if (validation.error) {
        return res.status(400).json({
            success: false,
            error: validation.error
        });
    }
    return createParkingUpdateSuggestion(
        req,
        res,
        req.params.id,
        validation.updates
    );
});

// Предложение удалить опубликованную парковочную зону.
// Сам пользователь парковку не удаляет: решение принимает модератор.
app.post(
    '/api/parkings/:id/delete-suggestions',
    requireAuth,
    requireRegisteredUser,
    parkingDeleteSuggestionRateLimiter,
    async (req, res) => {
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (reason.length < 10 || reason.length > 1000) {
            return res.status(400).json({ success: false, error: 'Причина должна содержать от 10 до 1000 символов' });
        }
        const parkingId = String(req.params.id || '').trim();
        if (!parkingId || parkingId.length > 128) {
            return res.status(400).json({ success: false, error: 'Некорректный идентификатор парковки' });
        }
        let client;
        try {
            client = await pool.connect();
            await client.query('BEGIN');
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['parking-delete-suggestion:' + parkingId]);
            const parkingResult = await client.query('SELECT data FROM parkings WHERE id = $1 FOR UPDATE', [parkingId]);
            if (parkingResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, error: 'Парковка не найдена' });
            }
            const pending = await client.query(
                "SELECT id FROM parking_moderation WHERE parking_id = $1 AND action = 'delete' AND status = 'pending' LIMIT 1",
                [parkingId]
            );
            if (pending.rowCount > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, error: 'Предложение об удалении этой парковки уже находится на проверке' });
            }
            const moderationId = crypto.randomUUID();
            await client.query(
                "INSERT INTO parking_moderation (id, parking_id, user_id, action, proposed_data, original_data, status) VALUES ($1, $2, $3, 'delete', $4::jsonb, $5::jsonb, 'pending')",
                [moderationId, parkingId, String(req.authUser.id), JSON.stringify({ reason }), JSON.stringify(parkingResult.rows[0].data || {})]
            );
            await client.query('COMMIT');
            return res.status(201).json({ success: true, moderationId });
        } catch (error) {
            if (client) { try { await client.query('ROLLBACK'); } catch (rollbackError) {} }
            console.error('Ошибка предложения удаления парковки:', error);
            return res.status(500).json({ success: false, error: 'Не удалось отправить предложение об удалении' });
        } finally {
            if (client) client.release();
        }
    }
);
// ============================================
// УДАЛЕНИЕ ПАРКОВКИ В POSTGRESQL
// ============================================
app.delete('/api/parkings/:id', requireAuth, requireRegisteredUser, parkingDeleteRateLimiter, async (req, res) => {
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
app.patch('/api/parkings/:id/occupancy', requireAuth, requireRegisteredUser, occupancyUpdateRateLimiter, parkingOccupancyRateLimiter, async (req, res) => {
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
const updatedParkingBase = {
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
const updatedParking = await applyParkingAvailabilitySessionDelta(
    client,
    req.params.id,
    updatedParkingBase,
    -delta
);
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

            // Не перезаписываем парковку, если параллельно изменились её данные.
            const updateResult = await pool.query(
                `UPDATE parkings
                 SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{history}', $2::jsonb, true)
                 WHERE id = $1 AND data = $3::jsonb`,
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
// Очистка всех ключей идемпотентности старше 30 дней пакетами.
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
            console.info('Очистка ключей идемпотентности пропущена: другой запуск уже выполняется');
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
            [PROCESSED_OPERATIONS_RETENTION_DAYS, PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE]
        );
        await client.query('COMMIT');
        console.info('Очистка ключей идемпотентности завершена', {
            deletedCount: result.rowCount,
            batchLimit: PROCESSED_OPERATIONS_CLEANUP_BATCH_SIZE,
            retentionDays: PROCESSED_OPERATIONS_RETENTION_DAYS,
            durationMs: Date.now() - startedAt
        });
        return result.rowCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки ключей идемпотентности:', rollbackError.message);
        }
        console.error('Очистка ключей идемпотентности завершилась ошибкой', {
            durationMs: Date.now() - startedAt, error: error.message
        });
        throw error;
    } finally {
        client.release();
    }
}

// Удаляем истёкшие сессии авторизации небольшими пакетами.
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
            `WITH expired AS (
                SELECT id FROM auth_sessions
                WHERE expires_at <= NOW()
                ORDER BY expires_at, id
                LIMIT $1
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM auth_sessions AS sessions
            USING expired
            WHERE sessions.id = expired.id
            RETURNING sessions.id`,
            [AUTH_SESSION_CLEANUP_BATCH_SIZE]
        );
        await client.query('COMMIT');
        if (result.rowCount > 0) console.info('Удалены истёкшие сессии авторизации:', result.rowCount);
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
// OAuth state/handoff codes expire in minutes. Keep a one-day fallback only
// for legacy or malformed rows that do not contain a usable expiresAt value.
const LOGIN_TOKEN_CLEANUP_BATCH_SIZE = 1000;
async function cleanupExpiredLoginTokens() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockResult = await client.query(
            'SELECT pg_try_advisory_xact_lock(72419035) AS locked'
        );
        if (!lockResult.rows[0]?.locked) {
            await client.query('COMMIT');
            return 0;
        }
        const result = await client.query(
            'WITH expired AS (\n' +
            '    SELECT token FROM login_tokens\n' +
            '    WHERE CASE\n' +
            "        WHEN data->>'expiresAt' ~ '^[0-9]{1,16}$'\n" +
            "            THEN (data->>'expiresAt')::numeric <=\n" +
            '                (EXTRACT(EPOCH FROM NOW()) * 1000)::numeric\n' +
            "        ELSE created_at < NOW() - INTERVAL '1 day'\n" +
            '    END\n' +
            '    ORDER BY created_at, token\n' +
            '    LIMIT $1\n' +
            '    FOR UPDATE SKIP LOCKED\n' +
            ')\n' +
            'DELETE FROM login_tokens AS tokens\n' +
            'USING expired\n' +
            'WHERE tokens.token = expired.token\n' +
            'RETURNING tokens.token',
            [LOGIN_TOKEN_CLEANUP_BATCH_SIZE]
        );
        await client.query('COMMIT');
        if (result.rowCount > 0) console.info('Удалены устаревшие login-токены:', result.rowCount);
        return result.rowCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки login-токенов:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
}
// ============================================
// ОЧИСТКА УСТАРЕВШИХ ЗАПИСЕЙ RATE LIMITS
// ============================================
const RATE_LIMIT_CLEANUP_BATCH_SIZE = 1000;
const RATE_LIMIT_CLEANUP_MAX_BATCHES = 5;
async function cleanupRateLimitTable(client, tableName, identityColumn) {
    let deletedTotal = 0;
    for (let batch = 0; batch < RATE_LIMIT_CLEANUP_MAX_BATCHES; batch += 1) {
        const result = await client.query(
            `WITH expired AS (
                SELECT ${identityColumn}, action
                FROM ${tableName}
                WHERE window_started_at < NOW() - INTERVAL '24 hours'
                ORDER BY window_started_at, ${identityColumn}, action
                LIMIT $1
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM ${tableName} AS limits
            USING expired
            WHERE limits.${identityColumn} = expired.${identityColumn}
              AND limits.action = expired.action
            RETURNING 1`,
            [RATE_LIMIT_CLEANUP_BATCH_SIZE]
        );
        deletedTotal += result.rowCount;
        if (result.rowCount < RATE_LIMIT_CLEANUP_BATCH_SIZE) break;
    }
    return deletedTotal;
}
async function cleanupExpiredRateLimits() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockResult = await client.query(
            'SELECT pg_try_advisory_xact_lock(72419036) AS locked'
        );
        if (!lockResult.rows[0]?.locked) {
            await client.query('COMMIT');
            return 0;
        }
        const userDeleted = await cleanupRateLimitTable(
            client, 'api_rate_limits', 'user_id'
        );
        const ipDeleted = await cleanupRateLimitTable(
            client, 'api_ip_rate_limits', 'ip_hash'
        );
        await client.query('COMMIT');
        const deletedCount = userDeleted + ipDeleted;
        if (deletedCount > 0) {
            console.log('Удалено устаревших записей лимитов:', deletedCount);
        }
        return deletedCount;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
            console.error('Ошибка отката очистки лимитов:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
}
async function cleanupExpiredOnlineVisitors() {
    const result = await pool.query(
        `DELETE FROM online_visitors
         WHERE last_seen_at < NOW() - INTERVAL '10 minutes'`
    );
    return result.rowCount;
}
// ============================================
// ЗАПУСК СЕРВЕРА ПОСЛЕ ПРОВЕРКИ POSTGRESQL
// ============================================
async function startServer() {
    try {
 await initializeDatabase();
 ONLINE_VISITOR_SECRET = await resolveOnlineVisitorSecret(
     pool,
     ONLINE_VISITOR_SECRET
 );
 console.log('Ключ онлайн-счётчика готов');

// Первоначальная очистка при запуске
await cleanupExpiredRateLimits();
await cleanupExpiredParkingHistory();
await cleanupExpiredParkingChanges();
await cleanupExpiredProcessedOperations();
await cleanupExpiredAuthSessions();
await cleanupExpiredLoginTokens();
await cleanupExpiredOnlineVisitors();
await cleanupOldNotificationJobs();
await cleanupOldPushNotificationOutbox();
await processDueNotificationJobs().catch(error => {
    console.error('Ошибка первичной постановки напоминаний в очередь:', error.message);
});
await processPushNotificationOutbox().catch(error => {
    console.error('Ошибка первичной отправки Push outbox:', error.message);
});

// Очистка устаревших посетителей онлайн каждые 10 минут.
const onlineVisitorsCleanupTimer = setInterval(() => {
    cleanupExpiredOnlineVisitors().catch(error => {
        console.error('Ошибка очистки онлайн-посетителей:', error.message);
    });
}, 10 * 60 * 1000);
onlineVisitorsCleanupTimer.unref();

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
        console.error('Ошибка очистки ключей идемпотентности:', error.message);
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
// Очистка устаревших OAuth state-токенов каждый час.
const loginTokenCleanupTimer = setInterval(() => {
    cleanupExpiredLoginTokens().catch(error => {
        console.error('Ошибка очистки login-токенов:', error.message);
    });
}, 60 * 60 * 1000);
loginTokenCleanupTimer.unref();

// Отправляем durable Push outbox отдельно от планировщика напоминаний.
const pushNotificationOutboxTimer = setInterval(() => {
    processPushNotificationOutbox().catch(error => {
        console.error('Ошибка обработки Push outbox:', error.message);
    });
}, 15 * 1000);
pushNotificationOutboxTimer.unref();

// Проверяем очередь напоминаний каждую минуту. Захват задач защищён SKIP LOCKED.
const notificationJobsTimer = setInterval(() => {
    processDueNotificationJobs().catch(error => {
        console.error('Ошибка обработки очереди уведомлений:', error.message);
    });
}, 60 * 1000);
notificationJobsTimer.unref();

const notificationJobsCleanupTimer = setInterval(() => {
    cleanupOldNotificationJobs().catch(error => {
        console.error('Ошибка очистки очереди напоминаний:', error.message);
    });
}, 24 * 60 * 60 * 1000);
notificationJobsCleanupTimer.unref();

const pushOutboxCleanupTimer = setInterval(() => {
    cleanupOldPushNotificationOutbox().catch(error => {
        console.error('Ошибка очистки Push outbox:', error.message);
    });
}, 24 * 60 * 60 * 1000);
pushOutboxCleanupTimer.unref();

backgroundTimers.push(
    onlineVisitorsCleanupTimer,
    rateLimitCleanupTimer,
    parkingHistoryCleanupTimer,
    parkingChangesCleanupTimer,
    processedOperationsCleanupTimer,
    authSessionCleanupTimer,
    loginTokenCleanupTimer,
    notificationJobsTimer,
    pushNotificationOutboxTimer,
    notificationJobsCleanupTimer,
    pushOutboxCleanupTimer
);

httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Park Near API запущен на порту ${PORT}`);
});
await new Promise((resolve, reject) => {
    const onListening = () => {
        httpServer.removeListener('error', onError);
        resolve();
    };
    const onError = error => {
        httpServer.removeListener('listening', onListening);
        reject(error);
    };
    httpServer.once('listening', onListening);
    httpServer.once('error', onError);
});
return httpServer;
    } catch (error) {
        console.error(
            'Сервер не запущен: PostgreSQL недоступен:',
            error.message
        );

        process.exit(1);
    }
}
if (require.main === module) {
    const startupPromise = startServer();
    const handleShutdownSignal = signal => {
        console.log(`Получен ${signal}, завершаем Park Near API...`);
        startupPromise
            .then(() => shutdownServer())
            .then(() => {
                console.log('Park Near API корректно остановлен');
            })
            .catch(error => {
                console.error('Ошибка graceful shutdown:', error);
                process.exitCode = 1;
            });
    };

    process.once('SIGTERM', () => handleShutdownSignal('SIGTERM'));
    process.once('SIGINT', () => handleShutdownSignal('SIGINT'));
}

module.exports = {
    app,
    initializeDatabase,
    cleanupExpiredProcessedOperations,
    cleanupExpiredParkingHistory,
    cleanupExpiredAuthSessions,
    cleanupExpiredLoginTokens,
    cleanupExpiredOnlineVisitors,
    cleanupExpiredRateLimits,
    processDueNotificationJobs,
    processPushNotificationOutbox,
    rescheduleUndeliveredParkingReminder,
    enqueuePushNotification,
    cleanupOldNotificationJobs,
    cleanupOldPushNotificationOutbox,
    shutdownServer,
    pool
};
