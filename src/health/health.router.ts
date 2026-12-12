import { Router } from 'express';
import { pool } from '../database/connection';
import { redis } from '../database/redis';

/**
 * Ops-health роутер: монтируется в main.ts напрямую (вне /api-префикса
 * и URI-версионирования). /health/live — процесс жив; /health/ready —
 * PostgreSQL и Redis доступны.
 */
export const healthRouter = Router();

healthRouter.get('/live', (_req, res) => {
  res.json({ status: 'ok', uptimeSec: Math.round(process.uptime()) });
});

healthRouter.get('/ready', async (_req, res) => {
  const checks: Record<string, 'ok' | 'fail'> = {};

  try {
    await pool.query('SELECT 1');
    checks.postgres = 'ok';
  } catch {
    checks.postgres = 'fail';
  }

  try {
    checks.redis = (await redis.ping()) === 'PONG' ? 'ok' : 'fail';
  } catch {
    checks.redis = 'fail';
  }

  const ok = Object.values(checks).every((v) => v === 'ok');
  res.status(ok ? 200 : 503).json({
    status: ok ? 'ok' : 'degraded',
    checks,
    timestamp: new Date().toISOString(),
  });
});