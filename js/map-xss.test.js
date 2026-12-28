const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const mapSource = fs.readFileSync(path.join(root, 'js/map.js'), 'utf8');
const profileSource = fs.readFileSync(path.join(root, 'js/profile.js'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');

test('the shared HTML escaping helper is available to frontend map renderers', () => {
    assert.match(appSource, /function escapeHtml\(text\)\s*\{/);
});

test('public parking marker hint content escapes untrusted parking names on create and update', () => {
    const escapedHints = mapSource.match(/hintContent:\s*escapeHtml\(data\.name \|\| 'Парковка'\)/g) || [];
    assert.equal(escapedHints.length, 2, 'Both marker creation and marker update must escape the name');

    assert.doesNotMatch(mapSource, /hintContent:\s*data\.name\s*\|\|\s*'Парковка'/,
        'Raw parking names must not be passed to Yandex Maps hintContent');
});

test('moderation map balloon content escapes the proposed parking name', () => {
    assert.match(profileSource, /balloonContent:\s*escapeHtml\(data\.name \|\| 'Парковка'\)/);
    assert.doesNotMatch(profileSource, /balloonContent:\s*data\.name\s*\|\|\s*'Парковка'/,
        'Raw proposed parking names must not be passed to Yandex Maps balloonContent');
});
