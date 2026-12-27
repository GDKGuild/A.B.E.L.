import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import { LibraryError } from '../errors.js';

function normalizeForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveAllowedRoots(dirs: string[], logger?: Logger): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    try {
      const real = fs.realpathSync(dir);
      const stat = fs.statSync(real);
      if (!stat.isDirectory()) {
        logger?.warn({ dir }, 'Configured MUSIC_DIRS entry is not a directory; skipping');
        continue;
      }
      const key = normalizeForComparison(real);
      if (!seen.has(key)) {
        seen.add(key);
        roots.push(real);
      }
    } catch (error: unknown) {
      logger?.warn(
        { dir, err: error },
        'Configured MUSIC_DIRS entry does not exist or is unreadable; skipping',
      );
    }
  }

  return roots;
}

export function isPathWithinRoots(candidateRealPath: string, canonicalRoots: string[]): boolean {
  if (canonicalRoots.length === 0) {
    return false;
  }
  const candidate = normalizeForComparison(candidateRealPath);
  for (const root of canonicalRoots) {
    const normalizedRoot = normalizeForComparison(root);
    const relative = path.relative(normalizedRoot, candidate);
    if (relative === '') {
      return true;
    }
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      return true;
    }
  }
  return false;
}

export function assertWithinMusicDirs(filePath: string, canonicalRoots: string[]): string {
  if (canonicalRoots.length === 0) {
    throw new LibraryError(
      'No valid MUSIC_DIRS configured for local playback',
      'Local music library directories are not configured.',
      'PATH_TRAVERSAL',
    );
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (error: unknown) {
    throw new LibraryError(
      `Local audio file is missing or unreadable: ${filePath}`,
      'That local track file could not be found on disk. Try running `/library scan`.',
      'LIBRARY_ERROR',
      error,
    );
  }

  if (!isPathWithinRoots(realPath, canonicalRoots)) {
    throw new LibraryError(
      `Rejected local path outside configured MUSIC_DIRS: ${realPath}`,
      'Access to that file path is not permitted.',
      'PATH_TRAVERSAL',
    );
  }

  return realPath;
}
