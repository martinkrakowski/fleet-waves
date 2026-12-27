import { describe, expect, it } from 'vitest';
import { StateFileUnknownVersionError } from './file-store.js';

describe('StateFileUnknownVersionError message', () => {
  it('names no path in the unknown version message', () => {
    const filePath = '/state/work-execution/x.json';

    for (const recordIndex of [0, 3, 11]) {
      const error = new StateFileUnknownVersionError(filePath, recordIndex);

      expect(error.message).toBe(
        `State file refused (record ${recordIndex} has an unsupported schemaVersion (unknown-schema-version)); ` +
          'nothing was quarantined — upgrade fleet-v2 to a reader that accepts this schemaVersion',
      );
      expect(error.message).not.toContain('/state');
      expect(error.message).not.toContain(filePath);
    }
  });

  it('keeps the file path and record index as properties', () => {
    const filePath = '/state/work-execution/x.json';
    const recordIndex = 3;
    const error = new StateFileUnknownVersionError(filePath, recordIndex);

    expect(error.name).toBe('StateFileUnknownVersionError');
    expect(error.filePath).toBe(filePath);
    expect(error.recordIndex).toBe(recordIndex);
    expect(error.reason).toBe('unknown-schema-version');
    expect(error.detail).toBe(
      'record 3 has an unsupported schemaVersion (unknown-schema-version)',
    );
  });
});
