import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import {
  DEFAULT_GUILD_SETTINGS,
  deletePlaylist,
  getGuildSettings,
  getPlayHistory,
  listPlaylists,
  loadPlaylist,
  recordPlayHistory,
  savePlaylist,
  updateGuildSettings,
} from '../src/db/store.js';

describe('SQLite store (guild settings, playlists, history)', () => {
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('returns default guild settings and persists partial updates', () => {
    ctx = openDatabase(':memory:');
    const guildId = '111111111111111111';

    const initial = getGuildSettings(ctx.db, guildId);
    expect(initial.defaultVolume).toBe(DEFAULT_GUILD_SETTINGS.defaultVolume);
    expect(initial.idleTimeoutSec).toBe(300);
    expect(initial.permissionMode).toBe('open');
    expect(initial.preferLocal).toBe(true);

    const updated = updateGuildSettings(ctx.db, guildId, {
      defaultVolume: 65,
      permissionMode: 'session_dj',
      preferLocal: false,
      djRoleId: '222222222222222222',
    });
    expect(updated.defaultVolume).toBe(65);
    expect(updated.permissionMode).toBe('session_dj');
    expect(updated.preferLocal).toBe(false);
    expect(updated.djRoleId).toBe('222222222222222222');
    expect(updated.maxQueueSize).toBe(DEFAULT_GUILD_SETTINGS.maxQueueSize);

    const reloaded = getGuildSettings(ctx.db, guildId);
    expect(reloaded.defaultVolume).toBe(65);
    expect(reloaded.permissionMode).toBe('session_dj');
    expect(reloaded.djRoleId).toBe('222222222222222222');
  });

  it('saves, replaces, lists, loads, and deletes mixed playlists case-insensitively', () => {
    ctx = openDatabase(':memory:');
    const guildId = '111111111111111111';

    savePlaylist(ctx.db, ctx.sqlite, guildId, 'Chill Mix', 'user-1', [
      {
        sourceType: 'local',
        sourceId: '42',
        title: 'Local Song',
        artist: 'Artist A',
        durationMs: 200_000,
      },
      {
        sourceType: 'youtube',
        sourceId: 'dQw4w9WgXcQ',
        title: 'YT Song',
        artist: 'Artist B',
        durationMs: 213_000,
      },
      {
        sourceType: 'spotify',
        sourceId: '4cOdK2wGLETKBW3PvgPWqT',
        title: 'SP Song',
        artist: 'Artist C',
        durationMs: 180_000,
      },
    ]);

    const summaries = listPlaylists(ctx.sqlite, guildId);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.trackCount).toBe(3);

    const loaded = loadPlaylist(ctx.db, guildId, 'chill mix');
    expect(loaded).not.toBeNull();
    expect(loaded?.items.map((item) => item.sourceType)).toEqual(['local', 'youtube', 'spotify']);

    // Overwrite same playlist name case-insensitively
    savePlaylist(ctx.db, ctx.sqlite, guildId, 'CHILL MIX', 'user-1', [
      {
        sourceType: 'youtube',
        sourceId: 'abc12345678',
        title: 'New Only',
        artist: 'Artist D',
        durationMs: 120_000,
      },
    ]);
    const reloaded = loadPlaylist(ctx.db, guildId, 'Chill Mix');
    expect(reloaded?.items).toHaveLength(1);
    expect(reloaded?.items[0]?.title).toBe('New Only');

    const deleted = deletePlaylist(ctx.db, guildId, 'chill mix');
    expect(deleted.deleted).toBe(true);
    expect(loadPlaylist(ctx.db, guildId, 'Chill Mix')).toBeNull();
  });

  it('records and retrieves play history in newest-first order', () => {
    ctx = openDatabase(':memory:');
    const guildId = '111111111111111111';

    recordPlayHistory(ctx.db, ctx.sqlite, {
      guildId,
      sourceType: 'local',
      originType: 'spotify',
      sourceId: '1',
      title: 'First Track',
      artist: 'Artist 1',
      durationMs: 180_000,
      requestedBy: 'user-1',
    });
    recordPlayHistory(ctx.db, ctx.sqlite, {
      guildId,
      sourceType: 'youtube',
      originType: 'youtube',
      sourceId: 'dQw4w9WgXcQ',
      title: 'Second Track',
      artist: 'Artist 2',
      durationMs: 200_000,
      requestedBy: 'user-2',
    });

    const history = getPlayHistory(ctx.db, guildId, 10);
    expect(history).toHaveLength(2);
    expect(history[0]?.title).toBe('Second Track');
    expect(history[1]?.title).toBe('First Track');
  });

  it('returns more than 20 history entries when asked', () => {
    ctx = openDatabase(':memory:');
    for (let i = 0; i < 30; i += 1) {
      recordPlayHistory(ctx.db, ctx.sqlite, {
        guildId: '1',
        sourceType: 'local',
        originType: 'local',
        sourceId: '1',
        title: `T${i}`,
        artist: 'A',
        durationMs: 1,
        requestedBy: '1',
      });
    }
    expect(getPlayHistory(ctx.db, '1', 60)).toHaveLength(30);
  });
});
