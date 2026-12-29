// Decoded bytes. Checked across SDKs against agent-file-contract.json.
export const RUNNER_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const SESSION_FILE_MAX_BYTES = 100_000_000;
export const AGENT_FILE_MAX_BYTES = 250 * 1024 * 1024;
export const AGENT_FILE_WRITE_MAX_BYTES = 100 * 1024 * 1024;
export const ATTACHMENT_INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

export function checkUploadSize(size: number, destination: 'room' | 'session'): void {
  const limit = destination === 'room' ? RUNNER_FILE_MAX_BYTES : SESSION_FILE_MAX_BYTES;
  if (size === 0 || size > limit) {
    throw new RangeError(`${destination} uploads must contain 1 to ${limit} bytes`);
  }
}
