/**
 * Typing-refresh instance forwarding tests.
 *
 * Three tick sites can fire setTyping — the immediate tick on a new
 * refresher, the 4s interval tick, and the immediate re-trigger when
 * startTypingRefresh is called for an already-refreshing session. All three
 * must forward the adapter instance, or a named instance's typing indicator
 * fires through the wrong bot.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-typing' };
});

import { pauseTypingRefreshAfterDelivery, setTypingAdapter, startTypingRefresh, stopTypingRefresh } from './index.js';

type Call = { channelType: string; platformId: string; threadId: string | null; instance?: string };

function captureAdapter() {
  const calls: Call[] = [];
  setTypingAdapter({
    async setTyping(channelType, platformId, threadId, instance) {
      calls.push({ channelType, platformId, threadId, instance });
    },
  });
  return calls;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  stopTypingRefresh('sess-1');
  vi.useRealTimers();
});

describe('startTypingRefresh — instance forwarding', () => {
  it('immediate tick passes the instance to the adapter', async () => {
    const calls = captureAdapter();
    startTypingRefresh('sess-1', 'ag-1', 'slack', 'slack:C1', null, 'slack-tester');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      channelType: 'slack',
      platformId: 'slack:C1',
      threadId: null,
      instance: 'slack-tester',
    });
  });

  it('interval ticks inside the grace window pass the stored entry instance', async () => {
    const calls = captureAdapter();
    startTypingRefresh('sess-1', 'ag-1', 'slack', 'slack:C1', 'T1', 'slack-tester');
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;

    // Two 4s ticks — well inside the 15s grace window, so they fire
    // unconditionally (no heartbeat file needed) from the stored entry.
    await vi.advanceTimersByTimeAsync(8_500);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) {
      expect(c.instance).toBe('slack-tester');
      expect(c.threadId).toBe('T1');
    }
  });

  it('re-trigger on an active session passes (and stores) the new instance', async () => {
    const calls = captureAdapter();
    startTypingRefresh('sess-1', 'ag-1', 'slack', 'slack:C1', null, 'slack-tester');
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;

    // Second call for the same session: immediate tick with the new value.
    startTypingRefresh('sess-1', 'ag-1', 'slack', 'slack:C1', null, 'slack-worker');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].instance).toBe('slack-worker');

    // And the stored entry was updated — subsequent interval ticks carry it.
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(4_500);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[calls.length - 1].instance).toBe('slack-worker');
  });

  it('re-trigger with a changed address updates the whole entry — interval ticks stay self-consistent', async () => {
    const calls = captureAdapter();
    startTypingRefresh('sess-1', 'ag-1', 'slack', 'slack:C1', 'T1', 'slack-tester');
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;

    // Same session re-triggered from a different platform and chat
    // (agent-shared sessions span messaging groups). The stored entry must
    // not tear: keeping the old address with the new instance would hand a
    // telegram platformId to the slack-tester adapter on the next tick.
    startTypingRefresh('sess-1', 'ag-1', 'telegram', 'tg:99', null, 'telegram');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      channelType: 'telegram',
      platformId: 'tg:99',
      threadId: null,
      instance: 'telegram',
    });

    // Interval ticks fire from the stored entry — all four fields must
    // have moved together.
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(4_500);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      expect(c).toEqual({
        channelType: 'telegram',
        platformId: 'tg:99',
        threadId: null,
        instance: 'telegram',
      });
    }
  });
});

describe('working notice', () => {
  type Delivery = {
    channelType: string;
    platformId: string;
    threadId: string | null;
    content: string;
    instance?: string;
  };

  function captureDeliveries() {
    const deliveries: Delivery[] = [];
    setTypingAdapter({
      async setTyping() {},
      async deliver(channelType, platformId, threadId, _kind, content, _files, instance) {
        deliveries.push({ channelType, platformId, threadId, content, instance });
        return undefined;
      },
    });
    return deliveries;
  }

  it('sends once after 20s with no delivery, even after the typing refresher gives up', async () => {
    const deliveries = captureDeliveries();
    startTypingRefresh('sess-1', 'ag-1', 'telegram', 'tg:1', null, 'telegram-trip');

    // No heartbeat file exists, so the refresher stops right after the 15s grace.
    await vi.advanceTimersByTimeAsync(19_900);
    expect(deliveries).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200);
    expect(deliveries).toEqual([
      {
        channelType: 'telegram',
        platformId: 'tg:1',
        threadId: null,
        content: JSON.stringify({ text: 'Working on it…' }),
        instance: 'telegram-trip',
      },
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliveries).toHaveLength(1);
  });

  it('a delivered reply before 20s cancels it', async () => {
    const deliveries = captureDeliveries();
    startTypingRefresh('sess-1', 'ag-1', 'telegram', 'tg:1', null);
    await vi.advanceTimersByTimeAsync(10_000);
    pauseTypingRefreshAfterDelivery('sess-1');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deliveries).toHaveLength(0);
  });

  it('container exit cancels it', async () => {
    const deliveries = captureDeliveries();
    startTypingRefresh('sess-1', 'ag-1', 'telegram', 'tg:1', null);
    stopTypingRefresh('sess-1');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deliveries).toHaveLength(0);
  });

  it('a follow-up inbound restarts the 20s window', async () => {
    const deliveries = captureDeliveries();
    startTypingRefresh('sess-1', 'ag-1', 'telegram', 'tg:1', null);
    await vi.advanceTimersByTimeAsync(15_000);
    startTypingRefresh('sess-1', 'ag-1', 'telegram', 'tg:1', null);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(deliveries).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(deliveries).toHaveLength(1);
  });
});
