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
    responseStatus = 200,
    checkResponseStatus = 200,
    checkSubscribed = false,
    permission = 'granted'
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
        permission,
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
        const isCheck = String(url).includes('/api/push/subscriptions/check');
        const status = isCheck ? checkResponseStatus : responseStatus;
        const ok = status >= 200 && status < 300;
        return {
            ok,
            status,
            json: async () => ok
                ? (isCheck ? { success: true, subscribed: checkSubscribed } : { success: true })
                : { success: false, error: isCheck ? 'Push subscription check failed' : 'Push subscription save failed' }
        };
    };
    const banner = { hidden: true, isConnected: true };
    const toggle = { checked: false, disabled: false, isConnected: true };
    const title = { textContent: '' };
    const description = { textContent: '' };
    const elements = {
        pnPushOptInBanner: banner,
        pnPushOptInToggle: toggle,
        pnPushOptInTitle: title,
        pnPushOptInDescription: description
    };
    const document = {
        visibilityState: 'hidden',
        getElementById: id => elements[id] || null,
        addEventListener() {}
    };
    const context = {
        window,
        document,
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
        banner,
        toggle,
        title,
        description,
        getState: () => window.getPushNotificationState(),
        refreshBanner: () => window.refreshPushOptInBanner()
    };
}

test('existing browser subscription is synchronized to the authenticated account', async () => {
    const harness = createPushStateHarness();

    const state = await harness.getState();

    assert.equal(state.supported, true);
    assert.equal(state.subscribed, true);
    assert.equal(harness.calls.length, 2);
    assert.match(harness.calls[0].url, /\/api\/push\/subscriptions\/check$/);
    assert.match(harness.calls[1].url, /\/api\/push\/subscriptions$/);
    assert.equal(harness.calls[0].options.method, 'POST');
    assert.equal(harness.calls[1].options.method, 'POST');
    assert.equal(
        harness.calls[1].options.headers.Authorization,
        'Bearer test-session-token'
    );
    assert.deepEqual(harness.scopes, ['/Park_Near/']);
    const repeatedState = await harness.getState();
    assert.equal(repeatedState.subscribed, true);
    assert.equal(harness.calls.length, 2);
});

test('browser subscription is not reported as enabled when server status check fails', async () => {
    const harness = createPushStateHarness({ checkResponseStatus: 503 });

    await assert.rejects(harness.getState(), /Push subscription check failed/);
    assert.equal(harness.calls.length, 1);
    await assert.rejects(harness.getState(), /Push subscription check failed/);
    assert.equal(harness.calls.length, 2);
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

test('existing server-side subscription skips redundant subscription upsert', async () => {
    const harness = createPushStateHarness({ checkSubscribed: true });
    const state = await harness.getState();

    assert.equal(state.supported, true);
    assert.equal(state.subscribed, true);
    assert.equal(harness.calls.length, 1);
    assert.match(harness.calls[0].url, /\/api\/push\/subscriptions\/check$/);
});


test('in-app opt-in banner is shown when a registered user has no Push subscription', async () => {
    const harness = createPushStateHarness({ hasSubscription: false });
    await harness.refreshBanner();

    assert.equal(harness.banner.hidden, false);
    assert.equal(harness.toggle.checked, false);
    assert.equal(harness.toggle.disabled, false);
    assert.match(harness.title.textContent, /Включите уведомления/);
});

test('in-app opt-in banner disappears only after an existing subscription is confirmed', async () => {
    const harness = createPushStateHarness({ hasSubscription: true, checkSubscribed: true });
    await harness.refreshBanner();

    assert.equal(harness.banner.hidden, true);
    assert.equal(harness.toggle.checked, true);
});

test('in-app opt-in switch is disabled with guidance when browser permission is denied', async () => {
    const harness = createPushStateHarness({ hasSubscription: false, permission: 'denied' });
    await harness.refreshBanner();

    assert.equal(harness.banner.hidden, false);
    assert.equal(harness.toggle.disabled, true);
    assert.match(harness.description.textContent, /запрещены в настройках/);
});

test('in-app opt-in banner is hidden when subscription state cannot be verified', async () => {
    const harness = createPushStateHarness({ hasSubscription: true, checkResponseStatus: 503 });
    await harness.refreshBanner();

    assert.equal(harness.banner.hidden, true);
    assert.equal(harness.toggle.checked, false);
});


test('iOS Safari without installed PWA shows installation guidance and disables the switch', async () => {
    const harness = createPushStateHarness({ isIos: true, installed: false, hasSubscription: false });
    await harness.refreshBanner();

    assert.equal(harness.banner.hidden, false);
    assert.equal(harness.toggle.disabled, true);
    assert.match(harness.description.textContent, /добавьте ParkNear на экран «Домой»/);
});
