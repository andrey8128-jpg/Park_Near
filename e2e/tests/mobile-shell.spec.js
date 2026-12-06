const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ page }) => {
    // The map provider is external and is not part of this deterministic shell test.
    await page.route('https://api-maps.yandex.ru/**', route => route.abort());
});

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

test('app shell can be reopened offline after the service worker caches it', async ({ page, context }) => {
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
