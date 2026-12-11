// ==============================================================================
// Pool Central de Conexão PostgreSQL + Fallback Automático SQLite Leve (sql.js)
// - Usa PostgreSQL externo quando disponível (Docker / Cloud DATABASE_URL)
// - Se o banco externo parar/expirar ou USE_EMBEDDED_DB=true, assume SQLite embutido (~49MB RAM)
// ==============================================================================

const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const { SqlitePgAdapter } = require('./sqlite-pg-adapter');

// Carregar .env se não estiver no process.env
const envPath = path.resolve(__dirname, '..', '.env');
const envMap = {};
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      envMap[trimmed.substring(0, eqIdx).trim()] = trimmed.substring(eqIdx + 1).trim();
    }
  });
}

const env = (k, def) => process.env[k] || envMap[k] || def;

const connectionString = env('DATABASE_CONNECTION_URI') || env('DATABASE_URL');
let poolConfig;

if (connectionString) {
  const isLocal = connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
  poolConfig = {
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 4500
  };
} else {
  poolConfig = {
    host: env('POSTGRES_HOST', '127.0.0.1'),
    port: Number(env('POSTGRES_PORT', '5432')),
    user: env('POSTGRES_USER', 'evolution_user'),
    password: env('POSTGRES_PASSWORD', 'sua_senha_forte_aqui'),
    database: env('POSTGRES_DB', 'evolution_db'),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 4500
  };
}

let pgPool = null;
let sqliteAdapter = null;
let activeMode = null; // 'postgres' | 'embedded-sqlite'
let initPromise = null;
let closed = false;

async function initEmbeddedSqlite(reason) {
  const dbPath = env('SQLITE_DB_PATH', path.resolve(__dirname, '..', 'data', 'warnat.sqlite'));
  const adapter = new SqlitePgAdapter(dbPath);
  await adapter.init();
  sqliteAdapter = adapter;
  activeMode = 'embedded-sqlite';
  console.warn(`⚠️ [Database] ${reason}. Banco Embutido SQLite (sql.js) ATIVO em "${dbPath}"!`);
}

async function ensureReady() {
  if (activeMode) return activeMode;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const forceEmbedded = String(env('USE_EMBEDDED_DB', '')).toLowerCase() === 'true';
    if (forceEmbedded) {
      await initEmbeddedSqlite('USE_EMBEDDED_DB=true configurado');
      return activeMode;
    }

    const candidatePool = new Pool(poolConfig);
    candidatePool.on('error', (err) => {
      console.error('[PostgreSQL Pool] Erro inesperado em cliente ocioso:', err.message);
    });

    try {
      await Promise.race([
        candidatePool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout ao conectar ao PostgreSQL externo')), 5000))
      ]);
      pgPool = candidatePool;
      activeMode = 'postgres';
      return activeMode;
    } catch (err) {
      await candidatePool.end().catch(() => {});
      await initEmbeddedSqlite(`PostgreSQL externo indisponível (${err.message})`);
      return activeMode;
    }
  })();

  return initPromise;
}

async function query(text, params) {
  const mode = await ensureReady();
  if (mode === 'postgres') {
    return pgPool.query(text, params);
  }
  return sqliteAdapter.query(text, params);
}

async function getClient() {
  const mode = await ensureReady();
  if (mode === 'postgres') {
    return pgPool.connect();
  }
  return sqliteAdapter.getClient();
}

const pool = {
  query: (text, params) => query(text, params),
  connect: () => getClient(),
  on: () => {},
  end: async () => {
    if (closed) return;
    closed = true;
    if (pgPool) {
      await pgPool.end().catch(() => {});
    }
    if (sqliteAdapter) {
      await sqliteAdapter.close().catch(() => {});
    }
  }
};

module.exports = {
  pool,
  query,
  getClient,
  ensureReady,
  getMode: () => activeMode || 'initializing'
};
