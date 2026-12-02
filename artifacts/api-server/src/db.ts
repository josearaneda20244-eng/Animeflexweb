import pg from "pg";

const { Pool } = pg;

const connectionString =
  process.env.DATABASE_URL ||
  process.env.DATABASE_PRIVATE_URL ||
  process.env.DATABASE_PUBLIC_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRESQL_URL;

const isLocalhost = connectionString?.includes("localhost") || connectionString?.includes("127.0.0.1");

const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: connectionString && !isLocalhost ? { rejectUnauthorized: false } : false,
  // Conexiones inactivas que Railway corta no deben quedar colgadas
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
});

// Sin este listener, cuando Postgres corta una conexión inactiva, `pg` emite un
// evento "error" sin manejar y Node mata todo el proceso (la API se caía sola).
pool.on("error", (err) => {
  console.error("[db] conexión de Postgres perdida (se reconecta sola):", err?.message ?? err);
});

/**
 * La web comparte base de datos con la app. Si a la tabla `users` le faltan
 * columnas que usa la web (email_verified, bio, banner_preset…), el login
 * fallaba con "Error interno del servidor". Esto las crea si no existen
 * (idempotente, no borra ni modifica datos).
 */
export const userSchemaReady: Promise<void> = (async () => {
  if (!connectionString) {
    console.warn("[db] AVISO: No se detectó DATABASE_URL ni variables de PostgreSQL en Railway.");
    return;
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE users ADD COLUMN IF NOT EXISTS membership_tier TEXT DEFAULT 'free';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'user';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_profile_public BOOLEAN DEFAULT TRUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS banner_preset TEXT;
    `);
  } catch (err) {
    console.error("[db] no se pudo verificar el esquema de users:", (err as Error)?.message);
  }
})();

export default pool;
