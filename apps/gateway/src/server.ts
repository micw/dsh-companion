import { createGateway, configFromEnv } from './gateway.js';
try {
  const gateway = createGateway(configFromEnv());
  await gateway.listen();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void gateway.close().then(() => process.exit(0)); });
} catch {
  console.error('Gateway startup failed. Check configuration and listen address.');
  process.exitCode = 1;
}
