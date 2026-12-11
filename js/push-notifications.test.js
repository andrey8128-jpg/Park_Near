const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(
    path.join(__dirname, 'push-notifications.js'),
    'utf8'
);

function createPushStateHarness({
    hasSubscription = true,
    isIos = false,
    installed = true,
    responseStatus = 200
} = {}) {
    const calls = [];
    const scopes = [];
    const subscription = {
        endpoint: 'https://push.example.test/subscription/one',
        toJSON() {
            return {
                endpoint: this.endpoint,
                expirationTime: null,
                keys: {
                    p256dh: 'test-public-key',
                    auth: 'test-auth-key'
                }
            };
        }
    };
    const registration = {
        pushManager: {
            getSubscription: async () => hasSubscription ? subscription : null
        }
    };
    const notificationApi = {
        permission: 'granted',
        requestPermission: async () => 'granted'
    };
    const navigator = {
        userAgent: isIos ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' : 'Mozilla/5.0 (X11; Linux x86_64)',
        platform: isIos ? 'iPhone' : 'Linux x86_64',
        maxTouchPoints: isIos ? 5 : 0,
        standalone: installed,
        serviceWorker: {
            getRegistration: async scope => {
                scopes.push(scope);
                return registration;
            },
            addEventListener() {}
        }
    };
    const window = {
        navigator,
        Notification: notificationApi,
        PushManager: function PushManager() {},
        isSecureContext: true,
        location: { href: 'https://example.test/Park_Near/' },
        matchMedia: () => ({ matches: installed }),
        PARKNEAR_API_URL: 'https://api.example.test',
        addEventListener() {}
    };
    const localStorage = {
        getItem(key) {
            return key === 'parkNearSessionToken' ? 'test-session-token' : null;
        }
    };
    const fetch = async (url, options) => {
        calls.push({ url, options });
        const ok = responseStatus >= 200 && responseStatus < 300;
        return {
            ok,
            status: responseStatus,
            json: async () => ok
                ? { success: true }
                : { success: false, error: 'Push subscription save failed' }
        };
    };
    const context = {
        window,
        navigator,
        Notification: notificationApi,
        localStorage,
        fetch,
        currentUser: { id: 'user-1' },
        URL,
        Uint8Array,
        Promise,
        Date,
        Math,
        Number,
        String,
        Boolean,
        Error,
        console: { log() {}, warn() {}, error() {} }
    };

    vm.createContext(context);
    vm.runInContext(source, context, { filename: 'push-notifications.js' });

    return {
        calls,
        scopes,
        getState: () => window.getPushNotificationState()
    };
}

test('existing browser subscription is synchronized to the authenticated account', async () => {
    const harness = createPushStateHarness();

    const state = await harness.getState();

    assert.equal(state.supported, true);
    assert.equal(state.subscribed, true);
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].options.method, 'POST');
    assert.match(harness.calls[0].url, /\/api\/push\/subscriptions$/);
    assert.equal(
        harness.calls[0].options.headers.Authorization,
        'Bearer test-session-token'
    );
    assert.deepEqual(harness.scopes, ['/Park_Near/']);

    // Reopening settings within the same app session must not consume
    // another backend subscription mutation rate-limit slot.
    const repeatedState = await harness.getState();
    assert.equal(repeatedState.subscribed, true);
    assert.equal(harness.calls.length, 1);
});

test('browser subscription is not reported as enabled when backend rejects its save', async () => {
    const harness = createPushStateHarness({ responseStatus: 503 });

    await assert.rejects(
        harness.getState(),
        /Push subscription save failed/
    );
    assert.equal(harness.calls.length, 1);

    // Avoid hammering the rate-limited endpoint when the server is down.
    await assert.rejects(
        harness.getState(),
        /Подписка браузера не сохранена/
    );
    assert.equal(harness.calls.length, 1);
});

test('iOS browser without an installed PWA is told that push is unsupported', async () => {
    const harness = createPushStateHarness({
        isIos: true,
        installed: false
    });

    const state = await harness.getState();

    assert.equal(state.supported, false);
    assert.equal(state.subscribed, false);
    assert.match(state.reason, /экран «Домой»/);
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.scopes.length, 0);
});

test('no browser subscription remains disabled without writing to the backend', async () => {
    const harness = createPushStateHarness({ hasSubscription: false });

    const state = await harness.getState();

    assert.equal(state.supported, true);
    assert.equal(state.subscribed, false);
    assert.equal(harness.calls.length, 0);
});
