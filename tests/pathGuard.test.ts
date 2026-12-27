import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryError } from '../src/errors.js';
import {
  assertWithinMusicDirs,
  isPathWithinRoots,
  resolveAllowedRoots,
} from '../src/library/pathGuard.js';

describe('Local library path containment guard', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abel-pathguard-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows canonical files inside configured MUSIC_DIRS', () => {
    const root = makeTempDir();
    const nested = path.join(root, 'Album');
    fs.mkdirSync(nested, { recursive: true });
    const file = path.join(nested, 'song.flac');
    fs.writeFileSync(file, 'dummy');

    const roots = resolveAllowedRoots([root]);
    const verified = assertWithinMusicDirs(file, roots);
    expect(verified).toBe(fs.realpathSync(file));
    expect(isPathWithinRoots(verified, roots)).toBe(true);
  });

  it('blocks traversal outside configured MUSIC_DIRS', () => {
    const parent = makeTempDir();
    const musicRoot = path.join(parent, 'music');
    const secretDir = path.join(parent, 'secrets');
    fs.mkdirSync(musicRoot, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });

    const secretFile = path.join(secretDir, 'env.txt');
    fs.writeFileSync(secretFile, 'TOKEN=123');

    const roots = resolveAllowedRoots([musicRoot]);
    const traversalAttempt = path.join(musicRoot, '..', 'secrets', 'env.txt');

    expect(() => assertWithinMusicDirs(traversalAttempt, roots)).toThrow(LibraryError);
    try {
      assertWithinMusicDirs(traversalAttempt, roots);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(LibraryError);
      expect((err as LibraryError).code).toBe('PATH_TRAVERSAL');
    }
  });

  it('raises LIBRARY_ERROR when indexed file is missing from disk', () => {
    const root = makeTempDir();
    const roots = resolveAllowedRoots([root]);
    const missing = path.join(root, 'deleted.mp3');

    expect(() => assertWithinMusicDirs(missing, roots)).toThrow(LibraryError);
    try {
      assertWithinMusicDirs(missing, roots);
    } catch (err: unknown) {
      expect((err as LibraryError).code).toBe('LIBRARY_ERROR');
    }
  });
});
