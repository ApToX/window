/**
 * api-gateway's REST API. Inside the Compose network k6 reaches the gateway by service name
 * (`BASE_URL=http://api-gateway:3000`, set on the `k6` service); a k6 binary on the host uses the
 * published port.
 */
export const API_URL = `${__ENV.BASE_URL ?? 'http://localhost:3000'}/api`;
