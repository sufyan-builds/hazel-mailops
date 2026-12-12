/**
 * Localhost Operations Dashboard CLI launcher.
 *
 *   npm run dashboard
 *   npm run dashboard -- --port 4173 --db .data/mailops.sqlite
 *
 * Strictly binds ONLY to 127.0.0.1 (never exposed to remote interfaces).
 * Runs completely offline with deterministic mock Gmail and mock AI providers.
 */
import 'reflect-metadata';
import { loadLocalEnvFile } from '../config/env-loader';
import { loadRuntimeConfig } from '../config/runtime-config';
import { DASHBOARD_BIND_HOST, startDashboardServer } from './server';

loadLocalEnvFile();

function parseArgs(argv: string[]): { port: number; dbPath: string; runtimeConfig: ReturnType<typeof loadRuntimeConfig> } {
  const runtimeConfig = loadRuntimeConfig(process.env);
  let port = runtimeConfig.dashboardPort;
  let dbPath = runtimeConfig.dbPath;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port "${argv[i]}". Expected an integer between 1 and 65535.`);
      }
      port = parsed;
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i];
    } else if (arg === '--host' && argv[i + 1]) {
      const requestedHost = argv[++i];
      if (requestedHost !== DASHBOARD_BIND_HOST) {
        throw new Error(
          `Refused --host "${requestedHost}". Hazel MailOps dashboard binds strictly to ${DASHBOARD_BIND_HOST}.`,
        );
      }
    }
  }
  return { port, dbPath, runtimeConfig };
}

async function main(): Promise<void> {
  const { port, dbPath, runtimeConfig } = parseArgs(process.argv.slice(2));
  const running = await startDashboardServer({
    host: DASHBOARD_BIND_HOST,
    port,
    dbPath,
    runtimeConfig,
  });

  const aiLine =
    runtimeConfig.aiProvider === 'gemini'
      ? `Gemini (${runtimeConfig.geminiModel}) — configured (explicit per-email analysis only)`
      : 'Offline Mock (deterministic)';

  const gmailStatus = await running.service.getGmailStatus();
  const inboxLine =
    runtimeConfig.gmailProvider === 'gmail'
      ? gmailStatus.oauthStatus.state === 'authenticated'
        ? `LIVE GMAIL (Read-Only, ${gmailStatus.oauthStatus.accountEmailMasked ?? 'connected'}) | NO EMAILS SENT`
        : gmailStatus.oauthStatus.configured
          ? `LIVE GMAIL (Read-Only, waiting for sign-in in Settings) | NO EMAILS SENT`
          : `LIVE GMAIL (Unconfigured — see Settings for credentials.json) | NO EMAILS SENT`
      : 'OFFLINE MOCK (sample emails) | NO EMAILS SENT';

  console.log('\nHazel MailOps — Local Operations Dashboard');
  console.log('='.repeat(64));
  console.log(`  URL        : ${running.url}`);
  console.log(`  Bind host  : ${running.host} (localhost-only)`);
  console.log(`  Inbox      : ${inboxLine}`);
  if (runtimeConfig.gmailProvider === 'gmail') {
    console.log(`  OAuth CB   : ${gmailStatus.oauthStatus.redirectUri ?? `${running.url}/oauth2callback`}`);
  }
  console.log(`  AI         : ${aiLine}`);
  console.log(`  Database   : ${dbPath === ':memory:' ? ':memory:' : dbPath}`);
  console.log('='.repeat(64));
  console.log('Press Ctrl+C to stop the local dashboard server.\n');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}; shutting down local dashboard cleanly...`);
    await running.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  console.error('Failed to start Hazel MailOps dashboard:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
