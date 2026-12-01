// ==============================================================================
// Serviço de Gestão de Fornecedores por Tenant - AtendeAI / WarNat Tech
// Contatos cadastrados como fornecedores nunca são atendidos pela automação IA
// ==============================================================================

const { query } = require('../database/db');

/**
 * Normaliza telefone para dígitos canônicos (ex: 5531983525816)
 */
function normalizePhoneDigits(raw) {
  if (!raw) return '';
  let digits = String(raw).split('@')[0].replace(/\D/g, '');
  if (!digits) return '';
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith('55')) {
    digits = `55${digits}`;
  }
  return digits;
}

/**
 * Extrai DDD (2 dígitos) e últimos 8 dígitos para compatibilidade 8/9 dígitos no Brasil
 */
function extractBrazilCore(digits) {
  if (!digits) return { ddd: null, last8: null };
  const noDdi = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
  const ddd = noDdi.length >= 10 ? noDdi.slice(0, 2) : null;
  const last8 = digits.length >= 8 ? digits.slice(-8) : null;
  return { ddd, last8 };
}

/**
 * Verifica se dois números correspondem ao mesmo telefone WhatsApp
 */
function phonesMatch(a, b) {
  const da = normalizePhoneDigits(a);
  const db = normalizePhoneDigits(b);
  if (!da || !db) return false;
  if (da === db) return true;

  const ca = extractBrazilCore(da);
  const cb = extractBrazilCore(db);
  if (ca.ddd && cb.ddd && ca.ddd === cb.ddd && ca.last8 && cb.last8 && ca.last8 === cb.last8) {
    return true;
  }
  return false;
}

class SupplierService {
  /**
   * Busca fornecedor ativo pelo remoteJid ou telefone alternativo no tenant
   */
  async findActiveSupplier(tenantId, remoteJid, altPhoneOrJid = null) {
    if (!tenantId) return null;

    const candidates = [
      normalizePhoneDigits(remoteJid),
      normalizePhoneDigits(altPhoneOrJid)
    ].filter(Boolean);

    // Se vier como @lid sem altPhone, tenta consultar telefone real no customer_profiles
    if (remoteJid && String(remoteJid).includes('@lid')) {
      try {
        const cp = await query(
          `SELECT telefone FROM customer_profiles WHERE tenant_id = $1 AND remote_jid = $2 LIMIT 1`,
          [tenantId, remoteJid]
        );
        const cpDigits = normalizePhoneDigits(cp.rows[0]?.telefone);
        if (cpDigits && !candidates.includes(cpDigits)) {
          candidates.push(cpDigits);
        }
      } catch (e) {}
    }

    if (candidates.length === 0) return null;

    const res = await query(
      `SELECT id, nome, telefone, telefone_normalizado, empresa, categoria, ativo
       FROM tenant_suppliers
       WHERE tenant_id = $1 AND ativo = true`,
      [tenantId]
    );

    for (const sup of res.rows) {
      for (const cand of candidates) {
        if (phonesMatch(sup.telefone_normalizado || sup.telefone, cand)) {
          return sup;
        }
      }
    }
    return null;
  }

  /**
   * Sincroniza sessões existentes do contato fornecedor para modo manual sem automação
   */
  async muteMatchingSessions(tenantId, phoneRaw) {
    const digits = normalizePhoneDigits(phoneRaw);
    if (!tenantId || !digits) return 0;

    const sessRes = await query(
      `SELECT s.id, s.remote_jid, c.telefone as profile_phone
       FROM chat_sessions s
       LEFT JOIN customer_profiles c ON c.tenant_id = s.tenant_id AND c.remote_jid = s.remote_jid
       WHERE s.tenant_id = $1`,
      [tenantId]
    );

    const farFuture = new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000);
    let updated = 0;

    for (const s of sessRes.rows) {
      if (phonesMatch(s.remote_jid, digits) || (s.profile_phone && phonesMatch(s.profile_phone, digits))) {
        await query(
          `UPDATE chat_sessions
           SET status_atendimento = 'manual',
               etapa_funil = 'manual',
               paused_until = $1,
               pending_after_hours_followup = false,
               after_hours_last_user_msg = NULL,
               queued_at = NULL,
               last_interaction = now()
           WHERE id = $2 AND tenant_id = $3`,
          [farFuture, s.id, tenantId]
        );
        updated++;
      }
    }

    return updated;
  }
}

const supplierService = new SupplierService();
module.exports = supplierService;
module.exports.SupplierService = SupplierService;
module.exports.normalizePhoneDigits = normalizePhoneDigits;
module.exports.phonesMatch = phonesMatch;
