// ==============================================================================
// Módulo Completo de Fluxo de Caixa & Visão Estratégica Financeira (DRE / MEI)
// Aritmética contábil 100% em centavos inteiros (BIGINT) & Datas civis seguras
// ==============================================================================

const crypto = require('crypto');
const { query, getClient } = require('../database/db');
const crmAdvancedService = require('./crm-advanced.service');
const { toCents, formatBRLFromCents } = require('./quote-calculator.service');

const DEFAULT_FINANCIAL_CATEGORIES = [
  // Entradas Operacionais (revenue -> conta para MEI por padrão)
  { name: 'Projeto CFTV IP / Instalação', slug: 'projeto-cftv-ip', type: 'income', dre_group: 'revenue', counts_for_mei_default: true, sort_order: 1 },
  { name: 'Resgate / Manutenção Avulsa', slug: 'resgate-manutencao', type: 'income', dre_group: 'revenue', counts_for_mei_default: true, sort_order: 2 },
  { name: 'Contrato Mensal (SLA)', slug: 'contrato-mensal-sla', type: 'income', dre_group: 'revenue', counts_for_mei_default: true, sort_order: 3 },
  { name: 'Infraestrutura / Redes / Wi-Fi', slug: 'infraestrutura-redes', type: 'income', dre_group: 'revenue', counts_for_mei_default: true, sort_order: 4 },
  { name: 'Venda de Equipamentos (Pacote Fechado)', slug: 'venda-equipamentos-pacote', type: 'income', dre_group: 'revenue', counts_for_mei_default: true, sort_order: 5 },
  { name: 'Outros Serviços', slug: 'outros-servicos', type: 'income', dre_group: 'revenue', counts_for_mei_default: true, sort_order: 6 },
  // Entradas Não-Operacionais (não conta no faturamento MEI)
  { name: 'Aporte de Sócio', slug: 'aporte-socio', type: 'income', dre_group: 'non_operational_in', counts_for_mei_default: false, sort_order: 7 },
  { name: 'Reembolso', slug: 'reembolso', type: 'income', dre_group: 'non_operational_in', counts_for_mei_default: false, sort_order: 8 },
  // Impostos e Taxas sobre Receita (tax_fee)
  { name: 'Taxas de Cartão / Gateway', slug: 'taxas-cartao-gateway', type: 'expense', dre_group: 'tax_fee', counts_for_mei_default: false, sort_order: 9 },
  { name: 'Impostos sobre Nota', slug: 'impostos-sobre-nota', type: 'expense', dre_group: 'tax_fee', counts_for_mei_default: false, sort_order: 10 },
  // Custos Diretos Variáveis (variable_cost)
  { name: 'Parceiro de Infraestrutura (Diária/Empreitada)', slug: 'parceiro-infraestrutura', type: 'expense', dre_group: 'variable_cost', counts_for_mei_default: false, sort_order: 11 },
  { name: 'Equipamentos Fornecidos na Obra', slug: 'equipamentos-obra', type: 'expense', dre_group: 'variable_cost', counts_for_mei_default: false, sort_order: 12 },
  { name: 'Consumíveis e Materiais de Obra', slug: 'consumiveis-obra', type: 'expense', dre_group: 'variable_cost', counts_for_mei_default: false, sort_order: 13 },
  { name: 'Combustível e Deslocamento de Obra', slug: 'combustivel-deslocamento', type: 'expense', dre_group: 'variable_cost', counts_for_mei_default: false, sort_order: 14 },
  { name: 'Garantia / Retrabalho', slug: 'garantia-retrabalho', type: 'expense', dre_group: 'variable_cost', counts_for_mei_default: false, sort_order: 15 },
  // Despesas Fixas Operacionais (fixed_expense)
  { name: 'DAS-MEI / Tributos Fixos', slug: 'das-mei-tributos', type: 'expense', dre_group: 'fixed_expense', counts_for_mei_default: false, sort_order: 16 },
  { name: 'Marketing e Google Ads', slug: 'marketing-google-ads', type: 'expense', dre_group: 'fixed_expense', counts_for_mei_default: false, sort_order: 17 },
  { name: 'Sistemas, Servidores e Internet', slug: 'sistemas-servidores-internet', type: 'expense', dre_group: 'fixed_expense', counts_for_mei_default: false, sort_order: 18 },
  { name: 'Ferramentas, EPIs e Cursos (NR-35/NR-10)', slug: 'ferramentas-epis-cursos', type: 'expense', dre_group: 'fixed_expense', counts_for_mei_default: false, sort_order: 19 },
  { name: 'Contabilidade e Jurídico', slug: 'contabilidade-juridico', type: 'expense', dre_group: 'fixed_expense', counts_for_mei_default: false, sort_order: 20 },
  { name: 'Despesas Administrativas', slug: 'despesas-administrativas', type: 'expense', dre_group: 'fixed_expense', counts_for_mei_default: false, sort_order: 21 },
  // Retiradas (owner_draw)
  { name: 'Pró-labore / Distribuição de Lucro', slug: 'pro-labore-retiradas', type: 'expense', dre_group: 'owner_draw', counts_for_mei_default: false, sort_order: 22 }
];

const PAYMENT_METHODS = ['Pix', 'Boleto', 'Cartão Crédito', 'Cartão Débito', 'Dinheiro', 'Transferência'];

/**
 * Retorna data civil YYYY-MM-DD em America/Sao_Paulo sem deslocamento de fuso
 */
function todaySaoPauloYmd(refDate = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(refDate);
  const get = t => parts.find(p => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function normalizeCivilDateYmd(input, fallback = null) {
  if (!input) return fallback;
  if (input instanceof Date) return isNaN(input.getTime()) ? fallback : todaySaoPauloYmd(input);
  const str = String(input).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const br = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;
  const d = new Date(str);
  return isNaN(d.getTime()) ? fallback : todaySaoPauloYmd(d);
}

function addMonthsToCivilYmd(ymd, monthsToAdd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd;
  let y = parseInt(m[1], 10);
  let mo = parseInt(m[2], 10) - 1 + monthsToAdd;
  const d = parseInt(m[3], 10);
  y += Math.floor(mo / 12);
  mo = ((mo % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfTargetMonth);
  return `${y}-${String(mo + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function addDaysToCivilYmd(ymd, daysToAdd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd;
  const dt = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10) + daysToAdd));
  return dt.toISOString().slice(0, 10);
}

/**
 * Divide totalCents em N parcelas exatas ajustando o centavo residual na última parcela
 */
function splitAmountCentsExact(totalCents, count) {
  const n = Math.max(1, parseInt(count, 10) || 1);
  const total = Math.max(0, Math.round(Number(totalCents || 0)));
  const base = Math.floor(total / n);
  const remainder = total - (base * n);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(i === n - 1 ? base + remainder : base);
  }
  return out;
}

class FinancialService {
  async ensureDefaultCategories(tenantId) {
    const res = await query(
      `SELECT * FROM financial_categories WHERE tenant_id = $1 ORDER BY sort_order ASC, name ASC`,
      [tenantId]
    );
    if (res.rowCount > 0) return res.rows;

    for (const cat of DEFAULT_FINANCIAL_CATEGORIES) {
      await query(
        `INSERT INTO financial_categories (
           tenant_id, name, slug, type, dre_group, counts_for_mei_default, sort_order, is_default, ativo
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,true,true)
         ON CONFLICT (tenant_id, slug) DO NOTHING`,
        [tenantId, cat.name, cat.slug, cat.type, cat.dre_group, cat.counts_for_mei_default, cat.sort_order]
      );
    }
    const after = await query(
      `SELECT * FROM financial_categories WHERE tenant_id = $1 ORDER BY sort_order ASC, name ASC`,
      [tenantId]
    );
    return after.rows;
  }

  async ensureDefaultAccount(tenantId) {
    const res = await query(`SELECT * FROM financial_accounts WHERE tenant_id = $1 ORDER BY created_at ASC`, [tenantId]);
    if (res.rowCount > 0) return res.rows[0];
    const ins = await query(
      `INSERT INTO financial_accounts (tenant_id, name, account_type, bank_name, initial_balance_cents, ativo)
       VALUES ($1, 'Conta PJ Principal', 'corrente', 'Banco PJ', 0, true)
       RETURNING *`,
      [tenantId]
    );
    return ins.rows[0];
  }

  async syncOverdueStatuses(tenantId) {
    const today = todaySaoPauloYmd();
    await query(
      `UPDATE financial_transactions
       SET status = 'atrasado', updated_at = now()
       WHERE tenant_id = $1 AND status = 'pendente' AND due_date < $2`,
      [tenantId, today]
    ).catch(() => {});
  }

  async listAccountsWithBalances(tenantId) {
    await this.ensureDefaultAccount(tenantId);
    const [accRes, txRes] = await Promise.all([
      query(`SELECT * FROM financial_accounts WHERE tenant_id = $1 ORDER BY ativo DESC, name ASC`, [tenantId]),
      query(
        `SELECT account_id, type, amount_cents
         FROM financial_transactions
         WHERE tenant_id = $1 AND status = 'liquidado'`,
        [tenantId]
      )
    ]);

    const deltaByAccount = new Map();
    for (const tx of txRes.rows) {
      const cur = deltaByAccount.get(tx.account_id) || 0;
      const amt = Number(tx.amount_cents || 0);
      deltaByAccount.set(tx.account_id, tx.type === 'income' ? cur + amt : cur - amt);
    }

    return accRes.rows.map(acc => {
      const initial = Number(acc.initial_balance_cents || 0);
      const delta = deltaByAccount.get(acc.id) || 0;
      return {
        ...acc,
        initial_balance_cents: initial,
        current_balance_cents: initial + delta
      };
    });
  }

  async upsertAccount(tenantId, payload, accountId = null) {
    const name = String(payload.name || '').trim();
    if (!name) return { ok: false, status: 400, error: 'Nome da conta financeira é obrigatório.' };
    const accType = ['corrente', 'poupanca', 'caixa', 'cartao'].includes(payload.account_type)
      ? payload.account_type
      : 'corrente';
    const initialCents = toCents(payload.initial_balance_cents, 0);

    if (accountId) {
      const upd = await query(
        `UPDATE financial_accounts
         SET name = $1, account_type = $2, bank_name = $3, initial_balance_cents = $4, ativo = $5, updated_at = now()
         WHERE id = $6 AND tenant_id = $7
         RETURNING *`,
        [name, accType, payload.bank_name || null, initialCents, payload.ativo !== false, accountId, tenantId]
      );
      if (upd.rowCount === 0) return { ok: false, status: 404, error: 'Conta não encontrada.' };
      return { ok: true, account: upd.rows[0] };
    }

    const ins = await query(
      `INSERT INTO financial_accounts (tenant_id, name, account_type, bank_name, initial_balance_cents, ativo)
       VALUES ($1,$2,$3,$4,$5,true)
       RETURNING *`,
      [tenantId, name, accType, payload.bank_name || null, initialCents]
    );
    return { ok: true, account: ins.rows[0] };
  }

  async createTransfer({ tenantId, userId = null, from_account_id, to_account_id, amount_cents, date = null, description = null }) {
    if (!from_account_id || !to_account_id) return { ok: false, status: 400, error: 'Selecione conta de origem e conta de destino.' };
    if (from_account_id === to_account_id) return { ok: false, status: 400, error: 'Conta de origem e destino não podem ser iguais.' };
    const amt = Math.max(0, toCents(amount_cents, 0));
    if (amt <= 0) return { ok: false, status: 400, error: 'Valor da transferência deve ser maior que zero.' };

    const ymd = normalizeCivilDateYmd(date, todaySaoPauloYmd());
    const pairId = crypto.randomUUID();
    const descBase = String(description || 'Transferência entre contas').trim();

    const client = await getClient();
    try {
      await client.query('BEGIN');
      const accCheck = await client.query(
        `SELECT id, name FROM financial_accounts WHERE tenant_id = $1 AND id IN ($2, $3)`,
        [tenantId, from_account_id, to_account_id]
      );
      if (accCheck.rowCount < 2) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Uma ou ambas as contas não pertencem a este tenant.' };
      }
      const fromName = accCheck.rows.find(a => a.id === from_account_id)?.name || 'Origem';
      const toName = accCheck.rows.find(a => a.id === to_account_id)?.name || 'Destino';

      await client.query(
        `INSERT INTO financial_transactions (
           tenant_id, account_id, type, description, amount_cents, status,
           competence_date, due_date, paid_at, payment_method,
           is_transfer, transfer_pair_id, counts_for_mei_limit, created_by
         ) VALUES
         ($1,$2,'expense',$3,$4,'liquidado',$5,$5,$5,'Transferência',true,$6,false,$7),
         ($1,$8,'income',$9,$4,'liquidado',$5,$5,$5,'Transferência',true,$6,false,$7)`,
        [
          tenantId, from_account_id, `${descBase} → ${toName}`, amt, ymd, pairId, userId,
          to_account_id, `${descBase} ← ${fromName}`
        ]
      );
      await client.query('COMMIT');
      return { ok: true, transfer_pair_id: pairId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async createTransactions({ tenantId, userId = null, payload }) {
    await this.ensureDefaultCategories(tenantId);
    const defAccount = await this.ensureDefaultAccount(tenantId);

    const type = payload.type === 'expense' ? 'expense' : 'income';
    const desc = String(payload.description || '').trim();
    if (!desc) return { ok: false, status: 400, error: 'Descrição do lançamento é obrigatória.' };

    const totalCents = Math.max(0, toCents(payload.amount_cents, -1));
    if (totalCents <= 0) return { ok: false, status: 400, error: 'Valor do lançamento deve ser maior que zero.' };

    const accountId = payload.account_id || defAccount.id;
    const categoryId = payload.category_id || null;
    const today = todaySaoPauloYmd();
    const firstDueDate = normalizeCivilDateYmd(payload.due_date, today);
    const firstCompetence = normalizeCivilDateYmd(payload.competence_date, firstDueDate);
    const installmentTotal = Math.max(1, Math.min(60, parseInt(payload.installment_total ?? payload.installments ?? 1, 10) || 1));

    let countsMei = false;
    if (type === 'income' && !payload.is_transfer) {
      if (payload.counts_for_mei_limit !== undefined) {
        countsMei = Boolean(payload.counts_for_mei_limit);
      } else if (categoryId) {
        const catRes = await query(`SELECT counts_for_mei_default, dre_group FROM financial_categories WHERE id = $1 AND tenant_id = $2`, [categoryId, tenantId]);
        if (catRes.rowCount > 0) {
          countsMei = Boolean(catRes.rows[0].counts_for_mei_default) || catRes.rows[0].dre_group === 'revenue';
        }
      } else {
        countsMei = true;
      }
    }

    const partsCents = splitAmountCentsExact(totalCents, installmentTotal);
    const groupId = installmentTotal > 1 ? crypto.randomUUID() : null;
    const requestedStatus = ['pendente', 'liquidado', 'atrasado', 'cancelado'].includes(payload.status) ? payload.status : 'pendente';

    const client = await getClient();
    const createdRows = [];
    try {
      await client.query('BEGIN');
      for (let i = 0; i < installmentTotal; i++) {
        const instNum = i + 1;
        const dueYmd = addMonthsToCivilYmd(firstDueDate, i);
        const compYmd = addMonthsToCivilYmd(firstCompetence, i);
        let status = (i === 0 ? requestedStatus : 'pendente');
        if (status === 'pendente' && dueYmd < today) status = 'atrasado';
        const paidAt = status === 'liquidado'
          ? normalizeCivilDateYmd(payload.paid_at, dueYmd)
          : null;
        const label = installmentTotal > 1 ? `${desc} (${instNum}/${installmentTotal})` : desc;

        const ins = await client.query(
          `INSERT INTO financial_transactions (
             tenant_id, account_id, category_id, type, description, amount_cents, status,
             competence_date, due_date, paid_at, payment_method,
             installment_number, installment_total, installment_group_id,
             is_transfer, counts_for_mei_limit,
             session_id, quote_id, installation_id, supplier_id,
             invoice_number, notes, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,false,$15,$16,$17,$18,$19,$20,$21,$22)
           RETURNING *`,
          [
            tenantId, accountId, categoryId, type, label, partsCents[i], status,
            compYmd, dueYmd, paidAt, payload.payment_method || 'Pix',
            instNum, installmentTotal, groupId,
            countsMei,
            payload.session_id || null, payload.quote_id || null,
            payload.installation_id || null, payload.supplier_id || null,
            payload.invoice_number || null, payload.notes || null, userId
          ]
        );
        createdRows.push(ins.rows[0]);
      }
      await client.query('COMMIT');
      return { ok: true, transactions: createdRows };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async settleTransaction({ tenantId, id, payload = {} }) {
    const existing = await query(`SELECT * FROM financial_transactions WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
    if (existing.rowCount === 0) return { ok: false, status: 404, error: 'Lançamento não encontrado neste tenant.' };
    const cur = existing.rows[0];
    if (cur.status === 'cancelado') return { ok: false, status: 400, error: 'Não é possível dar baixa em um lançamento cancelado.' };

    const paidAt = normalizeCivilDateYmd(payload.paid_at, todaySaoPauloYmd());
    const nextAccountId = payload.account_id || cur.account_id;
    const nextAmountCents = payload.amount_cents !== undefined && payload.amount_cents !== null && payload.amount_cents !== ''
      ? Math.max(0, toCents(payload.amount_cents, cur.amount_cents))
      : Number(cur.amount_cents);

    const upd = await query(
      `UPDATE financial_transactions
       SET status = 'liquidado', paid_at = $1, account_id = $2, amount_cents = $3,
           payment_method = COALESCE($4, payment_method),
           invoice_number = COALESCE($5, invoice_number),
           notes = COALESCE($6, notes),
           updated_at = now()
       WHERE id = $7 AND tenant_id = $8
       RETURNING *`,
      [
        paidAt, nextAccountId, nextAmountCents,
        payload.payment_method || null, payload.invoice_number || null, payload.notes || null,
        id, tenantId
      ]
    );
    return { ok: true, transaction: upd.rows[0] };
  }

  async cancelTransaction(tenantId, id) {
    const existing = await query(`SELECT id, is_transfer, transfer_pair_id FROM financial_transactions WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
    if (existing.rowCount === 0) return { ok: false, status: 404, error: 'Lançamento não encontrado.' };
    const cur = existing.rows[0];

    if (cur.is_transfer && cur.transfer_pair_id) {
      await query(
        `UPDATE financial_transactions SET status = 'cancelado', updated_at = now() WHERE tenant_id = $1 AND transfer_pair_id = $2`,
        [tenantId, cur.transfer_pair_id]
      );
    } else {
      await query(
        `UPDATE financial_transactions SET status = 'cancelado', updated_at = now() WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId]
      );
    }
    return { ok: true };
  }

  async listTransactions(tenantId, filters = {}) {
    await this.syncOverdueStatuses(tenantId);
    const res = await query(
      `SELECT t.*,
              a.name as account_name,
              c.name as category_name, c.dre_group,
              COALESCE(NULLIF(TRIM(s.client_name), ''), s.remote_jid) as lead_name,
              q.code as quote_code,
              sup.nome as supplier_name,
              nf.numero as nota_fiscal_numero,
              nf.tipo_nota as nota_fiscal_tipo,
              nf.status as nota_fiscal_status
       FROM financial_transactions t
       LEFT JOIN financial_accounts a ON a.id = t.account_id
       LEFT JOIN financial_categories c ON c.id = t.category_id
       LEFT JOIN chat_sessions s ON s.id = t.session_id
       LEFT JOIN quotes q ON q.id = t.quote_id
       LEFT JOIN tenant_suppliers sup ON sup.id = t.supplier_id
       LEFT JOIN notas_fiscais nf ON nf.id = t.nota_fiscal_id
       WHERE t.tenant_id = $1
       ORDER BY t.due_date DESC, t.created_at DESC`,
      [tenantId]
    );

    let rows = res.rows;
    const dateCol = filters.regime === 'competencia' ? 'competence_date' : 'due_date';
    if (filters.start_date) {
      const start = normalizeCivilDateYmd(filters.start_date);
      rows = rows.filter(r => normalizeCivilDateYmd(r[dateCol]) >= start);
    }
    if (filters.end_date) {
      const end = normalizeCivilDateYmd(filters.end_date);
      rows = rows.filter(r => normalizeCivilDateYmd(r[dateCol]) <= end);
    }
    if (filters.type && filters.type !== 'all') rows = rows.filter(r => r.type === filters.type);
    if (filters.status && filters.status !== 'all') rows = rows.filter(r => r.status === filters.status);
    if (filters.account_id && filters.account_id !== 'all') rows = rows.filter(r => r.account_id === filters.account_id);
    if (filters.category_id && filters.category_id !== 'all') rows = rows.filter(r => r.category_id === filters.category_id);
    if (filters.session_id) rows = rows.filter(r => r.session_id === filters.session_id);
    if (filters.quote_id) rows = rows.filter(r => r.quote_id === filters.quote_id);
    if (filters.search) {
      const q = String(filters.search).toLowerCase().trim();
      rows = rows.filter(r =>
        (r.description || '').toLowerCase().includes(q) ||
        (r.lead_name || '').toLowerCase().includes(q) ||
        (r.supplier_name || '').toLowerCase().includes(q) ||
        (r.quote_code || '').toLowerCase().includes(q)
      );
    }
    return rows;
  }

  /**
   * Aprova orçamento -> CRM Ganho + (opcional) Instalação pré-preenchida + (opcional) Lançamentos no Fluxo de Caixa
   */
  async approveQuoteWithIntegrations({ tenantId, quoteId, userId = null, options = {} }) {
    const qRes = await query(`SELECT * FROM quotes WHERE id = $1 AND tenant_id = $2`, [quoteId, tenantId]);
    if (qRes.rowCount === 0) return { ok: false, status: 404, error: 'Orçamento não encontrado neste tenant.' };
    const quote = qRes.rows[0];

    const categories = await this.ensureDefaultCategories(tenantId);
    const defaultAccount = await this.ensureDefaultAccount(tenantId);
    const catBySlug = new Map(categories.map(c => [c.slug, c.id]));

    const itemsRes = await query(`SELECT * FROM quote_items WHERE tenant_id = $1 AND quote_id = $2 ORDER BY line_order ASC`, [tenantId, quoteId]);
    const today = todaySaoPauloYmd();
    const generateFinancial = options.generate_financial !== false;
    const createInstallation = Boolean(options.create_installation);
    const receivableInstallments = Math.max(1, Math.min(12, parseInt(options.receivable_installments || 2, 10) || 2));
    const accountId = options.account_id || defaultAccount.id;

    const client = await getClient();
    let createdInstId = null;
    let financialCreatedCount = 0;

    try {
      await client.query('BEGIN');

      const lockRes = await client.query(
        `SELECT id, status, financial_generated FROM quotes WHERE id = $1 AND tenant_id = $2`,
        [quoteId, tenantId]
      );
      const alreadyGenerated = Boolean(lockRes.rows[0]?.financial_generated);

      await client.query(
        `UPDATE quotes
         SET status = 'aprovado', approved_at = COALESCE(approved_at, now()),
             financial_generated = $1, updated_at = now()
         WHERE id = $2 AND tenant_id = $3`,
        [alreadyGenerated || generateFinancial, quoteId, tenantId]
      );

      // 1. Move Lead no CRM para Ganho
      if (quote.session_id) {
        const valorReais = Number((Number(quote.final_client_total_cents || 0) / 100).toFixed(2));
        await client.query(
          `UPDATE chat_sessions
           SET etapa_funil = CASE WHEN etapa_funil IN ('instalacao', 'validacao', 'pos_venda', 'concluido') THEN etapa_funil ELSE 'ganho' END,
               lifecycle_status = 'ganho',
               valor_estimado = $1,
               last_contact_at = now(),
               last_interaction = now()
           WHERE id = $2 AND tenant_id = $3`,
          [valorReais, quote.session_id, tenantId]
        );
        await crmAdvancedService.logActivity(client, {
          tenantId,
          sessionId: quote.session_id,
          userId,
          activityType: 'stage_change',
          channel: 'crm',
          title: `Orçamento ${quote.code} aprovado (${formatBRLFromCents(quote.final_client_total_cents)})`,
          metadata: { quote_id: quoteId, code: quote.code }
        });
      }

      // 2. Cria Instalação pré-preenchida (se solicitado e ainda não vinculada)
      if (createInstallation) {
        const existingInst = await client.query(`SELECT id FROM installations WHERE tenant_id = $1 AND quote_id = $2 LIMIT 1`, [tenantId, quoteId]);
        if (existingInst.rowCount === 0) {
          const eqSummary = itemsRes.rows.map(i => `${i.quantity}x ${i.name}`).join(', ').slice(0, 400);
          const instIns = await client.query(
            `INSERT INTO installations (
               tenant_id, session_id, customer_id, quote_id, title, service_type, status,
               equipment_summary, service_value, equipment_billing_mode,
               has_sla_contract, sla_monthly_value, technical_notes, created_by
             ) VALUES ($1,$2,$3,$4,$5,'Instalação CFTV IP','agendada',$6,$7,$8,$9,$10,$11,$12)
             RETURNING id`,
            [
              tenantId, quote.session_id || null, quote.customer_id || null, quoteId,
              quote.title, eqSummary || null,
              Number((Number(quote.final_client_total_cents || 0) / 100).toFixed(2)),
              quote.billing_regime === 'faturamento_direto' ? 'Faturamento Direto' : 'Fornecido pela Empresa',
              Boolean(quote.include_sla),
              quote.include_sla ? Number((Number(quote.sla_monthly_cents || 0) / 100).toFixed(2)) : null,
              quote.technical_notes || null, userId
            ]
          );
          createdInstId = instIns.rows[0].id;
        } else {
          createdInstId = existingInst.rows[0].id;
        }
      }

      // 3. Gera lançamentos financeiros no Fluxo de Caixa (100% idempotente; ignora equipamentos em Faturamento Direto!)
      if (generateFinancial && !alreadyGenerated) {
        const clientTotalCents = Number(quote.final_client_total_cents || 0);
        if (clientTotalCents > 0) {
          const recvCatId = catBySlug.get('projeto-cftv-ip') || null;
          const parts = splitAmountCentsExact(clientTotalCents, receivableInstallments);
          const groupId = receivableInstallments > 1 ? crypto.randomUUID() : null;

          for (let i = 0; i < parts.length; i++) {
            const dueYmd = addDaysToCivilYmd(today, i * 15);
            await client.query(
              `INSERT INTO financial_transactions (
                 tenant_id, account_id, category_id, type, description, amount_cents, status,
                 competence_date, due_date, payment_method,
                 installment_number, installment_total, installment_group_id,
                 is_transfer, counts_for_mei_limit,
                 session_id, quote_id, installation_id, created_by
               ) VALUES ($1,$2,$3,'income',$4,$5,'pendente',$6,$7,'Pix',$8,$9,$10,false,true,$11,$12,$13,$14)`,
              [
                tenantId, accountId, recvCatId,
                `${quote.code} - ${quote.title} (${i + 1}/${parts.length})`,
                parts[i], today, dueYmd, i + 1, parts.length, groupId,
                quote.session_id || null, quoteId, createdInstId, userId
              ]
            );
            financialCreatedCount++;
          }
        }

        // Previsão de pagamento ao parceiro de infraestrutura
        const partnerCents = (Number(quote.partner_days || 0) > 0 && Number(quote.partner_daily_cents || 0) > 0
          ? Math.round(Number(quote.partner_days) * Number(quote.partner_daily_cents))
          : 0) + Number(quote.partner_fixed_cents || 0);
        if (partnerCents > 0) {
          await client.query(
            `INSERT INTO financial_transactions (
               tenant_id, account_id, category_id, type, description, amount_cents, status,
               competence_date, due_date, payment_method, is_transfer, counts_for_mei_limit,
               session_id, quote_id, installation_id, created_by
             ) VALUES ($1,$2,$3,'expense',$4,$5,'pendente',$6,$7,'Pix',false,false,$8,$9,$10,$11)`,
            [
              tenantId, accountId, catBySlug.get('parceiro-infraestrutura') || null,
              `${quote.code} - Parceiro de Infraestrutura`,
              partnerCents, today, addDaysToCivilYmd(today, 7),
              quote.session_id || null, quoteId, createdInstId, userId
            ]
          );
          financialCreatedCount++;
        }

        // Equipamentos fornecidos pela própria empresa (exclui direct_equipment_cents!)
        const companyEqCents = Number(quote.company_equipment_cents || 0);
        if (companyEqCents > 0) {
          await client.query(
            `INSERT INTO financial_transactions (
               tenant_id, account_id, category_id, type, description, amount_cents, status,
               competence_date, due_date, payment_method, is_transfer, counts_for_mei_limit,
               session_id, quote_id, installation_id, created_by
             ) VALUES ($1,$2,$3,'expense',$4,$5,'pendente',$6,$7,'Boleto',false,false,$8,$9,$10,$11)`,
            [
              tenantId, accountId, catBySlug.get('equipamentos-obra') || null,
              `${quote.code} - Equipamentos e Materiais Fornecidos`,
              companyEqCents, today, addDaysToCivilYmd(today, 5),
              quote.session_id || null, quoteId, createdInstId, userId
            ]
          );
          financialCreatedCount++;
        }

        // Consumíveis e Deslocamento previstos
        const extrasCents = Number(quote.extra_consumables_cents || 0) + Number(quote.travel_cost_cents || 0);
        if (extrasCents > 0) {
          await client.query(
            `INSERT INTO financial_transactions (
               tenant_id, account_id, category_id, type, description, amount_cents, status,
               competence_date, due_date, payment_method, is_transfer, counts_for_mei_limit,
               session_id, quote_id, installation_id, created_by
             ) VALUES ($1,$2,$3,'expense',$4,$5,'pendente',$6,$7,'Pix',false,false,$8,$9,$10,$11)`,
            [
              tenantId, accountId, catBySlug.get('consumiveis-obra') || null,
              `${quote.code} - Consumíveis & Deslocamento`,
              extrasCents, today, today,
              quote.session_id || null, quoteId, createdInstId, userId
            ]
          );
          financialCreatedCount++;
        }
      }

      await client.query('COMMIT');
      return {
        ok: true,
        installation_id: createdInstId,
        financial_created_count: financialCreatedCount
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Gera lançamentos mensais de recorrências ativas (SLA + Despesas Fixas) de forma 100% idempotente
   */
  async generateRecurrencesForMonth({ tenantId, yearMonth = null, userId = null }) {
    const today = todaySaoPauloYmd();
    const ym = yearMonth && /^\d{4}-\d{2}$/.test(yearMonth) ? yearMonth : today.slice(0, 7);
    const [yr, mo] = ym.split('-').map(n => parseInt(n, 10));
    const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();

    const recRes = await query(
      `SELECT * FROM financial_recurrences WHERE tenant_id = $1 AND COALESCE(ativo, true) = true`,
      [tenantId]
    );

    let created = 0;
    let skipped = 0;

    for (const r of recRes.rows) {
      const startYm = normalizeCivilDateYmd(r.start_date, today).slice(0, 7);
      const endYm = r.end_date ? normalizeCivilDateYmd(r.end_date).slice(0, 7) : null;
      if (ym < startYm || (endYm && ym > endYm)) {
        skipped++;
        continue;
      }

      const day = Math.min(Math.max(1, Number(r.due_day || 10)), lastDay);
      const dueYmd = `${ym}-${String(day).padStart(2, '0')}`;
      const status = dueYmd < today ? 'atrasado' : 'pendente';

      const existsCheck = await query(
        `SELECT id FROM financial_transactions WHERE tenant_id = $1 AND recurrence_id = $2 AND recurrence_period = $3 LIMIT 1`,
        [tenantId, r.id, ym]
      );
      if (existsCheck.rowCount > 0) {
        skipped++;
        continue;
      }

      await query(
        `INSERT INTO financial_transactions (
           tenant_id, account_id, category_id, type, description, amount_cents, status,
           competence_date, due_date, payment_method, is_transfer, counts_for_mei_limit,
           session_id, installation_id, supplier_id, recurrence_id, recurrence_period, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,false,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT DO NOTHING`,
        [
          tenantId, r.account_id, r.category_id || null, r.type, `${r.description} (${mo}/${yr})`,
          Number(r.amount_cents || 0), status, dueYmd, r.payment_method || 'Pix',
          Boolean(r.counts_for_mei_limit), r.session_id || null, r.installation_id || null,
          r.supplier_id || null, r.id, ym, userId
        ]
      );
      created++;
    }

    return { ok: true, period: ym, created, skipped };
  }

  /**
   * Visão Estratégica Financeira: KPIs, DRE Gerencial Caixa vs Competência, MEI, Break-Even, MRR, Obras e Projeção 30/60/90d
   */
  async getStrategicAnalytics(tenantId, { startDate = null, endDate = null, regime = 'caixa', year = null } = {}) {
    await this.ensureDefaultCategories(tenantId);
    const today = todaySaoPauloYmd();
    const targetYear = parseInt(year || today.slice(0, 4), 10) || parseInt(today.slice(0, 4), 10);
    const start = normalizeCivilDateYmd(startDate, `${today.slice(0, 7)}-01`);
    const end = normalizeCivilDateYmd(endDate, addDaysToCivilYmd(addMonthsToCivilYmd(`${today.slice(0, 7)}-01`, 1), -1));

    const [accounts, categories, txRes, cfgRes, quotesRes, recRes] = await Promise.all([
      this.listAccountsWithBalances(tenantId),
      query(`SELECT * FROM financial_categories WHERE tenant_id = $1`, [tenantId]),
      query(
        `SELECT t.*, c.name as category_name, c.dre_group
         FROM financial_transactions t
         LEFT JOIN financial_categories c ON c.id = t.category_id
         WHERE t.tenant_id = $1 AND t.status != 'cancelado'`,
        [tenantId]
      ),
      query(`SELECT mei_annual_limit_cents FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]),
      query(
        `SELECT q.*, COALESCE(NULLIF(TRIM(s.client_name), ''), s.remote_jid) as client_name
         FROM quotes q LEFT JOIN chat_sessions s ON s.id = q.session_id
         WHERE q.tenant_id = $1 AND q.status = 'aprovado' ORDER BY q.approved_at DESC`,
        [tenantId]
      ),
      query(
        `SELECT r.*, c.dre_group FROM financial_recurrences r
         LEFT JOIN financial_categories c ON c.id = r.category_id
         WHERE r.tenant_id = $1 AND COALESCE(r.ativo, true) = true`,
        [tenantId]
      )
    ]);

    const allTx = txRes.rows;
    const meiLimitCents = Number(cfgRes.rows[0]?.mei_annual_limit_cents || 8100000);
    const totalCashCents = accounts.filter(a => a.ativo !== false).reduce((sum, a) => sum + Number(a.current_balance_cents || 0), 0);

    // Helper para filtrar transações válidas DRE/Período no regime escolhido
    const getTxRefDate = (t) => regime === 'competencia'
      ? normalizeCivilDateYmd(t.competence_date)
      : normalizeCivilDateYmd(t.status === 'liquidado' ? (t.paid_at || t.due_date) : t.due_date);

    const periodNonTransfer = allTx.filter(t => {
      if (t.is_transfer) return false;
      const dt = getTxRefDate(t);
      if (!dt || dt < start || dt > end) return false;
      if (regime === 'caixa') return t.status === 'liquidado';
      return true;
    });

    // Soma de Entradas/Saídas realizados + em aberto no período selecionado (por due_date)
    let periodIncomePaid = 0, periodIncomePending = 0, periodIncomeOverdue = 0;
    let periodExpensePaid = 0, periodExpensePending = 0, periodExpenseOverdue = 0;
    for (const t of allTx) {
      if (t.is_transfer) continue;
      const amt = Number(t.amount_cents || 0);
      if (t.status === 'atrasado' && t.type === 'income') periodIncomeOverdue += amt;
      if (t.status === 'atrasado' && t.type === 'expense') periodExpenseOverdue += amt;

      const dt = normalizeCivilDateYmd(t.status === 'liquidado' ? (t.paid_at || t.due_date) : t.due_date);
      if (dt >= start && dt <= end) {
        if (t.type === 'income') {
          if (t.status === 'liquidado') periodIncomePaid += amt;
          else periodIncomePending += amt;
        } else {
          if (t.status === 'liquidado') periodExpensePaid += amt;
          else periodExpensePending += amt;
        }
      }
    }

    // Cálculo DRE Gerencial Estruturada
    let receitaBruta = 0;
    let impostosTaxas = 0;
    let custosVariaveis = 0;
    let despesasFixas = 0;
    let retiradas = 0;
    let naoOperacionalIn = 0;
    const revByCategory = new Map();
    const expByCategory = new Map();

    for (const t of periodNonTransfer) {
      const amt = Number(t.amount_cents || 0);
      const grp = t.dre_group || (t.type === 'income' ? 'revenue' : 'variable_cost');
      const catLabel = t.category_name || 'Sem categoria';

      if (t.type === 'income') {
        if (grp === 'non_operational_in') {
          naoOperacionalIn += amt;
        } else {
          receitaBruta += amt;
          revByCategory.set(catLabel, (revByCategory.get(catLabel) || 0) + amt);
        }
      } else {
        expByCategory.set(catLabel, (expByCategory.get(catLabel) || 0) + amt);
        if (grp === 'tax_fee') impostosTaxas += amt;
        else if (grp === 'fixed_expense') despesasFixas += amt;
        else if (grp === 'owner_draw') retiradas += amt;
        else custosVariaveis += amt;
      }
    }

    const receitaLiquida = receitaBruta - impostosTaxas;
    const margemContribuicao = receitaLiquida - custosVariaveis;
    const lucroOperacional = margemContribuicao - despesasFixas;
    const geracaoCaixaLiquida = lucroOperacional - retiradas + naoOperacionalIn;
    const margemLiquidaPct = receitaBruta > 0 ? Number(((lucroOperacional / receitaBruta) * 100).toFixed(2)) : 0;

    // Ponto de Equilíbrio (Break-Even) protegido contra IMC <= 0
    const imc = receitaBruta > 0 ? (margemContribuicao / receitaBruta) : 0;
    const breakEvenCents = (despesasFixas > 0 && imc > 0) ? Math.round(despesasFixas / imc) : null;

    // MRR de SLA ativo & cobertura de custos fixos
    let mrrSlaCents = 0;
    let monthlyFixedRecurrenceCents = 0;
    for (const r of recRes.rows) {
      if (r.type === 'income' && (r.dre_group === 'revenue' || !r.dre_group)) {
        mrrSlaCents += Number(r.amount_cents || 0);
      } else if (r.type === 'expense') {
        monthlyFixedRecurrenceCents += Number(r.amount_cents || 0);
      }
    }
    const fixedRefForCoverage = despesasFixas > 0 ? despesasFixas : monthlyFixedRecurrenceCents;
    const slaCoveragePct = fixedRefForCoverage > 0
      ? Number(((mrrSlaCents / fixedRefForCoverage) * 100).toFixed(1))
      : 0;

    // Termômetro do Limite Anual do MEI (soma receitas operacionais elegíveis no ano civil)
    let meiYearRevenueCents = 0;
    for (const t of allTx) {
      if (t.is_transfer || t.type !== 'income' || !t.counts_for_mei_limit) continue;
      if (regime === 'caixa' && t.status !== 'liquidado') continue;
      const dt = getTxRefDate(t);
      if (dt && dt.startsWith(`${targetYear}-`)) {
        meiYearRevenueCents += Number(t.amount_cents || 0);
      }
    }
    const meiPercentUsed = meiLimitCents > 0 ? Number(((meiYearRevenueCents / meiLimitCents) * 100).toFixed(2)) : 0;
    const meiRemainingCents = meiLimitCents - meiYearRevenueCents;
    const elapsedMonths = targetYear === parseInt(today.slice(0, 4), 10) ? Math.max(1, parseInt(today.slice(5, 7), 10)) : 12;
    const meiMonthlyAvgCents = Math.round(meiYearRevenueCents / elapsedMonths);
    const meiAnnualForecastCents = meiMonthlyAvgCents * 12;
    let meiAlertLevel = 'ok';
    if (meiPercentUsed >= 100) meiAlertLevel = 'exceeded_100';
    else if (meiPercentUsed >= 85) meiAlertLevel = 'critical_85';
    else if (meiPercentUsed >= 70) meiAlertLevel = 'warning_70';

    // Orçado vs Realizado por Obra (Quotes aprovados)
    const txByQuote = new Map();
    for (const t of allTx) {
      if (!t.quote_id || t.is_transfer) continue;
      if (!txByQuote.has(t.quote_id)) txByQuote.set(t.quote_id, []);
      txByQuote.get(t.quote_id).push(t);
    }

    const budgetedVsRealized = quotesRes.rows.map(q => {
      const qTx = txByQuote.get(q.id) || [];
      const realizedIncome = qTx.filter(t => t.type === 'income' && t.status === 'liquidado').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
      const realizedCost = qTx.filter(t => t.type === 'expense' && t.status === 'liquidado').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
      const realizedProfit = realizedIncome - realizedCost;
      const budgetedRev = Number(q.final_client_total_cents || 0);
      const budgetedCost = Number(q.total_internal_cost_cents || 0);
      const budgetedProfit = Number(q.estimated_net_profit_cents || 0);
      const realizedMarginPct = realizedIncome > 0 ? Number(((realizedProfit / realizedIncome) * 100).toFixed(2)) : 0;
      const costOverrun = realizedCost > budgetedCost && budgetedCost > 0;
      return {
        quote_id: q.id,
        code: q.code,
        title: q.title,
        client_name: q.client_name || 'Cliente',
        budgeted_revenue_cents: budgetedRev,
        realized_revenue_cents: realizedIncome,
        budgeted_cost_cents: budgetedCost,
        realized_cost_cents: realizedCost,
        budgeted_profit_cents: budgetedProfit,
        realized_profit_cents: realizedProfit,
        budgeted_margin_percent: Number(q.estimated_net_margin_percent || 0),
        realized_margin_percent: realizedMarginPct,
        cost_overrun: costOverrun
      };
    });

    // Série 12 meses (Entradas vs Saídas vs Lucro) + DRE Anual mês a mês
    const monthlySeries = [];
    for (let mIdx = 0; mIdx < 12; mIdx++) {
      const ym = `${targetYear}-${String(mIdx + 1).padStart(2, '0')}`;
      const mTx = allTx.filter(t => {
        if (t.is_transfer) return false;
        if (regime === 'caixa' && t.status !== 'liquidado') return false;
        const dt = getTxRefDate(t);
        return dt && dt.startsWith(ym);
      });
      const inc = mTx.filter(t => t.type === 'income' && t.dre_group !== 'non_operational_in').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
      const exp = mTx.filter(t => t.type === 'expense').reduce((s, t) => s + Number(t.amount_cents || 0), 0);
      monthlySeries.push({ month: ym, income_cents: inc, expense_cents: exp, net_cents: inc - exp });
    }

    // Projeção de Fluxo de Caixa (30 / 60 / 90 dias)
    const projectionWindows = [30, 60, 90].map(days => {
      const limitYmd = addDaysToCivilYmd(today, days);
      const openRecv = allTx.filter(t => !t.is_transfer && t.type === 'income' && ['pendente', 'atrasado'].includes(t.status) && normalizeCivilDateYmd(t.due_date) <= limitYmd)
        .reduce((s, t) => s + Number(t.amount_cents || 0), 0);
      const openPay = allTx.filter(t => !t.is_transfer && t.type === 'expense' && ['pendente', 'atrasado'].includes(t.status) && normalizeCivilDateYmd(t.due_date) <= limitYmd)
        .reduce((s, t) => s + Number(t.amount_cents || 0), 0);

      // Soma recorrências futuras não materializadas ainda nas próximas janelas (meses futuros dentro da janela)
      const monthsAhead = Math.floor(days / 30);
      let futureRecIn = 0;
      let futureRecOut = 0;
      for (let step = 1; step <= monthsAhead; step++) {
        const futYm = addMonthsToCivilYmd(`${today.slice(0, 7)}-01`, step).slice(0, 7);
        for (const r of recRes.rows) {
          const alreadyExists = allTx.some(t => t.recurrence_id === r.id && t.recurrence_period === futYm);
          if (alreadyExists) continue;
          const endYm = r.end_date ? normalizeCivilDateYmd(r.end_date).slice(0, 7) : null;
          if (endYm && futYm > endYm) continue;
          if (r.type === 'income') futureRecIn += Number(r.amount_cents || 0);
          else futureRecOut += Number(r.amount_cents || 0);
        }
      }

      const projectedBalanceCents = totalCashCents + openRecv + futureRecIn - openPay - futureRecOut;
      return {
        horizon_days: days,
        receivables_cents: openRecv + futureRecIn,
        payables_cents: openPay + futureRecOut,
        projected_balance_cents: projectedBalanceCents,
        rupture_alert: projectedBalanceCents < 0
      };
    });

    const pctRev = (val) => receitaBruta > 0 ? Number(((val / receitaBruta) * 100).toFixed(1)) : 0;

    return {
      period: { start, end, regime, year: targetYear },
      kpis: {
        total_cash_cents: totalCashCents,
        income_paid_cents: periodIncomePaid,
        income_pending_cents: periodIncomePending,
        income_overdue_cents: periodIncomeOverdue,
        expense_paid_cents: periodExpensePaid,
        expense_pending_cents: periodExpensePending,
        expense_overdue_cents: periodExpenseOverdue,
        net_profit_cents: lucroOperacional,
        net_margin_percent: margemLiquidaPct,
        mrr_sla_cents: mrrSlaCents,
        sla_fixed_coverage_percent: slaCoveragePct,
        break_even_cents: breakEvenCents
      },
      accounts,
      mei_thermometer: {
        year: targetYear,
        limit_cents: meiLimitCents,
        used_cents: meiYearRevenueCents,
        remaining_cents: meiRemainingCents,
        percent_used: meiPercentUsed,
        monthly_avg_cents: meiMonthlyAvgCents,
        annual_forecast_cents: meiAnnualForecastCents,
        alert_level: meiAlertLevel
      },
      dre: {
        receita_bruta_cents: receitaBruta,
        impostos_taxas_cents: impostosTaxas,
        receita_liquida_cents: receitaLiquida,
        custos_variaveis_cents: custosVariaveis,
        margem_contribuicao_cents: margemContribuicao,
        despesas_fixas_cents: despesasFixas,
        resultado_operacional_cents: lucroOperacional,
        retiradas_cents: retiradas,
        nao_operacional_cents: naoOperacionalIn,
        geracao_liquida_caixa_cents: geracaoCaixaLiquida,
        vertical_pct: {
          impostos_taxas: pctRev(impostosTaxas),
          receita_liquida: pctRev(receitaLiquida),
          custos_variaveis: pctRev(custosVariaveis),
          margem_contribuicao: pctRev(margemContribuicao),
          despesas_fixas: pctRev(despesasFixas),
          resultado_operacional: pctRev(lucroOperacional),
          retiradas: pctRev(retiradas),
          geracao_liquida_caixa: pctRev(geracaoCaixaLiquida)
        },
        revenue_breakdown: Array.from(revByCategory.entries()).map(([name, cents]) => ({ name, cents, pct: pctRev(cents) })).sort((a, b) => b.cents - a.cents),
        expense_pareto: Array.from(expByCategory.entries()).map(([name, cents]) => ({ name, cents })).sort((a, b) => b.cents - a.cents)
      },
      budgeted_vs_realized: budgetedVsRealized,
      monthly_series: monthlySeries,
      cash_projection: projectionWindows
    };
  }

  /**
   * Gera CSV com BOM UTF-8 pronto para Excel em português
   */
  generateCashflowCsv(transactions) {
    const header = ['Data Vencimento', 'Data Pagamento', 'Competencia', 'Tipo', 'Status', 'Categoria', 'Conta', 'Descricao', 'Valor (R$)', 'Forma Pgto', 'Conta p/ MEI', 'Transferencia'];
    const escapeCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [header.map(escapeCsv).join(';')];
    for (const t of transactions) {
      const val = (Number(t.amount_cents || 0) / 100).toFixed(2).replace('.', ',');
      lines.push([
        t.due_date || '',
        t.paid_at || '',
        t.competence_date || '',
        t.type === 'income' ? 'Entrada' : 'Saida',
        t.status || '',
        t.category_name || '',
        t.account_name || '',
        t.description || '',
        val,
        t.payment_method || '',
        t.counts_for_mei_limit ? 'Sim' : 'Nao',
        t.is_transfer ? 'Sim' : 'Nao'
      ].map(escapeCsv).join(';'));
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  generateDreCsv(analytics) {
    const d = analytics.dre;
    const fmt = (c) => (Number(c || 0) / 100).toFixed(2).replace('.', ',');
    const rows = [
      ['Linha DRE', 'Valor (R$)', '% Receita Bruta'],
      ['(+) Receita Bruta Operacional', fmt(d.receita_bruta_cents), '100,0%'],
      ['(-) Impostos e Taxas de Pagamento', fmt(-d.impostos_taxas_cents), `${d.vertical_pct.impostos_taxas}%`],
      ['(=) Receita Liquida', fmt(d.receita_liquida_cents), `${d.vertical_pct.receita_liquida}%`],
      ['(-) Custos Diretos Variaveis', fmt(-d.custos_variaveis_cents), `${d.vertical_pct.custos_variaveis}%`],
      ['(=) Margem de Contribuicao', fmt(d.margem_contribuicao_cents), `${d.vertical_pct.margem_contribuicao}%`],
      ['(-) Despesas Fixas Operacionais', fmt(-d.despesas_fixas_cents), `${d.vertical_pct.despesas_fixas}%`],
      ['(=) Resultado Operacional (Lucro)', fmt(d.resultado_operacional_cents), `${d.vertical_pct.resultado_operacional}%`],
      ['(-) Pro-labore / Retiradas', fmt(-d.retiradas_cents), `${d.vertical_pct.retiradas}%`],
      ['(=) Geracao Liquida de Caixa', fmt(d.geracao_liquida_caixa_cents), `${d.vertical_pct.geracao_liquida_caixa}%`]
    ];
    return '\uFEFF' + rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  }
}

module.exports = new FinancialService();
module.exports.FinancialService = FinancialService;
module.exports.DEFAULT_FINANCIAL_CATEGORIES = DEFAULT_FINANCIAL_CATEGORIES;
module.exports.PAYMENT_METHODS = PAYMENT_METHODS;
module.exports.todaySaoPauloYmd = todaySaoPauloYmd;
module.exports.normalizeCivilDateYmd = normalizeCivilDateYmd;
module.exports.addMonthsToCivilYmd = addMonthsToCivilYmd;
module.exports.addDaysToCivilYmd = addDaysToCivilYmd;
module.exports.splitAmountCentsExact = splitAmountCentsExact;
