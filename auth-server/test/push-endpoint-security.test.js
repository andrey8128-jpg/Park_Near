'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    resolveSafePushEndpoint,
    createPinnedHttpsAgent
} = require('../push-endpoint-security');

test('accepts HTTPS endpoint and returns resolved public addresses', async () => {
    const resolved = await resolveSafePushEndpoint(
        'https://push.example.test/send/token',
        async (hostname, options) => {
            assert.equal(hostname, 'push.example.test');
            assert.deepEqual(options, { all: true, verbatim: true });
            return [{ address: '8.8.8.8', family: 4 }];
        }
    );

    assert.ok(resolved);
    assert.equal(resolved.hostname, 'push.example.test');
    assert.deepEqual(resolved.addresses, [
        { address: '8.8.8.8', family: 4 }
    ]);
});

test('rejects non-HTTPS, credentials, non-standard ports and local names', async () => {
    for (const endpoint of [
        'http://push.example.test/send',
        'https://user:pass@push.example.test/send',
        'https://push.example.test:8443/send',
        'https://localhost/send',
        'https://service.local/send',
        'https://service.internal/send'
    ]) {
        assert.equal(await resolveSafePushEndpoint(endpoint), null, endpoint);
    }
});

test('rejects private, loopback and link-local IPv4 destinations', async () => {
    for (const address of [
        '10.0.0.5',
        '127.0.0.1',
        '169.254.169.254',
        '172.20.0.1',
        '192.168.1.1',
        '100.64.0.1'
    ]) {
        assert.equal(await resolveSafePushEndpoint(
            'https://push.example.test/send',
            async () => [{ address, family: 4 }]
        ), null, address);
    }
});

test('accepts a globally routable IPv6 push address', async () => {
    const resolved = await resolveSafePushEndpoint(
        'https://push.example.test/send',
        async () => [{ address: '2606:4700:4700::1111', family: 6 }]
    );

    assert.ok(resolved);
    assert.deepEqual(resolved.addresses, [
        { address: '2606:4700:4700::1111', family: 6 }
    ]);
});

test('rejects private and special IPv6 destinations', async () => {
    for (const address of [
        '::1',
        'fc00::1',
        'fe80::1',
        '::ffff:127.0.0.1',
        '2001:db8::1',
        '64:ff9b::7f00:1'
    ]) {
        assert.equal(await resolveSafePushEndpoint(
            'https://push.example.test/send',
            async () => [{ address, family: 6 }]
        ), null, address);
    }
});

test('rejects a hostname if any DNS answer is non-public', async () => {
    const resolved = await resolveSafePushEndpoint(
        'https://push.example.test/send',
        async () => [
            { address: '8.8.8.8', family: 4 },
            { address: '127.0.0.1', family: 4 }
        ]
    );

    assert.equal(resolved, null);
});

test('rejects empty and malformed DNS results', async () => {
    assert.equal(await resolveSafePushEndpoint(
        'https://push.example.test/send',
        async () => []
    ), null);
    assert.equal(await resolveSafePushEndpoint(
        'https://push.example.test/send',
        async () => [{ address: 'not-an-ip', family: 4 }]
    ), null);
});

test('pinned agent keeps the validated IP if DNS changes after validation', async () => {
    let dnsLookups = 0;
    let dnsRebound = false;
    const resolved = await resolveSafePushEndpoint(
        'https://push.example.test/send',
        async () => {
            dnsLookups += 1;
            return [{
                address: dnsRebound ? '127.0.0.1' : '8.8.8.8',
                family: 4
            }];
        }
    );
    const agent = createPinnedHttpsAgent(resolved);

    try {
        dnsRebound = true;
        const lookup = agent.options.lookup;
        const result = await new Promise((resolve, reject) => {
            lookup('push.example.test', {}, (error, address, family) => {
                if (error) reject(error);
                else resolve({ address, family });
            });
        });

        assert.deepEqual(result, { address: '8.8.8.8', family: 4 });
        assert.equal(dnsLookups, 1, 'HTTPS connection must not perform a second DNS lookup');
    } finally {
        agent.destroy();
    }
});

test('pinned agent rejects a different hostname and unsupported address family', async () => {
    const resolved = await resolveSafePushEndpoint(
        'https://push.example.test/send',
        async () => [{ address: '8.8.8.8', family: 4 }]
    );
    const agent = createPinnedHttpsAgent(resolved);

    try {
        const lookup = agent.options.lookup;
        await assert.rejects(new Promise((resolve, reject) => {
            lookup('attacker.example.test', {}, error => {
                if (error) reject(error);
                else resolve();
            });
        }));

        await assert.rejects(new Promise((resolve, reject) => {
            lookup('push.example.test', { family: 6 }, error => {
                if (error) reject(error);
                else resolve();
            });
        }));
    } finally {
        agent.destroy();
    }
});
