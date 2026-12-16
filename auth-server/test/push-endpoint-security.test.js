const test = require('node:test');
const assert = require('node:assert/strict');

const {
    resolveSafePushEndpoint,
    createPinnedHttpsAgent,
    isPublicAddress
} = require('../push-endpoint-security');

test('accepts HTTPS endpoints resolving only to public IPv4 addresses', async () => {
    const endpoint = await resolveSafePushEndpoint(
        'https://push.example.test/send/token',
        {
            lookup: async () => [
                { address: '8.8.8.8', family: 4 },
                { address: '1.1.1.1', family: 4 }
            ]
        }
    );

    assert.equal(endpoint.hostname, 'push.example.test');
    assert.equal(endpoint.addresses.length, 2);
});

test('rejects invalid URLs, credentials, non-HTTPS and non-standard ports', async () => {
    for (const value of [
        'http://push.example.test/token',
        'https://user:pass@push.example.test/token',
        'https://push.example.test:8443/token',
        'not a URL',
        ''
    ]) {
        await assert.rejects(resolveSafePushEndpoint(value, {
            lookup: async () => [{ address: '8.8.8.8', family: 4 }]
        }));
    }
});

test('rejects local hostnames and private, loopback or link-local IPv4', async () => {
    for (const hostname of [
        'localhost',
        'service.localhost',
        'printer.local',
        'metadata.internal'
    ]) {
        await assert.rejects(resolveSafePushEndpoint(
            `https://${hostname}/token`
        ));
    }

    for (const address of [
        '10.0.0.1',
        '127.0.0.1',
        '169.254.169.254',
        '172.20.0.1',
        '192.168.1.1',
        '100.64.0.1'
    ]) {
        assert.equal(isPublicAddress(address, 4), false);
    }
});

test('rejects IPv6 non-global, mapped, transition and documentation ranges', () => {
    for (const address of [
        '::1',
        '::ffff:127.0.0.1',
        'fc00::1',
        'fe80::1',
        '2001:db8::1',
        '2002::1',
        '64:ff9b::7f00:1'
    ]) {
        assert.equal(isPublicAddress(address, 6), false, address);
    }
    assert.equal(isPublicAddress('2606:4700:4700::1111', 6), true);
});

test('rejects a hostname if any DNS answer is non-public', async () => {
    await assert.rejects(resolveSafePushEndpoint(
        'https://push.example.test/token',
        {
            lookup: async () => [
                { address: '8.8.8.8', family: 4 },
                { address: '127.0.0.1', family: 4 }
            ]
        }
    ));
});

test('pins HTTPS agent DNS lookup to the validated address without resolving again', async () => {
    let lookupCalls = 0;
    const endpoint = await resolveSafePushEndpoint(
        'https://push.example.test/token',
        {
            lookup: async () => {
                lookupCalls += 1;
                return [{ address: '8.8.4.4', family: 4 }];
            }
        }
    );
    const agent = createPinnedHttpsAgent(endpoint);

    const pinned = await new Promise((resolve, reject) => {
        agent.options.lookup('push.example.test', {}, (error, address, family) => {
            if (error) reject(error);
            else resolve({ address, family });
        });
    });

    assert.deepEqual(pinned, { address: '8.8.4.4', family: 4 });
    assert.equal(lookupCalls, 1);
    agent.destroy();
});

test('pinned agent refuses a hostname different from the validated endpoint', async () => {
    const endpoint = await resolveSafePushEndpoint(
        'https://push.example.test/token',
        {
            lookup: async () => [{ address: '8.8.8.8', family: 4 }]
        }
    );
    const agent = createPinnedHttpsAgent(endpoint);

    await assert.rejects(new Promise((resolve, reject) => {
        agent.options.lookup('attacker.example', {}, error => {
            if (error) reject(error);
            else resolve();
        });
    }), /Unexpected hostname/);
    agent.destroy();
});
