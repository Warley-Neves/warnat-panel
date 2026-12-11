// ==============================================================================
// Pool Central de Conexão PostgreSQL + Fallback Automático Embutido (PGlite)
// - Usa PostgreSQL externo quando disponível (Docker / Cloud DATABASE_URL)
// - Se o banco externo parar/expirar ou USE_EMBEDDED_DB=true, assume PGlite local
// ==============================================================================

const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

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
let pgliteInstance = null;
let activeMode = null; // 'postgres' | 'embedded-pglite'
let initPromise = null;
let closed = false;

// Mutex assíncrono para serializar transações e consultas no PGlite sem colisão
let pgliteQueue = Promise.resolve();
function acquirePgliteLock() {
  let releaseFn;
  const next = new Promise(resolve => {
    releaseFn = resolve;
  });
  const waitPrev = pgliteQueue;
  pgliteQueue = pgliteQueue.then(() => next);
  return waitPrev.then(() => {
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseFn();
      }
    };
  });
}

function sanitizeDdlForPglite(sql) {
  return String(sql)
    .replace(/^\s*CREATE EXTENSION\s+IF NOT EXISTS\s+"(?:uuid-ossp|pgcrypto)";\s*$/gmi, '');
}

async function execPgliteRaw(text, params) {
  const hasParams = Array.isArray(params) && params.length > 0;
  const cleanSql = String(text || '');

  // Comandos multi-statement / DDL complexo (ex: schema.sql) usam pg.exec()
  if (!hasParams && (cleanSql.includes('DO $$') || (cleanSql.match(/;/g) || []).length > 1)) {
    await pgliteInstance.exec(sanitizeDdlForPglite(cleanSql));
    return { rows: [], rowCount: 0 };
  }

  const cleanParams = hasParams ? params.map(v => (v === undefined ? null : v)) : undefined;
  const res = await pgliteInstance.query(cleanSql, cleanParams);
  const rows = res?.rows || [];
  const rowCount = res?.rowCount !== undefined
    ? res.rowCount
    : (res?.affectedRows !== undefined && !/^\s*(SELECT|WITH)\b/i.test(cleanSql) ? res.affectedRows : rows.length);
  return { rows, rowCount };
}

async function initEmbeddedPglite(reason) {
  const { PGlite } = require('@electric-sql/pglite');
  const dataDir = env('PGLITE_DATA_DIR', path.resolve(__dirname, '..', 'data', 'pglite'));
  fs.mkdirSync(dataDir, { recursive: true });
  pgliteInstance = new PGlite(dataDir);
  await pgliteInstance.waitReady;
  activeMode = 'embedded-pglite';
  console.warn(`⚠️ [Database] ${reason}. Modo PostgreSQL Embutido (PGlite) ATIVO em "${dataDir}"!`);
}

async function ensureReady() {
  if (activeMode) return activeMode;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const forceEmbedded = String(env('USE_EMBEDDED_DB', '')).toLowerCase() === 'true';
    if (forceEmbedded) {
      await initEmbeddedPglite('USE_EMBEDDED_DB=true configurado');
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
      await initEmbeddedPglite(`PostgreSQL externo indisponível (${err.message})`);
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

  const release = await acquirePgliteLock();
  try {
    return await execPgliteRaw(text, params);
  } finally {
    release();
  }
}

async function getClient() {
  const mode = await ensureReady();
  if (mode === 'postgres') {
    return pgPool.connect();
  }

  const releaseLock = await acquirePgliteLock();
  let released = false;
  return {
    query: (text, params) => execPgliteRaw(text, params),
    release: () => {
      if (!released) {
        released = true;
        releaseLock();
      }
    }
  };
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
    if (pgliteInstance) {
      await pgliteInstance.close().catch(() => {});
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
