import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { searchLocalTracksFts } from '../src/db/fts.js';
import { LocalLibraryScanner } from '../src/library/scanner.js';
import { findSavedLocalTrack } from '../src/db/store.js';
import { createLogger } from '../src/logger.js';

/** Generates a valid silent 16-bit mono 44.1kHz PCM WAV file of `durationSec` seconds. */
function buildSilentWav(durationSec: number): Buffer {
  const sampleRate = 44_100;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.round(sampleRate * durationSec);
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);

  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe('Incremental local library scanner', () => {
  const tempDirs: string[] = [];
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('indexes new audio files, fast-skips unchanged files, and prunes deleted files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abel-scan-'));
    tempDirs.push(dir);
    const wavPath = path.join(dir, '01 - Daft Punk - Aerodynamic.wav');
    fs.writeFileSync(wavPath, buildSilentWav(2));
    fs.writeFileSync(path.join(dir, 'cover.jpg'), 'not-audio');

    ctx = openDatabase(':memory:');
    const scanner = new LocalLibraryScanner([dir], ctx.db, ctx.sqlite, createLogger('fatal'));

    // First scan indexes the WAV file and ignores cover.jpg
    const first = await scanner.scan();
    expect(first.added).toBe(1);
    expect(first.skipped).toBe(0);
    expect(first.totalTracks).toBe(1);

    const hits = searchLocalTracksFts(ctx.sqlite, 'aerodynamic', 5);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.track.artist).toBe('Daft Punk');
    expect(hits[0]?.track.title).toBe('Aerodynamic');
    expect(hits[0]?.track.durationMs).toBeGreaterThanOrEqual(1900);

    // Second scan skips unchanged file
    const second = await scanner.scan();
    expect(second.added).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.skipped).toBe(1);

    // Full scan re-reads unchanged file
    const full = await scanner.scan({ full: true });
    expect(full.updated).toBe(1);
    expect(full.skipped).toBe(0);

    // Deleting file removes row from DB and FTS5
    fs.unlinkSync(wavPath);
    const afterDelete = await scanner.scan();
    expect(afterDelete.removed).toBe(1);
    expect(afterDelete.totalTracks).toBe(0);
    expect(searchLocalTracksFts(ctx.sqlite, 'aerodynamic', 5)).toHaveLength(0);
  });

  it('keeps tracks while a music folder is offline and relinks playlists after re-indexing', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'abel-scan-'));
    tempDirs.push(base);
    const root = path.join(base, 'music');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'A - One.wav'), buildSilentWav(1));

    ctx = openDatabase(':memory:');
    const scanner = new LocalLibraryScanner([root], ctx.db, ctx.sqlite, createLogger('fatal'));
    await scanner.scan();

    fs.renameSync(root, `${root}-offline`);
    const offline = await scanner.scan();
    expect(offline).toMatchObject({ removed: 0, totalTracks: 1 });
    fs.renameSync(`${root}-offline`, root);

    const original = searchLocalTracksFts(ctx.sqlite, 'one', 1)[0]!.track;
    ctx.sqlite.prepare('DELETE FROM local_tracks').run();
    await scanner.scan();
    const relinked = findSavedLocalTrack(ctx.db, {
      sourceId: String(original.id),
      sourcePath: original.filePath,
    });
    expect(relinked?.id).not.toBe(original.id);
    expect(relinked?.filePath).toBe(original.filePath);
  });
});
