const test = require('node:test');
const assert = require('node:assert/strict');
const { createGracefulShutdown } = require('../graceful-shutdown');

test('graceful shutdown clears background timers, closes HTTP server, then pool', async () => {
    const calls = [];
    const timer = {};
    const clearedTimers = [];
    const server = {
        listening: true,
        close(callback) {
            calls.push('server.close');
            setImmediate(() => callback());
        }
    };
    const pool = {
        async end() {
            calls.push('pool.end');
        }
    };
    const shutdown = createGracefulShutdown({
        getServer: () => server,
        pool,
        timers: [timer],
        clearTimer(timerToClear) {
            clearedTimers.push(timerToClear);
        }
    });

    await shutdown();

    assert.deepEqual(calls, ['server.close', 'pool.end']);
    assert.deepEqual(clearedTimers, [timer]);
    await shutdown();
    assert.deepEqual(calls, ['server.close', 'pool.end']);
});

test('graceful shutdown force-closes remaining HTTP connections after timeout', async () => {
    const calls = [];
    const server = {
        listening: true,
        close(callback) {
            calls.push('server.close');
            this.closeCallback = callback;
        },
        closeAllConnections() {
            calls.push('server.closeAllConnections');
            this.closeCallback();
        }
    };
    const pool = {
        async end() {
            calls.push('pool.end');
        }
    };
    const shutdown = createGracefulShutdown({
        getServer: () => server,
        pool,
        timeoutMs: 5,
        logger: { warn() {} }
    });

    await shutdown();

    assert.deepEqual(calls, [
        'server.close',
        'server.closeAllConnections',
        'pool.end'
    ]);
});

test('graceful shutdown closes the pool when the HTTP server is not listening', async () => {
    let poolClosed = false;
    const shutdown = createGracefulShutdown({
        getServer: () => ({ listening: false }),
        pool: {
            async end() {
                poolClosed = true;
            }
        }
    });

    await shutdown();
    assert.equal(poolClosed, true);
});
