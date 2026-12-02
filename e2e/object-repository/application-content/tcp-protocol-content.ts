/** `error` frame messages tcp-commander sends for frames it refuses. */
export const TCP_PROTOCOL_CONTENT = {
  INVALID_HASH_ERROR: 'hashes.0 must be a hex hash of 32, 40, 56, 64, 96 or 128 characters',
  NOT_JSON_ERROR: 'Frame is not valid JSON',
  UNKNOWN_FRAME_ERROR: 'Unknown frame type',
  HELLO_FIRST_ERROR: 'Send hello first',
  INVALID_UUID_ERROR: 'endpointUuid must be a UUID',
  FRAME_TOO_LONG_ERROR: /^Frame exceeds \d+ bytes$/,
};
