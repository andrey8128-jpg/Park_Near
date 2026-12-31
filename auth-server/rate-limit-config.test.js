'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function expectLimiter(name, action, limit) {
    const pattern = new RegExp(
        `const ${name} = createUserRateLimiter\\(\\s*'${action}',\\s*${limit},\\s*15\\s*\\*\\s*60\\s*\\*\\s*1000\\s*\\)`
    );
    assert.match(source, pattern, `Expected ${name} to use ${limit} requests per 15 minutes`);
}

test('parking management reads have a separate, higher request budget', () => {
    expectLimiter('parkingManagementReadRateLimiter', 'parking_management_read', 60);
    assert.match(
        source,
        /app\.get\('\/api\/parkings\/:id\/capacity-report', requireAuth, requireRegisteredUser, parkingManagementReadRateLimiter,/
    );
    assert.match(
        source,
        /app\.get\('\/api\/parkings\/:id\/availability-report', requireAuth, requireRegisteredUser, parkingManagementReadRateLimiter,/
    );
});

test('capacity and availability mutations use independent rate-limit buckets', () => {
    expectLimiter('parkingCapacityMutationRateLimiter', 'parking_capacity_mutation', 20);
    expectLimiter('parkingAvailabilityMutationRateLimiter', 'parking_availability_mutation', 20);

    assert.match(source, /app\.post\('\/api\/parkings\/:id\/capacity-report', requireAuth, requireRegisteredUser, parkingCapacityMutationRateLimiter,/);
    assert.match(source, /app\.post\('\/api\/parkings\/:id\/capacity-report\/confirm', requireAuth, requireRegisteredUser, parkingCapacityMutationRateLimiter,/);
    assert.match(source, /app\.post\('\/api\/parkings\/:id\/availability-report', requireAuth, requireRegisteredUser, parkingAvailabilityMutationRateLimiter,/);
    assert.match(source, /app\.post\('\/api\/parkings\/:id\/availability-report\/confirm', requireAuth, requireRegisteredUser, parkingAvailabilityMutationRateLimiter,/);
});

test('parking suggestions and deletion use independent rate-limit buckets', () => {
    expectLimiter('parkingSuggestionMutationRateLimiter', 'parking_suggestion_mutation', 20);
    expectLimiter('parkingDeleteSuggestionRateLimiter', 'parking_delete_suggestion', 20);
    expectLimiter('parkingDeleteRateLimiter', 'parking_delete', 20);

    assert.match(source, /app\.post\(\s*'\/api\/parkings\/:id\/suggestions',\s*requireAuth,\s*requireRegisteredUser,\s*parkingSuggestionMutationRateLimiter,/);
    assert.match(source, /app\.put\('\/api\/parkings\/:id', requireAuth, requireRegisteredUser, parkingSuggestionMutationRateLimiter,/);
    assert.match(source, /app\.patch\('\/api\/parkings\/:id', requireAuth, requireRegisteredUser, parkingSuggestionMutationRateLimiter,/);
    assert.match(source, /app\.post\(\s*'\/api\/parkings\/:id\/delete-suggestions',\s*requireAuth,\s*requireRegisteredUser,\s*parkingDeleteSuggestionRateLimiter,/);
    assert.match(source, /app\.delete\('\/api\/parkings\/:id', requireAuth, requireRegisteredUser, parkingDeleteRateLimiter,/);
});

test('the previous shared parking management limiter is no longer used', () => {
    assert.doesNotMatch(source, /parkingManagementRateLimiter/);
});
