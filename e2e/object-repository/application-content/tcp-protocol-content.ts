/** `error` frame messages tcp-commander sends for frames it refuses. */
export const TCP_PROTOCOL_CONTENT = {
  INVALID_HASH_ERROR: 'hashes.0 must be a 32-128 character hex hash',
  NOT_JSON_ERROR: 'Frame is not valid JSON',
  UNKNOWN_FRAME_ERROR: 'Unknown frame type',
  HELLO_FIRST_ERROR: 'Send hello first',
  ALREADY_CONNECTED_ERROR: 'Endpoint already connected',
  INVALID_UUID_ERROR: 'endpointUuid must be a UUID',
  FRAME_TOO_LONG_ERROR: /^Frame exceeds \d+ bytes$/,
};
