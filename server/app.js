import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { authService } from './auth.js';
import { ApiError } from './http.js';
import { accounts } from './routes/accounts.js';
import { categories } from './routes/categories.js';
import { households } from './routes/households.js';
import { ledger } from './routes/ledger.js';
import { recovery } from './routes/recovery.js';
import { pushRoutes } from './push.js';

export function createApp({ db, push, mail, legacyBackup, version, config }) {
  const app = new Hono();
  const services = { db, push, mail, legacyBackup, auth: authService(config), ...config };
  app.use('*', cors({ exposeHeaders: ['Content-Disposition'] }));
  app.use('*', bodyLimit({
    maxSize: 10 * 1024 * 1024 + 4096,
    onError: c => c.json({ detail: 'Request body is too large' }, 413),
  }));
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      if (error.status === 401) c.header('WWW-Authenticate', 'Bearer');
      return c.json({ detail: error.message }, error.status);
    }
    console.error('Unhandled request error', error.code ?? error.name);
    return c.json({ detail: 'Internal server error' }, 500);
  });
  app.notFound(c => c.json({ detail: 'Not Found' }, 404));
  for (const routes of [accounts, recovery, households, categories, ledger, pushRoutes]) {
    app.route('/', routes(services));
  }
  app.get('/health', async c => {
    try {
      await db`SELECT 1`;
      return c.json({ status: 'ok', version });
    } catch {
      return c.json({ status: 'unavailable', version }, 503);
    }
  });
  return app;
}
