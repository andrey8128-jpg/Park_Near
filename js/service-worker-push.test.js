const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
const ACTION_TOKEN = 'a'.repeat(64);

function createHarness({ existingClient = false, fetchStatus = 200 } = {}) {
    const listeners = new Map();
    const openedUrls = [];
    const navigatedUrls = [];
    const fetchedRequests = [];
    const messages = [];
    let focused = false;
    let closed = false;

    const client = {
        url: 'https://app.example.test/Park_Near/',
        async navigate(url) {
            navigatedUrls.push(url);
            this.url = url;
            return this;
        },
        async focus() {
            focused = true;
            return this;
        },
        postMessage(message) { messages.push(message); }
    };

    const clients = {
        async matchAll() {
            return existingClient ? [client] : [];
        },
        async openWindow(url) {
            openedUrls.push(url);
            return { url };
        }
    };

    const self = {
        location: new URL('https://app.example.test/Park_Near/sw.js'),
        registration: { async showNotification() {} },
        addEventListener(name, callback) {
            listeners.set(name, callback);
        }
    };

    const fetch = async (url, options) => {
        fetchedRequests.push({ url: String(url), options });
        return {
            ok: fetchStatus >= 200 && fetchStatus < 300,
            status: fetchStatus
        };
    };

    const context = {
        self,
        clients,
        fetch,
        URL,
        URLSearchParams,
        Promise,
        console: { warn() {}, error() {} }
    };
    vm.createContext(context);
    vm.runInContext(source, context, { filename: 'sw.js' });

    return {
        listeners,
        openedUrls,
        navigatedUrls,
        fetchedRequests,
        messages,
        get focused() { return focused; },
        get closed() { return closed; },
        setClosed() { closed = true; },
        client
    };
}

function createClickEvent({ action = '', data }) {
    let pending;
    let closed = false;
    return {
        event: {
            action,
            notification: {
                data,
                close() { closed = true; }
            },
            waitUntil(promise) { pending = promise; }
        },
        wait: async () => pending,
        get closed() { return closed; }
    };
}

test('tapping a parking reminder opens the PWA with a one-time action token in the URL fragment', async () => {
    const harness = createHarness();
    const click = createClickEvent({
        data: {
            type: 'parking_reminder',
            actionToken: ACTION_TOKEN,
            parkingId: 'parking-123',
            sessionId: 'session-456'
        }
    });

    harness.listeners.get('notificationclick')(click.event);
    await click.wait();

    assert.equal(click.closed, true);
    assert.equal(harness.openedUrls.length, 1);
    const opened = new URL(harness.openedUrls[0]);
    const fragment = new URLSearchParams(opened.hash.slice(1));
    assert.equal(opened.pathname, '/Park_Near/');
    assert.equal(opened.searchParams.get('pn_push'), 'parking-reminder');
    assert.equal(opened.search.includes(ACTION_TOKEN), false);
    assert.equal(fragment.get('parking-reminder'), ACTION_TOKEN);
    assert.equal(fragment.get('parkingId'), 'parking-123');
    assert.equal(fragment.get('sessionId'), 'session-456');
    assert.equal(opened.href.includes('?'), true);
});

test('tapping a parking reminder navigates an already open PWA to the confirmation screen', async () => {
    const harness = createHarness({ existingClient: true });
    const click = createClickEvent({
        data: {
            type: 'parking_reminder',
            actionToken: ACTION_TOKEN,
            parkingId: 'parking-123',
            sessionId: 'session-456'
        }
    });

    harness.listeners.get('notificationclick')(click.event);
    await click.wait();

    assert.equal(harness.openedUrls.length, 0);
    assert.equal(harness.navigatedUrls.length, 1);
    const navigated = new URL(harness.navigatedUrls[0]);
    assert.equal(navigated.hash.includes(ACTION_TOKEN), true);
    assert.equal(navigated.searchParams.get('pn_push'), 'parking-reminder');
    assert.equal(navigated.search.includes(ACTION_TOKEN), false);
    assert.equal(harness.focused, true);
});

test('non-reminder push keeps the existing postMessage navigation behavior', async () => {
    const harness = createHarness({ existingClient: true });
    const click = createClickEvent({
        data: { parkingId: 'parking-321' }
    });

    harness.listeners.get('notificationclick')(click.event);
    await click.wait();

    assert.equal(harness.navigatedUrls.length, 0);
    assert.equal(harness.messages.length, 1);
    assert.equal(harness.messages[0].action, 'focusParking');
    assert.equal(harness.messages[0].parkingId, 'parking-321');
    assert.equal(harness.focused, true);
});

test('Android notification action sends the still-here capability directly to the backend', async () => {
    const harness = createHarness();
    const click = createClickEvent({
        action: 'still_here',
        data: {
            type: 'parking_reminder',
            actionToken: ACTION_TOKEN,
            parkingId: 'parking-123',
            sessionId: 'session-456'
        }
    });

    harness.listeners.get('notificationclick')(click.event);
    await click.wait();

    assert.equal(harness.fetchedRequests.length, 1);
    assert.match(harness.fetchedRequests[0].url, /parking-reminder-actions\/still-here$/);
    assert.equal(harness.fetchedRequests[0].options.method, 'POST');
    assert.deepEqual(
        JSON.parse(harness.fetchedRequests[0].options.body),
        { actionToken: ACTION_TOKEN }
    );
    assert.equal(harness.openedUrls.length, 0);
});

test('Android finish action calls the authenticated active-session endpoint', async () => {
    const harness = createHarness();
    const click = createClickEvent({
        action: 'finish_parking',
        data: {
            type: 'parking_reminder',
            actionToken: ACTION_TOKEN,
            parkingId: 'parking-789',
            sessionId: 'session-987'
        }
    });

    harness.listeners.get('notificationclick')(click.event);
    await click.wait();

    assert.equal(harness.fetchedRequests.length, 1);
    assert.match(harness.fetchedRequests[0].url, /\/api\/parking-sessions\/active\/parking-789$/);
    assert.equal(harness.fetchedRequests[0].options.method, 'DELETE');
    assert.equal(
        harness.fetchedRequests[0].options.headers.Authorization,
        'Bearer ' + ACTION_TOKEN
    );
    assert.equal(harness.openedUrls.length, 0);
});

test('failed direct notification action falls back to the PWA confirmation screen', async () => {
    const harness = createHarness({ fetchStatus: 503 });
    const click = createClickEvent({
        action: 'still_here',
        data: {
            type: 'parking_reminder',
            actionToken: ACTION_TOKEN,
            parkingId: 'parking-123',
            sessionId: 'session-456'
        }
    });

    harness.listeners.get('notificationclick')(click.event);
    await click.wait();

    assert.equal(harness.fetchedRequests.length, 1);
    assert.equal(harness.openedUrls.length, 1);
    const opened = new URL(harness.openedUrls[0]);
    assert.equal(opened.hash.includes(ACTION_TOKEN), true);
    assert.equal(opened.searchParams.get('pn_push'), 'parking-reminder');
    assert.equal(opened.search.includes(ACTION_TOKEN), false);
});
