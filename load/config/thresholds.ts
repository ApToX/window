/**
 * Pass/fail budgets. A run that breaks one exits non-zero. Each test spreads in only the groups for
 * the scenarios it runs: k6 refuses a threshold on a custom metric the script never defines.
 *
 * Latencies are p95 of api-gateway's answer as k6 sees it, inside the Compose network. They are
 * generous on purpose: they catch regressions and overload, not machine-to-machine noise.
 */
export const COMMON_THRESHOLDS = {
  http_req_failed: ['rate<0.01'],
  checks: ['rate>0.99'],
};

export const INGESTION_THRESHOLDS = {
  // 202 means RabbitMQ confirmed the report, so this includes the broker's confirm.
  'http_req_duration{name:POST /api/scan-results}': ['p(95)<500'],
};

export const PIPELINE_THRESHOLDS = {
  // Report -> state-manager -> hash-analyzer -> state-manager -> threat readable over the API.
  scan_to_threat_ms: ['p(95)<5000'],
  // A report whose threat never showed up within the probe's wait.
  pipeline_timeouts: ['count==0'],
};

export const DASHBOARD_THRESHOLDS = {
  // State and threats count are computed per row, so the list slows as endpoints grow.
  'http_req_duration{name:GET /api/endpoints}': ['p(95)<800'],
  'http_req_duration{name:GET /api/endpoints/:uuid/threats}': ['p(95)<500'],
};

export const SCAN_REQUEST_THRESHOLDS = {
  // Answered once tcp-commander stored the command and its outbox row.
  'http_req_duration{name:POST /api/endpoints/:uuid/scan}': ['p(95)<500'],
};

export const HASH_LIST_THRESHOLDS = {
  'http_req_duration{name:GET /api/malicious-hashes}': ['p(95)<800'],
  // An add or delete answers only after this instance reloaded the whole list.
  'http_req_duration{name:POST /api/malicious-hashes}': ['p(95)<2000'],
  'http_req_duration{name:DELETE /api/malicious-hashes/:hash}': ['p(95)<2000'],
};
