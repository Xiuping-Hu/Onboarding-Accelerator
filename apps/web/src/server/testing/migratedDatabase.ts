import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { vector } from '@electric-sql/pglite/vector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const migrations = new URL('../../../../../prisma/migrations/', import.meta.url);

/** Test-only, ephemeral database. Never reads DATABASE_URL or writes to an installed server. */
export async function withMigratedDatabase<T>(
  run: (connectionString: string) => Promise<T>,
): Promise<T> {
  const db = await PGlite.create({ extensions: { pgcrypto, vector } });
  try {
    // Keep Prisma UTC timestamps and SQL current_timestamp comparable on non-UTC hosts.
    await db.exec("set time zone 'UTC'");
    const directories = (await readdir(migrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    if (!directories.length) throw new Error('No Prisma migrations found');
    for (const name of directories) {
      const sql = await readFile(new URL(name + '/migration.sql', migrations), 'utf8');
      await db.exec(sql);
    }
    // Prisma can open another connection immediately after a transaction.
    const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 2 });
    await server.start();
    try {
      return await run('postgresql://postgres:postgres@' + server.getServerConn() + '/postgres');
    } finally {
      await server.stop();
    }
  } finally {
    await db.close();
  }
}
