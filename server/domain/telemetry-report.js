'use strict';

/**
 * Operator report for Services' own request telemetry (plan new 345).
 *
 * openvibe-sdk/service's telemetry middleware folds every non-skipped request into one http.request sample per
 * route|method|status_class per flush: resource (route template, never a raw URL), status class, mean
 * latency_ms and extra { method, status_class, count, sum_ms, max_ms, p95_ms, http_status? }. The table keeps
 * at most 14 days. This module reads one bounded window through parameterized SQL and returns totals plus the
 * busiest routes, and lists which telemetry operations were recorded in the same window.
 */
const WINDOWS = [1, 7, 14];

function parseDays(value) {
    const n = Number(value);
    return WINDOWS.includes(n) ? n : 1;
}

const iso = (v) => {
    if (v == null) return null;
    if (v instanceof Date) return v.toISOString();
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
};
const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};

async function telemetryReport(db, { days = 1, now = () => Date.now() } = {}) {
    const windowDays = parseDays(days);
    const sinceMs = now() - windowDays * 86_400_000;
    const since = new Date(sinceMs).toISOString();
    const requestRows = (await db.query(
        `SELECT resource AS route,
                COALESCE(extra->>'method', '') AS method,
                COALESCE(status, 'unknown') AS status,
                COALESCE(SUM(COALESCE((extra->>'count')::bigint, 1)), 0)::bigint AS requests,
                COALESCE(SUM(COALESCE((extra->>'sum_ms')::double precision, COALESCE(latency_ms, 0) * COALESCE((extra->>'count')::bigint, 1))), 0)::double precision AS total_ms,
                COALESCE(MAX(COALESCE((extra->>'max_ms')::double precision, latency_ms, 0)), 0)::double precision AS max_ms,
                COALESCE(AVG(latency_ms), 0)::double precision AS mean_latency_ms,
                MAX(at) AS last_at
         FROM telemetry_samples
         WHERE service = 'services' AND operation = 'http.request' AND at >= $1
         GROUP BY resource, COALESCE(extra->>'method', ''), COALESCE(status, 'unknown')
         ORDER BY requests DESC, route ASC, method ASC, status ASC
         LIMIT 200`, [since])).rows;
    const routeRows = requestRows.map((row) => ({
        route: String(row.route || 'unmatched'),
        method: String(row.method || ''),
        status: String(row.status || 'unknown'),
        requests: num(row.requests),
        total_ms: num(row.total_ms),
        mean_latency_ms: num(row.mean_latency_ms),
        max_ms: num(row.max_ms),
        last_at: iso(row.last_at),
    }));
    const operationRows = (await db.query(
        `SELECT operation, COUNT(*)::int AS samples, MAX(at) AS last_at
         FROM telemetry_samples
         WHERE service = 'services' AND at >= $1
         GROUP BY operation
         ORDER BY samples DESC, operation ASC
         LIMIT 50`, [since])).rows;
    const summary = {
        days: windowDays, since, routes: routeRows.length, requests: 0,
        errors_4xx: 0, errors_5xx: 0, aborted: 0, total_ms: 0, max_ms: 0, mean_latency_ms: null,
    };
    for (const row of routeRows) {
        summary.requests += row.requests;
        summary.total_ms += row.total_ms;
        summary.max_ms = Math.max(summary.max_ms, row.max_ms);
        if (row.status === '4xx') summary.errors_4xx += row.requests;
        else if (row.status === '5xx') summary.errors_5xx += row.requests;
        else if (row.status === 'aborted') summary.aborted += row.requests;
    }
    summary.mean_latency_ms = summary.requests ? summary.total_ms / summary.requests : null;
    return {
        summary,
        routes: routeRows,
        operations: operationRows.map((row) => ({ operation: String(row.operation || ''), samples: num(row.samples), last_at: iso(row.last_at) })),
        available: {
            request: ['route', 'method', 'status_class', 'requests', 'mean_latency_ms', 'max_latency_ms', 'last_at'],
            note: 'One http.request sample per route, method and status class per flush; health, readiness, metrics, sign-in, /shared and static assets are skipped. No raw URL, token or client id is stored.',
        },
    };
}

module.exports = { telemetryReport, parseDays, WINDOWS };
