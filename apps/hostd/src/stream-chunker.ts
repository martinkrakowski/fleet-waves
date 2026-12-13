/** One slice of a byte stream: where it starts, its bytes, and whether it is the last slice. */
export interface StreamChunk {
  readonly offset: number;
  readonly data: Uint8Array;
  readonly final: boolean;
}

/**
 * Splits `bytes` into slices of at most `maxChunkBytes`, with offsets that start at
 * `startOffset` and advance by exactly each slice's length, so no offset is skipped or
 * overlapped. An empty input yields no slice, or with `emptyAsFinal` one empty final
 * slice at `startOffset`. Pure: no environment, filesystem or network.
 */
export function splitStream(
  bytes: Uint8Array,
  startOffset: number,
  maxChunkBytes: number,
  emptyAsFinal: boolean,
): StreamChunk[] {
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1) throw new RangeError('maxChunkBytes must be positive');
  if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new RangeError('startOffset must be non-negative');
  if (bytes.byteLength === 0) return emptyAsFinal ? [{ offset: startOffset, data: bytes, final: true }] : [];
  const chunks: StreamChunk[] = [];
  for (let start = 0; start < bytes.byteLength; ) {
    const data = bytes.subarray(start, start + maxChunkBytes);
    start += data.byteLength;
    chunks.push({ offset: startOffset + start - data.byteLength, data, final: start >= bytes.byteLength });
  }
  return chunks;
}

/** A relative, slash-separated artifact name: no empty, `.` or `..` segment, no backslash or control character. */
export function isArtifactName(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return false;
  // eslint-disable-next-line no-control-regex
  if (value.startsWith('/') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}
