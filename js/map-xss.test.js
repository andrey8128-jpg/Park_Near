const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const mapSource = fs.readFileSync(path.join(root, 'js/map.js'), 'utf8');
const profileSource = fs.readFileSync(path.join(root, 'js/profile.js'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
const navSource = fs.readFileSync(path.join(root, 'js/navigation.js'), 'utf8');
const addressesSource = fs.readFileSync(path.join(root, 'js/my-addresses.js'), 'utf8');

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

test('achievement category values are never interpolated into inline JavaScript handlers', () => {
    assert.match(profileSource, /data-category="\$\{safeCategory\}"/);
    assert.doesNotMatch(profileSource, /onclick="filterProfileAchievements\('\$\{safeCategory\}'/);
    assert.match(profileSource, /filterProfileAchievements\(button\.dataset\.category \|\| 'all', button\)/);
});

test('parking deletion uses a data attribute and a JavaScript event listener, not an inline handler', () => {
    assert.match(appSource, /class="pn-manage-action-card pn-manage-delete-card"\s+data-parking-id="\$\{safeVal\(parkingId\)\}"/);
    assert.doesNotMatch(appSource, /onclick="deleteParking\('\$\{safeVal\(parkingId\)\}'\)"/);
    assert.match(appSource, /deleteParkingButton\?\.addEventListener\('click'/);
});

test('parking group identifiers are not interpolated into inline JavaScript handlers', () => {
    assert.match(appSource, /data-group-id="\$\{groupId\}"/);
    assert.doesNotMatch(appSource, /onclick="toggleParkingGroup\('\$\{groupId\}'\)"/);
    assert.match(appSource, /groupButton\.addEventListener\('click'/);
});


test('saved address identifiers are escaped for quoted HTML attribute contexts', () => {
    assert.match(addressesSource, /function escape\(value\)\s*\{[\s\S]*?\.replace\(\/"\/g, '&quot;'\)[\s\S]*?\.replace\(\/'\/g, '&#39;'\)/);
    assert.match(addressesSource, /data-address-id="\$\{escape\(address\.id\)\}"/);
    assert.match(addressesSource, /data-edit="\$\{escape\(address\.id\)\}"/);
    assert.match(addressesSource, /data-delete="\$\{escape\(address\.id\)\}"/);
    assert.match(addressesSource, /data-nearby="\$\{escape\(address\.id\)\}"/);
    assert.match(addressesSource, /id="pnAddressResults_\$\{escape\(address\.id\)\}"/);
});

test('search panel escapes user-controlled query before inserting it into an input value attribute', () => {
    assert.match(appSource, /value="\$\{escapeHtml\(searchQuery\)\}"/);
    assert.doesNotMatch(appSource, /value="\$\{searchQuery\}"/,
        'Search queries must not be interpolated raw into HTML attributes');
});

test('parking card identifiers are passed through data attributes, not inline JavaScript', () => {
    assert.match(appSource, /data-pn-card-action="route" data-parking-id="\$\{safeParkingId\}"/);
    assert.match(appSource, /data-pn-card-action="history" data-parking-id="\$\{safeParkingId\}"/);
    assert.match(appSource, /buildRouteToParking\(parkingId\)/);
    assert.match(appSource, /openParkingHistoryModal\(parkingId\)/);
    assert.match(appSource, /endParkingSession\(parkingId\)/);
    assert.match(appSource, /startParkingSession\(parkingId\)/);
    assert.doesNotMatch(appSource, /onclick="(?:buildRouteToParking|openParkingHistoryModal|startParkingSession|endParkingSession)\(\$\{safeId\}\)"/);
});

test('parking history occupancy values are escaped before HTML interpolation', () => {
    assert.match(appSource, /escapeHtml\(String\(entry\.previousOccupied \?\? '—'\)\)/);
    assert.match(appSource, /escapeHtml\(String\(entry\.newOccupied \?\? '—'\)\)/);
    assert.doesNotMatch(appSource, /\$\{entry\.previousOccupied \?\? '—'\}/);
    assert.doesNotMatch(appSource, /\$\{entry\.newOccupied \?\? '—'\}/);
});


test('Yandex route instruction names are escaped before HTML interpolation', () => {
    assert.match(navSource, /escapeHtml\(item\.getName\(\)\)/);
    assert.doesNotMatch(navSource, /\$\{item\.getName\(\)\}/);
});

test('active parking highlight reads parking IDs from data attributes, not inline handlers', () => {
    const activeParkingSource = fs.readFileSync(path.join(root, 'js/active-parking.js'), 'utf8');
    assert.match(activeParkingSource, /const parkingId = button\\.dataset\\.parkingId \\|\\| ''/);
    assert.match(activeParkingSource, /parkingId === session\\.parkingId/);
    assert.doesNotMatch(activeParkingSource, /getAttribute\\('onclick'\\)/);
    assert.doesNotMatch(activeParkingSource, /onclick\\.match/);
});
