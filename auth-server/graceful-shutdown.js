function createGracefulShutdown({
    getServer,
    pool,
    timers = [],
    timeoutMs = 10_000,
    logger = console,
    clearTimer = clearInterval
}) {
    let shutdownPromise = null;

    return function shutdown() {
        if (shutdownPromise) return shutdownPromise;

        shutdownPromise = (async () => {
            for (const timer of timers) {
                clearTimer(timer);
            }

            const server = getServer();
            try {
                if (server?.listening) {
                    await new Promise((resolve, reject) => {
                        const forceCloseTimer = setTimeout(() => {
                            logger.warn(
                                'Истёк таймаут graceful shutdown: принудительно закрываем HTTP-соединения'
                            );
                            if (typeof server.closeAllConnections === 'function') {
                                server.closeAllConnections();
                            }
                        }, timeoutMs);

                        server.close(error => {
                            clearTimeout(forceCloseTimer);
                            if (error) reject(error);
                            else resolve();
                        });
                    });
                }
            } finally {
                await pool.end();
            }
        })();

        return shutdownPromise;
    };
}

module.exports = { createGracefulShutdown };
