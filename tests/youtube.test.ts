import { describe, expect, it } from 'vitest';
import { PrioritySemaphore, parseCompactMetadataLines } from '../src/resolvers/youtube.js';

describe('YouTube PrioritySemaphore and compact NDJSON metadata parser', () => {
  it('runs high-priority playback resolution ahead of normal queue loads and low pre-warms', async () => {
    const semaphore = new PrioritySemaphore(1);
    const order: string[] = [];
    let releaseFirst!: () => void;

    const first = semaphore.run(
      () =>
        new Promise<void>((resolve) => {
          order.push('running');
          releaseFirst = resolve;
        }),
      'normal',
    );

    const low = semaphore.run(async () => {
      order.push('low-prewarm');
    }, 'low');

    const normal = semaphore.run(async () => {
      order.push('normal-queue');
    }, 'normal');

    const high = semaphore.run(async () => {
      order.push('high-playback');
    }, 'high');

    releaseFirst();
    await Promise.all([first, low, normal, high]);

    expect(order).toEqual(['running', 'high-playback', 'normal-queue', 'low-prewarm']);
  });

  it('aborts queued low-priority tasks cleanly when AbortSignal fires', async () => {
    const semaphore = new PrioritySemaphore(1);
    let releaseBlocker!: () => void;

    const blocker = semaphore.run(
      () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
      'high',
    );

    const abortController = new AbortController();
    const cancelled = semaphore.run(async () => 'never', 'low', abortController.signal);
    abortController.abort();

    await expect(cancelled).rejects.toThrow(/aborted/i);
    releaseBlocker();
    await blocker;
  });

  it('parses compact NDJSON lines, captures playlist title, and skips private/warning lines', () => {
    const raw = [
      'WARNING: some non-json output',
      JSON.stringify({
        id: 'abc12345678',
        title: 'Valid Song',
        channel: 'Artist - Topic',
        duration: 215,
        is_live: false,
        playlist_title: 'My Mix',
      }),
      JSON.stringify({
        id: 'priv1234567',
        title: '[Private video]',
        duration: null,
        playlist_title: 'My Mix',
      }),
      JSON.stringify({
        id: 'def87654321',
        title: 'Second Song',
        uploader: 'Uploader Name',
        duration: 180.4,
        playlist_title: 'My Mix',
      }),
    ].join('\n');

    const parsed = parseCompactMetadataLines(raw);
    expect(parsed.playlistTitle).toBe('My Mix');
    expect(parsed.videos).toHaveLength(2);
    expect(parsed.videos[0]).toEqual({
      videoId: 'abc12345678',
      title: 'Valid Song',
      artist: 'Artist - Topic',
      durationMs: 215_000,
      isLive: false,
      displayUrl: 'https://www.youtube.com/watch?v=abc12345678',
    });
    expect(parsed.videos[1]?.durationMs).toBe(180_400);
  });
});
