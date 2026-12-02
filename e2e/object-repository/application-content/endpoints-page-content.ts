/** Text the tests expect to see on the Endpoints page and its threats dialog. */
export const ENDPOINTS_PAGE_CONTENT = {
  STATE_ACTIVE: 'Active',
  STATE_UNSTABLE: 'Unstable',
  /** Shown as the next expected time when the endpoint has not said when it will report. */
  NO_NEXT_EXPECTED_TIME: '—',
  SCAN_QUEUED_STATUS: 'Scan queued',
  SCAN_SENT_NOTICE: /^Scan sent to/,
  SCAN_QUEUED_NOTICE: /^Scan queued for/,
  ZERO_THREATS: '0',
  THREAT_PENDING: 'Pending',
  THREAT_ELIMINATED: 'Eliminated',
  NO_THREATS_IN_LAST_SCAN: 'No malicious files in the last scan.',
};
