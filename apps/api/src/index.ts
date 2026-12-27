import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrateDb, openDb } from './db.js';
import { reapAllExpiredReservations } from './quota.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = await openDb(config);
  await migrateDb(db);
  const { app } = await buildApp(config, db);

  const sweeper = setInterval(() => {
    reapAllExpiredReservations(db).catch((error) => {
      app.log.error({ code: 'sweeper_error', message: error instanceof Error ? error.message : 'unknown' }, 'sweeper failed');
    });
  }, 60_000);
  sweeper.unref();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    clearInterval(sweeper);
    await app.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { port: config.port, db: config.dbDriver, dashboard: config.dashboardEnabled },
    'KyooRouter is listening',
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
