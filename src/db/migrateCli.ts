import 'dotenv/config';
import path from 'node:path';
import { openDatabase, runMigrations } from './client.js';

function main(): void {
  const dbPath = path.resolve(process.env.DB_PATH?.trim() || './data/abel.db');
  const ctx = openDatabase(dbPath, { migrate: false });
  try {
    const applied = runMigrations(ctx.sqlite);
    if (applied.length === 0) {
      console.log(`Database up to date (${dbPath}).`);
    } else {
      console.log(`Applied ${applied.length} migration(s): ${applied.join(', ')}`);
    }
  } finally {
    ctx.close();
  }
}

main();
