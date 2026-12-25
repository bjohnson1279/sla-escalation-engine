import { buildApp } from './app.js';
import { loadServerConfig, type ServerConfig } from './config.js';

let config: ServerConfig;
try {
  config = loadServerConfig(process.env);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const { host, port, apiKeys, rateLimits } = config;
const app = await buildApp({ logger: true, apiKeys, rateLimits });
if (!apiKeys) {
  app.log.warn('API_AUTH is off: anyone who can reach this server can use it');
}

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
