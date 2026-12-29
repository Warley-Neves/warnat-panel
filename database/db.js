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

function normalizeCloudConnectionString(rawUri) {
  try {
    const parsed = new URL(rawUri);
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (!isLocal) {
      // Compatibilidade total com Neon/Supabase/pg v8 (evita aviso sslmode e problemas de channel_binding)
      if (parsed.searchParams.has('channel_binding')) {
        parsed.searchParams.delete('channel_binding');
      }
      if (parsed.searchParams.has('sslmode') && !parsed.searchParams.has('uselibpqcompat')) {
        parsed.searchParams.set('uselibpqcompat', 'true');
      }
    }
    return parsed.toString();
  } catch {
    return rawUri;
  }
}

const rawConnectionString = env('DATABASE_CONNECTION_URI') || env('DATABASE_URL');
const connectionString = rawConnectionString ? normalizeCloudConnectionString(rawConnectionString) : null;
const isCloudPg = Boolean(
  connectionString &&
  !connectionString.includes('localhost') &&
  !connectionString.includes('127.0.0.1')
);
let poolConfig;

if (connectionString) {
  poolConfig = {
    connectionString,
    ssl: isCloudPg ? { rejectUnauthorized: false } : false,
    max: isCloudPg ? 8 : 10,
    idleTimeoutMillis: 25000,
    connectionTimeoutMillis: isCloudPg ? 15000 : 3000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000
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
    connectionTimeoutMillis: 2500
  };
}

let pgPool = null;
let sqliteAdapter = null;
let activeMode = null; // 'postgres' | 'embedded-sqlite'
let lastFallbackReason = null;
let initPromise = null;
let closed = false;

async function initEmbeddedSqlite(reason) {
  const dbPath = env('SQLITE_DB_PATH', path.resolve(__dirname, '..', 'data', 'warnat.sqlite'));
  const adapter = new SqlitePgAdapter(dbPath);
  await adapter.init();
  sqliteAdapter = adapter;
  activeMode = 'embedded-sqlite';
  lastFallbackReason = String(reason || 'PostgreSQL indisponível').replace(/postgresql:\/\/[^\s@]+@/gi, 'postgresql://***@');
  console.warn(`⚠️ [Database] ${lastFallbackReason}. Banco Embutido SQLite (sql.js) ATIVO em "${dbPath}"!`);
}

async function pingPostgresWithColdStartRetry(candidatePool) {
  const timeoutMs = isCloudPg ? 15000 : 3500;
  const maxAttempts = isCloudPg ? 2 : 1;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await Promise.race([
        candidatePool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout ao conectar ao PostgreSQL externo')), timeoutMs))
      ]);
      return;
    } catch (err) {
      lastErr = err;
      const transient = /timeout|ECONNRESET|ETIMEDOUT|Control plane|starting|terminating connection/i.test(err.message || '');
      if (attempt < maxAttempts && transient) {
        console.log(`[Database] Aguardando despertar do banco PostgreSQL na nuvem (tentativa ${attempt}/${maxAttempts})...`);
        await new Promise(r => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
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
      await pingPostgresWithColdStartRetry(candidatePool);
      pgPool = candidatePool;
      activeMode = 'postgres';
      if (isCloudPg) {
        console.log('🐘 [Database] Conectado ao PostgreSQL externo na nuvem com suporte a Scale-to-Zero (Neon/SSL).');
      }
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
  getMode: () => activeMode || 'initializing',
  getFallbackReason: () => lastFallbackReason
};
