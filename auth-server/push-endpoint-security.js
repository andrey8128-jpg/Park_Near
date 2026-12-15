'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const https = require('node:https');

const blockedAddresses = new net.BlockList();
const globalIpv6Addresses = new net.BlockList();
globalIpv6Addresses.addSubnet('2000::', 3, 'ipv6');
const ipv4MappedIpv6Addresses = new net.BlockList();
ipv4MappedIpv6Addresses.addSubnet('::ffff:0:0', 96, 'ipv6');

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
    blockedAddresses.addSubnet(address, prefix, 'ipv4');
});

[
    ['::', 128],
    ['::1', 128],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['3fff::', 20],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8]
].forEach(([address, prefix]) => {
    blockedAddresses.addSubnet(address, prefix, 'ipv6');
});

function normalizeHostname(hostname) {
    return String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function isPublicAddress(address, family) {
    if ((family !== 4 && family !== 6) || net.isIP(address) !== family) {
        return false;
    }

    if (family === 6) {
        if (
            !globalIpv6Addresses.check(address, 'ipv6') ||
            ipv4MappedIpv6Addresses.check(address, 'ipv6')
        ) return false;
    }

    return !blockedAddresses.check(
        address,
        family === 4 ? 'ipv4' : 'ipv6'
    );
}

async function resolveSafePushEndpoint(endpoint, lookup = dns.lookup) {
    try {
        const url = new URL(endpoint);
        if (
            url.protocol !== 'https:' ||
            (url.port && url.port !== '443') ||
            url.username ||
            url.password ||
            !url.hostname
        ) return null;

        const hostname = normalizeHostname(url.hostname);
        if (
            !hostname ||
            hostname === 'localhost' ||
            hostname.endsWith('.localhost') ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.internal')
        ) return null;

        const literalFamily = net.isIP(hostname);
        const addresses = literalFamily
            ? [{ address: hostname, family: literalFamily }]
            : await lookup(hostname, { all: true, verbatim: true });

        if (
            !Array.isArray(addresses) ||
            addresses.length === 0 ||
            !addresses.every(({ address, family }) =>
                isPublicAddress(address, family)
            )
        ) return null;

        return {
            url,
            hostname,
            addresses: addresses.map(({ address, family }) => ({
                address,
                family
            }))
        };
    } catch {
        return null;
    }
}

function createPinnedHttpsAgent(resolvedEndpoint) {
    const expectedHostname = normalizeHostname(resolvedEndpoint?.hostname);
    const addresses = Array.isArray(resolvedEndpoint?.addresses)
        ? resolvedEndpoint.addresses
        : [];

    if (
        !expectedHostname ||
        addresses.length === 0 ||
        !addresses.every(({ address, family }) =>
            isPublicAddress(address, family)
        )
    ) {
        throw new TypeError('Нельзя создать HTTPS Agent для непроверенного endpoint');
    }

    return new https.Agent({
        keepAlive: false,
        lookup(hostname, options, callback) {
            if (typeof options === 'function') {
                callback = options;
                options = {};
            }

            if (normalizeHostname(hostname) !== expectedHostname) {
                callback(new Error('HTTPS Agent получил неожиданный hostname'));
                return;
            }

            const requestedFamily = Number(options?.family) || 0;
            const candidates = requestedFamily
                ? addresses.filter(item => item.family === requestedFamily)
                : addresses;

            if (!candidates.length) {
                callback(new Error('Нет проверенного IP для запрошенного семейства'));
                return;
            }

            if (options?.all) {
                callback(null, candidates);
                return;
            }

            callback(null, candidates[0].address, candidates[0].family);
        }
    });
}

module.exports = {
    resolveSafePushEndpoint,
    createPinnedHttpsAgent,
    isPublicAddress
};
