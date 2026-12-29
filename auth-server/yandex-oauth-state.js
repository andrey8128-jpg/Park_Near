const NONCE_PATTERN = /^[a-f0-9]{64}$/i;

function isValidYandexBrowserNonce(value) {
    return typeof value === 'string' && NONCE_PATTERN.test(value);
}

module.exports = { isValidYandexBrowserNonce };
