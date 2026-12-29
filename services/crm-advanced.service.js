// ==============================================================================
// Serviço Nativo CRM Avançado, Perdas, Instalações e Fornecedores/Preços
// Multi-Tenant SaaS - AtendeAI / WarNat Tech
// ==============================================================================

const { query, getClient } = require('../database/db');
const { normalizePhoneDigits, phonesMatch } = require('./supplier.service');

// Trava estrita de segurança para testes automatizados / sandbox WhatsApp
const ALLOWED_TEST_WHATSAPP_DIGITS = '5531983579692';
const ALLOWED_TEST_WHATSAPP_SHORT = '31983579692';

const LOSS_REASONS = [
  'Preço / Orçamento alto',
  'Fechou com concorrente',
  'Parou de responder / Sumiu',
  'Projeto adiado / Sem urgência',
  'Fora da área de atendimento',
  'Fora do perfil (buscava kit básico barato)',
  'Condição de pagamento',
  'Outro'
];

const LEAD_ORIGINS = [
  'WhatsApp Automático',
  'Google Meu Negócio',
  'Prospecção Ativa',
  'Site',
  'Indicação',
  'Manual'
];

const INSTALLATION_SERVICE_TYPES = [
  'Instalação CFTV IP',
  'Instalação CFTV HD',
  'Resgate/Revitalização',
  'Cabeamento/Rede',
  'Combo CFTV + Rede',
  'Controle de Acesso',
  'Manutenção Corretiva',
  'Outro'
];

const INSTALLATION_STATUSES = ['agendada', 'em_andamento', 'concluida', 'cancelada'];
const EQUIPMENT_BILLING_MODES = ['Faturamento Direto', 'Fornecido pela Empresa'];

const DEFAULT_MATERIAL_CATEGORIES = [
  { name: 'Câmeras IP', slug: 'cameras-ip', sort_order: 1 },
  { name: 'NVR / DVR', slug: 'nvr-dvr', sort_order: 2 },
  { name: 'HDs CFTV', slug: 'hds-cftv', sort_order: 3 },
  { name: 'Cabos de Rede (Cat5e/Cat6 100% Cobre)', slug: 'cabos-rede', sort_order: 4 },
  { name: 'Switches PoE', slug: 'switches-poe', sort_order: 5 },
  { name: 'Racks e Nobreaks', slug: 'racks-nobreaks', sort_order: 6 },
  { name: 'Eletrodutos e Infraestrutura', slug: 'eletrodutos-infra', sort_order: 7 },
  { name: 'Conectores e Consumíveis', slug: 'conectores-consumiveis', sort_order: 8 },
  { name: 'Controle de Acesso', slug: 'controle-acesso', sort_order: 9 },
  { name: 'Mão de Obra / Parceiro de Infraestrutura', slug: 'mao-de-obra-parceiro', sort_order: 10 }
];

const VALID_FUNNEL_STAGES = new Set([
  'novo',
  'qualificacao',
  'manual',
  'agendado',
  'proposta',
  'negociacao',
  'ganho',
  'instalacao',
  'validacao',
  'pos_venda',
  'concluido',
  'perdido'
]);

/**
 * Helper único de normalização e variações de telefone BR (8/9 dígitos + JIDs)
 */
function buildBrPhoneVariants(raw) {
  const norm = normalizePhoneDigits(raw);
  if (!norm) return [];
  const variants = new Set([norm]);
  const m = norm.match(/^55(\d{2})(9?)(\d{8})$/);
  if (m) {
    const [, ddd, nine, core] = m;
    variants.add(nine ? `55${ddd}${core}` : `55${ddd}9${core}`);
    variants.add(`${ddd}${nine || ''}${core}`);
    variants.add(nine ? `${ddd}${core}` : `${ddd}9${core}`);
  }
  return Array.from(variants);
}

function buildBrJidCandidates(rawOrJid) {
  const str = String(rawOrJid || '').trim();
  if (!str) return [];
  if (str.includes('@lid')) return [str];
  const norm = normalizePhoneDigits(str);
  if (!norm) return [str];
  const list = [`${norm}@s.whatsapp.net`];
  const m = norm.match(/^55(\d{2})(9?)(\d{8})$/);
  if (m) {
    const [, ddd, nine, core] = m;
    const alt = nine ? `55${ddd}${core}@s.whatsapp.net` : `55${ddd}9${core}@s.whatsapp.net`;
    if (!list.includes(alt)) list.push(alt);
  }
  if (str.includes('@') && !list.includes(str)) {
    list.unshift(str);
  }
  return list;
}

function isAllowedTestWhatsAppPhone(raw) {
  const norm = normalizePhoneDigits(raw);
  if (!norm) return false;
  return phonesMatch(norm, ALLOWED_TEST_WHATSAPP_DIGITS) || phonesMatch(norm, ALLOWED_TEST_WHATSAPP_SHORT);
}

function validateCnpj(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(digits)) return false;

  const calcDigit = (base, weights) => {
    let sum = 0;
    for (let i = 0; i < weights.length; i++) {
      sum += Number(base[i]) * weights[i];
    }
    const mod = sum % 11;
    return mod < 2 ? 0 : 11 - mod;
  };

  const d1 = calcDigit(digits.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  if (d1 !== Number(digits[12])) return false;
  const d2 = calcDigit(digits.slice(0, 13), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d2 === Number(digits[13]);
}

function validateCpf(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(digits[i]) * (10 - i);
  let d1 = (sum * 10) % 11;
  if (d1 === 10) d1 = 0;
  if (d1 !== Number(digits[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(digits[i]) * (11 - i);
  let d2 = (sum * 10) % 11;
  if (d2 === 10) d2 = 0;
  return d2 === Number(digits[10]);
}

function validateCpfCnpj(raw) {
  if (!raw || !String(raw).trim()) return { valid: true, formatted: null, type: null };
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 11) {
    if (!validateCpf(digits)) return { valid: false, error: 'CPF inválido.' };
    return {
      valid: true,
      type: 'cpf',
      digits,
      formatted: `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`
    };
  }
  if (digits.length === 14) {
    if (!validateCnpj(digits)) return { valid: false, error: 'CNPJ inválido.' };
    return {
      valid: true,
      type: 'cnpj',
      digits,
      formatted: `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`
    };
  }
  return { valid: false, error: 'CPF deve ter 11 dígitos e CNPJ deve ter 14 dígitos.' };
}

function safeParseDate(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    // Interpreta datas YYYY-MM-DD ao meio-dia de Brasília para nunca deslocar o dia por fuso
    const d = new Date(`${str}T12:00:00-03:00`);
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function addDaysUtcSafe(dateInput, days) {
  const d = safeParseDate(dateInput);
  if (!d) return null;
  return new Date(d.getTime() + days * 86400000);
}

function addMonthsUtcSafe(dateInput, months) {
  const d = safeParseDate(dateInput);
  if (!d) return null;
  const out = new Date(d.getTime());
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
}

/**
 * Calcula tempo exato desde o último contato + semáforo (verde < 24h, amarelo 1-3d, vermelho > 3d)
 */
function calculateContactAge(lastContactAt, referenceNow = new Date()) {
  const ref = safeParseDate(referenceNow) || new Date();
  const target = safeParseDate(lastContactAt);
  if (!target) {
    return {
      minutes: 0,
      hours: 0,
      days: 0,
      label: 'Sem contato registrado',
      level: 'yellow',
      isCritical: false
    };
  }
  const diffMs = Math.max(0, ref.getTime() - target.getTime());
  const minutes = Math.floor(diffMs / 60000);
  const hours = Math.floor(diffMs / 3600000);
  const days = Math.floor(diffMs / 86400000);

  let label;
  if (minutes < 1) label = 'Agora mesmo';
  else if (minutes < 60) label = `Há ${minutes} min`;
  else if (hours < 24) label = `Há ${hours}h`;
  else if (days === 1) label = 'Há 1 dia';
  else label = `Há ${days} dias`;

  let level = 'green';
  if (hours >= 24 && days <= 3) level = 'yellow';
  if (days > 3) level = 'red';

  return {
    minutes,
    hours,
    days,
    label,
    level,
    isCritical: days > 3
  };
}

/**
 * Calcula idade dinâmica precisa de uma instalação (dias, meses e anos) + garantias
 */
function calculateInstallationAge(installedAt, referenceNow = new Date()) {
  const ref = safeParseDate(referenceNow) || new Date();
  const start = safeParseDate(installedAt);
  if (!start) {
    return {
      totalDays: 0,
      years: 0,
      months: 0,
      days: 0,
      label: 'Data não definida'
    };
  }
  const diffMs = ref.getTime() - start.getTime();
  if (diffMs < 0) {
    const daysFuture = Math.ceil(Math.abs(diffMs) / 86400000);
    return {
      totalDays: -daysFuture,
      years: 0,
      months: 0,
      days: 0,
      label: `Agendada para daqui a ${daysFuture} dia${daysFuture === 1 ? '' : 's'}`
    };
  }

  const totalDays = Math.floor(diffMs / 86400000);
  if (totalDays === 0) {
    return { totalDays: 0, years: 0, months: 0, days: 0, label: 'Concluída hoje' };
  }

  // Cálculo calendário aproximado consistente em America/Sao_Paulo
  const toSpYmd = (dt) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(dt);
    const get = t => parseInt(parts.find(p => p.type === t)?.value || '0', 10);
    return { y: get('year'), m: get('month'), d: get('day') };
  };

  const s = toSpYmd(start);
  const e = toSpYmd(ref);
  let years = e.y - s.y;
  let months = e.m - s.m;
  let days = e.d - s.d;

  if (days < 0) {
    months -= 1;
    const prevMonthLastDay = new Date(Date.UTC(e.y, e.m - 1, 0)).getUTCDate();
    days += prevMonthLastDay;
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years < 0) {
    return { totalDays, years: 0, months: 0, days: totalDays, label: `Há ${totalDays} dia${totalDays === 1 ? '' : 's'}` };
  }

  const parts = [];
  if (years > 0) parts.push(`${years} ${years === 1 ? 'ano' : 'anos'}`);
  if (months > 0) parts.push(`${months} ${months === 1 ? 'mês' : 'meses'}`);
  if (years === 0 && days > 0) parts.push(`${days} ${days === 1 ? 'dia' : 'dias'}`);

  const label = parts.length === 0
    ? 'Concluída hoje'
    : `Há ${parts.join(' e ')}`;

  return { totalDays, years, months, days, label };
}

function slugifyCategory(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'categoria';
}

function clampRating(val, fallback = 4.0) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(5, Number(num.toFixed(2))));
}

function nonNegativeNumber(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Number(num.toFixed(2));
}

class CrmAdvancedService {
  /**
   * Garante categorias padrão de materiais para o tenant de forma idempotente
   */
  async ensureDefaultMaterialCategories(tenantId) {
    if (!tenantId) return [];
    const existing = await query(
      `SELECT id, name, slug, sort_order, is_default FROM material_categories WHERE tenant_id = $1 ORDER BY sort_order ASC, name ASC`,
      [tenantId]
    );
    if (existing.rowCount === 0) {
      for (const cat of DEFAULT_MATERIAL_CATEGORIES) {
        await query(
          `INSERT INTO material_categories (tenant_id, name, slug, sort_order, is_default)
           VALUES ($1, $2, $3, $4, true)
           ON CONFLICT (tenant_id, slug) DO NOTHING`,
          [tenantId, cat.name, cat.slug, cat.sort_order]
        );
      }
      const after = await query(
        `SELECT id, name, slug, sort_order, is_default FROM material_categories WHERE tenant_id = $1 ORDER BY sort_order ASC, name ASC`,
        [tenantId]
      );
      return after.rows;
    }
    return existing.rows;
  }

  /**
   * Registra atividade na timeline unificada do lead
   */
  async logActivity(dbClientOrQuery, { tenantId, sessionId, userId = null, activityType, channel = 'crm', title, description = null, metadata = {} }) {
    const exec = typeof dbClientOrQuery === 'function' ? dbClientOrQuery : (sql, params) => dbClientOrQuery.query(sql, params);
    await exec(
      `INSERT INTO lead_activities (tenant_id, session_id, user_id, activity_type, channel, title, description, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        tenantId,
        sessionId,
        userId || null,
        String(activityType || 'note').slice(0, 50),
        String(channel || 'crm').slice(0, 30),
        String(title || 'Interação registrada').slice(0, 200),
        description ? String(description) : null,
        JSON.stringify(metadata || {})
      ]
    );
  }

  /**
   * Registra perda obrigatória de um lead em transação atômica preservando histórico múltiplo
   */
  async markLeadLost({ tenantId, sessionId, userId = null, loss_reason, loss_details, competitor_name = null, reactivate_at = null }) {
    const reason = String(loss_reason || '').trim();
    const details = String(loss_details || '').trim();
    if (!reason) {
      return { ok: false, status: 400, error: 'Selecione o motivo da perda.' };
    }
    if (!details) {
      return { ok: false, status: 400, error: 'Descreva o motivo detalhado da perda antes de mover o lead para Perdido.' };
    }

    let reactivateDate = null;
    if (reactivate_at) {
      reactivateDate = safeParseDate(reactivate_at);
      if (!reactivateDate) {
        return { ok: false, status: 400, error: 'Data de reativação inválida.' };
      }
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      const sessRes = await client.query(
        `SELECT id, etapa_funil, valor_estimado, lifecycle_status FROM chat_sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );
      if (sessRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Lead não encontrado neste tenant.' };
      }
      const session = sessRes.rows[0];
      const lostFromStage = session.etapa_funil || 'novo';
      const lostValue = session.valor_estimado !== null && session.valor_estimado !== undefined ? Number(session.valor_estimado) : null;

      const lossIns = await client.query(
        `INSERT INTO lead_losses (
           tenant_id, session_id, loss_reason, loss_details, competitor_name, lost_from_stage, lost_value, lost_at, reactivate_at, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9)
         RETURNING *`,
        [
          tenantId,
          sessionId,
          reason.slice(0, 120),
          details,
          competitor_name ? String(competitor_name).trim().slice(0, 150) : null,
          lostFromStage,
          lostValue,
          reactivateDate ? reactivateDate.toISOString() : null,
          userId || null
        ]
      );

      await client.query(
        `UPDATE chat_sessions
         SET etapa_funil = 'perdido',
             lifecycle_status = 'perdido',
             motivo_perda = $1,
             lost_at = now(),
             lost_returned_contact = false,
             closed_at = now(),
             locked_by = NULL,
             locked_at = NULL,
             pending_after_hours_followup = false,
             after_hours_last_user_msg = NULL,
             last_contact_at = GREATEST(COALESCE(last_contact_at, last_interaction, created_at), now()),
             last_interaction = now()
         WHERE id = $2 AND tenant_id = $3`,
        [reason.slice(0, 120), sessionId, tenantId]
      );

      await client.query(
        `UPDATE crm_followups
         SET status = 'cancelado_perda', cancelado_em = now(), motivo_cancelamento = $1
         WHERE session_id = $2 AND tenant_id = $3 AND status = 'pendente'`,
        [`Lead perdido: ${reason.slice(0, 80)}`, sessionId, tenantId]
      );

      await this.logActivity(client, {
        tenantId,
        sessionId,
        userId,
        activityType: 'loss',
        channel: 'crm',
        title: `Lead marcado como Perdido: ${reason}`,
        description: details,
        metadata: {
          loss_id: lossIns.rows[0].id,
          loss_reason: reason,
          competitor_name: competitor_name || null,
          lost_from_stage: lostFromStage,
          lost_value: lostValue,
          reactivate_at: reactivateDate ? reactivateDate.toISOString() : null
        }
      });

      await client.query(
        `INSERT INTO ticket_audit_events (session_id, tenant_id, user_id, tipo_evento, descricao, metadados)
         VALUES ($1, $2, $3, 'status_alterado', $4, $5)`,
        [sessionId, tenantId, userId, `Lead marcado como Perdido (${reason})`, JSON.stringify({ etapa_funil: 'perdido', loss_reason: reason })]
      );

      await client.query('COMMIT');
      return { ok: true, loss: lossIns.rows[0] };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Reativa lead perdido preservando integralmente o histórico anterior em lead_losses
   */
  async reactivateLead({ tenantId, sessionId, userId = null, target_stage = 'qualificacao', notes = null }) {
    const nextStage = VALID_FUNNEL_STAGES.has(target_stage) && target_stage !== 'perdido' ? target_stage : 'qualificacao';
    const isManualTarget = nextStage === 'manual';

    const client = await getClient();
    try {
      await client.query('BEGIN');

      const sessRes = await client.query(
        `SELECT id, client_name, etapa_funil, lifecycle_status FROM chat_sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );
      if (sessRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Lead não encontrado neste tenant.' };
      }

      // Marca a última perda aberta com data de reativação sem apagar o registro
      await client.query(
        `UPDATE lead_losses
         SET reactivated_at = now()
         WHERE session_id = $1 AND tenant_id = $2 AND reactivated_at IS NULL`,
        [sessionId, tenantId]
      );

      await client.query(
        `UPDATE chat_sessions
         SET etapa_funil = $1,
             lifecycle_status = 'reativado',
             lost_returned_contact = false,
             closed_at = NULL,
             status_atendimento = CASE WHEN $2::boolean THEN 'manual' ELSE 'ia_ativa' END,
             paused_until = CASE WHEN $2::boolean THEN paused_until ELSE NULL END,
             last_contact_at = now(),
             last_interaction = now()
         WHERE id = $3 AND tenant_id = $4`,
        [nextStage, isManualTarget, sessionId, tenantId]
      );

      await this.logActivity(client, {
        tenantId,
        sessionId,
        userId,
        activityType: 'reactivation',
        channel: 'crm',
        title: `Lead reativado no funil (Etapa: ${nextStage})`,
        description: notes ? String(notes).trim() : 'Histórico anterior de perdas preservado.',
        metadata: { target_stage: nextStage }
      });

      await client.query('COMMIT');
      return { ok: true, target_stage: nextStage };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Registra contato/atividade manual e atualiza last_contact_at atomicamente
   */
  async registerManualActivity({ tenantId, sessionId, userId = null, activity_type = 'note', channel = 'crm', title, description = null, update_contact_timestamp = true, next_followup_at = undefined }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      return { ok: false, status: 400, error: 'Título da atividade é obrigatório.' };
    }

    let nextFollowupIso = undefined;
    if (next_followup_at !== undefined) {
      if (next_followup_at === null || next_followup_at === '') {
        nextFollowupIso = null;
      } else {
        const d = safeParseDate(next_followup_at);
        if (!d) return { ok: false, status: 400, error: 'Data de próximo follow-up inválida.' };
        nextFollowupIso = d.toISOString();
      }
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      const check = await client.query(`SELECT id FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
      if (check.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Lead não encontrado neste tenant.' };
      }

      await this.logActivity(client, {
        tenantId,
        sessionId,
        userId,
        activityType: activity_type,
        channel,
        title: cleanTitle,
        description
      });

      if (update_contact_timestamp || nextFollowupIso !== undefined) {
        const setParts = [];
        const params = [];
        let idx = 1;

        if (update_contact_timestamp) {
          setParts.push(`last_outbound_at = now()`);
          setParts.push(`last_contact_at = now()`);
          setParts.push(`last_interaction = now()`);
        }
        if (nextFollowupIso !== undefined) {
          setParts.push(`next_followup_at = $${idx++}`);
          params.push(nextFollowupIso);
        }
        params.push(sessionId, tenantId);
        await client.query(
          `UPDATE chat_sessions SET ${setParts.join(', ')} WHERE id = $${idx++} AND tenant_id = $${idx}`,
          params
        );
      }

      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Retorna Ficha 360° completa de um lead/cliente
   */
  async getLead360(tenantId, sessionId) {
    const leadRes = await query(
      `SELECT s.*,
              c.nome as customer_nome, c.telefone as customer_telefone, c.endereco_completo as customer_endereco,
              c.perfil_resumo as customer_resumo, c.metadados as customer_metadados,
              u.nome as atendente_nome, ru.nome as responsavel_nome
       FROM chat_sessions s
       LEFT JOIN customer_profiles c ON c.tenant_id = s.tenant_id AND c.remote_jid = s.remote_jid
       LEFT JOIN users u ON u.id = s.atendente_id
       LEFT JOIN users ru ON ru.id = s.responsavel_id
       WHERE s.id = $1 AND s.tenant_id = $2`,
      [sessionId, tenantId]
    );
    if (leadRes.rowCount === 0) return null;
    const lead = leadRes.rows[0];
    const refContact = lead.last_contact_at || lead.last_interaction || lead.created_at;
    lead.contact_age = calculateContactAge(refContact);

    const [activitiesRes, lossesRes, installsRes, apptsRes, proposalsRes, followupsRes, quotesRes, genPropsRes, finTxRes, notasRes] = await Promise.all([
      query(
        `SELECT a.*, u.nome as user_nome
         FROM lead_activities a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.tenant_id = $1 AND a.session_id = $2
         ORDER BY a.created_at DESC LIMIT 100`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT l.*, u.nome as created_by_nome
         FROM lead_losses l
         LEFT JOIN users u ON u.id = l.created_by
         WHERE l.tenant_id = $1 AND l.session_id = $2
         ORDER BY l.lost_at DESC`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT * FROM installations
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY COALESCE(installed_at, created_at) DESC`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT * FROM appointments
         WHERE tenant_id = $1 AND remote_jid = $2
         ORDER BY data_agendada DESC LIMIT 20`,
        [tenantId, lead.remote_jid]
      ),
      query(
        `SELECT * FROM crm_proposals
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY created_at DESC LIMIT 20`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT * FROM crm_followups
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY data_prevista DESC LIMIT 20`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT * FROM quotes
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY created_at DESC LIMIT 30`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT id, quote_id, version, title, docx_filename, pdf_filename, render_engine, sent_via_whatsapp, sent_whatsapp_at, created_at
         FROM generated_proposals
         WHERE tenant_id = $1 AND session_id = $2
         ORDER BY created_at DESC LIMIT 30`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT t.*, a.name as account_name, c.name as category_name
         FROM financial_transactions t
         LEFT JOIN financial_accounts a ON a.id = t.account_id
         LEFT JOIN financial_categories c ON c.id = t.category_id
         WHERE t.tenant_id = $1 AND t.session_id = $2 AND t.status != 'cancelado'
         ORDER BY t.due_date DESC LIMIT 50`,
        [tenantId, sessionId]
      ),
      query(
        `SELECT id, tipo_nota, serie, numero, valor_liquido, status, data_competencia, enviada_whatsapp, autorizada_em
         FROM notas_fiscais
         WHERE tenant_id = $1 AND cliente_id = $2
         ORDER BY created_at DESC LIMIT 30`,
        [tenantId, sessionId]
      )
    ]);

    const finTx = finTxRes.rows || [];
    const totalReceivedCents = finTx.filter(t => !t.is_transfer && t.type === 'income' && t.status === 'liquidado').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
    const totalPendingCents = finTx.filter(t => !t.is_transfer && t.type === 'income' && t.status === 'pendente').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
    const totalOverdueCents = finTx.filter(t => !t.is_transfer && t.type === 'income' && t.status === 'atrasado').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
    const totalCostPaidCents = finTx.filter(t => !t.is_transfer && t.type === 'expense' && t.status === 'liquidado').reduce((s, t) => s + Number(t.amount_cents || 0), 0);

    const installations = installsRes.rows.map(inst => this.enrichInstallationRow(inst));

    return {
      lead,
      activities: activitiesRes.rows,
      losses: lossesRes.rows,
      installations,
      appointments: apptsRes.rows,
      proposals: proposalsRes.rows,
      followups: followupsRes.rows,
      quotes: quotesRes.rows,
      generated_proposals: genPropsRes.rows,
      notas_fiscais: notasRes.rows,
      financial_transactions: finTx,
      financial_summary: {
        total_received_cents: totalReceivedCents,
        total_pending_cents: totalPendingCents,
        total_overdue_cents: totalOverdueCents,
        total_cost_paid_cents: totalCostPaidCents,
        real_profit_cents: totalReceivedCents - totalCostPaidCents
      }
    };
  }

  enrichInstallationRow(inst, referenceNow = new Date()) {
    const ref = safeParseDate(referenceNow) || new Date();
    const age = calculateInstallationAge(inst.installed_at || inst.created_at, ref);
    const svcWarranty = safeParseDate(inst.service_warranty_until);
    const eqWarranty = safeParseDate(inst.equipment_warranty_until);
    const nextPrev = safeParseDate(inst.next_preventive_at);

    const svcWarrantyStatus = !svcWarranty ? 'indefinida' : (svcWarranty.getTime() >= ref.getTime() ? 'ativa' : 'expirada');
    const eqWarrantyStatus = !eqWarranty ? 'indefinida' : (eqWarranty.getTime() >= ref.getTime() ? 'ativa' : 'expirada');
    const preventiveDue = Boolean(nextPrev && nextPrev.getTime() <= addDaysUtcSafe(ref, 15).getTime());
    const suggestSlaOffer = Boolean(
      inst.status === 'concluida' &&
      !inst.has_sla_contract &&
      age.totalDays >= 30
    );

    return {
      ...inst,
      installation_age: age,
      service_warranty_status: svcWarrantyStatus,
      equipment_warranty_status: eqWarrantyStatus,
      preventive_due: preventiveDue,
      suggest_sla_offer: suggestSlaOffer
    };
  }

  async createInstallation({ tenantId, userId = null, payload }) {
    const title = String(payload.title || '').trim();
    const serviceType = String(payload.service_type || '').trim() || 'Instalação CFTV IP';
    const status = INSTALLATION_STATUSES.includes(payload.status) ? payload.status : 'concluida';
    const billingMode = EQUIPMENT_BILLING_MODES.includes(payload.equipment_billing_mode)
      ? payload.equipment_billing_mode
      : 'Faturamento Direto';

    if (!title) {
      return { ok: false, status: 400, error: 'Título/descrição do projeto da instalação é obrigatório.' };
    }

    const installedAtDate = payload.installed_at ? safeParseDate(payload.installed_at) : (status === 'concluida' ? new Date() : null);
    if (payload.installed_at && !installedAtDate) {
      return { ok: false, status: 400, error: 'Data de instalação inválida.' };
    }

    const baseWarrantyDate = installedAtDate || new Date();
    const serviceWarrantyUntil = payload.service_warranty_until
      ? safeParseDate(payload.service_warranty_until)
      : addDaysUtcSafe(baseWarrantyDate, 90);
    const equipmentWarrantyUntil = payload.equipment_warranty_until
      ? safeParseDate(payload.equipment_warranty_until)
      : addMonthsUtcSafe(baseWarrantyDate, 12);

    const nextPrev = payload.next_preventive_at ? safeParseDate(payload.next_preventive_at) : null;
    if (payload.next_preventive_at && !nextPrev) {
      return { ok: false, status: 400, error: 'Data da próxima preventiva inválida.' };
    }

    const serviceValue = payload.service_value !== undefined && payload.service_value !== null && payload.service_value !== ''
      ? nonNegativeNumber(payload.service_value)
      : null;
    if (payload.service_value !== undefined && payload.service_value !== null && payload.service_value !== '' && serviceValue === null) {
      return { ok: false, status: 400, error: 'Valor da instalação deve ser maior ou igual a zero.' };
    }

    const slaMonthlyValue = payload.sla_monthly_value !== undefined && payload.sla_monthly_value !== null && payload.sla_monthly_value !== ''
      ? nonNegativeNumber(payload.sla_monthly_value)
      : null;
    if (payload.sla_monthly_value !== undefined && payload.sla_monthly_value !== null && payload.sla_monthly_value !== '' && slaMonthlyValue === null) {
      return { ok: false, status: 400, error: 'Valor mensal de SLA deve ser maior ou igual a zero.' };
    }

    const hasSla = Boolean(payload.has_sla_contract);
    const sessionId = payload.session_id || null;
    let customerId = payload.customer_id || null;

    const client = await getClient();
    try {
      await client.query('BEGIN');

      if (sessionId) {
        const sRes = await client.query(
          `SELECT s.id, s.remote_jid, c.id as customer_id
           FROM chat_sessions s
           LEFT JOIN customer_profiles c ON c.tenant_id = s.tenant_id AND c.remote_jid = s.remote_jid
           WHERE s.id = $1 AND s.tenant_id = $2`,
          [sessionId, tenantId]
        );
        if (sRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return { ok: false, status: 404, error: 'Lead/cliente informado não pertence a este tenant.' };
        }
        if (!customerId) customerId = sRes.rows[0].customer_id || null;
      }

      const insRes = await client.query(
        `INSERT INTO installations (
           tenant_id, session_id, customer_id, title, service_type, installed_at, status,
           equipment_summary, service_value, equipment_billing_mode,
           service_warranty_until, equipment_warranty_until,
           has_sla_contract, sla_monthly_value, next_preventive_at, technical_notes, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING *`,
        [
          tenantId,
          sessionId,
          customerId,
          title,
          serviceType,
          installedAtDate ? installedAtDate.toISOString() : null,
          status,
          payload.equipment_summary ? String(payload.equipment_summary).trim() : null,
          serviceValue,
          billingMode,
          serviceWarrantyUntil ? serviceWarrantyUntil.toISOString() : null,
          equipmentWarrantyUntil ? equipmentWarrantyUntil.toISOString() : null,
          hasSla,
          slaMonthlyValue,
          nextPrev ? nextPrev.toISOString() : null,
          payload.technical_notes ? String(payload.technical_notes).trim() : null,
          userId || null
        ]
      );

      if (sessionId) {
        const nextStage = status === 'concluida' ? 'pos_venda' : (status === 'em_andamento' ? 'instalacao' : 'ganho');
        await client.query(
          `UPDATE chat_sessions
           SET lifecycle_status = 'ganho',
               etapa_funil = CASE WHEN etapa_funil IN ('novo', 'qualificacao', 'agendado', 'proposta', 'negociacao', 'ganho') THEN $1 ELSE etapa_funil END,
               last_contact_at = now(),
               last_interaction = now()
           WHERE id = $2 AND tenant_id = $3`,
          [nextStage, sessionId, tenantId]
        );

        await this.logActivity(client, {
          tenantId,
          sessionId,
          userId,
          activityType: 'installation',
          channel: 'crm',
          title: `Instalação registrada: ${title}`,
          description: `${serviceType} (${status})`,
          metadata: { installation_id: insRes.rows[0].id, service_value: serviceValue, has_sla_contract: hasSla }
        });
      }

      await client.query('COMMIT');
      return { ok: true, installation: this.enrichInstallationRow(insRes.rows[0]) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async updateInstallation({ tenantId, id, payload }) {
    const existing = await query(`SELECT * FROM installations WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
    if (existing.rowCount === 0) {
      return { ok: false, status: 404, error: 'Instalação não encontrada neste tenant.' };
    }
    const cur = existing.rows[0];
    const nextTitle = payload.title !== undefined ? String(payload.title).trim() : cur.title;
    if (!nextTitle) return { ok: false, status: 400, error: 'Título da instalação é obrigatório.' };

    const nextStatus = payload.status && INSTALLATION_STATUSES.includes(payload.status) ? payload.status : cur.status;
    const nextInstalledAt = payload.installed_at !== undefined
      ? (payload.installed_at ? safeParseDate(payload.installed_at)?.toISOString() : null)
      : cur.installed_at;
    const nextSvcW = payload.service_warranty_until !== undefined
      ? (payload.service_warranty_until ? safeParseDate(payload.service_warranty_until)?.toISOString() : null)
      : cur.service_warranty_until;
    const nextEqW = payload.equipment_warranty_until !== undefined
      ? (payload.equipment_warranty_until ? safeParseDate(payload.equipment_warranty_until)?.toISOString() : null)
      : cur.equipment_warranty_until;
    const nextPrev = payload.next_preventive_at !== undefined
      ? (payload.next_preventive_at ? safeParseDate(payload.next_preventive_at)?.toISOString() : null)
      : cur.next_preventive_at;

    const nextSvcVal = payload.service_value !== undefined
      ? (payload.service_value === '' || payload.service_value === null ? null : nonNegativeNumber(payload.service_value))
      : cur.service_value;
    const nextSlaVal = payload.sla_monthly_value !== undefined
      ? (payload.sla_monthly_value === '' || payload.sla_monthly_value === null ? null : nonNegativeNumber(payload.sla_monthly_value))
      : cur.sla_monthly_value;

    const upd = await query(
      `UPDATE installations
       SET title = $1,
           service_type = $2,
           installed_at = $3,
           status = $4,
           equipment_summary = $5,
           service_value = $6,
           equipment_billing_mode = $7,
           service_warranty_until = $8,
           equipment_warranty_until = $9,
           has_sla_contract = $10,
           sla_monthly_value = $11,
           next_preventive_at = $12,
           technical_notes = $13,
           updated_at = now()
       WHERE id = $14 AND tenant_id = $15
       RETURNING *`,
      [
        nextTitle,
        payload.service_type !== undefined ? String(payload.service_type).trim() : cur.service_type,
        nextInstalledAt,
        nextStatus,
        payload.equipment_summary !== undefined ? payload.equipment_summary : cur.equipment_summary,
        nextSvcVal,
        payload.equipment_billing_mode !== undefined ? payload.equipment_billing_mode : cur.equipment_billing_mode,
        nextSvcW,
        nextEqW,
        payload.has_sla_contract !== undefined ? Boolean(payload.has_sla_contract) : Boolean(cur.has_sla_contract),
        nextSlaVal,
        nextPrev,
        payload.technical_notes !== undefined ? payload.technical_notes : cur.technical_notes,
        id,
        tenantId
      ]
    );

    return { ok: true, installation: this.enrichInstallationRow(upd.rows[0]) };
  }

  /**
   * Lista instalações com cálculo de idade e filtros por idade/SLA/status
   */
  async listInstallations(tenantId, filters = {}) {
    const res = await query(
      `SELECT i.*,
              COALESCE(NULLIF(TRIM(s.client_name), ''), NULLIF(TRIM(c.nome), ''), s.remote_jid) as client_name,
              s.telefone_normalizado, s.remote_jid, s.empresa as lead_empresa, s.segmento
       FROM installations i
       LEFT JOIN chat_sessions s ON s.id = i.session_id AND s.tenant_id = i.tenant_id
       LEFT JOIN customer_profiles c ON c.id = i.customer_id AND c.tenant_id = i.tenant_id
       WHERE i.tenant_id = $1
       ORDER BY COALESCE(i.installed_at, i.created_at) DESC`,
      [tenantId]
    );

    let items = res.rows.map(r => this.enrichInstallationRow(r));
    if (filters.status && filters.status !== 'all') {
      items = items.filter(i => i.status === filters.status);
    }
    if (filters.sla === 'with_sla') {
      items = items.filter(i => Boolean(i.has_sla_contract));
    } else if (filters.sla === 'without_sla') {
      items = items.filter(i => !i.has_sla_contract);
    }
    if (filters.min_days) {
      const minD = parseInt(filters.min_days, 10);
      if (Number.isFinite(minD)) {
        items = items.filter(i => i.installation_age.totalDays >= minD);
      }
    }
    if (filters.search) {
      const q = String(filters.search).toLowerCase().trim();
      items = items.filter(i =>
        (i.title || '').toLowerCase().includes(q) ||
        (i.client_name || '').toLowerCase().includes(q) ||
        (i.service_type || '').toLowerCase().includes(q) ||
        (i.equipment_summary || '').toLowerCase().includes(q)
      );
    }
    return items;
  }

  /**
   * Lista perdas consolidadas com dados do lead e tempo desde a perda
   */
  async listLosses(tenantId, filters = {}) {
    const res = await query(
      `SELECT l.*,
              COALESCE(NULLIF(TRIM(s.client_name), ''), NULLIF(TRIM(c.nome), ''), s.remote_jid) as client_name,
              s.remote_jid, s.telefone_normalizado, s.empresa, s.segmento, s.etapa_funil, s.lifecycle_status,
              s.lost_returned_contact, s.last_contact_at,
              u.nome as created_by_nome
       FROM lead_losses l
       JOIN chat_sessions s ON s.id = l.session_id AND s.tenant_id = l.tenant_id
       LEFT JOIN customer_profiles c ON c.tenant_id = s.tenant_id AND c.remote_jid = s.remote_jid
       LEFT JOIN users u ON u.id = l.created_by
       WHERE l.tenant_id = $1
       ORDER BY l.lost_at DESC`,
      [tenantId]
    );

    const now = new Date();
    let losses = res.rows.map(r => ({
      ...r,
      loss_age: calculateContactAge(r.lost_at, now)
    }));

    if (filters.reason && filters.reason !== 'all') {
      losses = losses.filter(l => l.loss_reason === filters.reason);
    }
    if (filters.only_active_lost) {
      losses = losses.filter(l => l.etapa_funil === 'perdido' && !l.reactivated_at);
    }
    if (filters.search) {
      const q = String(filters.search).toLowerCase().trim();
      losses = losses.filter(l =>
        (l.client_name || '').toLowerCase().includes(q) ||
        (l.empresa || '').toLowerCase().includes(q) ||
        (l.loss_reason || '').toLowerCase().includes(q) ||
        (l.loss_details || '').toLowerCase().includes(q) ||
        (l.competitor_name || '').toLowerCase().includes(q)
      );
    }
    return losses;
  }

  /**
   * Compara preços de fornecedores por material, classificando #1 Melhor Preço + diff R$/% + alerta >30 dias
   */
  async compareMaterialPrices(tenantId, { materialId = null, categoryId = null, search = null } = {}) {
    await this.ensureDefaultMaterialCategories(tenantId);

    const materialsRes = await query(
      `SELECT m.*, mc.name as category_name, mc.slug as category_slug
       FROM materials m
       LEFT JOIN material_categories mc ON mc.id = m.category_id AND mc.tenant_id = m.tenant_id
       WHERE m.tenant_id = $1 AND COALESCE(m.ativo, true) = true
       ORDER BY m.name ASC`,
      [tenantId]
    );

    const pricesRes = await query(
      `SELECT p.*,
              s.nome as supplier_nome, s.empresa as supplier_empresa, s.nome_fantasia as supplier_fantasia,
              s.ativo as supplier_ativo, s.issues_nfe, s.allows_direct_billing, s.pickup_available,
              s.avg_delivery_days, s.payment_terms, s.quality_rating, s.reliability_rating, s.telefone as supplier_telefone
       FROM supplier_material_prices p
       JOIN tenant_suppliers s ON s.id = p.supplier_id AND s.tenant_id = p.tenant_id
       WHERE p.tenant_id = $1 AND COALESCE(s.ativo, true) = true
       ORDER BY p.unit_price ASC, p.price_updated_at DESC`,
      [tenantId]
    );

    const historyRes = await query(
      `SELECT h.*, s.nome as supplier_nome, s.nome_fantasia as supplier_fantasia
       FROM supplier_price_history h
       JOIN tenant_suppliers s ON s.id = h.supplier_id AND s.tenant_id = h.tenant_id
       WHERE h.tenant_id = $1
       ORDER BY h.changed_at DESC
       LIMIT 300`,
      [tenantId]
    );

    const pricesByMat = new Map();
    const nowMs = Date.now();
    const staleThresholdMs = 30 * 86400000;

    for (const p of pricesRes.rows) {
      if (!pricesByMat.has(p.material_id)) pricesByMat.set(p.material_id, []);
      pricesByMat.get(p.material_id).push(p);
    }

    const histByMat = new Map();
    for (const h of historyRes.rows) {
      if (!histByMat.has(h.material_id)) histByMat.set(h.material_id, []);
      histByMat.get(h.material_id).push(h);
    }

    let materials = materialsRes.rows;
    if (materialId) {
      materials = materials.filter(m => m.id === materialId);
    }
    if (categoryId && categoryId !== 'all') {
      materials = materials.filter(m => m.category_id === categoryId);
    }
    if (search) {
      const q = String(search).toLowerCase().trim();
      materials = materials.filter(m =>
        (m.name || '').toLowerCase().includes(q) ||
        (m.brand || '').toLowerCase().includes(q) ||
        (m.model_sku || '').toLowerCase().includes(q) ||
        (m.category_name || '').toLowerCase().includes(q)
      );
    }

    return materials.map(m => {
      const list = (pricesByMat.get(m.id) || []).slice().sort((a, b) => Number(a.unit_price) - Number(b.unit_price));
      const bestPrice = list.length > 0 ? Number(list[0].unit_price) : null;
      const highestPrice = list.length > 0 ? Number(list[list.length - 1].unit_price) : null;

      const quotes = list.map((p, idx) => {
        const unitPrice = Number(p.unit_price);
        const diffReais = bestPrice !== null ? Number((unitPrice - bestPrice).toFixed(2)) : 0;
        const diffPercent = (bestPrice !== null && bestPrice > 0)
          ? Number((((unitPrice - bestPrice) / bestPrice) * 100).toFixed(2))
          : 0;
        const updatedAt = safeParseDate(p.price_updated_at);
        const daysSinceUpdate = updatedAt ? Math.floor(Math.max(0, nowMs - updatedAt.getTime()) / 86400000) : 999;
        const isStale = updatedAt ? (nowMs - updatedAt.getTime() > staleThresholdMs) : true;

        return {
          ...p,
          unit_price: unitPrice,
          rank: idx + 1,
          is_best_price: idx === 0,
          diff_reais: diffReais,
          diff_percent: diffPercent,
          days_since_update: daysSinceUpdate,
          is_stale: isStale
        };
      });

      return {
        ...m,
        best_price: bestPrice,
        highest_price: highestPrice,
        potential_savings: (bestPrice !== null && highestPrice !== null) ? Number((highestPrice - bestPrice).toFixed(2)) : 0,
        quotes_count: quotes.length,
        has_stale_quote: quotes.some(q => q.is_stale),
        quotes,
        history: (histByMat.get(m.id) || []).slice(0, 15)
      };
    });
  }

  /**
   * Calcula Ranking Geral de Fornecedores (Score Composto 0-100, seguro contra divisão por zero)
   */
  async computeSuppliersRanking(tenantId, { categoryId = null } = {}) {
    await this.ensureDefaultMaterialCategories(tenantId);

    const [supRes, supCatRes, pricesRes] = await Promise.all([
      query(
        `SELECT * FROM tenant_suppliers WHERE tenant_id = $1 ORDER BY nome ASC`,
        [tenantId]
      ),
      query(
        `SELECT sc.supplier_id, sc.category_id, mc.name as category_name
         FROM supplier_material_categories sc
         JOIN material_categories mc ON mc.id = sc.category_id
         WHERE sc.tenant_id = $1`,
        [tenantId]
      ),
      query(
        `SELECT p.id, p.supplier_id, p.material_id, p.unit_price, p.in_stock, p.price_updated_at,
                m.category_id, m.name as material_name
         FROM supplier_material_prices p
         JOIN materials m ON m.id = p.material_id AND m.tenant_id = p.tenant_id
         JOIN tenant_suppliers s ON s.id = p.supplier_id AND s.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1 AND COALESCE(s.ativo, true) = true AND COALESCE(m.ativo, true) = true`,
        [tenantId]
      )
    ]);

    const catsBySup = new Map();
    for (const row of supCatRes.rows) {
      if (!catsBySup.has(row.supplier_id)) catsBySup.set(row.supplier_id, []);
      catsBySup.get(row.supplier_id).push({ id: row.category_id, name: row.category_name });
    }

    let prices = pricesRes.rows;
    if (categoryId && categoryId !== 'all') {
      prices = prices.filter(p => p.category_id === categoryId);
    }

    // Menor preço por material considerando fornecedores ativos na seleção
    const minPriceByMat = new Map();
    for (const p of prices) {
      const priceVal = Number(p.unit_price);
      if (!Number.isFinite(priceVal) || priceVal < 0) continue;
      if (!minPriceByMat.has(p.material_id) || priceVal < minPriceByMat.get(p.material_id)) {
        minPriceByMat.set(p.material_id, priceVal);
      }
    }

    const statsBySup = new Map();
    for (const p of prices) {
      const priceVal = Number(p.unit_price);
      if (!Number.isFinite(priceVal) || priceVal < 0) continue;
      const minPrice = minPriceByMat.get(p.material_id);
      if (!statsBySup.has(p.supplier_id)) {
        statsBySup.set(p.supplier_id, {
          priced_items_count: 0,
          best_price_wins: 0,
          diff_ratios: [],
          stale_quotes_count: 0
        });
      }
      const st = statsBySup.get(p.supplier_id);
      st.priced_items_count++;
      if (minPrice !== undefined && priceVal <= minPrice + 0.0001) {
        st.best_price_wins++;
      }
      let ratio = 0;
      if (minPrice !== undefined && minPrice > 0) {
        ratio = Math.max(0, (priceVal - minPrice) / minPrice);
      } else if (minPrice === 0 && priceVal > 0) {
        ratio = 1;
      }
      st.diff_ratios.push(ratio);

      const upd = safeParseDate(p.price_updated_at);
      if (!upd || (Date.now() - upd.getTime() > 30 * 86400000)) {
        st.stale_quotes_count++;
      }
    }

    let suppliers = supRes.rows;
    if (categoryId && categoryId !== 'all') {
      suppliers = suppliers.filter(s => {
        const cats = catsBySup.get(s.id) || [];
        return cats.some(c => c.id === categoryId) || statsBySup.has(s.id);
      });
    }

    const ranked = suppliers.map(s => {
      const st = statsBySup.get(s.id) || {
        priced_items_count: 0,
        best_price_wins: 0,
        diff_ratios: [],
        stale_quotes_count: 0
      };
      const hasPrices = st.priced_items_count > 0;
      const bestPriceWinRate = hasPrices
        ? Number(((st.best_price_wins / st.priced_items_count) * 100).toFixed(1))
        : 0;

      const avgDiffRatio = hasPrices && st.diff_ratios.length > 0
        ? st.diff_ratios.reduce((a, b) => a + b, 0) / st.diff_ratios.length
        : null;

      const avgCompetitivenessPct = avgDiffRatio !== null
        ? Number((avgDiffRatio * 100).toFixed(2))
        : null;

      // Score composto 0-100: 50% competitividade de preço + 20% qualidade + 15% confiabilidade + 15% benefícios comerciais
      const priceScore = avgDiffRatio !== null
        ? Math.max(0, Math.min(50, 50 * (1 - Math.min(1, avgDiffRatio))))
        : 0;
      const quality = clampRating(s.quality_rating, 4.0);
      const reliability = clampRating(s.reliability_rating, 4.0);
      const qualityScore = (quality / 5) * 20;
      const reliabilityScore = (reliability / 5) * 15;
      const nfePts = s.issues_nfe !== false ? 7.5 : 0;
      const directPts = s.allows_direct_billing ? 7.5 : 0;
      const benefitsScore = nfePts + directPts;

      const compositeScore = Number((priceScore + qualityScore + reliabilityScore + benefitsScore).toFixed(1));

      return {
        ...s,
        material_categories: catsBySup.get(s.id) || [],
        has_prices: hasPrices,
        priced_items_count: st.priced_items_count,
        best_price_wins: st.best_price_wins,
        best_price_win_rate: bestPriceWinRate,
        avg_competitiveness_pct: avgCompetitivenessPct,
        stale_quotes_count: st.stale_quotes_count,
        composite_score: compositeScore,
        score_breakdown: {
          price: Number(priceScore.toFixed(1)),
          quality: Number(qualityScore.toFixed(1)),
          reliability: Number(reliabilityScore.toFixed(1)),
          commercial_benefits: Number(benefitsScore.toFixed(1))
        }
      };
    });

    ranked.sort((a, b) => {
      if (a.ativo !== b.ativo) return a.ativo ? -1 : 1;
      if (b.composite_score !== a.composite_score) return b.composite_score - a.composite_score;
      if (b.best_price_wins !== a.best_price_wins) return b.best_price_wins - a.best_price_wins;
      return String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR');
    });

    return ranked.map((item, idx) => ({
      ...item,
      rank_position: idx + 1
    }));
  }

  /**
   * Upsert transacional de preço por fornecedor e gravação automática em supplier_price_history
   */
  async upsertSupplierPrice({ tenantId, userId = null, supplier_id, material_id, unit_price, min_qty = 1, in_stock = true, notes = null }) {
    const cleanPrice = nonNegativeNumber(unit_price);
    if (cleanPrice === null) {
      return { ok: false, status: 400, error: 'Preço unitário inválido. Informe um valor >= 0.' };
    }
    const cleanMinQty = nonNegativeNumber(min_qty, 1);
    if (cleanMinQty === null || cleanMinQty <= 0) {
      return { ok: false, status: 400, error: 'Quantidade mínima deve ser maior que zero.' };
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      const [supCheck, matCheck] = await Promise.all([
        client.query(`SELECT id, nome FROM tenant_suppliers WHERE id = $1 AND tenant_id = $2`, [supplier_id, tenantId]),
        client.query(`SELECT id, name FROM materials WHERE id = $1 AND tenant_id = $2`, [material_id, tenantId])
      ]);
      if (supCheck.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Fornecedor não encontrado neste tenant.' };
      }
      if (matCheck.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Material não encontrado neste tenant.' };
      }

      const prevRes = await client.query(
        `SELECT id, unit_price FROM supplier_material_prices WHERE tenant_id = $1 AND supplier_id = $2 AND material_id = $3`,
        [tenantId, supplier_id, material_id]
      );
      const previousPrice = prevRes.rowCount > 0 ? Number(prevRes.rows[0].unit_price) : null;

      const upsertRes = await client.query(
        `INSERT INTO supplier_material_prices (
           tenant_id, supplier_id, material_id, unit_price, min_qty, in_stock, price_updated_at, notes, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, now(), $7, now())
         ON CONFLICT (tenant_id, supplier_id, material_id)
         DO UPDATE SET
           unit_price = EXCLUDED.unit_price,
           min_qty = EXCLUDED.min_qty,
           in_stock = EXCLUDED.in_stock,
           price_updated_at = now(),
           notes = EXCLUDED.notes,
           updated_at = now()
         RETURNING *`,
        [
          tenantId,
          supplier_id,
          material_id,
          cleanPrice,
          cleanMinQty,
          Boolean(in_stock),
          notes ? String(notes).trim() : null
        ]
      );
      const savedPrice = upsertRes.rows[0];

      // Grava no histórico sempre que for primeira cotação ou houver alteração de valor
      if (previousPrice === null || Math.abs(previousPrice - cleanPrice) > 0.0001) {
        await client.query(
          `INSERT INTO supplier_price_history (
             tenant_id, supplier_id, material_id, price_id, previous_price, new_price, changed_by, notes
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            tenantId,
            supplier_id,
            material_id,
            savedPrice.id,
            previousPrice,
            cleanPrice,
            userId || null,
            notes ? String(notes).trim() : null
          ]
        );
      }

      await client.query('COMMIT');
      return { ok: true, price: savedPrice, previousPrice };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Dashboard Executivo consolidado do CRM (KPIs, gráfico de perdas e compras)
   */
  async getDashboardOverview(tenantId) {
    const [sessionsRes, lossesRes, installs, rankedSuppliers, materialsComparison] = await Promise.all([
      query(
        `SELECT id, etapa_funil, lifecycle_status, valor_estimado, last_contact_at, last_interaction, created_at, lost_returned_contact
         FROM chat_sessions WHERE tenant_id = $1`,
        [tenantId]
      ),
      query(
        `SELECT loss_reason, lost_value, lost_at FROM lead_losses WHERE tenant_id = $1 ORDER BY lost_at DESC`,
        [tenantId]
      ),
      this.listInstallations(tenantId),
      this.computeSuppliersRanking(tenantId),
      this.compareMaterialPrices(tenantId)
    ]);

    const now = new Date();
    const sessions = sessionsRes.rows;
    let activeLeads = 0;
    let criticalNoContact = 0;
    let wonCount = 0;
    let lostCount = 0;
    let pipelineValue = 0;
    let lostReturnedCount = 0;

    for (const s of sessions) {
      const stage = s.etapa_funil || 'novo';
      const lifecycle = s.lifecycle_status || (stage === 'perdido' ? 'perdido' : (['ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido'].includes(stage) ? 'ganho' : 'ativo'));
      const isLost = stage === 'perdido' || lifecycle === 'perdido';
      const isWon = lifecycle === 'ganho' || ['ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido'].includes(stage);

      if (s.lost_returned_contact) lostReturnedCount++;

      if (isLost) {
        lostCount++;
      } else if (isWon) {
        wonCount++;
      } else {
        activeLeads++;
        if (s.valor_estimado && Number.isFinite(Number(s.valor_estimado))) {
          pipelineValue += Number(s.valor_estimado);
        }
        const age = calculateContactAge(s.last_contact_at || s.last_interaction || s.created_at, now);
        if (age.isCritical) criticalNoContact++;
      }
    }

    const totalDecided = wonCount + lostCount;
    const conversionRate = totalDecided > 0 ? Number(((wonCount / totalDecided) * 100).toFixed(1)) : 0;

    // Agrupamento de motivos de perda
    const reasonMap = new Map();
    let totalLostValue = 0;
    for (const l of lossesRes.rows) {
      const key = l.loss_reason || 'Outro';
      if (!reasonMap.has(key)) reasonMap.set(key, { reason: key, count: 0, total_value: 0 });
      const entry = reasonMap.get(key);
      entry.count++;
      if (l.lost_value && Number.isFinite(Number(l.lost_value))) {
        entry.total_value += Number(l.lost_value);
        totalLostValue += Number(l.lost_value);
      }
    }
    const lossBreakdown = Array.from(reasonMap.values())
      .map(r => ({
        ...r,
        total_value: Number(r.total_value.toFixed(2)),
        percent: lossesRes.rows.length > 0 ? Number(((r.count / lossesRes.rows.length) * 100).toFixed(1)) : 0
      }))
      .sort((a, b) => b.count - a.count);

    // Instalações & Pós-venda
    const activeInstallations = installs.filter(i => i.status === 'concluida');
    const slaContractsCount = activeInstallations.filter(i => i.has_sla_contract).length;
    const warrantyAlertsCount = activeInstallations.filter(i =>
      i.preventive_due ||
      i.suggest_sla_offer ||
      i.service_warranty_status === 'expirada'
    ).length;

    // Inteligência de Compras
    const staleQuotesCount = materialsComparison.reduce(
      (sum, m) => sum + (m.quotes || []).filter(q => q.is_stale).length,
      0
    );

    return {
      kpis: {
        active_leads: activeLeads,
        critical_no_contact: criticalNoContact,
        won_count: wonCount,
        lost_count: lostCount,
        lost_returned_count: lostReturnedCount,
        conversion_rate: conversionRate,
        pipeline_value: Number(pipelineValue.toFixed(2)),
        total_lost_value: Number(totalLostValue.toFixed(2)),
        active_installations: activeInstallations.length,
        sla_contracts_count: slaContractsCount,
        warranty_alerts_count: warrantyAlertsCount
      },
      loss_breakdown: lossBreakdown,
      top_suppliers: rankedSuppliers.filter(s => s.ativo !== false).slice(0, 5),
      stale_quotes_count: staleQuotesCount
    };
  }
}

module.exports = new CrmAdvancedService();
module.exports.CrmAdvancedService = CrmAdvancedService;
module.exports.ALLOWED_TEST_WHATSAPP_DIGITS = ALLOWED_TEST_WHATSAPP_DIGITS;
module.exports.LOSS_REASONS = LOSS_REASONS;
module.exports.LEAD_ORIGINS = LEAD_ORIGINS;
module.exports.INSTALLATION_SERVICE_TYPES = INSTALLATION_SERVICE_TYPES;
module.exports.INSTALLATION_STATUSES = INSTALLATION_STATUSES;
module.exports.EQUIPMENT_BILLING_MODES = EQUIPMENT_BILLING_MODES;
module.exports.DEFAULT_MATERIAL_CATEGORIES = DEFAULT_MATERIAL_CATEGORIES;
module.exports.VALID_FUNNEL_STAGES = VALID_FUNNEL_STAGES;
module.exports.buildBrPhoneVariants = buildBrPhoneVariants;
module.exports.buildBrJidCandidates = buildBrJidCandidates;
module.exports.isAllowedTestWhatsAppPhone = isAllowedTestWhatsAppPhone;
module.exports.validateCnpj = validateCnpj;
module.exports.validateCpf = validateCpf;
module.exports.validateCpfCnpj = validateCpfCnpj;
module.exports.calculateContactAge = calculateContactAge;
module.exports.calculateInstallationAge = calculateInstallationAge;
module.exports.slugifyCategory = slugifyCategory;
