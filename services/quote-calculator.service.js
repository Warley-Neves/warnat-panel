// ==============================================================================
// Calculadora de Instalações, Catálogo Unificado & Gestão de Orçamentos
// Aritmética 100% em centavos inteiros (BIGINT-safe, zero drift de ponto flutuante)
// ==============================================================================

const crypto = require('crypto');
const { query, getClient } = require('../database/db');
const crmAdvancedService = require('./crm-advanced.service');

const VALID_ITEM_TYPES = new Set(['equipamento', 'infraestrutura', 'consumivel', 'mao_de_obra']);
const VALID_UNITS = new Set(['un', 'm', 'cx', 'kit', 'hora', 'diaria', 'diária', 'ponto', 'metro', 'caixa']);
const VALID_QUOTE_STATUSES = new Set(['rascunho', 'enviado', 'em_negociacao', 'aprovado', 'recusado', 'expirado']);
const VALID_BILLING_REGIMES = new Set(['faturamento_direto', 'pacote_fechado']);
const VALID_PRICING_MODES = new Set(['margem_alvo', 'markup', 'preco_fechado']);

function toCents(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return fallback;
    return Math.round(val);
  }
  const str = String(val).trim();
  if (/^-?\d+$/.test(str)) return parseInt(str, 10);
  const num = parseDecimalInput(str, NaN);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(num * 100);
}

function reaisToCents(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = parseDecimalInput(val, NaN);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num * 100);
}

function parseDecimalInput(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  let str = String(val).trim().replace(/[R$\s]/g, '');
  if (str.includes(',') && str.includes('.')) {
    str = str.replace(/\./g, '').replace(',', '.');
  } else if (str.includes(',')) {
    str = str.replace(',', '.');
  }
  const parsed = Number(str);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function formatBRLFromCents(cents) {
  const n = Number(cents || 0) / 100;
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/**
 * Calcula totais do orçamento em centavos inteiros com precisão contábil
 */
function calculateQuoteTotals(payload = {}) {
  const billingRegime = VALID_BILLING_REGIMES.has(payload.billing_regime)
    ? payload.billing_regime
    : 'pacote_fechado';
  const pricingMode = VALID_PRICING_MODES.has(payload.pricing_mode)
    ? payload.pricing_mode
    : 'margem_alvo';

  const targetMarginPct = Math.max(0, parseDecimalInput(payload.target_margin_percent, 45));
  const markupPct = Math.max(0, parseDecimalInput(payload.markup_percent, 80));
  const warrantyReservePct = Math.max(0, Math.min(50, parseDecimalInput(payload.warranty_reserve_percent, 3)));
  const taxCardPct = Math.max(0, Math.min(99.99, parseDecimalInput(payload.tax_card_percent, 0)));

  if (pricingMode === 'margem_alvo' && (targetMarginPct + taxCardPct) >= 100) {
    const err = new Error('Margem alvo (%) + Taxas/Impostos (%) não podem atingir ou ultrapassar 100%.');
    err.statusCode = 400;
    throw err;
  }

  const laborOwnCents = Math.max(0, toCents(payload.labor_own_cents, 0));
  const partnerDays = Math.max(0, parseDecimalInput(payload.partner_days, 0));
  const partnerDailyCents = Math.max(0, toCents(payload.partner_daily_cents, 0));
  const partnerFixedCents = Math.max(0, toCents(payload.partner_fixed_cents, 0));
  const partnerTotalCents = (partnerDays > 0 && partnerDailyCents > 0 ? Math.round(partnerDays * partnerDailyCents) : 0) + partnerFixedCents;
  const extraConsumablesCents = Math.max(0, toCents(payload.extra_consumables_cents, 0));
  const travelCostCents = Math.max(0, toCents(payload.travel_cost_cents, 0));

  const operationalCostCents = laborOwnCents + partnerTotalCents + extraConsumablesCents + travelCostCents;

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  let directEquipmentCents = 0;
  let companyEquipmentCents = 0;
  let companyServiceItemsCostCents = 0;

  const normalizedItems = rawItems.map((it, idx) => {
    const qty = Math.max(0.001, parseDecimalInput(it.quantity, 1));
    const unitCostCents = Math.max(0, toCents(it.unit_cost_cents, 0));
    const itemType = VALID_ITEM_TYPES.has(it.item_type) ? it.item_type : 'equipamento';
    const itemRegime = VALID_BILLING_REGIMES.has(it.billing_mode) ? it.billing_mode : billingRegime;
    const isDirect = itemRegime === 'faturamento_direto' && itemType === 'equipamento';
    const subtotalCostCents = Math.round(qty * unitCostCents);

    if (isDirect) {
      directEquipmentCents += subtotalCostCents;
    } else if (itemType === 'mao_de_obra') {
      companyServiceItemsCostCents += subtotalCostCents;
    } else {
      companyEquipmentCents += subtotalCostCents;
    }

    return {
      material_id: it.material_id || null,
      supplier_id: it.supplier_id || null,
      line_order: idx + 1,
      item_type: itemType,
      billing_mode: itemRegime,
      is_direct: isDirect,
      name: String(it.name || 'Item').trim().slice(0, 200),
      brand: it.brand ? String(it.brand).trim().slice(0, 100) : null,
      model_sku: it.model_sku ? String(it.model_sku).trim().slice(0, 120) : null,
      technical_spec: it.technical_spec ? String(it.technical_spec).trim() : null,
      quantity: Number(qty.toFixed(3)),
      unit: String(it.unit || 'un').trim().slice(0, 30),
      unit_cost_cents: unitCostCents,
      subtotal_cost_cents: subtotalCostCents,
      manual_sale_cents: it.unit_sale_cents !== undefined && it.unit_sale_cents !== null && it.unit_sale_cents !== ''
        ? Math.max(0, toCents(it.unit_sale_cents, 0))
        : null
    };
  });

  // Custo base faturado pela empresa (equipamentos próprios + itens de MO + custos operacionais da obra)
  const companyBaseCostCents = companyEquipmentCents + companyServiceItemsCostCents + operationalCostCents;

  let grossBeforeDiscountCents = 0;
  if (pricingMode === 'margem_alvo') {
    const denom = 1 - ((targetMarginPct + taxCardPct) / 100);
    grossBeforeDiscountCents = companyBaseCostCents > 0 ? Math.round(companyBaseCostCents / denom) : 0;
  } else if (pricingMode === 'markup') {
    grossBeforeDiscountCents = Math.round(companyBaseCostCents * (1 + (markupPct / 100)));
  } else {
    grossBeforeDiscountCents = Math.max(0, toCents(payload.closed_price_cents, 0));
  }

  const discountType = payload.discount_type === 'percent' ? 'percent' : 'fixed';
  const rawDiscountVal = Math.max(0, parseDecimalInput(payload.discount_value, 0));
  let discountCents = 0;
  if (discountType === 'percent') {
    discountCents = Math.min(grossBeforeDiscountCents, Math.round(grossBeforeDiscountCents * (Math.min(100, rawDiscountVal) / 100)));
  } else {
    discountCents = Math.min(grossBeforeDiscountCents, Math.round(rawDiscountVal * 100));
  }

  const finalClientTotalCents = Math.max(0, grossBeforeDiscountCents - discountCents);

  const warrantyReserveCents = Math.round(finalClientTotalCents * (warrantyReservePct / 100));
  const taxCardCents = Math.round(finalClientTotalCents * (taxCardPct / 100));
  const totalInternalCostCents = companyBaseCostCents + warrantyReserveCents + taxCardCents;
  const estimatedNetProfitCents = finalClientTotalCents - totalInternalCostCents;
  const estimatedNetMarginPercent = finalClientTotalCents > 0
    ? Number(((estimatedNetProfitCents / finalClientTotalCents) * 100).toFixed(2))
    : 0;

  let healthColor = 'green';
  if (estimatedNetMarginPercent < 25) healthColor = 'red';
  else if (estimatedNetMarginPercent < 40) healthColor = 'yellow';

  // Distribui valores de venda nos itens faturados pela empresa para o cliente
  const companyRatio = companyBaseCostCents > 0 ? (grossBeforeDiscountCents / companyBaseCostCents) : 1;
  let subtotalEquipmentClientCents = 0;
  let companyNonServiceSaleSum = 0;

  const computedItems = normalizedItems.map(it => {
    let unitSaleCents;
    let subtotalSaleCents;
    if (it.is_direct) {
      // Equipamento em Faturamento Direto mostra custo de referência do distribuidor para compra direta
      unitSaleCents = it.unit_cost_cents;
      subtotalSaleCents = it.subtotal_cost_cents;
      subtotalEquipmentClientCents += subtotalSaleCents;
    } else {
      subtotalSaleCents = Math.round(it.subtotal_cost_cents * companyRatio);
      unitSaleCents = it.quantity > 0 ? Math.round(subtotalSaleCents / it.quantity) : 0;
      if (it.item_type === 'mao_de_obra') {
        // Parte de serviços
      } else {
        companyNonServiceSaleSum += subtotalSaleCents;
        subtotalEquipmentClientCents += subtotalSaleCents;
      }
    }
    return {
      ...it,
      unit_sale_cents: unitSaleCents,
      subtotal_sale_cents: subtotalSaleCents
    };
  });

  // Garante fechamento exato ao centavo: Valor Serviços + Equipamentos da Empresa - Desconto = final_client_total_cents
  const subtotalServicesClientCents = Math.max(0, grossBeforeDiscountCents - companyNonServiceSaleSum);

  return {
    billing_regime: billingRegime,
    pricing_mode: pricingMode,
    target_margin_percent: targetMarginPct,
    markup_percent: markupPct,
    closed_price_cents: pricingMode === 'preco_fechado' ? grossBeforeDiscountCents : null,
    labor_own_cents: laborOwnCents,
    partner_days: partnerDays,
    partner_daily_cents: partnerDailyCents,
    partner_fixed_cents: partnerFixedCents,
    partner_total_cents: partnerTotalCents,
    extra_consumables_cents: extraConsumablesCents,
    travel_cost_cents: travelCostCents,
    warranty_reserve_percent: warrantyReservePct,
    warranty_reserve_cents: warrantyReserveCents,
    tax_card_percent: taxCardPct,
    tax_card_cents: taxCardCents,
    discount_type: discountType,
    discount_value: rawDiscountVal,
    discount_cents: discountCents,
    direct_equipment_cents: directEquipmentCents,
    company_equipment_cents: companyEquipmentCents,
    operational_cost_cents: operationalCostCents,
    company_base_cost_cents: companyBaseCostCents,
    total_internal_cost_cents: totalInternalCostCents,
    subtotal_equipment_client_cents: subtotalEquipmentClientCents,
    subtotal_services_client_cents: subtotalServicesClientCents,
    gross_before_discount_cents: grossBeforeDiscountCents,
    final_client_total_cents: finalClientTotalCents,
    estimated_net_profit_cents: estimatedNetProfitCents,
    estimated_net_margin_percent: estimatedNetMarginPercent,
    health_color: healthColor,
    items: computedItems
  };
}

class QuoteCalculatorService {
  /**
   * Catálogo unificado (estendendo materials + menor custo ativo entre fornecedores)
   */
  async listCatalogItems(tenantId, filters = {}) {
    await crmAdvancedService.ensureDefaultMaterialCategories(tenantId);

    const [matsRes, bestPricesRes] = await Promise.all([
      query(
        `SELECT m.*, mc.name as category_name, mc.slug as category_slug
         FROM materials m
         LEFT JOIN material_categories mc ON mc.id = m.category_id AND mc.tenant_id = m.tenant_id
         WHERE m.tenant_id = $1 AND ($2::boolean = true OR COALESCE(m.ativo, true) = true)
         ORDER BY m.name ASC`,
        [tenantId, filters.include_inactive === true]
      ),
      query(
        `SELECT p.material_id, p.supplier_id, p.unit_price, p.price_updated_at, p.in_stock,
                s.nome as supplier_nome, s.nome_fantasia as supplier_fantasia, s.empresa as supplier_empresa
         FROM supplier_material_prices p
         JOIN tenant_suppliers s ON s.id = p.supplier_id AND s.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1 AND COALESCE(s.ativo, true) = true
         ORDER BY p.unit_price ASC, p.price_updated_at DESC`,
        [tenantId]
      )
    ]);

    const bestByMat = new Map();
    for (const p of bestPricesRes.rows) {
      if (!bestByMat.has(p.material_id)) {
        bestByMat.set(p.material_id, {
          supplier_id: p.supplier_id,
          supplier_name: p.supplier_fantasia || p.supplier_empresa || p.supplier_nome,
          best_cost_cents: Math.round(Number(p.unit_price || 0) * 100),
          unit_price: Number(p.unit_price || 0),
          price_updated_at: p.price_updated_at,
          in_stock: Boolean(p.in_stock)
        });
      }
    }

    let items = matsRes.rows.map(m => {
      const best = bestByMat.get(m.id) || null;
      const defaultCostCents = Number(m.default_cost_cents || 0);
      const defaultMargin = Number(m.default_margin_percent ?? 40);
      const saleCents = Number(m.default_sale_price_cents || 0) ||
        (defaultCostCents > 0 ? Math.round(defaultCostCents * (1 + defaultMargin / 100)) : 0);

      return {
        ...m,
        code_sku: m.code_sku || m.model_sku || null,
        item_type: m.item_type || 'equipamento',
        default_cost_cents: defaultCostCents,
        default_margin_percent: defaultMargin,
        default_sale_price_cents: saleCents,
        technical_spec: m.technical_spec || m.specification || null,
        warranty_months: Number(m.warranty_months ?? 12),
        best_supplier: best
      };
    });

    if (filters.item_type && filters.item_type !== 'all') {
      items = items.filter(i => i.item_type === filters.item_type);
    }
    if (filters.category_id && filters.category_id !== 'all') {
      items = items.filter(i => i.category_id === filters.category_id);
    }
    if (filters.search) {
      const q = String(filters.search).toLowerCase().trim();
      items = items.filter(i =>
        (i.name || '').toLowerCase().includes(q) ||
        (i.code_sku || '').toLowerCase().includes(q) ||
        (i.brand || '').toLowerCase().includes(q) ||
        (i.technical_spec || '').toLowerCase().includes(q)
      );
    }
    return items;
  }

  async upsertCatalogItem(tenantId, payload, id = null) {
    const name = String(payload.name || '').trim();
    if (!name) return { ok: false, status: 400, error: 'Nome do equipamento/item é obrigatório.' };

    const itemType = VALID_ITEM_TYPES.has(payload.item_type) ? payload.item_type : 'equipamento';
    const unit = payload.unit ? String(payload.unit).trim() : 'un';
    const codeSku = payload.code_sku || payload.model_sku || null;
    const defaultCostCents = Math.max(0, toCents(payload.default_cost_cents, 0));
    const defaultMarginPct = Math.max(0, parseDecimalInput(payload.default_margin_percent, 40));
    const defaultSaleCents = payload.default_sale_price_cents !== undefined && payload.default_sale_price_cents !== '' && payload.default_sale_price_cents !== null
      ? Math.max(0, toCents(payload.default_sale_price_cents, 0))
      : (defaultCostCents > 0 ? Math.round(defaultCostCents * (1 + defaultMarginPct / 100)) : 0);
    const warrantyMonths = Math.max(0, parseInt(payload.warranty_months ?? 12, 10) || 0);
    const spec = payload.technical_spec || payload.specification || null;

    if (id) {
      const upd = await query(
        `UPDATE materials
         SET category_id = $1, name = $2, brand = $3, model_sku = $4, code_sku = $4,
             item_type = $5, unit = $6, default_cost_cents = $7, default_margin_percent = $8,
             default_sale_price_cents = $9, technical_spec = $10, specification = $10,
             warranty_months = $11, ativo = $12, updated_at = now()
         WHERE id = $13 AND tenant_id = $14
         RETURNING *`,
        [
          payload.category_id || null, name,
          payload.brand ? String(payload.brand).trim() : null,
          codeSku ? String(codeSku).trim() : null,
          itemType, unit, defaultCostCents, defaultMarginPct, defaultSaleCents,
          spec ? String(spec).trim() : null,
          warrantyMonths,
          payload.is_active !== false && payload.ativo !== false,
          id, tenantId
        ]
      );
      if (upd.rowCount === 0) return { ok: false, status: 404, error: 'Item não encontrado neste tenant.' };
      return { ok: true, item: upd.rows[0] };
    }

    const ins = await query(
      `INSERT INTO materials (
         tenant_id, category_id, name, brand, model_sku, code_sku, item_type, unit,
         default_cost_cents, default_margin_percent, default_sale_price_cents,
         technical_spec, specification, warranty_months, ativo
       ) VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$11,$12,true)
       RETURNING *`,
      [
        tenantId, payload.category_id || null, name,
        payload.brand ? String(payload.brand).trim() : null,
        codeSku ? String(codeSku).trim() : null,
        itemType, unit, defaultCostCents, defaultMarginPct, defaultSaleCents,
        spec ? String(spec).trim() : null,
        warrantyMonths
      ]
    );
    return { ok: true, item: ins.rows[0] };
  }

  async generateNextQuoteCode(dbClient, tenantId) {
    const year = new Date().getFullYear();
    const res = await dbClient.query(
      `SELECT code FROM quotes WHERE tenant_id = $1 AND code LIKE $2 ORDER BY code DESC LIMIT 1`,
      [tenantId, `ORC-${year}-%`]
    );
    let seq = 1;
    if (res.rowCount > 0 && res.rows[0].code) {
      const parts = String(res.rows[0].code).split('-');
      const lastNum = parseInt(parts[2] || '0', 10);
      if (Number.isFinite(lastNum)) seq = lastNum + 1;
    }
    return `ORC-${year}-${String(seq).padStart(4, '0')}`;
  }

  async listQuotes(tenantId, filters = {}) {
    const res = await query(
      `SELECT q.*,
              COALESCE(NULLIF(TRIM(s.client_name), ''), NULLIF(TRIM(c.nome), ''), s.remote_jid) as client_name,
              s.empresa as client_empresa, s.telefone_normalizado as client_phone
       FROM quotes q
       LEFT JOIN chat_sessions s ON s.id = q.session_id AND s.tenant_id = q.tenant_id
       LEFT JOIN customer_profiles c ON c.id = q.customer_id AND c.tenant_id = q.tenant_id
       WHERE q.tenant_id = $1
       ORDER BY q.created_at DESC`,
      [tenantId]
    );
    let rows = res.rows;
    if (filters.status && filters.status !== 'all') {
      rows = rows.filter(r => r.status === filters.status);
    }
    if (filters.session_id) {
      rows = rows.filter(r => r.session_id === filters.session_id);
    }
    if (filters.search) {
      const q = String(filters.search).toLowerCase().trim();
      rows = rows.filter(r =>
        (r.code || '').toLowerCase().includes(q) ||
        (r.title || '').toLowerCase().includes(q) ||
        (r.client_name || '').toLowerCase().includes(q) ||
        (r.client_empresa || '').toLowerCase().includes(q)
      );
    }
    return rows;
  }

  async getQuoteDetail(tenantId, quoteId) {
    const qRes = await query(
      `SELECT q.*,
              COALESCE(NULLIF(TRIM(s.client_name), ''), NULLIF(TRIM(c.nome), ''), s.remote_jid) as client_name,
              s.empresa as client_empresa, s.cpf_cnpj as client_document, s.email as client_email,
              s.telefone_normalizado as client_phone, s.cidade_bairro as client_address,
              c.endereco_completo as customer_address
       FROM quotes q
       LEFT JOIN chat_sessions s ON s.id = q.session_id AND s.tenant_id = q.tenant_id
       LEFT JOIN customer_profiles c ON c.id = q.customer_id AND c.tenant_id = q.tenant_id
       WHERE q.id = $1 AND q.tenant_id = $2`,
      [quoteId, tenantId]
    );
    if (qRes.rowCount === 0) return null;
    const [itemsRes, propsRes, txRes] = await Promise.all([
      query(`SELECT * FROM quote_items WHERE tenant_id = $1 AND quote_id = $2 ORDER BY line_order ASC`, [tenantId, quoteId]),
      query(`SELECT id, version, title, docx_filename, pdf_filename, render_engine, sent_via_whatsapp, sent_whatsapp_at, created_at FROM generated_proposals WHERE tenant_id = $1 AND quote_id = $2 ORDER BY created_at DESC`, [tenantId, quoteId]),
      query(`SELECT id, type, description, amount_cents, status, due_date, paid_at FROM financial_transactions WHERE tenant_id = $1 AND quote_id = $2 ORDER BY due_date ASC`, [tenantId, quoteId])
    ]);
    return {
      quote: qRes.rows[0],
      items: itemsRes.rows,
      generated_proposals: propsRes.rows,
      financial_transactions: txRes.rows
    };
  }

  async saveQuote({ tenantId, userId = null, payload, quoteId = null }) {
    const title = String(payload.title || '').trim();
    if (!title) return { ok: false, status: 400, error: 'Título do projeto/orçamento é obrigatório.' };

    let calc;
    try {
      calc = calculateQuoteTotals(payload);
    } catch (calcErr) {
      return { ok: false, status: calcErr.statusCode || 400, error: calcErr.message };
    }

    const status = VALID_QUOTE_STATUSES.has(payload.status) ? payload.status : 'rascunho';
    const sessionId = payload.session_id || null;
    let customerId = payload.customer_id || null;

    const client = await getClient();
    try {
      await client.query('BEGIN');

      if (sessionId) {
        const sCheck = await client.query(
          `SELECT s.id, c.id as customer_id FROM chat_sessions s
           LEFT JOIN customer_profiles c ON c.tenant_id = s.tenant_id AND c.remote_jid = s.remote_jid
           WHERE s.id = $1 AND s.tenant_id = $2`,
          [sessionId, tenantId]
        );
        if (sCheck.rowCount === 0) {
          await client.query('ROLLBACK');
          return { ok: false, status: 404, error: 'Lead/cliente selecionado não pertence a este tenant.' };
        }
        if (!customerId) customerId = sCheck.rows[0].customer_id || null;
      }

      let savedQuote;
      if (quoteId) {
        const curRes = await client.query(`SELECT * FROM quotes WHERE id = $1 AND tenant_id = $2`, [quoteId, tenantId]);
        if (curRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return { ok: false, status: 404, error: 'Orçamento não encontrado neste tenant.' };
        }
        const upd = await client.query(
          `UPDATE quotes SET
             session_id = $1, customer_id = $2, title = $3, project_address = $4,
             execution_deadline = $5, payment_terms = $6, service_warranty_text = $7,
             equipment_warranty_text = $8, valid_until = $9, technical_notes = $10,
             status = $11, billing_regime = $12, pricing_mode = $13,
             target_margin_percent = $14, markup_percent = $15, closed_price_cents = $16,
             labor_own_cents = $17, partner_days = $18, partner_daily_cents = $19,
             partner_fixed_cents = $20, extra_consumables_cents = $21, travel_cost_cents = $22,
             warranty_reserve_percent = $23, tax_card_percent = $24,
             discount_type = $25, discount_value = $26,
             include_sla = $27, sla_monthly_cents = $28, sla_description = $29,
             direct_equipment_cents = $30, company_equipment_cents = $31,
             operational_cost_cents = $32, total_internal_cost_cents = $33,
             subtotal_equipment_client_cents = $34, subtotal_services_client_cents = $35,
             discount_cents = $36, final_client_total_cents = $37,
             estimated_net_profit_cents = $38, estimated_net_margin_percent = $39,
             updated_at = now()
           WHERE id = $40 AND tenant_id = $41
           RETURNING *`,
          [
            sessionId, customerId, title, payload.project_address || null,
            payload.execution_deadline || '3 a 5 dias úteis',
            payload.payment_terms || '50% de sinal na aprovação + 50% na entrega técnica (ou até 6x sem juros)',
            payload.service_warranty_text || '90 dias para serviços e mão de obra',
            payload.equipment_warranty_text || '12 meses de garantia do fabricante',
            payload.valid_until || null,
            payload.technical_notes || null,
            status, calc.billing_regime, calc.pricing_mode,
            calc.target_margin_percent, calc.markup_percent, calc.closed_price_cents,
            calc.labor_own_cents, calc.partner_days, calc.partner_daily_cents,
            calc.partner_fixed_cents, calc.extra_consumables_cents, calc.travel_cost_cents,
            calc.warranty_reserve_percent, calc.tax_card_percent,
            calc.discount_type, calc.discount_value,
            Boolean(payload.include_sla), Math.max(0, toCents(payload.sla_monthly_cents, 0)), payload.sla_description || null,
            calc.direct_equipment_cents, calc.company_equipment_cents,
            calc.operational_cost_cents, calc.total_internal_cost_cents,
            calc.subtotal_equipment_client_cents, calc.subtotal_services_client_cents,
            calc.discount_cents, calc.final_client_total_cents,
            calc.estimated_net_profit_cents, calc.estimated_net_margin_percent,
            quoteId, tenantId
          ]
        );
        savedQuote = upd.rows[0];
        await client.query(`DELETE FROM quote_items WHERE quote_id = $1 AND tenant_id = $2`, [quoteId, tenantId]);
      } else {
        const code = payload.code || await this.generateNextQuoteCode(client, tenantId);
        const version = Number(payload.version || 1);
        const ins = await client.query(
          `INSERT INTO quotes (
             tenant_id, code, version, parent_quote_id, session_id, customer_id,
             title, project_address, execution_deadline, payment_terms,
             service_warranty_text, equipment_warranty_text, valid_until, technical_notes,
             status, billing_regime, pricing_mode,
             target_margin_percent, markup_percent, closed_price_cents,
             labor_own_cents, partner_days, partner_daily_cents, partner_fixed_cents,
             extra_consumables_cents, travel_cost_cents, warranty_reserve_percent, tax_card_percent,
             discount_type, discount_value, include_sla, sla_monthly_cents, sla_description,
             direct_equipment_cents, company_equipment_cents, operational_cost_cents,
             total_internal_cost_cents, subtotal_equipment_client_cents, subtotal_services_client_cents,
             discount_cents, final_client_total_cents, estimated_net_profit_cents,
             estimated_net_margin_percent, created_by
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
             $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44
           ) RETURNING *`,
          [
            tenantId, code, version, payload.parent_quote_id || null, sessionId, customerId,
            title, payload.project_address || null,
            payload.execution_deadline || '3 a 5 dias úteis',
            payload.payment_terms || '50% de sinal na aprovação + 50% na entrega técnica (ou até 6x sem juros)',
            payload.service_warranty_text || '90 dias para serviços e mão de obra',
            payload.equipment_warranty_text || '12 meses de garantia do fabricante',
            payload.valid_until || null,
            payload.technical_notes || null,
            status, calc.billing_regime, calc.pricing_mode,
            calc.target_margin_percent, calc.markup_percent, calc.closed_price_cents,
            calc.labor_own_cents, calc.partner_days, calc.partner_daily_cents, calc.partner_fixed_cents,
            calc.extra_consumables_cents, calc.travel_cost_cents, calc.warranty_reserve_percent, calc.tax_card_percent,
            calc.discount_type, calc.discount_value,
            Boolean(payload.include_sla), Math.max(0, toCents(payload.sla_monthly_cents, 0)), payload.sla_description || null,
            calc.direct_equipment_cents, calc.company_equipment_cents, calc.operational_cost_cents,
            calc.total_internal_cost_cents, calc.subtotal_equipment_client_cents, calc.subtotal_services_client_cents,
            calc.discount_cents, calc.final_client_total_cents, calc.estimated_net_profit_cents,
            calc.estimated_net_margin_percent, userId
          ]
        );
        savedQuote = ins.rows[0];
      }

      for (const it of calc.items) {
        await client.query(
          `INSERT INTO quote_items (
             tenant_id, quote_id, material_id, supplier_id, line_order, item_type, billing_mode,
             name, brand, model_sku, technical_spec, quantity, unit,
             unit_cost_cents, unit_sale_cents, subtotal_cost_cents, subtotal_sale_cents
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            tenantId, savedQuote.id, it.material_id, it.supplier_id, it.line_order, it.item_type, it.billing_mode,
            it.name, it.brand, it.model_sku, it.technical_spec, it.quantity, it.unit,
            it.unit_cost_cents, it.unit_sale_cents, it.subtotal_cost_cents, it.subtotal_sale_cents
          ]
        );
      }

      // Sincroniza valor da oportunidade + timeline do CRM
      if (sessionId) {
        const valorReais = Number((calc.final_client_total_cents / 100).toFixed(2));
        await client.query(
          `UPDATE chat_sessions
           SET valor_estimado = $1,
               etapa_funil = CASE WHEN etapa_funil IN ('novo', 'qualificacao', 'agendado') AND $2 IN ('enviado', 'em_negociacao') THEN 'proposta' ELSE etapa_funil END,
               last_contact_at = now(),
               last_interaction = now()
           WHERE id = $3 AND tenant_id = $4`,
          [valorReais, status, sessionId, tenantId]
        );

        await crmAdvancedService.logActivity(client, {
          tenantId,
          sessionId,
          userId,
          activityType: 'proposal',
          channel: 'crm',
          title: `Orçamento ${savedQuote.code} v${savedQuote.version} (${status})`,
          description: `${title} — Total Empresa: ${formatBRLFromCents(calc.final_client_total_cents)}`,
          metadata: { quote_id: savedQuote.id, code: savedQuote.code, version: savedQuote.version, final_client_total_cents: calc.final_client_total_cents }
        });
      }

      await client.query('COMMIT');
      return { ok: true, quote: savedQuote, calculated: calc };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async duplicateRevision({ tenantId, quoteId, userId = null }) {
    const detail = await this.getQuoteDetail(tenantId, quoteId);
    if (!detail) return { ok: false, status: 404, error: 'Orçamento não encontrado neste tenant.' };
    const q = detail.quote;
    const verRes = await query(
      `SELECT COALESCE(MAX(version), 1)::int as max_v FROM quotes WHERE tenant_id = $1 AND code = $2`,
      [tenantId, q.code]
    );
    const nextVersion = Number(verRes.rows[0]?.max_v || 1) + 1;

    return this.saveQuote({
      tenantId,
      userId,
      payload: {
        ...q,
        code: q.code,
        version: nextVersion,
        parent_quote_id: q.id,
        status: 'rascunho',
        items: detail.items
      }
    });
  }
}

module.exports = new QuoteCalculatorService();
module.exports.QuoteCalculatorService = QuoteCalculatorService;
module.exports.calculateQuoteTotals = calculateQuoteTotals;
module.exports.toCents = toCents;
module.exports.reaisToCents = reaisToCents;
module.exports.parseDecimalInput = parseDecimalInput;
module.exports.formatBRLFromCents = formatBRLFromCents;
module.exports.VALID_ITEM_TYPES = VALID_ITEM_TYPES;
module.exports.VALID_BILLING_REGIMES = VALID_BILLING_REGIMES;
module.exports.VALID_PRICING_MODES = VALID_PRICING_MODES;
