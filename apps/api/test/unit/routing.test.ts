import { describe, expect, it } from 'vitest';
import { orderCandidates, type Candidate } from '../../src/routing.js';

function candidate(id: string, priority: number, weight: number, prices: { input: number | null; output: number | null } = { input: 1, output: 1 }): Candidate {
  return {
    targetId: id,
    priority,
    weight,
    provider: {
      id: `p-${id}`,
      name: `provider-${id}`,
      kind: 'openai_compatible',
      base_url: 'https://example.com/v1',
      enabled: 1,
      timeout_ms: null,
      config: null,
      created_at: '',
      updated_at: '',
    },
    model: {
      id: `m-${id}`,
      provider_id: `p-${id}`,
      remote_id: `model-${id}`,
      display_name: `model-${id}`,
      context_window: null,
      max_output_tokens: null,
      input_price_microusd_per_mtok: prices.input,
      output_price_microusd_per_mtok: prices.output,
      cached_input_price_microusd_per_mtok: null,
      enabled: 1,
      last_seen_at: null,
      created_at: '',
      updated_at: '',
    },
  };
}

const baseContext = { cursor: 0, inputTokens: 100, outputTokens: 100 };

describe('routing strategies', () => {
  it('priority orders by priority then target id', () => {
    const items = [candidate('b', 2, 1), candidate('a', 1, 1), candidate('c', 1, 1)];
    const result = orderCandidates(items, 'priority', baseContext);
    expect(result.order.map((item) => item.targetId)).toEqual(['a', 'c', 'b']);
  });

  it('round_robin rotates on each call and persists the next cursor', () => {
    const items = [candidate('a', 1, 1), candidate('b', 2, 1), candidate('c', 3, 1)];
    const first = orderCandidates(items, 'round_robin', { ...baseContext, cursor: 0 });
    expect(first.order.map((item) => item.targetId)).toEqual(['a', 'b', 'c']);
    expect(first.nextState.rrCursor).toBe(1);
    const second = orderCandidates(items, 'round_robin', { ...baseContext, cursor: 1 });
    expect(second.order.map((item) => item.targetId)).toEqual(['b', 'c', 'a']);
    const wrapped = orderCandidates(items, 'round_robin', { ...baseContext, cursor: 5 });
    expect(wrapped.order.map((item) => item.targetId)).toEqual(['c', 'a', 'b']);
  });

  it('weighted uses smooth weighted round-robin with the right ratio', () => {
    const items = [candidate('a', 1, 5), candidate('b', 2, 1)];
    let weights: Record<string, number> | undefined;
    const picks: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const result = orderCandidates(items, 'weighted', { ...baseContext, swrrWeights: weights });
      picks.push(result.order[0].targetId);
      weights = result.nextState.swrrWeights;
    }
    expect(picks.filter((id) => id === 'a')).toHaveLength(5);
    expect(picks.filter((id) => id === 'b')).toHaveLength(1);
  });

  it('cheapest orders by estimated cost and puts unknown prices last', () => {
    const cheap = candidate('cheap', 1, 1, { input: 1_000_000, output: 1_000_000 });
    const expensive = candidate('expensive', 0, 1, { input: 10_000_000, output: 10_000_000 });
    const unknown = candidate('unknown', 0, 1, { input: null, output: null });
    const result = orderCandidates([expensive, unknown, cheap], 'cheapest', baseContext);
    expect(result.order.map((item) => item.targetId)).toEqual(['cheap', 'expensive', 'unknown']);
  });

  it('lowest_latency puts measured targets first and unknown latency last', () => {
    const items = [candidate('a', 0, 1), candidate('b', 1, 1), candidate('c', 2, 1)];
    const result = orderCandidates(items, 'lowest_latency', {
      ...baseContext,
      latencyByTargetId: { a: 500, b: 50, c: null },
    });
    expect(result.order.map((item) => item.targetId)).toEqual(['b', 'a', 'c']);
  });
});
