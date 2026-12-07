import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { loadConfig } from './config.js';
import { createDatabase } from './db/index.js';
import { registerAgentRoutes } from './routes/agent.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerRepoRoutes } from './routes/repos.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { closeLlmDispatchers } from './services/llm.js';
import { ReviewWorkerPool } from './services/worker.js';

async function main() {
  const config = loadConfig();
  const db = createDatabase(config);
  const worker = new ReviewWorkerPool(db, config);

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
    bodyLimit: 10 * 1024 * 1024,
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: config.corsAllowedOrigins.length > 0 ? config.corsAllowedOrigins : false,
    credentials: config.corsAllowedOrigins.length > 0,
  });

  app.get('/api/health', async () => ({
    ok: true,
    timestamp: new Date().toISOString(),
  }));

  registerAuthRoutes(app, db, config);
  registerRepoRoutes(app, db, config, worker);
  registerTaskRoutes(app, db, config, worker);
  registerSettingsRoutes(app, db, config, worker);
  registerAgentRoutes(app, db, config, worker);

  // Serve built frontend SPA when present (production / Docker)
  if (fs.existsSync(config.webDistDir)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'API 路由不存在' });
      }
      return reply.sendFile('index.html', config.webDistDir);
    });
  }

  worker.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`Received ${signal}, shutting down...`);
    try {
      await worker.stop();
      await closeLlmDispatchers();
      await app.close();
    } finally {
      db.close();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info(`Review Platform listening on http://${config.host}:${config.port}`);
  app.log.info(`Data directory: ${path.resolve(config.dataDir)}`);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
