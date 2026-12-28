// ==============================================================================
// Motor de Modelos Word (.docx) e Geração Fiel de Propostas (DOCX & PDF)
// Preserva layout original do Word (runs quebrados XML, cabeçalhos, rodapés, tabelas)
// ==============================================================================

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const PDFDocument = require('pdfkit');
const { query } = require('../database/db');
const evolutionService = require('./evolution.service');
const messageCache = require('./message-cache.service');
const crmAdvancedService = require('./crm-advanced.service');
const { formatBRLFromCents } = require('./quote-calculator.service');

const MAX_TEMPLATE_BYTES = 15 * 1024 * 1024;

const SUPPORTED_PLACEHOLDERS = [
  'empresa_nome', 'empresa_cnpj', 'empresa_telefone', 'empresa_email', 'empresa_endereco', 'empresa_site',
  'cliente_nome', 'cliente_empresa', 'cliente_documento', 'cliente_telefone', 'cliente_email', 'cliente_endereco',
  'orcamento_codigo', 'orcamento_data', 'orcamento_data_extenso', 'orcamento_validade', 'projeto_titulo',
  'prazo_execucao', 'forma_pagamento', 'garantia_servico', 'garantia_equipamentos', 'observacoes_tecnicas',
  'subtotal_equipamentos', 'subtotal_servicos', 'desconto_valor', 'valor_total', 'sla_valor_mensal', 'sla_descricao',
  'itens', 'itens_equipamentos', 'itens_servicos',
  'item_numero', 'item_nome', 'item_especificacao', 'item_qtd', 'item_unidade', 'item_valor_unit', 'item_subtotal'
];

const RECOMMENDED_PLACEHOLDERS = [
  'cliente_nome', 'orcamento_codigo', 'valor_total', 'itens'
];

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function formatDatePtBr(val) {
  if (!val) return '-';
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const [y, m, d] = str.split('-');
    return `${d}/${m}/${y}`;
  }
  const d = new Date(val);
  if (isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function formatDateExtensoPtBr(val = new Date()) {
  const d = new Date(val);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

function detectPlaceholdersInDocxBuffer(buffer) {
  const zip = new PizZip(buffer);
  const xmlFiles = Object.keys(zip.files).filter(k =>
    /^word\/(document|header\d+|footer\d+)\.xml$/i.test(k)
  );
  if (!xmlFiles.includes('word/document.xml')) {
    throw new Error('Arquivo .docx inválido: word/document.xml não encontrado.');
  }

  const found = new Set();
  for (const fname of xmlFiles) {
    const xml = zip.file(fname).asText();
    // Extrai todo texto concatenado dos parágrafos para detectar tags mesmo que o Word tenha dividido XML runs
    const paragraphs = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [xml];
    for (const p of paragraphs) {
      const tBlocks = p.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || [];
      const plain = tBlocks.map(t => xmlUnescape(t.replace(/<[^>]+>/g, ''))).join('');
      const matches = plain.match(/\{\{\s*[#\/]?\s*([a-zA-Z0-9_]+)\s*\}\}/g) || [];
      for (const m of matches) {
        const tag = m.replace(/[\{\}\s#\/]/g, '');
        if (tag) found.add(tag);
      }
    }
  }

  const placeholders = Array.from(found);
  const missingRecommended = RECOMMENDED_PLACEHOLDERS.filter(r => !found.has(r));
  return { placeholders, missingRecommended };
}

/**
 * Gera um Modelo Word (.docx) de Exemplo 100% válido contendo todas as tags principais e loop de tabela
 */
function generateSampleTemplateBuffer() {
  const zip = new PizZip();

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-openxmlformats-package.relationships+xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);

  // Corrige Content_Types exato sem duplicidade
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);

  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);

  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
</Relationships>`);

  const p = (txt, bold = false, size = 22) => `<w:p><w:r><w:rPr>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${xmlEscape(txt)}</w:t></w:r></w:p>`;
  const cell = (txt, bold = false, width = 2000) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${p(txt, bold, 18)}</w:tc>`;

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${p('PROPOSTA TÉCNICA E COMERCIAL - {{empresa_nome}}', true, 28)}
    ${p('CNPJ: {{empresa_cnpj}} | Tel: {{empresa_telefone}} | {{empresa_email}}', false, 18)}
    ${p('Proposta Nº {{orcamento_codigo}} | Data: {{orcamento_data}} ({{orcamento_data_extenso}}) | Validade: {{orcamento_validade}}', false, 20)}
    ${p('')}
    ${p('DADOS DO CLIENTE', true, 22)}
    ${p('Cliente: {{cliente_nome}} | Empresa: {{cliente_empresa}}')}
    ${p('Documento: {{cliente_documento}} | WhatsApp: {{cliente_telefone}} | E-mail: {{cliente_email}}')}
    ${p('Endereço da Obra: {{cliente_endereco}}')}
    ${p('Projeto: {{projeto_titulo}}', true, 22)}
    ${p('')}
    ${p('ITENS E SOLUÇÃO PROPOSTA', true, 22)}
    <w:tbl>
      <w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>
      <w:tr>
        ${cell('#', true, 600)}${cell('Item / Descrição Técnica', true, 4400)}${cell('Qtd', true, 900)}${cell('Unit.', true, 1400)}${cell('Subtotal', true, 1500)}
      </w:tr>
      <w:tr>
        ${cell('{{#itens}}{{item_numero}}', false, 600)}${cell('{{item_nome}} - {{item_especificacao}}', false, 4400)}${cell('{{item_qtd}} {{item_unidade}}', false, 900)}${cell('{{item_valor_unit}}', false, 1400)}${cell('{{item_subtotal}}{{/itens}}', false, 1500)}
      </w:tr>
    </w:tbl>
    ${p('')}
    ${p('INVESTIMENTO E CONDIÇÕES', true, 22)}
    ${p('Subtotal Equipamentos: {{subtotal_equipamentos}}')}
    ${p('Subtotal Serviços e Infraestrutura: {{subtotal_servicos}}')}
    ${p('Desconto Comercial: {{desconto_valor}}')}
    ${p('Valor Total do Investimento: {{valor_total}}', true, 24)}
    ${p('Prazo de Execução: {{prazo_execucao}}')}
    ${p('Condições de Pagamento: {{forma_pagamento}}')}
    ${p('Garantia Serviços: {{garantia_servico}} | Garantia Equipamentos: {{garantia_equipamentos}}')}
    ${p('Plano Mensal SLA: {{sla_valor_mensal}} - {{sla_descricao}}')}
    ${p('Observações Técnicas: {{observacoes_tecnicas}}')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`;

  zip.file('word/document.xml', docXml);
  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Monta objeto estritamente seguro para o cliente (jamais vaza custos internos, diária de parceiro ou margem!)
 */
function buildClientSafeTemplateData(tenantRow, quote, items) {
  const safeItems = (items || []).map((it, idx) => ({
    item_numero: idx + 1,
    item_nome: it.name || '',
    item_especificacao: it.technical_spec || [it.brand, it.model_sku].filter(Boolean).join(' ') || '-',
    item_qtd: String(it.quantity ?? 1),
    item_unidade: it.unit || 'un',
    item_valor_unit: formatBRLFromCents(it.unit_sale_cents || 0),
    item_subtotal: formatBRLFromCents(it.subtotal_sale_cents || 0),
    _is_service: it.item_type === 'mao_de_obra' || it.item_type === 'infraestrutura'
  }));

  const itensEquipamentos = safeItems.filter(i => !i._is_service);
  const itensServicos = safeItems.filter(i => i._is_service);

  return {
    empresa_nome: tenantRow?.nome_empresa || 'WarNat Tech',
    empresa_cnpj: tenantRow?.documento || '',
    empresa_telefone: tenantRow?.empresa_telefone || tenantRow?.whatsapp_notificacao_humana || '',
    empresa_email: tenantRow?.empresa_email || '',
    empresa_endereco: tenantRow?.empresa_endereco || tenantRow?.regiao_atendimento || '',
    empresa_site: tenantRow?.empresa_site || '',

    cliente_nome: quote.client_name || 'Cliente',
    cliente_empresa: quote.client_empresa || '',
    cliente_documento: quote.client_document || '',
    cliente_telefone: quote.client_phone || '',
    cliente_email: quote.client_email || '',
    cliente_endereco: quote.project_address || quote.client_address || quote.customer_address || '',

    orcamento_codigo: `${quote.code}${quote.version > 1 ? ` v${quote.version}` : ''}`,
    orcamento_data: formatDatePtBr(quote.created_at || new Date()),
    orcamento_data_extenso: formatDateExtensoPtBr(quote.created_at || new Date()),
    orcamento_validade: quote.valid_until ? formatDatePtBr(quote.valid_until) : '15 dias',
    projeto_titulo: quote.title || '',
    prazo_execucao: quote.execution_deadline || 'A combinar',
    forma_pagamento: quote.payment_terms || '',
    garantia_servico: quote.service_warranty_text || '90 dias para serviços',
    garantia_equipamentos: quote.equipment_warranty_text || '12 meses fabricante',
    observacoes_tecnicas: quote.technical_notes || '',

    subtotal_equipamentos: formatBRLFromCents(quote.subtotal_equipment_client_cents || 0),
    subtotal_servicos: formatBRLFromCents(quote.subtotal_services_client_cents || 0),
    desconto_valor: formatBRLFromCents(quote.discount_cents || 0),
    valor_total: formatBRLFromCents(quote.final_client_total_cents || 0),
    sla_valor_mensal: quote.include_sla ? formatBRLFromCents(quote.sla_monthly_cents || 0) : 'Não incluso',
    sla_descricao: quote.include_sla ? (quote.sla_description || 'Manutenção preventiva periódica e atendimento prioritário') : '',

    itens: safeItems,
    itens_equipamentos: itensEquipamentos,
    itens_servicos: itensServicos
  };
}

/**
 * Converte DOCX renderizado para PDF usando LibreOffice headless (quando disponível)
 * ou renderizador pure-Node PDFKit fiel ao conteúdo XML/tabelas/logos do DOCX
 */
async function tryConvertDocxWithLibreOffice(docxBuffer) {
  const bins = process.platform === 'win32'
    ? ['soffice', 'C:\\Program Files\\LibreOffice\\program\\soffice.exe']
    : ['soffice', 'libreoffice'];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warnat_docx_'));
  const inPath = path.join(tmpDir, 'proposal.docx');
  const outPath = path.join(tmpDir, 'proposal.pdf');

  try {
    fs.writeFileSync(inPath, docxBuffer);
    for (const bin of bins) {
      try {
        await new Promise((resolve, reject) => {
          execFile(bin, ['--headless', '--convert-to', 'pdf', '--outdir', tmpDir, inPath], { timeout: 25000 }, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        if (fs.existsSync(outPath)) {
          return { buffer: fs.readFileSync(outPath), engine: 'libreoffice' };
        }
      } catch {}
    }
    return null;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function renderPdfFromRenderedDocxBuffer(docxBuffer, meta = {}) {
  const loRes = await tryConvertDocxWithLibreOffice(docxBuffer);
  if (loRes) return loRes;

  // Fallback pure-Node lendo o XML real do DOCX renderizado (parágrafos, tabelas e imagens de word/media/)
  const zip = new PizZip(docxBuffer);
  const docXml = zip.file('word/document.xml')?.asText() || '';
  const bodyMatch = docXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  // Busca eventual imagem/logo em word/media/*
  const mediaKeys = Object.keys(zip.files).filter(k => /^word\/media\/.*\.(png|jpg|jpeg)$/i.test(k)).sort();
  const logoBuf = mediaKeys.length > 0 ? zip.file(mediaKeys[0]).asNodeBuffer() : null;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 45 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), engine: 'pdfkit-docx-renderer' }));
    doc.on('error', reject);

    if (logoBuf) {
      try {
        doc.image(logoBuf, 45, 36, { fit: [110, 48] });
        doc.moveDown(2.5);
      } catch {}
    }

    // Extrai sequência de blocos <w:p> e <w:tbl> preservando ordem no documento Word
    const tokenRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
    const blocks = bodyXml.match(tokenRe) || [];

    const extractParaText = (pXml) => {
      const ts = pXml.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || [];
      return ts.map(t => xmlUnescape(t.replace(/<[^>]+>/g, ''))).join('');
    };

    for (const block of blocks) {
      if (block.startsWith('<w:tbl')) {
        const rows = block.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
        if (rows.length === 0) continue;
        doc.moveDown(0.4);
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
          const cells = rows[rIdx].match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
          const cellTexts = cells.map(tc => {
            const ps = tc.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [tc];
            return ps.map(extractParaText).join(' ').trim();
          });

          const y = doc.y;
          if (y > 760) doc.addPage();
          const startY = doc.y;
          const totalWidth = 505;
          const colWidths = cellTexts.length === 5
            ? [30, 245, 70, 80, 80]
            : cellTexts.map(() => Math.floor(totalWidth / Math.max(1, cellTexts.length)));

          if (rIdx === 0) {
            doc.rect(45, startY - 2, totalWidth, 18).fill('#1e293b');
            doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8.5);
          } else {
            if (rIdx % 2 === 0) {
              doc.rect(45, startY - 2, totalWidth, 18).fill('#f8fafc');
            }
            doc.fillColor('#0f172a').font('Helvetica').fontSize(8.5);
          }

          let curX = 48;
          let maxH = 14;
          cellTexts.forEach((txt, cIdx) => {
            const w = colWidths[cIdx] || 90;
            const h = doc.heightOfString(txt || '-', { width: w - 6 });
            if (h > maxH) maxH = h;
            doc.text(txt || '-', curX, startY + 2, { width: w - 6 });
            curX += w;
          });
          doc.y = startY + maxH + 6;
          doc.moveTo(45, doc.y).lineTo(550, doc.y).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
        }
        doc.moveDown(0.5);
      } else {
        const txt = extractParaText(block).trim();
        if (!txt) {
          doc.moveDown(0.35);
          continue;
        }
        const isBold = /<w:b\b/i.test(block);
        const szMatch = block.match(/<w:sz\s+w:val="(\d+)"/i);
        const halfPts = szMatch ? parseInt(szMatch[1], 10) : 20;
        const fontSize = Math.max(8.5, Math.min(18, Math.round(halfPts / 2)));

        if (doc.y > 765) doc.addPage();
        doc.fillColor(isBold && fontSize >= 12 ? '#1e1b4b' : '#0f172a')
          .font(isBold ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(fontSize)
          .text(txt, 45, doc.y, { width: 505 });
        doc.moveDown(0.25);
      }
    }

    doc.end();
  });
}

function createDocxtemplaterInstance(buffer) {
  const zip = new PizZip(buffer);
  const rawDocText = (zip.file('word/document.xml')?.asText() || '').replace(/<[^>]+>/g, '');
  const usesDoubleBraces = rawDocText.includes('{{') || !rawDocText.includes('{');
  return new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    ...(usesDoubleBraces ? { delimiters: { start: '{{', end: '}}' } } : {}),
    nullGetter: () => ''
  });
}

class ProposalDocService {
  async listTemplates(tenantId) {
    const res = await query(
      `SELECT id, tenant_id, name, category_tag, file_name, file_size_bytes, placeholders, missing_recommended, is_default, ativo, created_at, updated_at
       FROM proposal_templates
       WHERE tenant_id = $1 AND COALESCE(ativo, true) = true
       ORDER BY is_default DESC, created_at DESC`,
      [tenantId]
    );
    return res.rows;
  }

  async uploadTemplate({ tenantId, userId = null, name, category_tag = null, fileName, buffer, is_default = false }) {
    if (!buffer || buffer.length === 0) return { ok: false, status: 400, error: 'Arquivo .docx vazio.' };
    if (buffer.length > MAX_TEMPLATE_BYTES) return { ok: false, status: 400, error: 'Template .docx excede 15 MB.' };

    const safeName = path.basename(String(fileName || 'modelo.docx')).replace(/[^\w.\-() ]+/g, '_');
    if (!safeName.toLowerCase().endsWith('.docx')) {
      return { ok: false, status: 400, error: 'Envie apenas arquivos Word (.docx).' };
    }
    if (buffer.slice(0, 2).toString('utf8') !== 'PK') {
      return { ok: false, status: 400, error: 'Arquivo inválido: assinatura ZIP/DOCX ausente.' };
    }

    let scan;
    try {
      scan = detectPlaceholdersInDocxBuffer(buffer);
      // Valida abertura pelo Docxtemplater sem crashar
      createDocxtemplaterInstance(buffer);
    } catch (docErr) {
      return { ok: false, status: 400, error: `Modelo .docx inválido ou malformado: ${docErr.message}` };
    }

    if (is_default) {
      await query(`UPDATE proposal_templates SET is_default = false WHERE tenant_id = $1`, [tenantId]);
    }

    const ins = await query(
      `INSERT INTO proposal_templates (
         tenant_id, name, category_tag, file_name, file_size_bytes, file_base64,
         placeholders, missing_recommended, is_default, ativo, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10)
       RETURNING id, tenant_id, name, category_tag, file_name, file_size_bytes, placeholders, missing_recommended, is_default, ativo, created_at`,
      [
        tenantId,
        String(name || safeName).trim().slice(0, 150),
        category_tag ? String(category_tag).trim().slice(0, 80) : null,
        safeName,
        buffer.length,
        buffer.toString('base64'),
        JSON.stringify(scan.placeholders),
        JSON.stringify(scan.missingRecommended),
        Boolean(is_default),
        userId
      ]
    );

    return { ok: true, template: ins.rows[0] };
  }

  async generateProposalFromQuote({ tenantId, quoteId, templateId = null, userId = null }) {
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
    if (qRes.rowCount === 0) return { ok: false, status: 404, error: 'Orçamento não encontrado neste tenant.' };
    const quote = qRes.rows[0];

    const [itemsRes, tenantRes] = await Promise.all([
      query(`SELECT * FROM quote_items WHERE tenant_id = $1 AND quote_id = $2 ORDER BY line_order ASC`, [tenantId, quoteId]),
      query(
        `SELECT t.nome_empresa, t.documento, c.whatsapp_notificacao_humana, c.regiao_atendimento,
                c.empresa_telefone, c.empresa_email, c.empresa_endereco, c.empresa_site
         FROM tenants t LEFT JOIN tenant_ai_configs c ON c.tenant_id = t.id WHERE t.id = $1`,
        [tenantId]
      )
    ]);

    let tplRow = null;
    if (templateId) {
      const tRes = await query(`SELECT * FROM proposal_templates WHERE id = $1 AND tenant_id = $2 AND COALESCE(ativo, true) = true`, [templateId, tenantId]);
      if (tRes.rowCount === 0) return { ok: false, status: 404, error: 'Modelo de proposta não encontrado neste tenant.' };
      tplRow = tRes.rows[0];
    } else {
      const defRes = await query(`SELECT * FROM proposal_templates WHERE tenant_id = $1 AND COALESCE(ativo, true) = true ORDER BY is_default DESC, created_at DESC LIMIT 1`, [tenantId]);
      tplRow = defRes.rows[0] || null;
    }

    const templateBuffer = tplRow ? Buffer.from(tplRow.file_base64, 'base64') : generateSampleTemplateBuffer();
    const safeData = buildClientSafeTemplateData(tenantRes.rows[0], quote, itemsRes.rows);

    let renderedDocxBuffer;
    try {
      const doc = createDocxtemplaterInstance(templateBuffer);
      doc.render(safeData);
      renderedDocxBuffer = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
    } catch (renderErr) {
      return { ok: false, status: 400, error: `Erro ao renderizar tags no modelo Word (.docx): ${renderErr.message}` };
    }

    const pdfOut = await renderPdfFromRenderedDocxBuffer(renderedDocxBuffer, safeData);
    const verRes = await query(`SELECT COALESCE(MAX(version), 0)::int as max_v FROM generated_proposals WHERE tenant_id = $1 AND quote_id = $2`, [tenantId, quoteId]);
    const nextVer = Number(verRes.rows[0]?.max_v || 0) + 1;

    const baseFile = `Proposta_${quote.code}_v${quote.version}_${nextVer}`.replace(/[^\w.\-]+/g, '_');
    const ins = await query(
      `INSERT INTO generated_proposals (
         tenant_id, quote_id, template_id, session_id, version, title,
         docx_filename, pdf_filename, docx_base64, pdf_base64, render_engine, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id, tenant_id, quote_id, template_id, session_id, version, title, docx_filename, pdf_filename, render_engine, sent_via_whatsapp, sent_whatsapp_at, created_at`,
      [
        tenantId,
        quoteId,
        tplRow ? tplRow.id : null,
        quote.session_id || null,
        nextVer,
        quote.title,
        `${baseFile}.docx`,
        `${baseFile}.pdf`,
        renderedDocxBuffer.toString('base64'),
        pdfOut.buffer.toString('base64'),
        pdfOut.engine,
        userId
      ]
    );

    return { ok: true, proposal: ins.rows[0], docxBuffer: renderedDocxBuffer, pdfBuffer: pdfOut.buffer };
  }

  async sendProposalViaWhatsApp({ tenantId, userId = null, proposalId, format = 'pdf', overridePhone = null, testOnlyWhitelist = false }) {
    const pRes = await query(
      `SELECT gp.*, s.remote_jid, s.telefone_normalizado, q.code as quote_code
       FROM generated_proposals gp
       LEFT JOIN chat_sessions s ON s.id = gp.session_id AND s.tenant_id = gp.tenant_id
       LEFT JOIN quotes q ON q.id = gp.quote_id AND q.tenant_id = gp.tenant_id
       WHERE gp.id = $1 AND gp.tenant_id = $2`,
      [proposalId, tenantId]
    );
    if (pRes.rowCount === 0) return { ok: false, status: 404, error: 'Proposta gerada não encontrada neste tenant.' };
    const prop = pRes.rows[0];

    const targetPhoneOrJid = overridePhone || prop.remote_jid || prop.telefone_normalizado;
    if (!targetPhoneOrJid) {
      return { ok: false, status: 400, error: 'Orçamento não possui contato WhatsApp vinculado.' };
    }

    if (testOnlyWhitelist && !crmAdvancedService.isAllowedTestWhatsAppPhone(targetPhoneOrJid)) {
      return { ok: false, status: 403, error: 'Envio bloqueado pela trava de segurança: apenas 3198357-9692 é permitido em modo de teste.' };
    }

    const instRes = await query(
      `SELECT instance_name FROM tenant_whatsapp_instances WHERE tenant_id = $1 ORDER BY (CASE WHEN status = 'open' THEN 0 ELSE 1 END), updated_at DESC LIMIT 1`,
      [tenantId]
    );
    if (instRes.rowCount === 0 || !instRes.rows[0].instance_name) {
      return { ok: false, status: 400, error: 'Nenhuma instância WhatsApp configurada para este tenant.' };
    }

    const useDocx = format === 'docx';
    const b64 = useDocx ? prop.docx_base64 : prop.pdf_base64;
    const fileName = useDocx ? prop.docx_filename : prop.pdf_filename;
    const mimetype = useDocx
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/pdf';

    const sendRes = await evolutionService.sendMediaMessage(instRes.rows[0].instance_name, targetPhoneOrJid, b64, {
      mediatype: 'document',
      mimetype,
      fileName,
      caption: `Segue a sua Proposta Técnica e Comercial (${prop.quote_code || prop.title}).`
    });

    if (!sendRes || sendRes.simulated) {
      return { ok: false, status: 502, error: sendRes?.error || 'Falha ao enviar documento via Evolution API.' };
    }

    if (sendRes.messageId) {
      await messageCache.setBotSent(sendRes.messageId, 60);
    }

    await query(
      `UPDATE generated_proposals SET sent_via_whatsapp = true, sent_whatsapp_at = now() WHERE id = $1 AND tenant_id = $2`,
      [proposalId, tenantId]
    );

    if (prop.session_id) {
      await query(
        `UPDATE chat_sessions SET last_outbound_at = now(), last_contact_at = now(), last_interaction = now() WHERE id = $1 AND tenant_id = $2`,
        [prop.session_id, tenantId]
      );
      await crmAdvancedService.logActivity(query, {
        tenantId,
        sessionId: prop.session_id,
        userId,
        activityType: 'proposal',
        channel: 'whatsapp',
        title: `Proposta enviada via WhatsApp (${fileName})`,
        metadata: { proposal_id: proposalId, quote_id: prop.quote_id, messageId: sendRes.messageId || null }
      });
    }

    return { ok: true, messageId: sendRes.messageId || null, fileName };
  }
}

module.exports = new ProposalDocService();
module.exports.ProposalDocService = ProposalDocService;
module.exports.SUPPORTED_PLACEHOLDERS = SUPPORTED_PLACEHOLDERS;
module.exports.RECOMMENDED_PLACEHOLDERS = RECOMMENDED_PLACEHOLDERS;
module.exports.generateSampleTemplateBuffer = generateSampleTemplateBuffer;
module.exports.detectPlaceholdersInDocxBuffer = detectPlaceholdersInDocxBuffer;
module.exports.buildClientSafeTemplateData = buildClientSafeTemplateData;
module.exports.renderPdfFromRenderedDocxBuffer = renderPdfFromRenderedDocxBuffer;
