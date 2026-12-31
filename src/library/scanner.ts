import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { parseFile } from 'music-metadata';
import type { Logger } from 'pino';
import type { AbelDb } from '../db/client.js';
import { localTracks, type NewLocalTrackRow } from '../db/schema.js';
import { LibraryError } from '../errors.js';
import { extractPrimaryArtist, normalizeTrackText, parseFilenameFallback } from './normalizer.js';
import { isPathWithinRoots, resolveAllowedRoots } from './pathGuard.js';

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.flac',
  '.mp3',
  '.opus',
  '.ogg',
  '.m4a',
  '.wav',
  '.aac',
]);

export interface ScanReport {
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  errors: number;
  totalTracks: number;
  durationMs: number;
}

interface DiscoveredFile {
  realPath: string;
  mtimeMs: number;
  fileSize: number;
}

export interface ScanOptions {
  full?: boolean;
  concurrency?: number;
}

interface DiscoveryResult {
  files: DiscoveredFile[];
  /** Directories or files that could not be read; their tracks must not be treated as deleted. */
  unreadablePaths: string[];
}

async function discoverAudioFiles(
  canonicalRoots: string[],
  logger?: Logger,
): Promise<DiscoveryResult> {
  const discovered: DiscoveredFile[] = [];
  const unreadablePaths: string[] = [];
  const visitedDirs = new Set<string>();
  const seenFiles = new Set<string>();

  async function walk(dirPath: string): Promise<void> {
    let realDir: string;
    try {
      realDir = await fsp.realpath(dirPath);
    } catch (error: unknown) {
      logger?.warn({ dirPath, err: error }, 'Unable to resolve directory during library scan');
      unreadablePaths.push(dirPath);
      return;
    }

    if (!isPathWithinRoots(realDir, canonicalRoots)) {
      logger?.warn({ realDir }, 'Skipping symlinked directory outside configured MUSIC_DIRS');
      return;
    }

    const dirKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    if (visitedDirs.has(dirKey)) {
      return;
    }
    visitedDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(realDir, { withFileTypes: true });
    } catch (error: unknown) {
      logger?.warn({ realDir, err: error }, 'Unable to read directory during library scan');
      unreadablePaths.push(realDir);
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(realDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        try {
          const targetReal = await fsp.realpath(fullPath);
          if (!isPathWithinRoots(targetReal, canonicalRoots)) {
            logger?.warn({ fullPath, targetReal }, 'Skipping symlink outside MUSIC_DIRS');
            continue;
          }
          const stat = await fsp.stat(targetReal);
          if (stat.isDirectory()) {
            await walk(targetReal);
            continue;
          }
          if (stat.isFile()) {
            const ext = path.extname(targetReal).toLowerCase();
            if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) continue;
            const fileKey = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
            if (!seenFiles.has(fileKey)) {
              seenFiles.add(fileKey);
              discovered.push({
                realPath: targetReal,
                mtimeMs: Math.trunc(stat.mtimeMs),
                fileSize: stat.size,
              });
            }
          }
        } catch (error: unknown) {
          logger?.warn({ fullPath, err: error }, 'Skipping broken symlink during library scan');
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
        continue;
      }

      try {
        const stat = await fsp.stat(fullPath);
        const fileKey = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
        if (!seenFiles.has(fileKey)) {
          seenFiles.add(fileKey);
          discovered.push({
            realPath: fullPath,
            mtimeMs: Math.trunc(stat.mtimeMs),
            fileSize: stat.size,
          });
        }
      } catch (error: unknown) {
        logger?.warn({ fullPath, err: error }, 'Failed to stat audio file during scan');
        unreadablePaths.push(fullPath);
      }
    }
  }

  for (const root of canonicalRoots) {
    await walk(root);
  }

  return { files: discovered, unreadablePaths };
}

async function extractTrackRow(file: DiscoveredFile): Promise<NewLocalTrackRow> {
  const fallback = parseFilenameFallback(file.realPath);
  const metadata = await parseFile(file.realPath, { duration: true, skipCovers: true });

  // Search queries are NFC, so tags and file names written as NFD (common on macOS) must match.
  const title = (metadata.common.title?.trim() || fallback.title).normalize('NFC');
  const artist = (
    metadata.common.artist?.trim() ||
    metadata.common.artists?.filter(Boolean).join(', ') ||
    fallback.artist
  ).normalize('NFC');
  const albumArtist = metadata.common.albumartist?.trim().normalize('NFC') || null;
  const album = metadata.common.album?.trim().normalize('NFC') || null;
  const genre = metadata.common.genre?.[0]?.trim().normalize('NFC') || null;
  const isrcRaw = metadata.common.isrc?.[0]?.trim().toUpperCase();
  const isrc = isrcRaw && isrcRaw.length > 0 ? isrcRaw : null;

  const replaygainTrackDb =
    typeof metadata.common.replaygain_track_gain?.dB === 'number' &&
    Number.isFinite(metadata.common.replaygain_track_gain.dB)
      ? metadata.common.replaygain_track_gain.dB
      : typeof metadata.format.trackGain === 'number' && Number.isFinite(metadata.format.trackGain)
        ? metadata.format.trackGain
        : null;

  const durationSec = metadata.format.duration ?? 0;
  const durationMs =
    Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0;
  const bitrate =
    typeof metadata.format.bitrate === 'number' && Number.isFinite(metadata.format.bitrate)
      ? Math.round(metadata.format.bitrate)
      : null;
  const sampleRate =
    typeof metadata.format.sampleRate === 'number' && Number.isFinite(metadata.format.sampleRate)
      ? Math.round(metadata.format.sampleRate)
      : null;

  return {
    filePath: file.realPath,
    mtimeMs: file.mtimeMs,
    fileSize: file.fileSize,
    title,
    artist,
    albumArtist,
    album,
    trackNumber: metadata.common.track.no ?? null,
    discNumber: metadata.common.disk.no ?? null,
    year: metadata.common.year ?? null,
    genre,
    durationMs,
    isrc,
    codec: metadata.format.codec?.trim() || path.extname(file.realPath).slice(1).toUpperCase(),
    bitrate,
    sampleRate,
    replaygainTrackDb,
    normalizedTitle: normalizeTrackText(title),
    normalizedArtist: extractPrimaryArtist(artist),
    indexedAt: Date.now(),
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      const item = items[currentIndex];
      if (item !== undefined) {
        results[currentIndex] = await worker(item);
      }
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export class LocalLibraryScanner {
  private scanInFlight: Promise<ScanReport> | null = null;
  private canonicalRoots: string[];

  public constructor(
    private readonly musicDirs: string[],
    private readonly db: AbelDb,
    private readonly sqlite: Database.Database,
    private readonly logger: Logger,
  ) {
    this.canonicalRoots = resolveAllowedRoots(musicDirs, logger);
  }

  public getAllowedRoots(): string[] {
    return this.canonicalRoots;
  }

  public refreshAllowedRoots(): string[] {
    this.canonicalRoots = resolveAllowedRoots(this.musicDirs, this.logger);
    return this.canonicalRoots;
  }

  private areAllMusicDirsAvailable(): boolean {
    return this.musicDirs.every((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch (error: unknown) {
        this.logger.debug({ dir, err: error }, 'Music directory is unavailable');
        return false;
      }
    });
  }

  public scan(options: ScanOptions = {}): Promise<ScanReport> {
    if (this.scanInFlight) {
      return this.scanInFlight;
    }

    const promise = this.executeScan(options).finally(() => {
      this.scanInFlight = null;
    });
    this.scanInFlight = promise;
    return promise;
  }

  private async executeScan(options: ScanOptions): Promise<ScanReport> {
    const startedAt = Date.now();
    const roots = this.refreshAllowedRoots();

    try {
      const existingRows = this.sqlite
        .prepare('SELECT id, file_path, mtime_ms, file_size FROM local_tracks')
        .all() as Array<{ id: number; file_path: string; mtime_ms: number; file_size: number }>;

      const existingByPath = new Map(
        existingRows.map((row) => [
          process.platform === 'win32' ? row.file_path.toLowerCase() : row.file_path,
          row,
        ]),
      );

      const { files: discovered, unreadablePaths } = await discoverAudioFiles(roots, this.logger);
      const allDirsAvailable = this.areAllMusicDirsAvailable();
      const discoveredKeys = new Set<string>();
      const toParse: Array<{ file: DiscoveredFile; isUpdate: boolean }> = [];
      let skipped = 0;

      for (const file of discovered) {
        const key = process.platform === 'win32' ? file.realPath.toLowerCase() : file.realPath;
        discoveredKeys.add(key);
        const existing = existingByPath.get(key);
        if (
          !options.full &&
          existing &&
          existing.mtime_ms === file.mtimeMs &&
          existing.file_size === file.fileSize
        ) {
          skipped += 1;
          continue;
        }
        toParse.push({ file, isUpdate: Boolean(existing) });
      }

      const removedIds: number[] = [];
      let retained = 0;
      for (const [key, existing] of existingByPath.entries()) {
        if (discoveredKeys.has(key)) continue;
        // An offline drive or unreadable folder is not proof that its files were deleted.
        const isUnverifiable =
          isPathWithinRoots(existing.file_path, unreadablePaths) ||
          (!allDirsAvailable && !isPathWithinRoots(existing.file_path, roots));
        if (isUnverifiable) {
          retained += 1;
          continue;
        }
        removedIds.push(existing.id);
      }
      if (retained > 0) {
        this.logger.warn(
          { retained },
          'Kept indexed tracks whose music folder is currently unavailable',
        );
      }

      let errors = 0;
      const parsedEntries = await mapWithConcurrency(
        toParse,
        options.concurrency ?? 6,
        async (item) => {
          try {
            const row = await extractTrackRow(item.file);
            return { row, isUpdate: item.isUpdate };
          } catch (error: unknown) {
            errors += 1;
            this.logger.warn(
              { filePath: item.file.realPath, err: error },
              'Failed to parse audio metadata; skipping file',
            );
            return null;
          }
        },
      );

      let added = 0;
      let updated = 0;

      const deleteStmt = this.sqlite.prepare('DELETE FROM local_tracks WHERE id = ?');
      const invalidateYtCacheStmt = this.sqlite.prepare(
        "DELETE FROM spotify_resolutions WHERE resolved_type = 'youtube'",
      );

      const applyChanges = this.sqlite.transaction(() => {
        for (const id of removedIds) {
          deleteStmt.run(id);
        }

        for (const entry of parsedEntries) {
          if (!entry) continue;
          this.db
            .insert(localTracks)
            .values(entry.row)
            .onConflictDoUpdate({
              target: localTracks.filePath,
              set: {
                mtimeMs: entry.row.mtimeMs,
                fileSize: entry.row.fileSize,
                title: entry.row.title,
                artist: entry.row.artist,
                albumArtist: entry.row.albumArtist,
                album: entry.row.album,
                trackNumber: entry.row.trackNumber,
                discNumber: entry.row.discNumber,
                year: entry.row.year,
                genre: entry.row.genre,
                durationMs: entry.row.durationMs,
                isrc: entry.row.isrc,
                codec: entry.row.codec,
                bitrate: entry.row.bitrate,
                sampleRate: entry.row.sampleRate,
                replaygainTrackDb: entry.row.replaygainTrackDb,
                normalizedTitle: entry.row.normalizedTitle,
                normalizedArtist: entry.row.normalizedArtist,
                indexedAt: entry.row.indexedAt,
              },
            })
            .run();

          if (entry.isUpdate) {
            updated += 1;
          } else {
            added += 1;
          }
        }

        // Newly indexed local files should override older cached YouTube fallbacks for Spotify tracks.
        if (added > 0 || updated > 0) {
          invalidateYtCacheStmt.run();
        }
      });

      applyChanges();

      const totalRow = this.sqlite.prepare('SELECT COUNT(*) AS count FROM local_tracks').get() as {
        count: number;
      };

      const report: ScanReport = {
        added,
        updated,
        removed: removedIds.length,
        skipped,
        errors,
        totalTracks: totalRow.count,
        durationMs: Date.now() - startedAt,
      };

      this.logger.info({ report }, 'Local music library scan completed');
      return report;
    } catch (error: unknown) {
      throw new LibraryError(
        'Local music library scan failed',
        'Failed to scan the local music library. Check server logs.',
        'LIBRARY_ERROR',
        error,
      );
    }
  }
}
