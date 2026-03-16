const express = require('express');
const { Pool } = require('pg');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
const API_PORT = Number(process.env.API_PORT || 8080);
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL is required');
}

const TIERS = ['free', 'pro', 'enterprise'];
const FREE_RATE_LIMIT_PER_MINUTE = Number(process.env.FREE_RATE_LIMIT_PER_MINUTE || 100);
const PRO_RATE_LIMIT_PER_MINUTE = Number(process.env.PRO_RATE_LIMIT_PER_MINUTE || 1000);
const CIRCUIT_BREAKER_FAILURE_THRESHOLD = Number(process.env.CIRCUIT_BREAKER_FAILURE_THRESHOLD || 5);
const CIRCUIT_BREAKER_RESET_TIMEOUT_MS = Number(process.env.CIRCUIT_BREAKER_RESET_TIMEOUT_MS || 15000);

const tierConfig = {
  free: {
    dbMax: 5,
    workerPoolSize: 10,
    rateLimitPerMinute: FREE_RATE_LIMIT_PER_MINUTE,
  },
  pro: {
    dbMax: 20,
    workerPoolSize: 30,
    rateLimitPerMinute: PRO_RATE_LIMIT_PER_MINUTE,
  },
  enterprise: {
    dbMax: 50,
    workerPoolSize: 60,
    rateLimitPerMinute: null,
  },
};

class RateLimiter {
  constructor(limitPerMinute) {
    this.limitPerMinute = limitPerMinute;
    this.windowStart = Date.now();
    this.requestCount = 0;
  }

  allow() {
    if (this.limitPerMinute === null) {
      return true;
    }

    const now = Date.now();
    if (now - this.windowStart >= 60000) {
      this.windowStart = now;
      this.requestCount = 0;
    }

    if (this.requestCount >= this.limitPerMinute) {
      return false;
    }

    this.requestCount += 1;
    return true;
  }
}

class CircuitBreaker {
  constructor(failureThreshold, resetTimeoutMs) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.nextAttemptAt = 0;
  }

  isOpen() {
    if (this.state !== 'OPEN') {
      return false;
    }

    if (Date.now() >= this.nextAttemptAt) {
      this.state = 'HALF_OPEN';
      return false;
    }

    return true;
  }

  async execute(workFn) {
    if (this.isOpen()) {
      const error = new Error('Circuit breaker is OPEN for this tier');
      error.code = 'CIRCUIT_OPEN';
      throw error;
    }

    try {
      const result = await workFn();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  onSuccess() {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
  }

  onFailure() {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.nextAttemptAt = Date.now() + this.resetTimeoutMs;
    }
  }

  getMetrics() {
    return {
      state: this.state,
      failures: this.consecutiveFailures,
    };
  }
}

class WorkerBulkhead {
  constructor(maxConcurrency) {
    this.maxConcurrency = maxConcurrency;
    this.active = 0;
    this.queue = [];
  }

  execute(taskFn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ taskFn, resolve, reject });
      this.drain();
    });
  }

  drain() {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.active += 1;

      Promise.resolve()
        .then(item.taskFn)
        .then(item.resolve)
        .catch(item.reject)
        .finally(() => {
          this.active -= 1;
          this.drain();
        });
    }
  }

  getMetrics() {
    return {
      active: this.active,
      queued: this.queue.length,
      poolSize: this.maxConcurrency,
    };
  }
}

const dbPools = {};
const rateLimiters = {};
const circuitBreakers = {};
const workerBulkheads = {};

for (const tier of TIERS) {
  dbPools[tier] = new Pool({
    connectionString: DATABASE_URL,
    max: tierConfig[tier].dbMax,
  });

  rateLimiters[tier] = new RateLimiter(tierConfig[tier].rateLimitPerMinute);
  circuitBreakers[tier] = new CircuitBreaker(
    CIRCUIT_BREAKER_FAILURE_THRESHOLD,
    CIRCUIT_BREAKER_RESET_TIMEOUT_MS
  );
  workerBulkheads[tier] = new WorkerBulkhead(tierConfig[tier].workerPoolSize);
}

function parseTier(req, res) {
  const rawTier = req.header('X-Tenant-Tier');
  if (!rawTier) {
    res.status(400).json({ error: 'Missing X-Tenant-Tier header. Valid values: free, pro, enterprise.' });
    return null;
  }

  const tier = String(rawTier).toLowerCase();
  if (!TIERS.includes(tier)) {
    res.status(400).json({ error: 'Invalid X-Tenant-Tier header. Valid values: free, pro, enterprise.' });
    return null;
  }

  return tier;
}

app.get('/health', async (req, res) => {
  try {
    await dbPools.enterprise.query('SELECT 1');
    return res.status(200).json({ status: 'healthy' });
  } catch (error) {
    return res.status(503).json({ status: 'unhealthy', reason: 'Database unavailable' });
  }
});

app.get('/api/data', async (req, res) => {
  const tier = parseTier(req, res);
  if (!tier) {
    return;
  }

  const limiter = rateLimiters[tier];
  if (!limiter.allow()) {
    return res.status(429).json({
      error: `Rate limit exceeded for ${tier} tier`,
    });
  }

  const shouldForceError = req.query.force_error === 'true';

  try {
    const rows = await workerBulkheads[tier].execute(() =>
      circuitBreakers[tier].execute(async () => {
        if (shouldForceError) {
          throw new Error(`Simulated downstream failure for ${tier} tier`);
        }

        const result = await dbPools[tier].query(
          'SELECT id, tier, payload, created_at FROM tenant_data WHERE tier = $1 ORDER BY id',
          [tier]
        );

        return result.rows;
      })
    );

    return res.status(200).json(rows);
  } catch (error) {
    if (error.code === 'CIRCUIT_OPEN') {
      return res.status(503).json({ error: error.message });
    }

    return res.status(503).json({
      error: 'Failed to fetch tenant data',
      reason: error.message,
    });
  }
});

app.get('/metrics/bulkheads', (req, res) => {
  const metrics = {};

  for (const tier of TIERS) {
    const pool = dbPools[tier];
    metrics[tier] = {
      connectionPool: {
        active: pool.totalCount - pool.idleCount,
        idle: pool.idleCount,
        pending: pool.waitingCount,
        max: tierConfig[tier].dbMax,
      },
      threadPool: workerBulkheads[tier].getMetrics(),
      circuitBreaker: circuitBreakers[tier].getMetrics(),
    };
  }

  res.status(200).json(metrics);
});

async function shutdown() {
  for (const tier of TIERS) {
    await dbPools[tier].end();
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

app.listen(API_PORT, () => {
  console.log(`API listening on port ${API_PORT}`);
});
