const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
    testDir: './tests',
    fullyParallel: true,
    forbidOnly: Boolean(process.env.CI),
    retries: process.env.CI ? 1 : 0,
    reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
    timeout: 45_000,
    expect: { timeout: 8_000 },
    use: {
        baseURL: 'http://127.0.0.1:4173',
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure'
    },
    projects: [
        {
            name: 'android-chromium',
            use: {
                ...devices['Pixel 7'],
                browserName: 'chromium'
            }
        },
        {
            name: 'ios-webkit',
            use: {
                ...devices['iPhone 13'],
                browserName: 'webkit'
            }
        }
    ],
    webServer: {
        command: 'node e2e/server.js',
        url: 'http://127.0.0.1:4173',
        reuseExistingServer: !process.env.CI,
        timeout: 15_000
    },
    outputDir: 'e2e/test-results'
});
