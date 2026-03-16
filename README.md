# Resilient Multi-Tenant API (Node.js)

This project implements a resilient multi-tenant REST API using the bulkhead pattern with:

- Separate PostgreSQL connection pools per tier.
- Separate worker bulkheads per tier.
- Tier-specific rate limits.
- Independent circuit breakers per tier.
- Real-time bulkhead metrics endpoint.
- Docker Compose orchestration for API + PostgreSQL.

## Stack

- Node.js + Express
- PostgreSQL (`pg`)
- Docker + Docker Compose

## Architecture

### Tenant tiers

- `free`
- `pro`
- `enterprise`

### Isolation strategy (bulkheads)

Each tier gets independent resources:

1. Database connection pool
- `free`: max 5
- `pro`: max 20
- `enterprise`: max 50

2. Worker bulkhead (request execution slots)
- `free`: poolSize 10
- `pro`: poolSize 30
- `enterprise`: poolSize 60

3. Circuit breaker
- Independent breaker per tier.
- Opens after 5 consecutive failures (configurable).
- Open breaker causes immediate `503` for that tier only.

4. Rate limiting
- `free`: 100 requests/minute
- `pro`: 1000 requests/minute
- `enterprise`: unlimited

## Endpoints

### `GET /health`

Returns:

```json
{"status":"healthy"}
```

### `GET /api/data`

Headers:
- `X-Tenant-Tier: free|pro|enterprise`

Query params:
- `force_error=true` to simulate downstream failure and test circuit breaker.

Responses:
- `200`: rows for that tenant tier
- `400`: missing/invalid tier header
- `429`: rate limit exceeded (free/pro)
- `503`: circuit open or downstream failure

### `GET /metrics/bulkheads`

Returns per-tier metrics for:
- `connectionPool`: `active`, `idle`, `pending`, `max`
- `threadPool`: `active`, `queued`, `poolSize`
- `circuitBreaker`: `state`, `failures`

## Run

1. Create `.env` from example:

```bash
cp .env.example .env
```

2. Start services:

```bash
docker compose up --build
```

3. Check health:

```bash
curl http://localhost:8080/health
```

## Verification commands (mapped to requirements)

### Health + data endpoint

```bash
curl -H "X-Tenant-Tier: free" http://localhost:8080/api/data
curl -H "X-Tenant-Tier: pro" http://localhost:8080/api/data
curl -H "X-Tenant-Tier: enterprise" http://localhost:8080/api/data
curl http://localhost:8080/api/data
```

### Rate limit tests

Free (expect some 429 after 100 in a minute):

```bash
for i in $(seq 1 101); do
  curl -s -o /dev/null -w "%{http_code}\n" -H "X-Tenant-Tier: free" http://localhost:8080/api/data
done
```

Pro (expect some 429 after 1000 in a minute):

```bash
for i in $(seq 1 1001); do
  curl -s -o /dev/null -w "%{http_code}\n" -H "X-Tenant-Tier: pro" http://localhost:8080/api/data
done
```

Enterprise (expect all 200):

```bash
for i in $(seq 1 1100); do
  curl -s -o /dev/null -w "%{http_code}\n" -H "X-Tenant-Tier: enterprise" http://localhost:8080/api/data
done
```

### Circuit breaker isolation test

Trip `free` only:

```bash
for i in $(seq 1 6); do
  curl -s -o /dev/null -w "%{http_code}\n" -H "X-Tenant-Tier: free" "http://localhost:8080/api/data?force_error=true"
done
```

Inspect metrics:

```bash
curl http://localhost:8080/metrics/bulkheads
```

Then verify pro still works:

```bash
curl -H "X-Tenant-Tier: pro" http://localhost:8080/api/data
```

## Load test script

Run:

```bash
chmod +x load-test.sh
./load-test.sh
```

What it does concurrently:
- Heavy burst on `free` to trigger `429` and stress free bulkheads.
- Low steady request stream for `pro` and `enterprise`.

Expected outcome:
- `free` shows many `429` and possibly `503`.
- `pro` and `enterprise` remain mostly `200` and responsive.

## Required files included

- `Dockerfile`
- `docker-compose.yml`
- `init-db.sql`
- `.env.example`
- `load-test.sh`
- Source code under `src/`

## Notes

In Node.js, true thread-per-request execution is not the normal model. This implementation uses isolated per-tier execution bulkheads (concurrency + queue isolation) to enforce request processing partitioning, alongside physically separate PostgreSQL pools and independent circuit breakers, which is the key resilience objective for multi-tenant SaaS isolation.
