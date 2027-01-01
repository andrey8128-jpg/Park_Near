const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

test.beforeEach(async ({ page }) => {
    // External providers are not part of these deterministic browser tests.
    await page.route('https://api-maps.yandex.ru/**', route => route.abort());
    // The online counter sends an immediate heartbeat on startup. Keep the
    // browser tests isolated from the production API and its CORS policy.
    // The signed visitor-token endpoint must also stay inside the test harness.
    // Otherwise WebKit contacts the production API and fails its cross-origin check.
    await page.route('**/api/online/visitor-token', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, token: 'test-visitor-id.test-signature' })
    }));
    await page.route('**/api/online/heartbeat', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, count: 1 })
    }));
});

async function prepareMapDataHarness(page) {
    await page.addInitScript(() => localStorage.clear());
    await page.goto('/');
    await page.waitForFunction(() =>
        typeof window.loadAllParkings === 'function' &&
        typeof window.scheduleViewportParkingRefresh === 'function'
    );

    await page.evaluate(() => {
        window.PARKNEAR_API_URL = window.location.origin;
        window.__testBounds = [[55, 37], [56, 38]];
        // Exercise the production loader and viewport logic without booting the
        // external Yandex Maps SDK or creating visual map objects.
        map = {
            getBounds: () => window.__testBounds,
            geoObjects: {
                add() {},
                remove() {}
            }
        };
        window.addMarkerToMap = () => {};
        window.updateTotalFreeCircle = () => {};
    });
}

test('mobile app shell starts when the map provider is unavailable', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));

    await page.goto('/');
    await expect(page.locator('#map')).toBeVisible();
    await expect(page.locator('#splashScreen')).toHaveCount(0);
    await expect(page.locator('#parkNearInitError')).toHaveCount(0);

    const layout = await page.evaluate(() => ({
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        mapWidth: document.getElementById('map')?.getBoundingClientRect().width,
        viewportMeta: document.querySelector('meta[name="viewport"]')?.content || ''
    }));

    expect(layout.viewportMeta).toContain('width=device-width');
    expect(layout.mapWidth).toBeGreaterThan(0);
    expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(layout.bodyWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(pageErrors).toEqual([]);
});

test('first-run onboarding is shown after dismissing sign-in', async ({ page }) => {
    await page.addInitScript(() => localStorage.clear());
    await page.goto('/');

    await expect(page.locator('#authOverlay')).toBeVisible();
    await page.locator('#authOverlay button[aria-label="Закрыть авторизацию"]').click();

    const onboarding = page.locator('#onboardingOverlay');
    await expect(onboarding).toBeVisible();
    await expect(onboarding).toHaveAttribute('aria-hidden', 'false');
    await expect(page.locator('#onboardingStepCounter')).toHaveText('Шаг 1 из 4');
    await expect(page.locator('#onboardingSlide')).toContainText('Парковки на карте');
});

test('opening the map tab does not request geolocation', async ({ page }) => {
    await page.goto('/');
    await page.waitForFunction(() => typeof window.showMap === 'function');

    const locationCalls = await page.evaluate(() => {
        let calls = 0;
        window.centerMapOnUserLocation = () => {
            calls += 1;
        };
        window.showMap();
        return calls;
    });

    expect(locationCalls).toBe(0);
});


test('map initialization keeps geolocation opt-in', async () => {
    const mapSource = fs.readFileSync(
        path.resolve(__dirname, '../../js/map.js'),
        'utf8'
    );

    // There must be exactly one GPS call, inside the explicit geoBtn handler.
    const geoButtonHandler = mapSource.match(
        /document\.getElementById\(['"]geoBtn['"]\)\.onclick\s*=\s*function\s*\(\)\s*\{([\s\S]*?)\n\s*\};/
    );
    expect(geoButtonHandler).not.toBeNull();
    expect(geoButtonHandler[1]).toContain('getUserLocation()');
    expect([...mapSource.matchAll(/\bgetUserLocation\s*\(/g)]).toHaveLength(2);
    expect(mapSource).toContain('return getUserLocation()');
    expect(mapSource).not.toContain('Автогеолокация через 1 секунду');
});

test.describe('viewport loader', () => {
    // Keep the app's service worker out of these network interception tests.
    // The dedicated offline-shell test below verifies Service Worker behavior.
    test.use({ serviceWorkers: 'block' });

    test('sends bounds and follows keyset pagination after map movement', async ({ page }) => {
        const requests = [];
        await page.route('**/api/parkings**', async route => {
            const url = new URL(route.request().url());
            requests.push(url);
            const cursor = url.searchParams.get('cursor') || '';
            const payload = cursor
                ? {
                    success: true,
                    parkings: [{ id: '102', lat: 55.2, lng: 37.2, totalSpots: 10, occupiedSpots: 2 }],
                    hasMore: false,
                    nextCursor: '102'
                }
                : {
                    success: true,
                    parkings: [{ id: '101', lat: 55.1, lng: 37.1, totalSpots: 8, occupiedSpots: 1 }],
                    hasMore: true,
                    nextCursor: '101'
                };
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(payload)
            });
        });

        await prepareMapDataHarness(page);
        await page.evaluate(() => window.loadAllParkings('', true));

        expect(requests).toHaveLength(2);
        for (const request of requests) {
            expect(request.pathname).toBe('/api/parkings');
            expect(request.searchParams.get('minLat')).toBe('55');
            expect(request.searchParams.get('maxLat')).toBe('56');
            expect(request.searchParams.get('minLng')).toBe('37');
            expect(request.searchParams.get('maxLng')).toBe('38');
            expect(request.searchParams.get('limit')).toBe('500');
        }
        expect(requests[0].searchParams.has('cursor')).toBe(false);
        expect(requests[1].searchParams.get('cursor')).toBe('101');

        await page.evaluate(() => {
            window.__testBounds = [[54, 36], [55, 37]];
            window.scheduleViewportParkingRefresh();
        });
        await expect.poll(() => requests.length, { timeout: 5_000 }).toBe(4);

        const movedViewportRequest = requests[2];
        expect(movedViewportRequest.searchParams.get('minLat')).toBe('54');
        expect(movedViewportRequest.searchParams.get('maxLat')).toBe('55');
        expect(movedViewportRequest.searchParams.get('minLng')).toBe('36');
        expect(movedViewportRequest.searchParams.get('maxLng')).toBe('37');
    });

    test('rebuilds a complete all-city snapshot when change history requires resync', async ({ page }) => {
        const requests = [];
        await page.route('**/api/parkings**', async route => {
            const url = new URL(route.request().url());
            requests.push(url);
            const cursor = url.searchParams.get('cursor') || '';
            const isFirstPage = cursor === '';
            const parkings = isFirstPage
                ? Array.from({ length: 500 }, (_, index) => ({
                    id: `snapshot-${String(index + 1).padStart(3, '0')}`,
                    lat: 55.1 + index / 10000,
                    lng: 37.1,
                    totalSpots: 5,
                    occupiedSpots: 1
                }))
                : [{
                    id: 'snapshot-501',
                    lat: 55.2,
                    lng: 37.2,
                    totalSpots: 8,
                    occupiedSpots: 2
                }];
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    parkings,
                    count: parkings.length,
                    limit: 500,
                    nextCursor: isFirstPage ? 'snapshot-500' : 'snapshot-501',
                    hasMore: isFirstPage
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.evaluate(async () => {
            currentCity = 'Berlin';
            localStorage.setItem('parkingCache', JSON.stringify({
                timestamp: Date.now(),
                data: {
                    stale: { id: 'stale', lat: 55.3, lng: 37.3, totalSpots: 2, occupiedSpots: 0 }
                }
            }));
            await window.loadAllParkings('', true, true);
        });
        await expect.poll(() => requests.length).toBe(2);

        expect(requests[0].searchParams.get('cursor')).toBe('');
        expect(requests[1].searchParams.get('cursor')).toBe('snapshot-500');
        for (const request of requests) {
            expect(request.searchParams.has('minLat')).toBe(false);
            expect(request.searchParams.has('maxLat')).toBe(false);
            expect(request.searchParams.has('city')).toBe(false);
        }

        const cachedIds = await page.evaluate(() =>
            Object.keys(JSON.parse(localStorage.getItem('parkingCache') || '{}').data || {}).sort()
        );
        expect(cachedIds).toHaveLength(501);
        expect(cachedIds[0]).toBe('snapshot-001');
        expect(cachedIds[cachedIds.length - 1]).toBe('snapshot-501');
    });

    test('falls back to cached data during network loss and recovers online', async ({ page }) => {
        let networkAvailable = false;
        const requests = [];
        await page.route('**/api/parkings**', async route => {
            requests.push(route.request().url());
            if (!networkAvailable) {
                await route.abort('failed');
                return;
            }
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    parkings: [{ id: '201', lat: 55.3, lng: 37.3, totalSpots: 12, occupiedSpots: 3 }],
                    hasMore: false,
                    nextCursor: '201'
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.evaluate(() => {
            localStorage.setItem('parkingCache', JSON.stringify({
                city: 'all',
                timestamp: Date.now(),
                data: {
                    cached: {
                        id: 'cached',
                        lat: 55.15,
                        lng: 37.15,
                        totalSpots: 5,
                        occupiedSpots: 1
                    }
                }
            }));
        });

        await page.evaluate(() => window.loadAllParkings('', true));
        const offlineState = await page.evaluate(() => ({
            isOffline: window.isOfflineMode,
            cache: JSON.parse(localStorage.getItem('parkingCache') || '{}').data || {}
        }));
        expect(offlineState.isOffline).toBe(true);
        expect(offlineState.cache.cached).toBeTruthy();

        networkAvailable = true;
        await page.evaluate(() => window.loadAllParkings('', true));
        const recoveredState = await page.evaluate(() => ({
            isOffline: window.isOfflineMode,
            cache: JSON.parse(localStorage.getItem('parkingCache') || '{}').data || {}
        }));
        expect(recoveredState.isOffline).toBe(false);
        expect(recoveredState.cache['201']).toBeTruthy();
        expect(requests).toHaveLength(2);
    });
});

test('app shell can be reopened offline after the service worker caches it', async ({ page, context, browserName }) => {
    test.skip(
        browserName === 'webkit',
        'Playwright WebKit on the Linux runner errors during offline page.reload; iOS shell startup is tested separately.'
    );
    test.setTimeout(45_000);

    await page.goto('/');
    await expect(page.locator('#map')).toBeVisible();

    await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, {
        timeout: 15_000
    });

    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });

    await expect(page.locator('#map')).toBeVisible();
    await expect(page.locator('#splashScreen')).toHaveCount(0);
    await expect(page.locator('#parkNearInitError')).toHaveCount(0);
});


test.describe('parking change feed validation', () => {
    test.use({ serviceWorkers: 'block' });

    test('rejects a malformed change page without advancing the cursor or changing cached parking data', async ({ page }) => {
        let changeRequests = 0;
        await page.route('**/api/parking-changes**', async route => {
            changeRequests++;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    changes: [{
                        cursor: '11',
                        parkingId: 'parking-1',
                        operation: 'unknown',
                        parking: null
                    }],
                    nextCursor: '11',
                    hasMore: false
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));

        await page.evaluate(async () => {
            const cachedParking = {
                id: 'parking-1',
                name: 'Existing cached parking',
                lat: 55.1,
                lng: 37.1,
                totalSpots: 10,
                occupiedSpots: 2
            };
            parkingDataCache = { 'parking-1': cachedParking };
            await window.ParkNearOffline.saveParkings(parkingDataCache);
            await window.ParkNearOffline.saveUserData('parkingChangesCursor', '10');
            window.startParkingDataAutoRefresh();
            window.dispatchEvent(new Event('online'));
        });

        await expect.poll(() => changeRequests).toBe(1);

        const state = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings()
        }));
        expect(state.cursor).toBe('10');
        expect(state.parkings['parking-1'].name).toBe('Existing cached parking');
        expect(state.parkings['parking-1'].occupiedSpots).toBe(2);
    });
});


test.describe('full parking resync validation', () => {
    test.use({ serviceWorkers: 'block' });

    test('does not advance the change cursor when a full snapshot returns a mismatched nextCursor', async ({ page }) => {
        let snapshotRequests = 0;
        await page.route('**/api/parking-changes**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                resyncRequired: true,
                minAvailableCursor: '20',
                snapshotCursor: '25'
            })
        }));
        await page.route('**/api/parkings**', async route => {
            snapshotRequests++;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    parkings: [{
                        id: 'parking-page-1',
                        name: 'Valid parking',
                        lat: 55.1,
                        lng: 37.1,
                        totalSpots: 10,
                        occupiedSpots: 2
                    }],
                    nextCursor: 'parking-skipped',
                    hasMore: false
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));
        await page.evaluate(async () => {
            parkingDataCache = {
                'parking-existing': {
                    id: 'parking-existing',
                    name: 'Existing cached parking',
                    lat: 55.1,
                    lng: 37.1,
                    totalSpots: 10,
                    occupiedSpots: 2
                }
            };
            await window.ParkNearOffline.saveParkings(parkingDataCache);
            await window.ParkNearOffline.saveUserData('parkingChangesCursor', '10');
            window.startParkingDataAutoRefresh();
            window.dispatchEvent(new Event('online'));
        });

        await expect.poll(() => snapshotRequests).toBe(1);
        await expect.poll(async () => page.evaluate(async () =>
            window.ParkNearOffline.getUserData('parkingChangesCursor')
        )).toBe('10');

        const state = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings()
        }));
        expect(state.cursor).toBe('10');
        expect(state.parkings['parking-existing'].name).toBe('Existing cached parking');
        expect(state.parkings['parking-page-1']).toBeUndefined();
    });

    test('does not advance the change cursor when a full snapshot contains an invalid parking record', async ({ page }) => {
        let snapshotRequests = 0;
        await page.route('**/api/parking-changes**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                resyncRequired: true,
                minAvailableCursor: '20',
                snapshotCursor: '25'
            })
        }));
        await page.route('**/api/parkings**', async route => {
            snapshotRequests++;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    parkings: [{
                        id: 'parking-invalid',
                        name: 'Invalid parking',
                        lat: 'not-a-coordinate',
                        lng: 37.1,
                        totalSpots: 10,
                        occupiedSpots: 2
                    }],
                    nextCursor: 'parking-invalid',
                    hasMore: false
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));
        await page.evaluate(async () => {
            parkingDataCache = {
                'parking-existing': {
                    id: 'parking-existing',
                    name: 'Existing cached parking',
                    lat: 55.1,
                    lng: 37.1,
                    totalSpots: 10,
                    occupiedSpots: 2
                }
            };
            await window.ParkNearOffline.saveParkings(parkingDataCache);
            await window.ParkNearOffline.saveUserData('parkingChangesCursor', '10');
            window.startParkingDataAutoRefresh();
            window.dispatchEvent(new Event('online'));
        });

        await expect.poll(() => snapshotRequests).toBe(1);
        await expect.poll(async () => page.evaluate(async () =>
            window.ParkNearOffline.getUserData('parkingChangesCursor')
        )).toBe('10');

        const state = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings()
        }));
        expect(state.cursor).toBe('10');
        expect(state.parkings['parking-existing'].name).toBe('Existing cached parking');
        expect(state.parkings['parking-invalid']).toBeUndefined();
    });
});


test.describe('offline parking change sync reliability', () => {
    test.use({ serviceWorkers: 'block' });

    test('shares concurrent sync calls and keeps cache unchanged when a later page fails', async ({ page }) => {
        let failSecondPage = true;
        const requests = [];
        await page.route('**/api/parking-changes**', async route => {
            const url = new URL(route.request().url());
            const cursor = url.searchParams.get('cursor') || '0';
            requests.push(cursor);

            if (cursor === '10') {
                await new Promise(resolve => setTimeout(resolve, 150));
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        success: true,
                        changes: [{
                            cursor: '11',
                            parkingId: 'parking-1',
                            operation: 'upsert',
                            parking: {
                                id: 'parking-1',
                                name: 'Updated parking',
                                lat: 55.1,
                                lng: 37.1,
                                totalSpots: 10,
                                occupiedSpots: 3
                            }
                        }],
                        nextCursor: '11',
                        hasMore: true
                    })
                });
                return;
            }

            if (failSecondPage) {
                await route.abort('failed');
                return;
            }

            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    changes: [{
                        cursor: '12',
                        parkingId: 'parking-2',
                        operation: 'upsert',
                        parking: {
                            id: 'parking-2',
                            name: 'Second updated parking',
                            lat: 55.2,
                            lng: 37.2,
                            totalSpots: 8,
                            occupiedSpots: 2
                        }
                    }],
                    nextCursor: '12',
                    hasMore: false
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));
        await page.evaluate(async () => {
            parkingDataCache = {
                'parking-1': {
                    id: 'parking-1',
                    name: 'Original parking',
                    lat: 55.1,
                    lng: 37.1,
                    totalSpots: 10,
                    occupiedSpots: 1
                },
                'parking-2': {
                    id: 'parking-2',
                    name: 'Second original parking',
                    lat: 55.2,
                    lng: 37.2,
                    totalSpots: 8,
                    occupiedSpots: 1
                }
            };
            await window.ParkNearOffline.saveParkings(parkingDataCache);
            await window.ParkNearOffline.saveUserData('parkingChangesCursor', '10');
        });

        await page.evaluate(async () => {
            await Promise.allSettled([
                window.syncParkingChanges(),
                window.syncParkingChanges()
            ]);
        });

        expect(requests).toEqual(['10', '11']);
        const failedState = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings()
        }));
        expect(failedState.cursor).toBe('10');
        expect(failedState.parkings['parking-1'].name).toBe('Original parking');
        expect(failedState.parkings['parking-2'].name).toBe('Second original parking');

        failSecondPage = false;
        await page.evaluate(() => window.syncParkingChanges());
        expect(requests).toEqual(['10', '11', '10', '11']);

        const recoveredState = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings()
        }));
        expect(recoveredState.cursor).toBe('12');
        expect(recoveredState.parkings['parking-1'].name).toBe('Updated parking');
        expect(recoveredState.parkings['parking-2'].name).toBe('Second updated parking');
    });

    test('aborts a stalled change-feed request and releases the sync lock for retry', async ({ page }) => {
        let shouldStall = true;
        let requestCount = 0;
        await page.route('**/api/parking-changes**', async route => {
            requestCount++;
            if (shouldStall) {
                await new Promise(resolve => setTimeout(resolve, 6_500));
                try { await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        success: true,
                        changes: [],
                        nextCursor: '10',
                        hasMore: false
                    })
                }); } catch (error) {}
                return;
            }
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    changes: [],
                    nextCursor: '10',
                    hasMore: false
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));
        await page.evaluate(() =>
            window.ParkNearOffline.saveUserData('parkingChangesCursor', '10')
        );

        await page.evaluate(async () => {
            await Promise.allSettled([
                window.syncParkingChanges(),
                window.syncParkingChanges()
            ]);
        });
        expect(requestCount).toBe(1);

        shouldStall = false;
        await page.evaluate(() => window.syncParkingChanges());
        expect(requestCount).toBe(2);
    });

    test('keeps the old cursor when saving a full-resync cursor fails and retries safely', async ({ page }) => {
        let snapshotRequests = 0;
        await page.route('**/api/parking-changes**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                resyncRequired: true,
                minAvailableCursor: '20',
                snapshotCursor: '25'
            })
        }));
        await page.route('**/api/parkings**', async route => {
            snapshotRequests++;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    parkings: [{
                        id: 'parking-resynced',
                        name: 'Resynced parking',
                        lat: 55.1,
                        lng: 37.1,
                        totalSpots: 12,
                        occupiedSpots: 4
                    }],
                    nextCursor: 'parking-resynced',
                    hasMore: false
                })
            });
        });

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));
        await page.evaluate(async () => {
            await window.ParkNearOffline.saveUserData('parkingChangesCursor', '10');
            const originalSaveUserData = window.ParkNearOffline.saveUserData.bind(window.ParkNearOffline);
            let failOnce = true;
            window.ParkNearOffline.saveUserData = async (key, value) => {
                if (key === 'parkingChangesCursor' && failOnce) {
                    failOnce = false;
                    throw new Error('Simulated cursor persistence failure');
                }
                return originalSaveUserData(key, value);
            };
        });

        await page.evaluate(async () => {
            try {
                await window.syncParkingChanges();
            } catch (error) {
                window.__firstResyncError = error.message;
            }
        });

        const failedState = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings(),
            error: window.__firstResyncError
        }));
        expect(failedState.error).toContain('Simulated cursor persistence failure');
        expect(failedState.cursor).toBe('10');
        expect(failedState.parkings['parking-resynced'].name).toBe('Resynced parking');
        expect(snapshotRequests).toBe(1);

        await page.evaluate(() => window.syncParkingChanges());
        const recoveredState = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings()
        }));
        expect(snapshotRequests).toBe(2);
        expect(recoveredState.cursor).toBe('25');
        expect(recoveredState.parkings['parking-resynced'].name).toBe('Resynced parking');
    });

    test('does not delete cached parking or advance cursor for an incremental upsert with invalid coordinates', async ({ page }) => {
        await page.route('**/api/parking-changes**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                changes: [{
                    cursor: '11',
                    parkingId: 'parking-existing',
                    operation: 'upsert',
                    parking: {
                        id: 'parking-existing',
                        name: 'Malformed server update',
                        lat: 'invalid',
                        lng: 37.1,
                        totalSpots: 10,
                        occupiedSpots: 3
                    }
                }],
                nextCursor: '11',
                hasMore: false
            })
        }));

        await prepareMapDataHarness(page);
        await page.waitForFunction(() => Boolean(window.ParkNearOffline));
        await page.evaluate(async () => {
            parkingDataCache = {
                'parking-existing': {
                    id: 'parking-existing',
                    name: 'Last known good parking',
                    lat: 55.1,
                    lng: 37.1,
                    totalSpots: 10,
                    occupiedSpots: 2
                }
            };
            await window.ParkNearOffline.saveParkings(parkingDataCache);
            await window.ParkNearOffline.saveUserData('parkingChangesCursor', '10');
        });

        await page.evaluate(async () => {
            try {
                await window.syncParkingChanges();
            } catch (error) {
                window.__invalidCoordinatesError = error.message;
            }
        });

        const state = await page.evaluate(async () => ({
            cursor: await window.ParkNearOffline.getUserData('parkingChangesCursor'),
            parkings: await window.ParkNearOffline.getParkings(),
            error: window.__invalidCoordinatesError
        }));
        expect(state.error).toContain('некорректные координаты');
        expect(state.cursor).toBe('10');
        expect(state.parkings['parking-existing'].name).toBe('Last known good parking');
    });
});

test.describe('Yandex OAuth browser transaction', () => {
    test.use({ serviceWorkers: 'block' });

    async function prepareOAuthCallbackPage(page, expectedNonce, returnedNonce) {
        page.on('dialog', dialog => dialog.accept());
        await page.goto('/');
        await page.waitForFunction(() =>
            typeof window.completeYandexLogin === 'function'
        );
        await page.evaluate(({ expectedNonce, returnedNonce }) => {
            sessionStorage.setItem(
                'parkNearYandexOAuthNonce',
                expectedNonce
            );
            window.history.replaceState(
                {},
                document.title,
                `/?yandex_code=${'a'.repeat(64)}&yandex_nonce=${returnedNonce}`
            );
        }, { expectedNonce, returnedNonce });
    }

    test('rejects a callback carrying another browser transaction nonce', async ({ page }) => {
        let completionRequests = 0;
        await page.route('**/auth/yandex/complete', async route => {
            completionRequests += 1;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    sessionToken: 'must-not-be-issued',
                    user: { id: 'attacker-account' }
                })
            });
        });

        await prepareOAuthCallbackPage(
            page,
            '1'.repeat(64),
            '2'.repeat(64)
        );
        const completed = await page.evaluate(() => window.completeYandexLogin());

        expect(completed).toBe(false);
        expect(completionRequests).toBe(0);
        expect(await page.evaluate(() => localStorage.getItem('parkNearSessionToken'))).toBeNull();
        expect(await page.evaluate(() => sessionStorage.getItem('parkNearYandexOAuthNonce'))).toBeNull();
    });

    test('continues login when callback nonce matches the initiating browser', async ({ page }) => {
        let completionRequests = 0;
        await page.route('**/auth/yandex/complete', async route => {
            completionRequests += 1;
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    sessionToken: 'valid-test-session-token',
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    user: {
                        id: 'user-123',
                        yandexId: 'yandex-123',
                        username: 'test-user',
                        firstName: 'Test',
                        lastName: 'User',
                        photoUrl: '',
                        email: 'test@example.com'
                    }
                })
            });
        });

        await prepareOAuthCallbackPage(
            page,
            '3'.repeat(64),
            '3'.repeat(64)
        );
        await page.evaluate(() => {
            window.hideAuthScreen = () => {};
            window.showOnboarding = () => {};
            window.showToast = () => {};
        });
        const completed = await page.evaluate(() => window.completeYandexLogin());

        expect(completed).toBe(true);
        expect(completionRequests).toBe(1);
        expect(await page.evaluate(() => localStorage.getItem('parkNearSessionToken'))).toBe('valid-test-session-token');
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('parkNearUser')).id)).toBe('user-123');
        expect(await page.evaluate(() => sessionStorage.getItem('parkNearYandexOAuthNonce'))).toBeNull();
    });
});

test.describe('home tab instant rendering', () => {
    test.use({ serviceWorkers: 'block' });

    test('renders cached parking cards without waiting for geolocation', async ({ page }) => {
        await page.addInitScript(() => {
            localStorage.setItem('parkingCache', JSON.stringify({
                timestamp: Date.now(),
                data: {
                    'home-cache-fixture': {
                        id: 'home-cache-fixture',
                        name: 'Instant cache parking',
                        city: 'Ульяновск',
                        region: 'Ульяновская область',
                        address: 'Тестовая улица, 1',
                        lat: 54.3179,
                        lng: 48.4024,
                        totalSpots: 12,
                        occupiedSpots: 3
                    }
                }
            }));

            Object.defineProperty(navigator, 'geolocation', {
                configurable: true,
                value: {
                    getCurrentPosition() {
                        // Deliberately never resolve GPS during this test.
                    }
                }
            });
        });

        await page.goto('/');
        await page.waitForFunction(() =>
            typeof window.showPanel === 'function' &&
            typeof window.loadAllParkings === 'function'
        );

        await page.evaluate(() => {
            currentCity = 'Ульяновск';
            showPanel('home');
        });

        await expect(page.locator('#homeParkingList'))
            .toContainText('Instant cache parking');
        await expect(page.locator('#homeParkingList .loading-state'))
            .toHaveCount(0);
    });
});


test.describe('first-launch city defaults', () => {
    test.use({ serviceWorkers: 'block' });

    test('uses Ulyanovsk when no city has been selected before', async ({ page }) => {
        await page.addInitScript(() => localStorage.clear());
        await page.goto('/');
        await page.waitForFunction(() =>
            typeof currentCity !== 'undefined' &&
            currentCity === 'Ульяновск' &&
            JSON.parse(localStorage.getItem('parknear_map_city') || '{}').city === 'Ульяновск'
        );

        const state = await page.evaluate(() => ({
            city: currentCity,
            mapCity,
            coords: JSON.parse(localStorage.getItem('parknear_map_city_coords') || 'null')
        }));

        expect(state.city).toBe('Ульяновск');
        expect(state.mapCity).toEqual({
            city: 'Ульяновск',
            region: 'Ульяновская область'
        });
        expect(state.coords).toEqual({
            lat: 54.3179,
            lng: 48.4024
        });
    });

    test('keeps a previously selected city instead of replacing it with Ulyanovsk', async ({ page }) => {
        await page.addInitScript(() => {
            localStorage.clear();
            localStorage.setItem('selectedCity', 'Казань');
            localStorage.setItem('parknear_map_city', JSON.stringify({
                city: 'Казань',
                region: 'Республика Татарстан'
            }));
            localStorage.setItem('parknear_map_city_coords', JSON.stringify({
                lat: 55.7961,
                lng: 49.1064
            }));
        });
        await page.goto('/');
        await page.waitForFunction(() =>
            typeof currentCity !== 'undefined' && currentCity === 'Казань'
        );

        const state = await page.evaluate(() => ({
            city: currentCity,
            mapCity,
            coords: cityCoords
        }));

        expect(state.city).toBe('Казань');
        expect(state.mapCity).toEqual({
            city: 'Казань',
            region: 'Республика Татарстан'
        });
        // The app normalizes known cities to its canonical city-center
        // coordinates rather than retaining arbitrary stored coordinates.
        expect(state.coords).toEqual({
            lat: 55.8304,
            lng: 49.0661
        });
    });
});
