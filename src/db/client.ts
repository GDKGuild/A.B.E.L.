import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DatabaseError } from '../errors.js';
import {
  guildSettings,
  localTracks,
  playHistory,
  savedPlaylistItems,
  savedPlaylists,
  spotifyResolutions,
} from './schema.js';

const dbSchema = {
  localTracks,
  spotifyResolutions,
  guildSettings,
  savedPlaylists,
  savedPlaylistItems,
  playHistory,
};

export type AbelDb = BetterSQLite3Database<typeof dbSchema>;

export interface DatabaseContext {
  sqlite: Database.Database;
  db: AbelDb;
  close: () => void;
}

export function resolveDefaultMigrationsDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../drizzle'),
    path.resolve(currentDir, '../drizzle'),
    path.resolve(process.cwd(), 'drizzle'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new DatabaseError(
    `Could not locate drizzle migrations directory. Checked: ${candidates.join(', ')}`,
  );
}

export function runMigrations(
  sqlite: Database.Database,
  migrationsDir: string = resolveDefaultMigrationsDir(),
): string[] {
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS _abel_migrations (
        name TEXT PRIMARY KEY NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);

    const appliedRows = sqlite.prepare('SELECT name FROM _abel_migrations').all() as Array<{
      name: string;
    }>;
    const applied = new Set(appliedRows.map((row) => row.name));

    const files = fs
      .readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    const newlyApplied: string[] = [];
    const insertMigration = sqlite.prepare(
      'INSERT INTO _abel_migrations (name, applied_at) VALUES (?, ?)',
    );

    const applyBatch = sqlite.transaction((pendingFiles: string[]) => {
      for (const file of pendingFiles) {
        const sqlContent = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        sqlite.exec(sqlContent);
        insertMigration.run(file, Date.now());
        newlyApplied.push(file);
      }
    });

    const pending = files.filter((file) => !applied.has(file));
    if (pending.length > 0) {
      applyBatch(pending);
    }
    return newlyApplied;
  } catch (error: unknown) {
    throw new DatabaseError('Failed to execute SQLite migrations', error);
  }
}

export function openDatabase(
  dbPath: string,
  options: { migrate?: boolean; migrationsDir?: string } = {},
): DatabaseContext {
  try {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const sqlite = new Database(dbPath);
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('synchronous = NORMAL');

    if (options.migrate !== false) {
      runMigrations(sqlite, options.migrationsDir);
    }

    const db = drizzle(sqlite, { schema: dbSchema });

    const close = (): void => {
      if (!sqlite.open) return;
      try {
        if (dbPath !== ':memory:') {
          sqlite.pragma('wal_checkpoint(TRUNCATE)');
        }
      } finally {
        sqlite.close();
      }
    };

    return { sqlite, db, close };
  } catch (error: unknown) {
    if (error instanceof DatabaseError) {
      throw error;
    }
    throw new DatabaseError(`Failed to open SQLite database at ${dbPath}`, error);
  }
}
