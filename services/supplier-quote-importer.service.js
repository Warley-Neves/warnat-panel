// ==============================================================================
// Importador Inteligente de Orçamentos de Fornecedores
// Suporta PDF digital, planilhas (.xlsx / .csv / .tsv), texto WhatsApp e imagens
// ==============================================================================

const path = require('path');
const PizZip = require('pizzip');
const { PDFParse } = require('pdf-parse');
const OpenAI = require('openai');
const { query, getClient } = require('../database/db');
const crmAdvancedService = require('./crm-advanced.service');
const { parseDecimalInput, toCents } = require('./quote-calculator.service');

const MAX_QUOTE_UPLOAD_BYTES = 15 * 1024 * 1024;
const ALLOWED_EXTS = new Set(['.pdf', '.xlsx', '.xls', '.csv', '.tsv', '.txt', '.jpg', '.jpeg', '.png', '.webp']);

function sanitizeFilename(name) {
  return path.basename(String(name || 'orcamento.txt')).replace(/[^\w.\-() ]+/g, '_').slice(0, 180) || 'orcamento.txt';
}

/**
 * Lê planilhas .xlsx nativamente usando PizZip (zero vulnerabilidades de segurança)
 */
function extractTextFromXlsxBuffer(buffer) {
  const zip = new PizZip(buffer);
  const sharedStrings = [];
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = ssFile.asText();
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      const text = tMatches.map(t => decodeXmlEntities(t.replace(/<[^>]+>/g, ''))).join('');
      sharedStrings.push(text);
    }
  }

  const sheetFiles = Object.keys(zip.files)
    .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort();

  const lines = [];
  for (const sf of sheetFiles) {
    const xml = zip.file(sf).asText();
    const rowMatches = xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
    for (const rowXml of rowMatches) {
      const cellMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) || [];
      const cells = [];
      for (const cellXml of cellMatches) {
        const typeMatch = cellXml.match(/\bt="([^"]+)"/i);
        const cellType = typeMatch ? typeMatch[1] : 'n';
        let val = '';
        if (cellType === 'inlineStr') {
          const tMatches = cellXml.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
          val = tMatches.map(t => decodeXmlEntities(t.replace(/<[^>]+>/g, ''))).join('');
        } else {
          const vMatch = cellXml.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : '';
          if (cellType === 's') {
            const idx = parseInt(rawVal, 10);
            val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : rawVal;
          } else {
            val = rawVal;
          }
        }
        if (val !== '') cells.push(val.trim());
      }
      if (cells.length > 0) lines.push(cells.join(' | '));
    }
  }
  return lines.join('\n');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function normalizeTextTokens(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length >= 2);
}

function matchBestCatalogItem(description, modelSku, catalogItems) {
  if (!Array.isArray(catalogItems) || catalogItems.length === 0) return null;
  const skuClean = String(modelSku || '').trim().toLowerCase();
  if (skuClean && skuClean.length >= 3) {
    const exactSku = catalogItems.find(c =>
      String(c.code_sku || c.model_sku || '').trim().toLowerCase() === skuClean
    );
    if (exactSku) return { item: exactSku, score: 0.99 };
  }

  const descTokens = new Set(normalizeTextTokens(description));
  if (descTokens.size === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const cat of catalogItems) {
    const catTokens = normalizeTextTokens(`${cat.name} ${cat.brand || ''} ${cat.code_sku || cat.model_sku || ''}`);
    if (catTokens.length === 0) continue;
    let hits = 0;
    for (const tk of catTokens) {
      if (descTokens.has(tk)) hits++;
    }
    const score = hits / Math.max(2, Math.min(descTokens.size, catTokens.length));
    if (score > bestScore) {
      bestScore = score;
      best = cat;
    }
  }
  return bestScore >= 0.45 && best ? { item: best, score: Number(bestScore.toFixed(2)) } : null;
}

/**
 * Parser heurístico resiliente para linhas de orçamento (PDF, CSV, XLSX, texto WhatsApp)
 */
function parseRawTextToQuoteItems(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const warnings = [];
  const items = [];
  let freightCents = 0;
  let validUntil = null;
  let detectedCnpj = null;

  const cnpjMatch = String(rawText || '').match(/\b(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})\b/);
  if (cnpjMatch) detectedCnpj = cnpjMatch[1];

  const validMatch = String(rawText || '').match(/validade[^:\n]*[:\s]+(\d{2}[\/\-]\d{2}[\/\-]\d{4})/i);
  if (validMatch) {
    const [dd, mm, yyyy] = validMatch[1].split(/[\/\-]/);
    if (yyyy && mm && dd) validUntil = `${yyyy}-${mm}-${dd}`;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(descri[cç][aã]o|item|produto|qtd|quantidade|total geral|subtotal|obs|cliente|vendedor|data|cnpj|or[cç]amento)\b/i.test(line) && !/R\$\s*\d/.test(line)) {
      continue;
    }

    if (/\bfrete\b/i.test(line)) {
      const mFreight = line.match(/(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*(?:,\d{2})|\d+(?:[.,]\d{2}))/);
      if (mFreight) {
        freightCents = Math.max(0, Math.round(parseDecimalInput(mFreight[1], 0) * 100));
        continue;
      }
    }

    // Detecta valores monetários na linha (formato BR 1.234,56 ou decimal 1234.56)
    const priceMatches = [...line.matchAll(/(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*,\d{2}|\d+\.\d{2})/g)]
      .map(m => ({ raw: m[0], num: parseDecimalInput(m[1], NaN), index: m.index }))
      .filter(p => Number.isFinite(p.num) && p.num >= 0);

    // Fallback CSV / pipe com colunas separadas (ex: "4 | un | Câmera IP 2MP | 189.90 | 759.60" ou "4;Câmera IP;200,00")
    const cols = line.includes('|') ? line.split('|').map(c => c.trim()).filter(Boolean)
      : (line.includes(';') ? line.split(';').map(c => c.trim()).filter(Boolean)
        : (line.includes('\t') ? line.split('\t').map(c => c.trim()).filter(Boolean) : null));

    if (cols && cols.length >= 2) {
      let qty = 1;
      let unit = 'un';
      let descParts = [];
      const numericPrices = [];

      for (const c of cols) {
        if (/^\d+(?:[.,]\d+)?$/.test(c) && qty === 1 && descParts.length === 0) {
          qty = Math.max(0.01, parseDecimalInput(c, 1));
        } else if (/^(un|und|pc|pç|m|mt|metro|metros|cx|caixa|kit|hr|hora|diaria|diária)$/i.test(c)) {
          unit = c.toLowerCase();
        } else if (/^(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*,\d{2}|\d+(?:\.\d{2})?)$/i.test(c.replace(/^R\$\s*/i, ''))) {
          const val = parseDecimalInput(c, NaN);
          if (Number.isFinite(val)) numericPrices.push(val);
        } else {
          descParts.push(c);
        }
      }

      const description = descParts.join(' ').trim();
      if (description && description.length >= 2 && numericPrices.length > 0) {
        let unitPrice = numericPrices[0];
        let subtotal = numericPrices.length >= 2 ? numericPrices[numericPrices.length - 1] : Number((unitPrice * qty).toFixed(2));
        if (numericPrices.length >= 2 && Math.abs(numericPrices[0] * qty - numericPrices[1]) < 0.05) {
          unitPrice = numericPrices[0];
          subtotal = numericPrices[1];
        } else if (numericPrices.length >= 2 && Math.abs(numericPrices[1] - numericPrices[0]) > 0.01 && qty > 1 && Math.abs(numericPrices[0] / qty - numericPrices[1]) < 0.05) {
          unitPrice = numericPrices[1];
          subtotal = numericPrices[0];
        }
        items.push({
          raw_line: line,
          description: description.slice(0, 200),
          brand: null,
          model_sku: null,
          quantity: qty,
          unit,
          unit_cost_cents: Math.round(unitPrice * 100),
          subtotal_cents: Math.round(subtotal * 100),
          confidence_score: 0.90,
          low_confidence: false
        });
        continue;
      }
    }

    if (priceMatches.length === 0) continue;

    // Extração de quantidade no início ou meio da linha (ex: "4x Câmera...", "4 un Cabo...", "100m Cabo Cat6")
    let qty = 1;
    let unit = 'un';
    let cleanDesc = line;

    const firstPriceIdx = priceMatches[0].index;
    if (firstPriceIdx > 2) {
      cleanDesc = line.slice(0, firstPriceIdx).replace(/[-–:|]+$/g, '').trim();
    }

    const qtyPrefix = cleanDesc.match(/^(\d+(?:[.,]\d+)?)\s*(?:x|un|und|pç|pc|m|mt|cx|kit)?\b\s*(.*)$/i);
    if (qtyPrefix) {
      const candidateQty = parseDecimalInput(qtyPrefix[1], 1);
      if (candidateQty > 0 && candidateQty <= 10000 && qtyPrefix[2] && qtyPrefix[2].trim().length >= 2) {
        qty = candidateQty;
        cleanDesc = qtyPrefix[2].replace(/^[-–x:\s]+/i, '').trim();
      }
    }

    const unitMatch = line.match(/\b(un|und|cx|caixa|metro|metros|kit|diaria|diária|ponto)\b/i);
    if (unitMatch) {
      const u = unitMatch[1].toLowerCase();
      unit = u === 'und' ? 'un' : (u === 'metros' || u === 'metro' ? 'm' : (u === 'caixa' ? 'cx' : u));
    }

    cleanDesc = cleanDesc.replace(/R\$.*$/i, '').trim();
    if (!cleanDesc || cleanDesc.length < 2) continue;

    let unitNum = priceMatches[0].num;
    let subtotalNum = priceMatches.length >= 2 ? priceMatches[priceMatches.length - 1].num : Number((unitNum * qty).toFixed(2));
    let lowConf = false;
    let conf = 0.85;

    if (priceMatches.length >= 2) {
      const p0 = priceMatches[0].num;
      const pLast = priceMatches[priceMatches.length - 1].num;
      if (Math.abs(p0 * qty - pLast) <= 0.1) {
        unitNum = p0;
        subtotalNum = pLast;
        conf = 0.95;
      } else if (qty > 1 && Math.abs(pLast - p0 * qty) > 0.1) {
        // Caso tenha apenas valor total na linha
        lowConf = true;
        conf = 0.65;
      }
    } else if (qty > 1) {
      // Se só havia 1 preço e qty > 1, assumimos unitário, mas sinalizamos baixa confiança para conferência
      lowConf = true;
      conf = 0.70;
    }

    items.push({
      raw_line: line,
      description: cleanDesc.slice(0, 200),
      brand: null,
      model_sku: null,
      quantity: qty,
      unit,
      unit_cost_cents: Math.round(unitNum * 100),
      subtotal_cents: Math.round(subtotalNum * 100),
      confidence_score: conf,
      low_confidence: lowConf
    });
  }

  if (items.length === 0) {
    warnings.push('Não foi possível extrair itens estruturados automaticamente. O anexo original foi salvo e você pode adicionar/editar as linhas manualmente na conferência.');
  }

  return {
    items,
    freight_cents: freightCents,
    valid_until: validUntil,
    detected_cnpj: detectedCnpj,
    warnings
  };
}

class SupplierQuoteImporterService {
  /**
   * Recebe arquivo (PDF/XLSX/CSV/Imagem) ou texto colado, extrai e persiste para revisão obrigatória
   */
  async importAndParse({ tenantId, userId = null, supplier_id = null, quote_id = null, file = null, rawText = null }) {
    let sourceType = 'text';
    let fileName = 'orcamento_texto.txt';
    let mimeType = 'text/plain';
    let fileSizeBytes = 0;
    let fileBase64 = null;
    let extractedText = rawText ? String(rawText) : '';
    let parserStatus = 'parsed';
    const warnings = [];

    if (file && file.buffer) {
      fileName = sanitizeFilename(file.fileName);
      mimeType = String(file.mimeType || 'application/octet-stream').toLowerCase();
      fileSizeBytes = file.buffer.length;

      if (fileSizeBytes === 0) {
        return { ok: false, status: 400, error: 'O arquivo enviado está vazio.' };
      }
      if (fileSizeBytes > MAX_QUOTE_UPLOAD_BYTES) {
        return { ok: false, status: 400, error: 'Arquivo excede o limite de 15 MB.' };
      }
      const ext = path.extname(fileName).toLowerCase();
      if (!ALLOWED_EXTS.has(ext)) {
        return { ok: false, status: 400, error: `Formato "${ext}" não suportado. Use PDF, XLSX, CSV, TXT, JPG, PNG ou WEBP.` };
      }

      fileBase64 = file.buffer.toString('base64');

      try {
        if (ext === '.pdf') {
          sourceType = 'pdf';
          const parser = new PDFParse(new Uint8Array(file.buffer));
          const pdfOut = await parser.getText();
          extractedText = (pdfOut?.text || '').trim();
          if (!extractedText || extractedText.length < 10) {
            parserStatus = 'manual_required';
            warnings.push('PDF sem camada de texto digital detectável (escaneado/imagem). O anexo foi preservado para conferência e lançamento manual.');
          }
        } else if (ext === '.xlsx') {
          sourceType = 'xlsx';
          extractedText = extractTextFromXlsxBuffer(file.buffer);
        } else if (ext === '.xls') {
          sourceType = 'xls';
          const rawStr = file.buffer.toString('utf8');
          if (/<table|<tr/i.test(rawStr)) {
            extractedText = rawStr.replace(/<\/tr>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
          } else {
            parserStatus = 'manual_required';
            warnings.push('Planilha .xls binária antiga detectada; salve como .xlsx/.csv ou edite as linhas manualmente abaixo (o anexo original foi preservado).');
          }
        } else if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
          sourceType = ext.replace('.', '');
          extractedText = file.buffer.toString('utf8');
        } else if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
          sourceType = 'image';
          const openAiKey = process.env.OPENAI_API_KEY;
          if (openAiKey && !openAiKey.includes('sua_chave')) {
            try {
              const openai = new OpenAI({ apiKey: openAiKey });
              const dataUri = `data:${mimeType};base64,${fileBase64}`;
              const resp = await openai.chat.completions.create({
                model: 'gpt-4o-mini',
                temperature: 0.1,
                messages: [{
                  role: 'user',
                  content: [
                    { type: 'text', text: 'Extraia todos os itens deste orçamento de fornecedor no formato de linhas: QTD | UNIDADE | DESCRIÇÃO | VALOR_UNITÁRIO | SUBTOTAL. Se houver frete, adicione uma linha: FRETE: VALOR.' },
                    { type: 'image_url', image_url: { url: dataUri } }
                  ]
                }]
              });
              extractedText = resp.choices?.[0]?.message?.content || '';
            } catch (ocrErr) {
              parserStatus = 'manual_required';
              warnings.push(`Falha ao ler imagem automaticamente (${ocrErr.message}). Imagem preservada para preenchimento manual.`);
            }
          } else {
            parserStatus = 'manual_required';
            warnings.push('Imagem anexada com sucesso. Sem chave OpenAI Vision ativa para OCR automático — preencha ou confira os itens manualmente abaixo.');
          }
        }
      } catch (parseErr) {
        parserStatus = 'manual_required';
        warnings.push(`Arquivo fora do padrão esperado (${parseErr.message}). Anexo preservado para lançamento manual seguro.`);
      }
    } else if (!extractedText || !extractedText.trim()) {
      return { ok: false, status: 400, error: 'Envie um arquivo de orçamento ou cole o texto do fornecedor.' };
    }

    const parsed = parseRawTextToQuoteItems(extractedText);
    const allWarnings = [...warnings, ...parsed.warnings];
    if (parsed.items.length === 0 && parserStatus === 'parsed') {
      parserStatus = 'manual_required';
    } else if (parsed.items.some(i => i.low_confidence) && parserStatus === 'parsed') {
      parserStatus = 'partial';
    }

    // Tenta detectar fornecedor pelo CNPJ extraído caso nenhum tenha sido selecionado
    let resolvedSupplierId = supplier_id || null;
    if (!resolvedSupplierId && parsed.detected_cnpj) {
      const normCnpj = parsed.detected_cnpj.replace(/\D/g, '');
      const sups = await query(`SELECT id, cnpj FROM tenant_suppliers WHERE tenant_id = $1 AND cnpj IS NOT NULL`, [tenantId]);
      const matchSup = sups.rows.find(s => String(s.cnpj || '').replace(/\D/g, '') === normCnpj);
      if (matchSup) resolvedSupplierId = matchSup.id;
    }

    const catRes = await query(`SELECT id, name, brand, model_sku, code_sku, unit FROM materials WHERE tenant_id = $1 AND COALESCE(ativo, true) = true`, [tenantId]);
    const catalog = catRes.rows;

    const totalCents = parsed.items.reduce((sum, it) => sum + Number(it.subtotal_cents || 0), 0) + Number(parsed.freight_cents || 0);

    const client = await getClient();
    try {
      await client.query('BEGIN');

      const sqRes = await client.query(
        `INSERT INTO supplier_quotes (
           tenant_id, supplier_id, quote_id, file_name, mime_type, file_size_bytes, file_base64,
           source_type, raw_text, parser_status, parser_warnings, freight_cents, valid_until, total_cents, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [
          tenantId, resolvedSupplierId, quote_id || null, fileName, mimeType, fileSizeBytes, fileBase64,
          sourceType, extractedText.slice(0, 50000), parserStatus, JSON.stringify(allWarnings),
          parsed.freight_cents || 0, parsed.valid_until || null, totalCents, userId
        ]
      );
      const sq = sqRes.rows[0];
      const savedItems = [];

      for (let idx = 0; idx < parsed.items.length; idx++) {
        const it = parsed.items[idx];
        const match = matchBestCatalogItem(it.description, it.model_sku, catalog);
        const resAction = match ? 'link_catalog' : 'adhoc';

        const itIns = await client.query(
          `INSERT INTO supplier_quote_items (
             tenant_id, supplier_quote_id, line_order, raw_line, description, brand, model_sku,
             quantity, unit, unit_cost_cents, subtotal_cents, confidence_score, low_confidence,
             resolution_action, matched_material_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           RETURNING *`,
          [
            tenantId, sq.id, idx + 1, it.raw_line || null, it.description, it.brand, it.model_sku,
            it.quantity, it.unit, it.unit_cost_cents, it.subtotal_cents, it.confidence_score,
            Boolean(it.low_confidence), resAction, match ? match.item.id : null
          ]
        );
        savedItems.push(itIns.rows[0]);
      }

      await client.query('COMMIT');
      return {
        ok: true,
        supplier_quote: { ...sq, file_base64: undefined, has_attachment: Boolean(fileBase64) },
        items: savedItems
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Confirma itens editados na conferência, cria novos itens de catálogo se pedido
   * e opcionalmente atualiza os preços/histórico do fornecedor
   */
  async confirmImport({ tenantId, userId = null, supplierQuoteId, payload }) {
    const sqCheck = await query(`SELECT * FROM supplier_quotes WHERE id = $1 AND tenant_id = $2`, [supplierQuoteId, tenantId]);
    if (sqCheck.rowCount === 0) return { ok: false, status: 404, error: 'Orçamento de fornecedor não encontrado neste tenant.' };
    const curSq = sqCheck.rows[0];

    const supplierId = payload.supplier_id !== undefined ? (payload.supplier_id || null) : curSq.supplier_id;
    const freightCents = Math.max(0, toCents(payload.freight_cents, curSq.freight_cents || 0));
    const updateSupplierPrices = Boolean(payload.update_supplier_prices);
    const rawItems = Array.isArray(payload.items) ? payload.items : [];

    if (updateSupplierPrices && !supplierId) {
      return { ok: false, status: 400, error: 'Selecione um fornecedor antes de atualizar a tabela de preços.' };
    }

    const client = await getClient();
    const resolvedForCalculator = [];
    const pricesToUpdate = [];

    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM supplier_quote_items WHERE supplier_quote_id = $1 AND tenant_id = $2`, [supplierQuoteId, tenantId]);

      let totalCents = freightCents;
      for (let idx = 0; idx < rawItems.length; idx++) {
        const it = rawItems[idx];
        const action = ['link_catalog', 'create_catalog', 'adhoc', 'removed'].includes(it.resolution_action)
          ? it.resolution_action
          : 'adhoc';
        if (action === 'removed') continue;

        const desc = String(it.description || '').trim();
        if (!desc) continue;
        const qty = Math.max(0.001, parseDecimalInput(it.quantity, 1));
        const unitCostCents = Math.max(0, toCents(it.unit_cost_cents, 0));
        const subtotalCents = Math.round(qty * unitCostCents);
        const unit = String(it.unit || 'un').trim().slice(0, 30);
        let materialId = it.matched_material_id || null;

        if (action === 'create_catalog' && !materialId) {
          const matIns = await client.query(
            `INSERT INTO materials (
               tenant_id, name, brand, model_sku, code_sku, item_type, unit,
               default_cost_cents, default_margin_percent, default_sale_price_cents,
               technical_spec, specification, ativo
             ) VALUES ($1,$2,$3,$4,$4,'equipamento',$5,$6,40.00,$7,$8,$8,true)
             RETURNING id`,
            [
              tenantId, desc.slice(0, 180),
              it.brand ? String(it.brand).trim() : null,
              it.model_sku ? String(it.model_sku).trim() : null,
              unit, unitCostCents, Math.round(unitCostCents * 1.4), desc
            ]
          );
          materialId = matIns.rows[0].id;
        }

        await client.query(
          `INSERT INTO supplier_quote_items (
             tenant_id, supplier_quote_id, line_order, description, brand, model_sku,
             quantity, unit, unit_cost_cents, subtotal_cents, confidence_score, low_confidence,
             resolution_action, matched_material_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1.0,false,$11,$12)`,
          [
            tenantId, supplierQuoteId, idx + 1, desc,
            it.brand || null, it.model_sku || null,
            qty, unit, unitCostCents, subtotalCents, action, materialId
          ]
        );

        totalCents += subtotalCents;
        resolvedForCalculator.push({
          material_id: materialId,
          supplier_id: supplierId,
          item_type: it.item_type || 'equipamento',
          name: desc,
          brand: it.brand || null,
          model_sku: it.model_sku || null,
          technical_spec: desc,
          quantity: qty,
          unit,
          unit_cost_cents: unitCostCents
        });

        if (updateSupplierPrices && materialId) {
          pricesToUpdate.push({ material_id: materialId, unit_price: Number((unitCostCents / 100).toFixed(2)) });
        }
      }

      await client.query(
        `UPDATE supplier_quotes
         SET supplier_id = $1, freight_cents = $2, valid_until = $3, total_cents = $4,
             prices_updated_to_supplier = $5, parser_status = 'parsed', updated_at = now()
         WHERE id = $6 AND tenant_id = $7`,
        [supplierId, freightCents, payload.valid_until || curSq.valid_until, totalCents, updateSupplierPrices, supplierQuoteId, tenantId]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // Atualiza tabela de preços e histórico após commit seguro
    if (updateSupplierPrices && supplierId && pricesToUpdate.length > 0) {
      for (const p of pricesToUpdate) {
        await crmAdvancedService.upsertSupplierPrice({
          tenantId,
          userId,
          supplier_id: supplierId,
          material_id: p.material_id,
          unit_price: p.unit_price,
          min_qty: 1,
          in_stock: true,
          notes: `Importado de orçamento de fornecedor (${curSq.file_name || supplierQuoteId})`
        });
      }
    }

    return {
      ok: true,
      calculator_items: resolvedForCalculator,
      freight_cents: freightCents,
      prices_updated_count: pricesToUpdate.length
    };
  }
}

module.exports = new SupplierQuoteImporterService();
module.exports.SupplierQuoteImporterService = SupplierQuoteImporterService;
module.exports.extractTextFromXlsxBuffer = extractTextFromXlsxBuffer;
module.exports.parseRawTextToQuoteItems = parseRawTextToQuoteItems;
module.exports.matchBestCatalogItem = matchBestCatalogItem;
