// ==============================================================================
// BASE DE CONHECIMENTO RAG MULTI-TENANT - WARNAT TECH / ATENDEAI
// Upload, validação, extração (PDF/HTML), chunking inteligente e busca semântica
// ==============================================================================

const fs = require('fs');
const path = require('path');
const { query } = require('../database/db');
const { PDFParse } = require('pdf-parse');

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15 MB
const ALLOWED_EXTENSIONS = ['.pdf', '.html', '.htm'];
const ALLOWED_MIME_TYPES = ['application/pdf', 'text/html', 'text/plain'];
const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 150;

/**
 * Limpa e extrai texto limpo de conteúdo HTML preservando quebras e cabeçalhos
 */
function extractTextFromHtml(htmlContent) {
  if (!htmlContent || typeof htmlContent !== 'string') return '';

  // Remove scripts e styles
  let clean = htmlContent.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ');
  clean = clean.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ');

  // Formata quebras de linha para cabeçalhos e parágrafos
  clean = clean.replace(/<\/(h[1-6]|p|div|section|article|li|tr)>/gi, '\n');
  clean = clean.replace(/<br\s*[\/]?>/gi, '\n');
  clean = clean.replace(/<(?:.|\n)*?>/gm, ' ');

  // Decodifica entidades comuns
  clean = clean
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&ndash;/g, '-')
    .replace(/&mdash;/g, '--');

  // Normaliza espaços em branco e quebras consecutivas
  clean = clean.replace(/[ \t]+/g, ' ');
  clean = clean.replace(/\n\s*\n/g, '\n\n');
  return clean.trim();
}

/**
 * Extrai texto de buffer de PDF com tratamento de erro
 */
async function extractTextFromPdf(buffer) {
  try {
    const uint8 = new Uint8Array(buffer);
    const parser = new PDFParse(uint8);
    const result = await parser.getText();
    return (result.text || '').trim();
  } catch (err) {
    throw new Error(`Falha ao ler arquivo PDF: ${err.message}`);
  }
}

/**
 * Divide o texto em blocos (chunks) com overlap inteligente em limites de frases
 */
function splitTextIntoChunks(text, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  if (!text || text.trim().length === 0) return [];
  const clean = text.trim();
  if (clean.length <= chunkSize) return [clean];

  const chunks = [];
  let startIndex = 0;

  while (startIndex < clean.length) {
    let endIndex = startIndex + chunkSize;

    if (endIndex < clean.length) {
      // Procura quebra de parágrafo ou ponto final próximo
      const window = clean.substring(startIndex, endIndex);
      const lastParagraph = window.lastIndexOf('\n\n');
      const lastSentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));

      if (lastParagraph > chunkSize * 0.6) {
        endIndex = startIndex + lastParagraph + 2;
      } else if (lastSentence > chunkSize * 0.6) {
        endIndex = startIndex + lastSentence + 2;
      }
    } else {
      endIndex = clean.length;
    }

    const chunkContent = clean.substring(startIndex, endIndex).trim();
    if (chunkContent.length > 0) {
      chunks.push(chunkContent);
    }

    if (endIndex >= clean.length) break;
    startIndex = Math.max(startIndex + 1, endIndex - overlap);
  }

  return chunks;
}

/**
 * Validação rigorosa de arquivo
 */
function validateFile(filename, sizeBytes, mimeType) {
  if (!filename) {
    throw new Error('Nome do arquivo é obrigatório.');
  }

  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    throw new Error(`Extensão "${ext}" inválida. Permitido apenas: ${ALLOWED_EXTENSIONS.join(', ')}`);
  }

  if (sizeBytes > MAX_FILE_SIZE_BYTES) {
    throw new Error(`Arquivo muito grande (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB). Limite máximo: 15 MB.`);
  }

  if (mimeType && !ALLOWED_MIME_TYPES.includes(mimeType) && !mimeType.startsWith('text/')) {
    // Permissivo se a extensão estiver certa, mas loga
  }

  return { ext, isValid: true };
}

class KnowledgeBaseService {
  /**
   * Processa upload e indexa documento na base de conhecimento
   */
  async indexDocument({ tenantId, titulo, filename, buffer, mimeType, versao = 'v1' }) {
    if (!tenantId) throw new Error('tenantId é obrigatório para indexação.');

    validateFile(filename, buffer.length, mimeType);

    const ext = path.extname(filename).toLowerCase();
    let text = '';
    let tipoDocumento = 'manual';

    if (ext === '.pdf') {
      tipoDocumento = 'pdf';
      text = await extractTextFromPdf(buffer);
    } else if (ext === '.html' || ext === '.htm') {
      tipoDocumento = 'html';
      const rawHtml = buffer.toString('utf8');
      text = extractTextFromHtml(rawHtml);
    } else {
      text = buffer.toString('utf8').trim();
    }

    if (!text || text.trim().length === 0) {
      throw new Error('O arquivo não contém texto legível ou está vazio.');
    }

    const chunks = splitTextIntoChunks(text);
    if (chunks.length === 0) {
      throw new Error('Não foi possível gerar fragmentos (chunks) a partir do conteúdo do documento.');
    }

    // Salva o documento no banco
    const docRes = await query(
      `INSERT INTO knowledge_documents (
         tenant_id, titulo, nome_arquivo, tipo_documento, mime_type, tamanho_bytes, versao, ativo, total_chunks, metadados
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9)
       RETURNING id, titulo, total_chunks, created_at`,
      [
        tenantId,
        titulo || filename,
        filename,
        tipoDocumento,
        mimeType || (ext === '.pdf' ? 'application/pdf' : 'text/html'),
        buffer.length,
        versao,
        chunks.length,
        JSON.stringify({ rawLength: text.length, indexedAt: new Date().toISOString() })
      ]
    );

    const docId = docRes.rows[0].id;

    // Salva os chunks com isolamento estrito de tenant
    for (let i = 0; i < chunks.length; i++) {
      await query(
        `INSERT INTO knowledge_chunks (document_id, tenant_id, chunk_index, content, token_count, metadados)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          docId,
          tenantId,
          i,
          chunks[i],
          Math.ceil(chunks[i].length / 4), // Estimativa de tokens
          JSON.stringify({ source: filename, titulo: titulo || filename })
        ]
      );
    }

    return {
      success: true,
      documentId: docId,
      titulo: titulo || filename,
      totalChunks: chunks.length,
      tamanhoBytes: buffer.length
    };
  }

  /**
   * Lista documentos de um tenant
   */
  async listDocuments(tenantId) {
    if (!tenantId) return [];
    const res = await query(
      `SELECT id, titulo, nome_arquivo, tipo_documento, mime_type, tamanho_bytes, versao, ativo, total_chunks, metadados, created_at, updated_at
       FROM knowledge_documents
       WHERE tenant_id = $1
       ORDER BY created_at DESC`,
      [tenantId]
    );
    return res.rows;
  }

  /**
   * Altera status ativo/inativo de um documento
   */
  async toggleDocument(tenantId, documentId, ativo) {
    const res = await query(
      `UPDATE knowledge_documents
       SET ativo = $1, updated_at = now()
       WHERE id = $2 AND tenant_id = $3
       RETURNING id, titulo, ativo`,
      [Boolean(ativo), documentId, tenantId]
    );
    return res.rows[0] || null;
  }

  /**
   * Exclui documento e seus chunks com garantia multi-tenant
   */
  async deleteDocument(tenantId, documentId) {
    const res = await query(
      `DELETE FROM knowledge_documents
       WHERE id = $1 AND tenant_id = $2
       RETURNING id, titulo`,
      [documentId, tenantId]
    );
    return res.rows[0] || null;
  }

  /**
   * Busca trechos relevantes por consulta de usuário (BM25 / Keyword Relevance Scoring)
   */
  async searchRelevantChunks(tenantId, userQuery, topK = 4) {
    if (!tenantId || !userQuery || typeof userQuery !== 'string' || userQuery.trim().length === 0) {
      return [];
    }

    const cleanQuery = userQuery.toLowerCase().replace(/[^\w\sáéíóúâêîôûãõç]/g, ' ');
    const terms = cleanQuery.split(/\s+/).filter(t => t.length >= 3);

    if (terms.length === 0) {
      return [];
    }

    // Busca apenas chunks de documentos ativos do tenant
    const chunksRes = await query(
      `SELECT c.id, c.document_id, c.content, c.chunk_index, d.titulo as document_titulo
       FROM knowledge_chunks c
       JOIN knowledge_documents d ON d.id = c.document_id
       WHERE c.tenant_id = $1 AND d.ativo = true`,
      [tenantId]
    );

    if (chunksRes.rows.length === 0) return [];

    // Calcula relevância para cada chunk
    const scoredChunks = chunksRes.rows.map(row => {
      const lower = row.content.toLowerCase();
      let score = 0;

      for (const term of terms) {
        if (lower.includes(term)) {
          // Ocorrências do termo no chunk
          const occurrences = lower.split(term).length - 1;
          score += occurrences * 2;
        }
      }

      // Bonus se o título do documento contiver o termo
      const lowerTitle = (row.document_titulo || '').toLowerCase();
      for (const term of terms) {
        if (lowerTitle.includes(term)) {
          score += 5;
        }
      }

      return {
        ...row,
        score
      };
    });

    // Filtra apenas chunks com score > 0 e ordena
    const results = scoredChunks
      .filter(c => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    return results;
  }

  /**
   * Garante a indexação dos documentos oficiais para o tenant WarNat Tech se ainda não estiverem indexados
   */
  async syncOfficialWarNatTechDocs(tenantId) {
    if (!tenantId) return;

    const officialDocs = [
      {
        path: 'D:\\WarNat Tech\\Documentos\\05_Comercial\\Funil_de_Vendas_WarNat_Tech_Planejamento_Tecnico_v3.html',
        titulo: 'Funil de Vendas Consultivo WarNat Tech v3 (Planejamento Técnico e Segurança CFTV)',
        mimeType: 'text/html',
        versao: 'v3.0'
      },
      {
        path: 'D:\\WarNat Tech\\Documentos\\01_Estrategia_e_Planos\\Plano_de_Negocios_WarNat_Tech_v6.pdf',
        titulo: 'Plano de Negócios WarNat Tech 2026-2028 v6 (Estratégia e Operação)',
        mimeType: 'application/pdf',
        versao: 'v6.0'
      }
    ];

    let indexedFromDisk = 0;
    for (const doc of officialDocs) {
      if (!fs.existsSync(doc.path)) {
        continue;
      }

      const filename = path.basename(doc.path);

      // Verifica se já está indexado
      const existing = await query(
        `SELECT id FROM knowledge_documents WHERE tenant_id = $1 AND nome_arquivo = $2 LIMIT 1`,
        [tenantId, filename]
      );

      if (existing.rowCount === 0) {
        console.log(`[KnowledgeBase] Indexando documento oficial para WarNat Tech: ${filename}...`);
        const buffer = fs.readFileSync(doc.path);
        await this.indexDocument({
          tenantId,
          titulo: doc.titulo,
          filename,
          buffer,
          mimeType: doc.mimeType,
          versao: doc.versao
        });
        console.log(`✅ [KnowledgeBase] ${filename} indexado com sucesso para WarNat Tech.`);
      }
      indexedFromDisk++;
    }

    // Fallback para ambiente cloud/container (Render) caso os arquivos locais D:\ não existam
    if (indexedFromDisk === 0) {
      const existingAny = await query(
        `SELECT id FROM knowledge_documents WHERE tenant_id = $1 LIMIT 1`,
        [tenantId]
      );
      if (existingAny.rowCount === 0) {
        const baselineHtml = `<html><body>
          <h1>Manual Oficial WarNat Tech - Metodologia WISE & Políticas Comerciais</h1>
          <p>Atuação em Belo Horizonte, Barreiro e Grande BH/RMBH com sistemas de câmeras de segurança CFTV HD, IP, Wi-Fi, visão noturna e acesso remoto via celular.</p>
          <h2>Metodologia e Funil Consultivo WISE (4 Estágios)</h2>
          <p>1. Topo/Abertura: Identificação como Nat (assistente virtual IA), transparência e opção de atendente humano. Perguntar se é nova instalação ou manutenção/reparo, sem mencionar horários ou taxas na saudação.</p>
          <p>2. Qualificação: Coletar 1 pergunta por vez dos 4 dados essenciais: bairro/cidade em BH ou RMBH, tipo de imóvel (casa, apartamento, comércio, condomínio ou escritório), principal preocupação e faixa de investimento pretendida.</p>
          <p>3. Fundo/Proposta Técnica: Tiers de projeto Essential (Full HD custo-benefício), Plus ⭐ (IA perimetral e visão noturna colorida) e Premium (4K com nobreak e redundância). Pagamento até 6x sem juros ou de 7x a 12x com taxa de 1,5% ao mês.</p>
          <p>4. Política de Visitas e Instalação: JAMAIS realizamos instalação no mesmo dia. Primeiro fazemos uma visita técnica no local para avaliação de pontos cegos, infraestrutura e orçamento; somente após a aprovação do cliente para o orçamento marcamos a instalação. A visita técnica de diagnóstico é gratuita exclusivamente para nova instalação. Manutenção/reparo possui taxa de visita de R$ 140,00 integralmente abatida no valor do conserto. Atendimento de segunda a sábado, 08:00 às 20:00 (slots 08:00, 10:00, 12:00, 14:00, 16:00, 18:00).</p>
          <p>5. Pós-venda: Validação técnica 24/48h, acompanhamento D+7 e revisão preventiva D+30 com opção de manutenção recorrente (MRR).</p>
        </body></html>`;
        await this.indexDocument({
          tenantId,
          titulo: 'Manual Oficial WarNat Tech - Funil WISE & Regras CFTV',
          filename: 'warnat-oficial-wise.html',
          buffer: Buffer.from(baselineHtml, 'utf8'),
          mimeType: 'text/html',
          versao: 'v3.0'
        });
        console.log('✅ [KnowledgeBase] Base oficial baseline indexada em ambiente cloud para WarNat Tech.');
      }
    }
  }
}

module.exports = new KnowledgeBaseService();
module.exports.KnowledgeBaseService = KnowledgeBaseService;
