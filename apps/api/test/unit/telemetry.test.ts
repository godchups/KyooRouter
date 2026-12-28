import { describe, expect, it } from 'vitest';
import { percentile } from '../../src/telemetry.js';

describe('latency percentiles', () => {
  it('uses nearest-rank percentiles on ascending data', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([100], 50)).toBe(100);
    expect(percentile([100, 200, 300, 400], 50)).toBe(200);
    expect(percentile([100, 200, 300, 400], 95)).toBe(400);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50)).toBe(50);
  });
});
