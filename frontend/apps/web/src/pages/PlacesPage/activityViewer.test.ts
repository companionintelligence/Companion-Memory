import { describe, expect, it, vi } from 'vitest';

import { openViewer, ready } from './activity';

function start() {
  const popup = { closed: false };
  vi.spyOn(window, 'open').mockReturnValue(popup as Window);
  const check = vi.fn(async () => true);
  const finish = vi.fn();
  const item = { title: 'Select one item', status: 'open' as const, dueAt: null, observation: null };
  const stop = openViewer('https://compass.test', 'Compass', item, check, finish);
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as ((e: { data: string }) => void) | null,
  };
  function connect() {
    const event = new MessageEvent('message', { origin: 'https://compass.test', data: ready });
    Object.defineProperties(event, { source: { value: popup }, ports: { value: [port] } });
    window.dispatchEvent(event);
  }

  return { popup, port, check, connect, finish, stop };
}

describe('private mobile viewer', () => {
  it('can request confirmation from a closed tab only on the previously verified live port', async () => {
    vi.useFakeTimers();
    const { popup, port, connect, finish, check, stop } = start();
    try {
      connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(port.postMessage).toHaveBeenCalledTimes(1);
      popup.closed = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(check).toHaveBeenCalledTimes(1);
      expect(port.postMessage).toHaveBeenCalledTimes(1);
      port.onmessage?.({ data: 'companion.activity.packed.v1' });
      expect(finish).toHaveBeenCalledWith('packed');
      await vi.advanceTimersByTimeAsync(600);
      expect(finish).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it('never starts a disclosure to a closed window', () => {
    const { popup, port, connect, check, stop } = start();
    popup.closed = true;
    connect();
    stop();
    expect(check).not.toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
  });

  it('discards late messages while a lease renewal is still pending', async () => {
    vi.useFakeTimers();
    const { port, connect, check, finish, stop } = start();
    try {
      connect();
      await vi.advanceTimersByTimeAsync(0);
      check.mockImplementation(() => new Promise<boolean>(() => {}));
      await vi.advanceTimersByTimeAsync(15500);
      port.onmessage?.({ data: 'companion.activity.done.v1' });
      expect(finish).toHaveBeenCalledWith(undefined);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });
});
