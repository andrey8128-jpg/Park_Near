const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');

const blockedIPv4 = new net.BlockList();
[
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
].forEach(([address, prefix]) => {
    blockedIPv4.addSubnet(address, prefix, 'ipv4');
});

const globalIPv6 = new net.BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

const blockedIPv6 = new net.BlockList();
[
    ['::', 128],
    ['::1', 128],
    ['::ffff:0:0', 96],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['3fff::', 20],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8]
].forEach(([address, prefix]) => {
    blockedIPv6.addSubnet(address, prefix, 'ipv6');
});

function isPublicAddress(address, family) {
    if (family === 4) {
        return !blockedIPv4.check(address, 'ipv4');
    }
    if (family === 6) {
        return globalIPv6.check(address, 'ipv6') &&
            !blockedIPv6.check(address, 'ipv6');
    }
    return false;
}

async function resolveSafePushEndpoint(endpoint, options = {}) {
    if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 4096) {
        throw new Error('Invalid push endpoint');
    }

    const url = new URL(endpoint);
    if (
        url.protocol !== 'https:' ||
        (url.port && url.port !== '443') ||
        url.username ||
        url.password ||
        !url.hostname
    ) {
        throw new Error('Unsafe push endpoint URL');
    }

    const hostname = url.hostname.replace(/^\\[|\\]$/g, '').toLowerCase().replace(/\\.$/, '');
    if (
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal')
    ) {
        throw new Error('Local push endpoint is not allowed');
    }

    const ipFamily = net.isIP(hostname);
    const addresses = ipFamily
        ? [{ address: hostname, family: ipFamily }]
        : await (options.lookup || dns.lookup)(hostname, {
            all: true,
            verbatim: true
        });

    if (
        !Array.isArray(addresses) ||
        addresses.length === 0 ||
        !addresses.every(({ address, family }) => isPublicAddress(address, family))
    ) {
        throw new Error('Push endpoint resolved to a non-public address');
    }

    return { url, hostname, addresses };
}

function createPinnedHttpsAgent(endpoint) {
    const { hostname, addresses } = endpoint;
    let nextAddressIndex = 0;

    return new https.Agent({
        keepAlive: false,
        lookup(requestedHostname, options, callback) {
            if (typeof options === 'function') {
                callback = options;
                options = {};
            }
            if (requestedHostname.toLowerCase().replace(/\\.$/, '') !== hostname) {
                callback(new Error('Unexpected hostname in push request'));
                return;
            }

            const selected = addresses[nextAddressIndex % addresses.length];
            nextAddressIndex += 1;
            if (options && options.all) {
                callback(null, addresses);
            } else {
                callback(null, selected.address, selected.family);
            }
        }
    });
}

module.exports = {
    resolveSafePushEndpoint,
    createPinnedHttpsAgent,
    isPublicAddress
};
