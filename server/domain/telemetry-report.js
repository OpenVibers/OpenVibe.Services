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
                COALESCE(SUM(COALESCE(latency_ms, 0) * COALESCE((extra->>'count')::bigint, 1))::double precision
                    / NULLIF(SUM(COALESCE((extra->>'count')::bigint, 1)), 0), 0)::double precision AS mean_latency_ms,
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
    // The summary covers the whole window, not just the 200 rows the page displays: a sole 5xx or the
    // requests past the display limit must still count. Latency is weighted by each sample's request count.
    const summaryRow = (await db.query(
        `SELECT COALESCE(SUM(COALESCE((extra->>'count')::bigint, 1)), 0)::bigint AS requests,
                COALESCE(SUM(COALESCE((extra->>'sum_ms')::double precision, COALESCE(latency_ms, 0) * COALESCE((extra->>'count')::bigint, 1))), 0)::double precision AS total_ms,
                COALESCE(MAX(COALESCE((extra->>'max_ms')::double precision, latency_ms, 0)), 0)::double precision AS max_ms,
                COALESCE(SUM(CASE WHEN COALESCE(status, 'unknown') = '4xx' THEN COALESCE((extra->>'count')::bigint, 1) ELSE 0 END), 0)::bigint AS errors_4xx,
                COALESCE(SUM(CASE WHEN COALESCE(status, 'unknown') = '5xx' THEN COALESCE((extra->>'count')::bigint, 1) ELSE 0 END), 0)::bigint AS errors_5xx,
                COALESCE(SUM(CASE WHEN COALESCE(status, 'unknown') = 'aborted' THEN COALESCE((extra->>'count')::bigint, 1) ELSE 0 END), 0)::bigint AS aborted,
                COUNT(DISTINCT (resource, COALESCE(extra->>'method', ''), COALESCE(status, 'unknown')))::int AS routes
         FROM telemetry_samples
         WHERE service = 'services' AND operation = 'http.request' AND at >= $1`, [since])).rows[0] || {};
    const operationRows = (await db.query(
        `SELECT operation, COUNT(*)::int AS samples, MAX(at) AS last_at
         FROM telemetry_samples
         WHERE service = 'services' AND at >= $1
         GROUP BY operation
         ORDER BY samples DESC, operation ASC
         LIMIT 50`, [since])).rows;
    const summary = {
        days: windowDays, since, routes: num(summaryRow.routes), requests: num(summaryRow.requests),
        errors_4xx: num(summaryRow.errors_4xx), errors_5xx: num(summaryRow.errors_5xx), aborted: num(summaryRow.aborted),
        total_ms: num(summaryRow.total_ms), max_ms: num(summaryRow.max_ms), mean_latency_ms: null,
    };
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
