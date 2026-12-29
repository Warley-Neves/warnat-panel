// ==============================================================================
// Motor Fiscal Nativo Multi-Tenant (NFS-e Nacional, NF-e, NFC-e, MEI & LC 214/2025)
// Regra de Ouro Serviço vs Equipamentos, Fluxo de Caixa Sem Duplicidade e WhatsApp/IA
// ==============================================================================

const OpenAI = require('openai');
const { query, getClient } = require('../database/db');
const evolutionService = require('./evolution.service');
const messageCache = require('./message-cache.service');
const crmAdvancedService = require('./crm-advanced.service');
const { phonesMatch } = require('./supplier.service');
const financialService = require('./financial.service');
const {
  encryptSecret,
  decryptSecret,
  onlyDigits,
  isValidCNPJ,
  isValidCpfCnpj,
  formatCpfCnpj,
  isValidCEP,
  isValidIBGE,
  isValidNCM,
  roundMoney,
  formatBRL,
  computeReformaTributariaForValue,
  translateFiscalRejection,
  getFiscalProvider
} = require('./fiscal-provider.adapter');

const CRT_BY_REGIME = {
  mei: 4,
  simples_nacional: 1,
  lucro_presumido: 3,
  lucro_real: 3
};

class FiscalService {
  async logAudit(dbOrQuery, { tenantId, userId = null, action, entityType, entityId = null, summary = null, details = {} }) {
    const exec = typeof dbOrQuery === 'function' ? dbOrQuery : dbOrQuery.query.bind(dbOrQuery);
    await exec(
      `INSERT INTO fiscal_audit_logs (tenant_id, user_id, action, entity_type, entity_id, summary, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [tenantId, userId, action, entityType, entityId, summary, JSON.stringify(details || {})]
    ).catch(() => {});
  }

  async addNotaEvent(dbOrQuery, { tenantId, notaFiscalId, tipoEvento, protocolo = null, descricao = null, detalhes = {}, userId = null }) {
    const exec = typeof dbOrQuery === 'function' ? dbOrQuery : dbOrQuery.query.bind(dbOrQuery);
    await exec(
      `INSERT INTO notas_fiscais_eventos (tenant_id, nota_fiscal_id, tipo_evento, protocolo, descricao, detalhes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [tenantId, notaFiscalId, tipoEvento, protocolo, descricao, JSON.stringify(detalhes || {}), userId]
    );
  }

  // ============================================================================
  // CONFIGURAÇÃO FISCAL DA EMPRESA & CERTIFICADO A1 (AES-256)
  // ============================================================================
  sanitizeConfigForClient(row) {
    if (!row) return null;
    let certDaysLeft = null;
    let certAlert = 'none';
    if (row.certificado_validade) {
      const exp = new Date(`${String(row.certificado_validade).slice(0, 10)}T23:59:59-03:00`);
      if (!isNaN(exp.getTime())) {
        certDaysLeft = Math.ceil((exp.getTime() - Date.now()) / 86400000);
        if (certDaysLeft <= 0) certAlert = 'expired';
        else if (certDaysLeft <= 30) certAlert = 'expiring_soon';
        else certAlert = 'valid';
      }
    }

    const safe = { ...row };
    delete safe.certificado_a1_encrypted;
    delete safe.certificado_senha_encrypted;
    delete safe.api_token_encrypted;

    return {
      ...safe,
      has_certificado_a1: Boolean(row.certificado_a1_encrypted),
      has_api_token: Boolean(row.api_token_encrypted),
      certificado_dias_restantes: certDaysLeft,
      certificado_alerta: certAlert
    };
  }

  async getFiscalConfigRaw(tenantId) {
    const res = await query(`SELECT * FROM empresa_config_fiscal WHERE tenant_id = $1`, [tenantId]);
    if (res.rowCount > 0) return res.rows[0];

    const [tRes, aiRes] = await Promise.all([
      query(`SELECT nome_empresa, documento FROM tenants WHERE id = $1`, [tenantId]),
      query(`SELECT regiao_atendimento, empresa_telefone, empresa_email, empresa_endereco, mei_annual_limit_cents FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId])
    ]);
    const t = tRes.rows[0] || {};
    const ai = aiRes.rows[0] || {};
    const isBh = String(ai.regiao_atendimento || '').toLowerCase().includes('belo horizonte') || String(t.nome_empresa || '').toLowerCase().includes('warnat');
    const meiLimit = Number(ai.mei_annual_limit_cents || 8100000) / 100;

    const ins = await query(
      `INSERT INTO empresa_config_fiscal (
         tenant_id, cnpj, razao_social, nome_fantasia, uf, codigo_ibge_municipio,
         endereco_completo, regime_tributario, crt, provedor_fiscal, ambiente,
         limite_anual_mei, codigo_servico_padrao, codigo_nbs_padrao
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'mei',4,'sandbox','homologacao',$8,'14.01','120013900')
       ON CONFLICT (tenant_id) DO UPDATE SET updated_at = now()
       RETURNING *`,
      [
        tenantId,
        t.documento || null,
        t.nome_empresa || 'Empresa Emissora',
        t.nome_empresa || 'Empresa Emissora',
        isBh ? 'MG' : null,
        isBh ? '3106200' : null,
        JSON.stringify({
          logradouro: ai.empresa_endereco || '',
          cidade: isBh ? 'Belo Horizonte' : '',
          uf: isBh ? 'MG' : '',
          codigo_ibge_municipio: isBh ? '3106200' : '',
          email: ai.empresa_email || '',
          telefone: ai.empresa_telefone || ''
        }),
        meiLimit > 0 ? meiLimit : 81000.00
      ]
    );
    return ins.rows[0];
  }

  async getFiscalConfig(tenantId) {
    const raw = await this.getFiscalConfigRaw(tenantId);
    return this.sanitizeConfigForClient(raw);
  }

  async saveFiscalConfig(tenantId, userId = null, payload = {}) {
    const cur = await this.getFiscalConfigRaw(tenantId);

    const cnpjRaw = payload.cnpj !== undefined ? payload.cnpj : cur.cnpj;
    if (cnpjRaw && !isValidCNPJ(cnpjRaw)) {
      return { ok: false, status: 400, error: 'CNPJ da empresa emissora inválido.' };
    }

    const ibge = payload.codigo_ibge_municipio !== undefined ? onlyDigits(payload.codigo_ibge_municipio) : cur.codigo_ibge_municipio;
    if (ibge && !isValidIBGE(ibge)) {
      return { ok: false, status: 400, error: 'Código IBGE do município deve conter 7 dígitos.' };
    }

    const regime = ['mei', 'simples_nacional', 'lucro_presumido', 'lucro_real'].includes(payload.regime_tributario)
      ? payload.regime_tributario
      : (cur.regime_tributario || 'mei');
    const crt = payload.crt !== undefined && [1, 3, 4].includes(Number(payload.crt))
      ? Number(payload.crt)
      : (CRT_BY_REGIME[regime] || 4);

    const provedor = ['sandbox', 'nuvem_fiscal', 'focus_nfe', 'portal_nacional_direto'].includes(payload.provedor_fiscal)
      ? payload.provedor_fiscal
      : (cur.provedor_fiscal || 'sandbox');
    const ambiente = payload.ambiente === 'producao' ? 'producao' : (payload.ambiente === 'homologacao' ? 'homologacao' : (cur.ambiente || 'homologacao'));

    let nextCertEnc = cur.certificado_a1_encrypted;
    let nextCertPassEnc = cur.certificado_senha_encrypted;
    let nextCertName = cur.certificado_nome;
    if (payload.certificado_a1_base64) {
      const cleanB64 = String(payload.certificado_a1_base64).replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(cleanB64, 'base64');
      if (buf.length === 0 || buf.length > 5 * 1024 * 1024) {
        return { ok: false, status: 400, error: 'Certificado Digital A1 (.pfx/.p12) vazio ou maior que 5 MB.' };
      }
      nextCertEnc = encryptSecret(cleanB64);
      nextCertName = String(payload.certificado_nome || 'certificado_a1.pfx').slice(0, 200);
    }
    if (payload.certificado_senha) {
      nextCertPassEnc = encryptSecret(String(payload.certificado_senha));
    }

    let nextTokenEnc = cur.api_token_encrypted;
    if (payload.api_token) {
      nextTokenEnc = encryptSecret(String(payload.api_token).trim());
    }

    const endObj = payload.endereco_completo && typeof payload.endereco_completo === 'object'
      ? payload.endereco_completo
      : (cur.endereco_completo || {});
    if (ibge) endObj.codigo_ibge_municipio = ibge;

    const upd = await query(
      `UPDATE empresa_config_fiscal SET
         cnpj = $1, razao_social = $2, nome_fantasia = $3,
         inscricao_municipal = $4, inscricao_estadual = $5, cnae_principal = $6,
         cnaes_secundarios = $7, codigo_ibge_municipio = $8, uf = $9, endereco_completo = $10,
         regime_tributario = $11, crt = $12,
         certificado_a1_encrypted = $13, certificado_senha_encrypted = $14,
         certificado_nome = $15, certificado_validade = $16, certificado_titular = $17,
         provedor_fiscal = $18, api_token_encrypted = $19, ambiente = $20,
         serie_nfse = $21, ultimo_numero_nfse = $22,
         serie_nfe = $23, ultimo_numero_nfe = $24,
         serie_nfce = $25, ultimo_numero_nfce = $26,
         limite_anual_mei = $27, aliquota_iss_padrao = $28,
         codigo_servico_padrao = $29, codigo_nbs_padrao = $30,
         auto_enviar_whatsapp = $31, mensagem_whatsapp_padrao = $32,
         updated_by = $33, updated_at = now()
       WHERE tenant_id = $34
       RETURNING *`,
      [
        cnpjRaw ? formatCpfCnpj(cnpjRaw) : null,
        payload.razao_social !== undefined ? payload.razao_social : cur.razao_social,
        payload.nome_fantasia !== undefined ? payload.nome_fantasia : cur.nome_fantasia,
        payload.inscricao_municipal !== undefined ? payload.inscricao_municipal : cur.inscricao_municipal,
        payload.inscricao_estadual !== undefined ? payload.inscricao_estadual : cur.inscricao_estadual,
        payload.cnae_principal !== undefined ? payload.cnae_principal : cur.cnae_principal,
        JSON.stringify(Array.isArray(payload.cnaes_secundarios) ? payload.cnaes_secundarios : (cur.cnaes_secundarios || [])),
        ibge || null,
        payload.uf !== undefined ? String(payload.uf || '').toUpperCase().slice(0, 2) : cur.uf,
        JSON.stringify(endObj),
        regime,
        crt,
        nextCertEnc,
        nextCertPassEnc,
        nextCertName,
        payload.certificado_validade !== undefined ? (payload.certificado_validade || null) : cur.certificado_validade,
        payload.certificado_titular !== undefined ? payload.certificado_titular : cur.certificado_titular,
        provedor,
        nextTokenEnc,
        ambiente,
        payload.serie_nfse || cur.serie_nfse || '1',
        Math.max(0, parseInt(payload.ultimo_numero_nfse ?? cur.ultimo_numero_nfse ?? 0, 10) || 0),
        payload.serie_nfe || cur.serie_nfe || '1',
        Math.max(0, parseInt(payload.ultimo_numero_nfe ?? cur.ultimo_numero_nfe ?? 0, 10) || 0),
        payload.serie_nfce || cur.serie_nfce || '1',
        Math.max(0, parseInt(payload.ultimo_numero_nfce ?? cur.ultimo_numero_nfce ?? 0, 10) || 0),
        Math.max(0, roundMoney(payload.limite_anual_mei ?? cur.limite_anual_mei ?? 81000)),
        Math.max(0, Number(payload.aliquota_iss_padrao ?? cur.aliquota_iss_padrao ?? 0)),
        payload.codigo_servico_padrao || cur.codigo_servico_padrao || '14.01',
        payload.codigo_nbs_padrao || cur.codigo_nbs_padrao || '120013900',
        Boolean(payload.auto_enviar_whatsapp ?? cur.auto_enviar_whatsapp),
        payload.mensagem_whatsapp_padrao !== undefined ? payload.mensagem_whatsapp_padrao : cur.mensagem_whatsapp_padrao,
        userId,
        tenantId
      ]
    );

    await this.logAudit(query, {
      tenantId,
      userId,
      action: 'UPDATE_FISCAL_CONFIG',
      entityType: 'empresa_config_fiscal',
      entityId: upd.rows[0].id,
      summary: `Configuração fiscal atualizada (${regime.toUpperCase()} / ${provedor} / ${ambiente})`,
      details: {
        regime,
        crt,
        provedor,
        ambiente,
        uploaded_certificado: Boolean(payload.certificado_a1_base64),
        updated_token: Boolean(payload.api_token)
      }
    });

    return { ok: true, config: this.sanitizeConfigForClient(upd.rows[0]) };
  }

  // ============================================================================
  // CONSULTA DE CEP + VALIDADOR FISCAL DE CLIENTES & ATUALIZAÇÃO RÁPIDA CRM
  // ============================================================================
  async lookupCep(cepRaw) {
    const cep = onlyDigits(cepRaw);
    if (!isValidCEP(cep)) {
      return { ok: false, status: 400, error: 'CEP deve conter exatamente 8 dígitos.' };
    }
    try {
      const res = await fetch(`https://viacep.com.br/ws/${cep}/json/`, {
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(7000) : undefined
      });
      if (!res.ok) return { ok: false, status: 502, error: 'Falha ao consultar serviço ViaCEP.' };
      const data = await res.json();
      if (data.erro) return { ok: false, status: 404, error: 'CEP não encontrado.' };
      return {
        ok: true,
        address: {
          cep: data.cep || cep,
          logradouro: data.logradouro || '',
          bairro: data.bairro || '',
          cidade: data.localidade || '',
          uf: data.uf || '',
          codigo_ibge_municipio: data.ibge || ''
        }
      };
    } catch (err) {
      return { ok: false, status: 502, error: `Erro ao consultar CEP: ${err.message}` };
    }
  }

  validateCustomerFiscalData(tomador = {}, tipoNota = 'NFSE') {
    const missing = [];
    const errors = [];
    const doc = onlyDigits(tomador.tomador_documento || tomador.cpf_cnpj);
    if (!doc) {
      if (tipoNota !== 'NFCE') missing.push('cpf_cnpj');
    } else if (!isValidCpfCnpj(doc)) {
      errors.push('CPF/CNPJ inválido matematicamente.');
    }

    const end = tomador.tomador_endereco || tomador;
    if (tipoNota !== 'NFCE') {
      if (!end.cep) missing.push('cep');
      else if (!isValidCEP(end.cep)) errors.push('CEP deve conter 8 dígitos.');
      if (!end.codigo_ibge_municipio) missing.push('codigo_ibge_municipio');
      else if (!isValidIBGE(end.codigo_ibge_municipio)) errors.push('Código IBGE do município deve conter 7 dígitos.');
      if (!end.logradouro) missing.push('logradouro');
      if (!end.cidade) missing.push('cidade');
      if (!end.uf) missing.push('uf');
    }

    return {
      ok: missing.length === 0 && errors.length === 0,
      missing_fields: missing,
      errors
    };
  }

  async updateCustomerFiscalProfile(tenantId, sessionId, userId = null, payload = {}) {
    const sRes = await query(`SELECT * FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
    if (sRes.rowCount === 0) return { ok: false, status: 404, error: 'Cliente não encontrado neste tenant.' };
    const cur = sRes.rows[0];

    const docRaw = payload.cpf_cnpj !== undefined ? payload.cpf_cnpj : cur.cpf_cnpj;
    if (docRaw && !isValidCpfCnpj(docRaw)) {
      return { ok: false, status: 400, error: 'CPF/CNPJ informado é inválido.' };
    }
    const cepRaw = payload.cep !== undefined ? onlyDigits(payload.cep) : cur.cep;
    if (cepRaw && !isValidCEP(cepRaw)) {
      return { ok: false, status: 400, error: 'CEP deve conter 8 dígitos.' };
    }
    const ibgeRaw = payload.codigo_ibge_municipio !== undefined ? onlyDigits(payload.codigo_ibge_municipio) : cur.codigo_ibge_municipio;
    if (ibgeRaw && !isValidIBGE(ibgeRaw)) {
      return { ok: false, status: 400, error: 'Código IBGE deve conter 7 dígitos.' };
    }

    const formattedDoc = docRaw ? formatCpfCnpj(docRaw) : null;
    const upd = await query(
      `UPDATE chat_sessions SET
         client_name = COALESCE(NULLIF($1, ''), client_name),
         cpf_cnpj = $2,
         inscricao_municipal = $3,
         inscricao_estadual = $4,
         cep = $5,
         logradouro = $6,
         numero = $7,
         complemento = $8,
         bairro = $9,
         cidade = $10,
         uf = $11,
         codigo_ibge_municipio = $12,
         email = COALESCE($13, email),
         cidade_bairro = COALESCE(NULLIF($14, ''), cidade_bairro)
       WHERE id = $15 AND tenant_id = $16
       RETURNING *`,
      [
        payload.nome || payload.client_name || '',
        formattedDoc,
        payload.inscricao_municipal ?? cur.inscricao_municipal,
        payload.inscricao_estadual ?? cur.inscricao_estadual,
        cepRaw || null,
        payload.logradouro ?? cur.logradouro,
        payload.numero ?? cur.numero,
        payload.complemento ?? cur.complemento,
        payload.bairro ?? cur.bairro,
        payload.cidade ?? cur.cidade,
        payload.uf ? String(payload.uf).toUpperCase().slice(0, 2) : cur.uf,
        ibgeRaw || null,
        payload.email ?? cur.email,
        payload.logradouro ? `${payload.logradouro}, ${payload.numero || 'S/N'} - ${payload.cidade || ''}/${payload.uf || ''}` : '',
        sessionId,
        tenantId
      ]
    );

    await query(
      `UPDATE customer_profiles SET
         cpf_cnpj = $1, inscricao_municipal = $2, inscricao_estadual = $3,
         cep = $4, logradouro = $5, numero = $6, complemento = $7,
         bairro = $8, cidade = $9, uf = $10, codigo_ibge_municipio = $11,
         email = COALESCE($12, email), updated_at = now()
       WHERE tenant_id = $13 AND remote_jid = $14`,
      [
        formattedDoc,
        payload.inscricao_municipal ?? cur.inscricao_municipal,
        payload.inscricao_estadual ?? cur.inscricao_estadual,
        cepRaw || null,
        payload.logradouro ?? cur.logradouro,
        payload.numero ?? cur.numero,
        payload.complemento ?? cur.complemento,
        payload.bairro ?? cur.bairro,
        payload.cidade ?? cur.cidade,
        payload.uf ? String(payload.uf).toUpperCase().slice(0, 2) : cur.uf,
        ibgeRaw || null,
        payload.email ?? cur.email,
        tenantId,
        cur.remote_jid
      ]
    );

    await this.logAudit(query, {
      tenantId,
      userId,
      action: 'UPDATE_CUSTOMER_FISCAL',
      entityType: 'chat_sessions',
      entityId: sessionId,
      summary: 'Cadastro fiscal do cliente atualizado no CRM.'
    });

    return { ok: true, client: upd.rows[0] };
  }

  // ============================================================================
  // REGRA DE OURO (CONTRATOS & ORÇAMENTOS -> NFS-e / NF-e / FATURAMENTO DIVIDIDO)
  // ============================================================================
  async buildDraftFromOrigin(tenantId, originType, originId, requestedTipo = 'NFSE') {
    const config = await this.getFiscalConfigRaw(tenantId);
    const tipoNota = ['NFSE', 'NFE', 'NFCE'].includes(requestedTipo) ? requestedTipo : 'NFSE';
    let session = null;
    let orcamento = null;
    let contrato = null;
    let quoteItems = [];

    if (originType === 'orcamento') {
      const qRes = await query(`SELECT * FROM quotes WHERE id = $1 AND tenant_id = $2`, [originId, tenantId]);
      if (qRes.rowCount === 0) return { ok: false, status: 404, error: 'Orçamento não encontrado neste tenant.' };
      orcamento = qRes.rows[0];
      const itemsRes = await query(`SELECT * FROM quote_items WHERE tenant_id = $1 AND quote_id = $2 ORDER BY line_order ASC`, [tenantId, originId]);
      quoteItems = itemsRes.rows;
      if (orcamento.session_id) {
        const sRes = await query(`SELECT * FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [orcamento.session_id, tenantId]);
        session = sRes.rows[0] || null;
      }
    } else if (originType === 'contrato') {
      const iRes = await query(`SELECT * FROM installations WHERE id = $1 AND tenant_id = $2`, [originId, tenantId]);
      if (iRes.rowCount === 0) return { ok: false, status: 404, error: 'Contrato / Instalação não encontrado neste tenant.' };
      contrato = iRes.rows[0];
      if (contrato.quote_id) {
        const qRes = await query(`SELECT * FROM quotes WHERE id = $1 AND tenant_id = $2`, [contrato.quote_id, tenantId]);
        orcamento = qRes.rows[0] || null;
        if (orcamento) {
          const itemsRes = await query(`SELECT * FROM quote_items WHERE tenant_id = $1 AND quote_id = $2 ORDER BY line_order ASC`, [tenantId, orcamento.id]);
          quoteItems = itemsRes.rows;
        }
      }
      if (contrato.session_id) {
        const sRes = await query(`SELECT * FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [contrato.session_id, tenantId]);
        session = sRes.rows[0] || null;
      }
    } else {
      return { ok: false, status: 400, error: 'Origem inválida (use orcamento ou contrato).' };
    }

    const tomador = session ? {
      tomador_documento: session.cpf_cnpj || '',
      tomador_nome: session.empresa || session.client_name || session.remote_jid || '',
      tomador_im: session.inscricao_municipal || '',
      tomador_ie: session.inscricao_estadual || '',
      tomador_email: session.email || '',
      tomador_whatsapp: session.telefone_normalizado || onlyDigits(session.remote_jid) || '',
      tomador_endereco: {
        cep: session.cep || '',
        logradouro: session.logradouro || session.cidade_bairro || '',
        numero: session.numero || '',
        complemento: session.complemento || '',
        bairro: session.bairro || '',
        cidade: session.cidade || '',
        uf: session.uf || '',
        codigo_ibge_municipio: session.codigo_ibge_municipio || ''
      }
    } : {
      tomador_documento: '',
      tomador_nome: '',
      tomador_endereco: {}
    };

    const companyProvidedItems = quoteItems.filter(it => it.item_type !== 'mao_de_obra' && it.billing_mode !== 'faturamento_direto');
    const hasMixedSupply = Boolean(
      orcamento &&
      orcamento.billing_regime === 'pacote_fechado' &&
      companyProvidedItems.length > 0 &&
      Number(orcamento.subtotal_services_client_cents || 0) > 0
    );

    const today = financialService.todaySaoPauloYmd();
    const refTitle = orcamento?.title || contrato?.title || 'Serviços Técnicos';
    const refCode = orcamento?.code ? `Orçamento nº ${orcamento.code}` : `Contrato nº ${String(contrato.id).slice(0, 8).toUpperCase()}`;

    if (tipoNota === 'NFSE') {
      // REGRA DE OURO: NUNCA listar equipamentos/materiais na NFS-e!
      const totalReais = orcamento
        ? roundMoney(Number(orcamento.final_client_total_cents || 0) / 100)
        : roundMoney(Number(contrato.service_value || contrato.sla_monthly_value || 0));

      const discriminacao = `Prestação de serviços técnicos especializados referentes a "${refTitle}", conforme ${refCode}. Não há discriminação de equipamentos/insumos internos neste documento fiscal.`;
      const reforma = computeReformaTributariaForValue(totalReais, config.regime_tributario);

      return {
        ok: true,
        supports_split_billing: hasMixedSupply,
        cliente_fiscal_check: this.validateCustomerFiscalData(tomador, 'NFSE'),
        draft: {
          tipo_nota: 'NFSE',
          natureza_operacao: 'Prestação de Serviços',
          ambiente: config.ambiente || 'homologacao',
          serie: config.serie_nfse || '1',
          data_competencia: today,
          cliente_id: session?.id || null,
          contrato_id: contrato?.id || null,
          orcamento_id: orcamento?.id || null,
          ...tomador,
          discriminacao_servico: discriminacao,
          codigo_servico_lc116: config.codigo_servico_padrao || '14.01',
          codigo_nbs: config.codigo_nbs_padrao || '120013900',
          cnae_servico: config.cnae_principal || null,
          municipio_prestacao_ibge: tomador.tomador_endereco?.codigo_ibge_municipio || config.codigo_ibge_municipio || null,
          iss_retido: false,
          aliquota_iss: Number(config.aliquota_iss_padrao || 0),
          valor_servicos: totalReais,
          valor_produtos: 0,
          valor_desconto: 0,
          valor_liquido: totalReais,
          ...reforma,
          itens: [
            {
              tipo_item: 'SERVICO',
              codigo_item: config.codigo_servico_padrao || '14.01',
              descricao: discriminacao,
              codigo_servico_lc116: config.codigo_servico_padrao || '14.01',
              codigo_nbs: config.codigo_nbs_padrao || '120013900',
              unidade: 'SV',
              quantidade: 1,
              valor_unitario: totalReais,
              valor_total: totalReais
            }
          ]
        }
      };
    }

    // NF-e / NFC-e de Produtos (apenas produtos/equipamentos fornecidos pela empresa)
    const isInterstate = tomador.tomador_endereco?.uf && config.uf && tomador.tomador_endereco.uf.toUpperCase() !== String(config.uf).toUpperCase();
    const defaultCfop = isInterstate ? '6102' : '5102';
    const defaultCsosn = Number(config.crt) === 3 ? '00' : '102';
    const prodItems = companyProvidedItems.map((it, idx) => {
      const unitVal = roundMoney(Number(it.unit_sale_cents || it.unit_cost_cents || 0) / 100);
      const qty = Number(it.quantity || 1);
      const totalVal = roundMoney(Number(it.subtotal_sale_cents || Math.round(qty * unitVal * 100)) / 100);
      return {
        tipo_item: 'PRODUTO',
        material_id: it.material_id || null,
        codigo_item: it.model_sku || `PROD-${idx + 1}`,
        descricao: it.name,
        ncm: '85258919',
        cfop: defaultCfop,
        csosn_cst: defaultCsosn,
        unidade: (it.unit || 'UN').toUpperCase(),
        quantidade: qty,
        valor_unitario: unitVal,
        valor_total: totalVal
      };
    });
    const prodTotal = roundMoney(prodItems.reduce((s, x) => s + x.valor_total, 0));
    const reforma = computeReformaTributariaForValue(prodTotal, config.regime_tributario);

    return {
      ok: true,
      supports_split_billing: hasMixedSupply,
      cliente_fiscal_check: this.validateCustomerFiscalData(tomador, tipoNota),
      draft: {
        tipo_nota: tipoNota,
        natureza_operacao: 'Venda de Mercadoria',
        ambiente: config.ambiente || 'homologacao',
        serie: tipoNota === 'NFCE' ? (config.serie_nfce || '1') : (config.serie_nfe || '1'),
        data_competencia: today,
        cliente_id: session?.id || null,
        contrato_id: contrato?.id || null,
        orcamento_id: orcamento?.id || null,
        ...tomador,
        valor_servicos: 0,
        valor_produtos: prodTotal,
        valor_desconto: 0,
        valor_liquido: prodTotal,
        ...reforma,
        itens: prodItems
      }
    };
  }

  async gerarFaturamentoDividido(tenantId, userId = null, { origin_type, origin_id }) {
    const [nfsePrep, nfePrep] = await Promise.all([
      this.buildDraftFromOrigin(tenantId, origin_type, origin_id, 'NFSE'),
      this.buildDraftFromOrigin(tenantId, origin_type, origin_id, 'NFE')
    ]);
    if (!nfsePrep.ok) return nfsePrep;

    // Ajusta NFS-e no modo dividido para refletir somente o valor de serviços/mão de obra quando houver produtos na NF-e
    const nfeDraft = nfePrep.draft;
    const nfseDraft = { ...nfsePrep.draft };
    const prodVal = roundMoney(nfeDraft.valor_produtos || 0);
    if (prodVal > 0 && nfseDraft.valor_servicos > prodVal) {
      const svcOnly = roundMoney(nfseDraft.valor_servicos - prodVal);
      nfseDraft.valor_servicos = svcOnly;
      nfseDraft.valor_liquido = svcOnly;
      nfseDraft.itens[0].valor_unitario = svcOnly;
      nfseDraft.itens[0].valor_total = svcOnly;
    }

    const r1 = await this.saveNotaDraft({ tenantId, userId, payload: nfseDraft });
    if (!r1.ok) return r1;
    let r2 = null;
    if (nfeDraft.itens.length > 0) {
      r2 = await this.saveNotaDraft({ tenantId, userId, payload: nfeDraft });
    }
    return {
      ok: true,
      nfse: r1.nota,
      nfe: r2?.nota || null,
      message: r2?.ok
        ? 'Faturamento dividido criado em rascunho: 1 NFS-e (Serviços) + 1 NF-e (Equipamentos/Produtos).'
        : 'Rascunho de NFS-e criado (não havia equipamentos fornecidos pela empresa para NF-e separada).'
    };
  }

  async melhorarDescricaoServicoComIA(tenantId, rawContext = {}) {
    const refTitle = String(rawContext.titulo || rawContext.projeto || 'instalação e configuração técnica').trim();
    const refCode = String(rawContext.referencia || '').trim();
    const obs = String(rawContext.observacoes || '').trim();

    const deterministic = `Prestação de serviços técnicos especializados de ${refTitle}, compreendendo planejamento, instalação, configuração e testes operacionais${refCode ? ` (${refCode})` : ''}.${obs ? ` Escopo: ${obs}.` : ''}`;
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return { ok: true, used_ai: false, text: deterministic };
    }

    try {
      const client = new OpenAI({ apiKey });
      const completion = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0.3,
        max_tokens: 220,
        messages: [
          {
            role: 'system',
            content: 'Você é um especialista fiscal brasileiro. Reescreva o escopo técnico em 1 parágrafo formal e objetivo para o campo "Discriminação do Serviço" de uma NFS-e. NUNCA liste nomes individuais de equipamentos, cabos, peças ou valores internos de compra.'
          },
          {
            role: 'user',
            content: `Projeto/Serviço: ${refTitle}\nReferência: ${refCode}\nNotas: ${obs}`
          }
        ]
      });
      const text = completion.choices?.[0]?.message?.content?.trim() || deterministic;
      return { ok: true, used_ai: true, text };
    } catch {
      return { ok: true, used_ai: false, text: deterministic };
    }
  }

  // ============================================================================
  // NORMALIZAÇÃO, VALIDAÇÃO, RASCUNHO & EMISSÃO OFICIAL / SANDBOX
  // ============================================================================
  async _prepareNotaAndItems(tenantId, payload, config) {
    const tipoNota = ['NFSE', 'NFE', 'NFCE'].includes(payload.tipo_nota) ? payload.tipo_nota : 'NFSE';
    const ambiente = payload.ambiente === 'producao' ? 'producao' : (config.ambiente || 'homologacao');
    const tomadorEnd = (payload.tomador_endereco && typeof payload.tomador_endereco === 'object') ? payload.tomador_endereco : {};

    let tomadorNome = payload.tomador_nome || '';
    let tomadorDoc = payload.tomador_documento ? formatCpfCnpj(payload.tomador_documento) : '';
    let tomadorWhats = payload.tomador_whatsapp || '';
    let tomadorEmail = payload.tomador_email || '';
    let resolvedEnd = { ...tomadorEnd };

    if (payload.cliente_id && (!tomadorNome || !tomadorDoc)) {
      const sRes = await query(`SELECT * FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [payload.cliente_id, tenantId]);
      if (sRes.rowCount === 0) return { ok: false, status: 404, error: 'Cliente vinculado não pertence a este tenant.' };
      const s = sRes.rows[0];
      if (!tomadorNome) tomadorNome = s.empresa || s.client_name || s.remote_jid;
      if (!tomadorDoc && s.cpf_cnpj) tomadorDoc = formatCpfCnpj(s.cpf_cnpj);
      if (!tomadorWhats) tomadorWhats = s.telefone_normalizado || onlyDigits(s.remote_jid);
      if (!tomadorEmail) tomadorEmail = s.email || '';
      resolvedEnd = {
        cep: resolvedEnd.cep || s.cep || '',
        logradouro: resolvedEnd.logradouro || s.logradouro || s.cidade_bairro || '',
        numero: resolvedEnd.numero || s.numero || '',
        complemento: resolvedEnd.complemento || s.complemento || '',
        bairro: resolvedEnd.bairro || s.bairro || '',
        cidade: resolvedEnd.cidade || s.cidade || '',
        uf: resolvedEnd.uf || s.uf || '',
        codigo_ibge_municipio: resolvedEnd.codigo_ibge_municipio || s.codigo_ibge_municipio || ''
      };
    }

    const rawItems = Array.isArray(payload.itens) ? payload.itens : [];
    const desconto = Math.max(0, roundMoney(payload.valor_desconto));
    const frete = Math.max(0, roundMoney(payload.valor_frete));
    const outras = Math.max(0, roundMoney(payload.valor_outras_despesas));

    let normalizedItems = [];
    let valorServicos = 0;
    let valorProdutos = 0;

    if (tipoNota === 'NFSE') {
      // REGRA DE OURO APLICADA NO BACKEND: NFS-e jamais envia itens de produto/equipamento!
      const svcInput = payload.valor_servicos !== undefined && Number(payload.valor_servicos) > 0
        ? roundMoney(payload.valor_servicos)
        : roundMoney(rawItems.reduce((s, x) => s + Number(x.valor_total || (Number(x.quantidade || 1) * Number(x.valor_unitario || 0))), 0));

      valorServicos = svcInput;
      const desc = String(
        payload.discriminacao_servico ||
        rawItems.find(i => i.tipo_item === 'SERVICO')?.descricao ||
        payload.natureza_operacao ||
        'Prestação de serviços técnicos.'
      ).trim();

      const itemReforma = computeReformaTributariaForValue(valorServicos, config.regime_tributario, payload);
      normalizedItems = [
        {
          line_order: 1,
          tipo_item: 'SERVICO',
          material_id: null,
          codigo_item: payload.codigo_servico_lc116 || config.codigo_servico_padrao || '14.01',
          descricao: desc,
          codigo_servico_lc116: payload.codigo_servico_lc116 || config.codigo_servico_padrao || '14.01',
          codigo_nbs: payload.codigo_nbs || config.codigo_nbs_padrao || '120013900',
          ncm: null,
          cfop: null,
          csosn_cst: null,
          unidade: 'SV',
          quantidade: 1,
          valor_unitario: valorServicos,
          valor_total: valorServicos,
          ...itemReforma
        }
      ];
    } else {
      const onlyProducts = rawItems.filter(it => it.tipo_item !== 'SERVICO');
      normalizedItems = onlyProducts.map((it, idx) => {
        const qty = Math.max(0.001, Number(it.quantidade || 1));
        const unit = Math.max(0, Number(it.valor_unitario || 0));
        const tot = roundMoney(it.valor_total !== undefined && Number(it.valor_total) >= 0 ? Number(it.valor_total) : qty * unit);
        valorProdutos = roundMoney(valorProdutos + tot);
        const itemReforma = computeReformaTributariaForValue(tot, config.regime_tributario, it);
        return {
          line_order: idx + 1,
          tipo_item: 'PRODUTO',
          material_id: it.material_id || null,
          codigo_item: it.codigo_item || `PROD-${idx + 1}`,
          descricao: String(it.descricao || 'Produto').trim(),
          codigo_servico_lc116: null,
          codigo_nbs: null,
          ncm: onlyDigits(it.ncm || ''),
          cfop: onlyDigits(it.cfop || '5102'),
          csosn_cst: String(it.csosn_cst || (Number(config.crt) === 3 ? '00' : '102')).trim(),
          unidade: String(it.unidade || 'UN').trim().toUpperCase(),
          quantidade: Number(qty.toFixed(3)),
          valor_unitario: Number(unit.toFixed(4)),
          valor_total: tot,
          ...itemReforma
        };
      });
    }

    const bruto = roundMoney(valorServicos + valorProdutos + frete + outras);
    const valorLiquido = Math.max(0, roundMoney(bruto - desconto));
    const aliqIss = tipoNota === 'NFSE' ? Math.max(0, Number(payload.aliquota_iss ?? config.aliquota_iss_padrao ?? 0)) : 0;
    const valorIss = tipoNota === 'NFSE' ? roundMoney(valorLiquido * (aliqIss / 100)) : 0;
    const reformaHeader = computeReformaTributariaForValue(valorLiquido, config.regime_tributario, payload);

    return {
      ok: true,
      notaData: {
        tipo_nota: tipoNota,
        natureza_operacao: String(payload.natureza_operacao || (tipoNota === 'NFSE' ? 'Prestação de Serviços' : 'Venda de Mercadoria')).trim(),
        ambiente,
        provedor_utilizado: config.provedor_fiscal || 'sandbox',
        modelo: tipoNota === 'NFSE' ? 'NFSE' : (tipoNota === 'NFCE' ? '65' : '55'),
        serie: String(payload.serie || (tipoNota === 'NFSE' ? config.serie_nfse : (tipoNota === 'NFCE' ? config.serie_nfce : config.serie_nfe)) || '1'),
        data_competencia: financialService.normalizeCivilDateYmd(payload.data_competencia, financialService.todaySaoPauloYmd()),
        cliente_id: payload.cliente_id || null,
        contrato_id: payload.contrato_id || null,
        orcamento_id: payload.orcamento_id || null,
        transacao_financeira_id: payload.transacao_financeira_id || null,
        tomador_documento: tomadorDoc,
        tomador_nome: tomadorNome,
        tomador_im: payload.tomador_im || null,
        tomador_ie: payload.tomador_ie || null,
        tomador_endereco: resolvedEnd,
        tomador_email: tomadorEmail || null,
        tomador_whatsapp: tomadorWhats || null,
        valor_servicos: valorServicos,
        valor_produtos: valorProdutos,
        valor_desconto: desconto,
        valor_frete: frete,
        valor_outras_despesas: outras,
        valor_liquido: valorLiquido,
        iss_retido: Boolean(payload.iss_retido),
        aliquota_iss: aliqIss,
        valor_iss: valorIss,
        discriminacao_servico: tipoNota === 'NFSE' ? (normalizedItems[0]?.descricao || '') : null,
        codigo_servico_lc116: tipoNota === 'NFSE' ? (payload.codigo_servico_lc116 || config.codigo_servico_padrao || '14.01') : null,
        codigo_nbs: tipoNota === 'NFSE' ? (payload.codigo_nbs || config.codigo_nbs_padrao || '120013900') : null,
        cnae_servico: payload.cnae_servico || config.cnae_principal || null,
        municipio_prestacao_ibge: resolvedEnd.codigo_ibge_municipio || config.codigo_ibge_municipio || null,
        ...reformaHeader
      },
      itemsData: normalizedItems
    };
  }

  async saveNotaDraft({ tenantId, userId = null, payload, notaId = null }) {
    const config = await this.getFiscalConfigRaw(tenantId);
    const prep = await this._prepareNotaAndItems(tenantId, payload, config);
    if (!prep.ok) return prep;

    const d = prep.notaData;
    const client = await getClient();
    let savedNota;
    try {
      await client.query('BEGIN');
      if (notaId) {
        const curRes = await client.query(`SELECT * FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`, [notaId, tenantId]);
        if (curRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return { ok: false, status: 404, error: 'Nota fiscal não encontrada neste tenant.' };
        }
        if (curRes.rows[0].status === 'autorizada' || curRes.rows[0].status === 'cancelada') {
          await client.query('ROLLBACK');
          return { ok: false, status: 400, error: 'Notas já autorizadas ou canceladas não podem ser editadas diretamente.' };
        }
        const upd = await client.query(
          `UPDATE notas_fiscais SET
             tipo_nota=$1, natureza_operacao=$2, ambiente=$3, modelo=$4, serie=$5, data_competencia=$6,
             cliente_id=$7, contrato_id=$8, orcamento_id=$9,
             tomador_documento=$10, tomador_nome=$11, tomador_im=$12, tomador_ie=$13,
             tomador_endereco=$14, tomador_email=$15, tomador_whatsapp=$16,
             valor_servicos=$17, valor_produtos=$18, valor_desconto=$19, valor_frete=$20,
             valor_outras_despesas=$21, valor_liquido=$22, iss_retido=$23, aliquota_iss=$24, valor_iss=$25,
             discriminacao_servico=$26, codigo_servico_lc116=$27, codigo_nbs=$28, cnae_servico=$29, municipio_prestacao_ibge=$30,
             ibs_cst=$31, ibs_cclass_trib=$32, ibs_base_calculo=$33, ibs_aliquota_uf=$34, ibs_aliquota_mun=$35, ibs_valor=$36,
             cbs_cst=$37, cbs_cclass_trib=$38, cbs_base_calculo=$39, cbs_aliquota=$40, cbs_valor=$41,
             is_cst=$42, is_valor=$43, regime_reforma_tributaria=$44,
             status='rascunho', motivo_rejeicao=NULL, motivo_rejeicao_traduzido=NULL, updated_at=now()
           WHERE id=$45 AND tenant_id=$46
           RETURNING *`,
          [
            d.tipo_nota, d.natureza_operacao, d.ambiente, d.modelo, d.serie, d.data_competencia,
            d.cliente_id, d.contrato_id, d.orcamento_id,
            d.tomador_documento, d.tomador_nome, d.tomador_im, d.tomador_ie,
            JSON.stringify(d.tomador_endereco), d.tomador_email, d.tomador_whatsapp,
            d.valor_servicos, d.valor_produtos, d.valor_desconto, d.valor_frete,
            d.valor_outras_despesas, d.valor_liquido, d.iss_retido, d.aliquota_iss, d.valor_iss,
            d.discriminacao_servico, d.codigo_servico_lc116, d.codigo_nbs, d.cnae_servico, d.municipio_prestacao_ibge,
            d.ibs_cst, d.ibs_cclass_trib, d.ibs_base_calculo, d.ibs_aliquota_uf, d.ibs_aliquota_mun, d.ibs_valor,
            d.cbs_cst, d.cbs_cclass_trib, d.cbs_base_calculo, d.cbs_aliquota, d.cbs_valor,
            d.is_cst, d.is_valor, d.regime_reforma_tributaria,
            notaId, tenantId
          ]
        );
        savedNota = upd.rows[0];
        await client.query(`DELETE FROM notas_fiscais_itens WHERE nota_fiscal_id = $1 AND tenant_id = $2`, [notaId, tenantId]);
      } else {
        const ins = await client.query(
          `INSERT INTO notas_fiscais (
             tenant_id, tipo_nota, natureza_operacao, ambiente, provedor_utilizado, modelo, serie, data_competencia,
             cliente_id, contrato_id, orcamento_id, transacao_financeira_id,
             tomador_documento, tomador_nome, tomador_im, tomador_ie, tomador_endereco, tomador_email, tomador_whatsapp,
             valor_servicos, valor_produtos, valor_desconto, valor_frete, valor_outras_despesas, valor_liquido,
             iss_retido, aliquota_iss, valor_iss, discriminacao_servico, codigo_servico_lc116, codigo_nbs, cnae_servico, municipio_prestacao_ibge,
             ibs_cst, ibs_cclass_trib, ibs_base_calculo, ibs_aliquota_uf, ibs_aliquota_mun, ibs_valor,
             cbs_cst, cbs_cclass_trib, cbs_base_calculo, cbs_aliquota, cbs_valor,
             is_cst, is_valor, regime_reforma_tributaria, status, created_by
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
             $20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,'rascunho',$48
           ) RETURNING *`,
          [
            tenantId, d.tipo_nota, d.natureza_operacao, d.ambiente, d.provedor_utilizado, d.modelo, d.serie, d.data_competencia,
            d.cliente_id, d.contrato_id, d.orcamento_id, d.transacao_financeira_id,
            d.tomador_documento, d.tomador_nome, d.tomador_im, d.tomador_ie, JSON.stringify(d.tomador_endereco), d.tomador_email, d.tomador_whatsapp,
            d.valor_servicos, d.valor_produtos, d.valor_desconto, d.valor_frete, d.valor_outras_despesas, d.valor_liquido,
            d.iss_retido, d.aliquota_iss, d.valor_iss, d.discriminacao_servico, d.codigo_servico_lc116, d.codigo_nbs, d.cnae_servico, d.municipio_prestacao_ibge,
            d.ibs_cst, d.ibs_cclass_trib, d.ibs_base_calculo, d.ibs_aliquota_uf, d.ibs_aliquota_mun, d.ibs_valor,
            d.cbs_cst, d.cbs_cclass_trib, d.cbs_base_calculo, d.cbs_aliquota, d.cbs_valor,
            d.is_cst, d.is_valor, d.regime_reforma_tributaria, userId
          ]
        );
        savedNota = ins.rows[0];
      }

      for (const it of prep.itemsData) {
        await client.query(
          `INSERT INTO notas_fiscais_itens (
             tenant_id, nota_fiscal_id, line_order, tipo_item, material_id, codigo_item, descricao,
             codigo_servico_lc116, codigo_nbs, ncm, cfop, csosn_cst, unidade, quantidade, valor_unitario, valor_total,
             ibs_cst, ibs_cclass_trib, ibs_base_calculo, ibs_aliquota_uf, ibs_aliquota_mun, ibs_valor,
             cbs_cst, cbs_cclass_trib, cbs_base_calculo, cbs_aliquota, cbs_valor, is_cst, is_valor
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)`,
          [
            tenantId, savedNota.id, it.line_order, it.tipo_item, it.material_id, it.codigo_item, it.descricao,
            it.codigo_servico_lc116, it.codigo_nbs, it.ncm, it.cfop, it.csosn_cst, it.unidade, it.quantidade, it.valor_unitario, it.valor_total,
            it.ibs_cst, it.ibs_cclass_trib, it.ibs_base_calculo, it.ibs_aliquota_uf, it.ibs_aliquota_mun, it.ibs_valor,
            it.cbs_cst, it.cbs_cclass_trib, it.cbs_base_calculo, it.cbs_aliquota, it.cbs_valor, it.is_cst, it.is_valor
          ]
        );
      }

      await this.addNotaEvent(client, {
        tenantId,
        notaFiscalId: savedNota.id,
        tipoEvento: 'RASCUNHO',
        descricao: `Rascunho salvo (${d.tipo_nota} • ${formatBRL(d.valor_liquido)})`,
        userId
      });

      await client.query('COMMIT');
      return { ok: true, nota: savedNota, items: prep.itemsData };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  _validateBeforeEmission(config, nota, items) {
    if (!config.cnpj || !isValidCNPJ(config.cnpj)) {
      return { ok: false, error: 'Configure um CNPJ válido para a empresa emissora em Configurações Fiscais antes de emitir.' };
    }
    if (!nota.tomador_nome || String(nota.tomador_nome).trim().length < 2) {
      return { ok: false, error: 'Nome / Razão Social do cliente (tomador) é obrigatório.' };
    }
    const custCheck = this.validateCustomerFiscalData(nota, nota.tipo_nota);
    if (!custCheck.ok) {
      return {
        ok: false,
        requires_customer_fiscal_completion: true,
        missing_fields: custCheck.missing_fields,
        error: custCheck.errors.length > 0
          ? custCheck.errors.join(' ')
          : `Cadastro do cliente incompleto para nota fiscal. Campos pendentes: ${custCheck.missing_fields.join(', ')}.`
      };
    }
    if (Number(nota.valor_liquido || 0) <= 0) {
      return { ok: false, error: 'Valor líquido da nota fiscal deve ser maior que zero.' };
    }
    if (nota.tipo_nota === 'NFSE') {
      if (!nota.discriminacao_servico || String(nota.discriminacao_servico).trim().length < 10) {
        return { ok: false, error: 'Informe a Discriminação do Serviço Prestado (mínimo 10 caracteres).' };
      }
      if (!nota.codigo_servico_lc116) {
        return { ok: false, error: 'Código do serviço (LC 116) é obrigatório para NFS-e.' };
      }
    } else {
      if (!items || items.length === 0) {
        return { ok: false, error: 'Adicione ao menos um produto/equipamento para emitir NF-e / NFC-e.' };
      }
      for (const it of items) {
        if (!isValidNCM(it.ncm)) {
          return { ok: false, error: `Produto "${it.descricao}" precisa de NCM válido com exatamente 8 dígitos.` };
        }
        if (!/^\d{4}$/.test(onlyDigits(it.cfop))) {
          return { ok: false, error: `Produto "${it.descricao}" precisa de CFOP válido com 4 dígitos (ex: 5102).` };
        }
      }
    }
    return { ok: true };
  }

  async _syncAuthorizedNotaWithCashflow({ client, tenantId, nota, config, createFinancial = false, userId = null, defaultCategories = null, defaultAccount = null }) {
    // 1. Se originada de orçamento ou contrato, procura lançamentos já existentes para evitar duplicidade!
    if (nota.orcamento_id || nota.contrato_id) {
      const existingTx = await client.query(
        `SELECT id FROM financial_transactions
         WHERE tenant_id = $1 AND type = 'income' AND status != 'cancelado'
           AND (($2::uuid IS NOT NULL AND quote_id = $2::uuid) OR ($3::uuid IS NOT NULL AND installation_id = $3::uuid))
         ORDER BY due_date ASC`,
        [tenantId, nota.orcamento_id || null, nota.contrato_id || null]
      );
      if (existingTx.rowCount > 0) {
        const firstId = existingTx.rows[0].id;
        for (const r of existingTx.rows) {
          await client.query(
            `UPDATE financial_transactions SET nota_fiscal_id = $1, updated_at = now() WHERE id = $2 AND tenant_id = $3`,
            [nota.id, r.id, tenantId]
          );
        }
        await client.query(
          `UPDATE notas_fiscais SET transacao_financeira_id = $1 WHERE id = $2 AND tenant_id = $3`,
          [firstId, nota.id, tenantId]
        );
        return { linked_existing: existingTx.rowCount, created_new: false };
      }
    }

    // 2. Nota avulsa (ou origem sem financeiro gerado): cria receita vinculada somente se solicitado e não duplicado
    if (createFinancial && !nota.transacao_financeira_id) {
      const cats = defaultCategories || [];
      const defAcc = defaultAccount;
      const targetSlug = nota.tipo_nota === 'NFSE' ? 'outros-servicos' : 'venda-equipamentos-pacote';
      const cat = cats.find(c => c.slug === targetSlug) || cats.find(c => c.type === 'income');
      const today = financialService.todaySaoPauloYmd();
      const amountCents = Math.round(Number(nota.valor_liquido || 0) * 100);
      if (amountCents > 0 && defAcc) {
        const txIns = await client.query(
          `INSERT INTO financial_transactions (
             tenant_id, account_id, category_id, type, description, amount_cents, status,
             competence_date, due_date, payment_method, is_transfer, counts_for_mei_limit,
             session_id, quote_id, installation_id, nota_fiscal_id, invoice_number, created_by
           ) VALUES ($1,$2,$3,'income',$4,$5,'pendente',$6,$6,'Pix',false,$7,$8,$9,$10,$11,$12,$13)
           RETURNING id`,
          [
            tenantId, defAcc.id, cat?.id || null,
            `${nota.tipo_nota} #${nota.numero} — ${nota.tomador_nome || 'Cliente'}`,
            amountCents, today,
            String(config.regime_tributario || 'mei') === 'mei',
            nota.cliente_id || null, nota.orcamento_id || null, nota.contrato_id || null,
            nota.id, String(nota.numero || ''), userId
          ]
        );
        await client.query(
          `UPDATE notas_fiscais SET transacao_financeira_id = $1 WHERE id = $2 AND tenant_id = $3`,
          [txIns.rows[0].id, nota.id, tenantId]
        );
        return { linked_existing: 0, created_new: true, transacao_id: txIns.rows[0].id };
      }
    }

    return { linked_existing: 0, created_new: false };
  }

  async emitirNotaFiscal({ tenantId, userId = null, payload = null, notaId = null, testOnlyWhitelist = false }) {
    let targetId = notaId;
    if (payload && (!targetId || payload.force_save !== false)) {
      const saved = await this.saveNotaDraft({ tenantId, userId, payload, notaId: targetId });
      if (!saved.ok) return saved;
      targetId = saved.nota.id;
    }
    if (!targetId) return { ok: false, status: 400, error: 'Nota fiscal não especificada para emissão.' };

    const [notaRes, itemsRes, config] = await Promise.all([
      query(`SELECT * FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`, [targetId, tenantId]),
      query(`SELECT * FROM notas_fiscais_itens WHERE nota_fiscal_id = $1 AND tenant_id = $2 ORDER BY line_order ASC`, [targetId, tenantId]),
      this.getFiscalConfigRaw(tenantId)
    ]);
    if (notaRes.rowCount === 0) return { ok: false, status: 404, error: 'Nota fiscal não encontrada neste tenant.' };
    const nota = notaRes.rows[0];
    if (nota.status === 'autorizada') return { ok: false, status: 409, error: 'Esta nota fiscal já foi autorizada.' };
    if (nota.status === 'cancelada') return { ok: false, status: 400, error: 'Não é possível emitir uma nota cancelada. Duplique-a para emitir nova.' };

    const valid = this._validateBeforeEmission(config, nota, itemsRes.rows);
    if (!valid.ok) {
      return { ok: false, status: 400, ...valid };
    }

    const numCol = nota.tipo_nota === 'NFSE'
      ? 'ultimo_numero_nfse'
      : (nota.tipo_nota === 'NFCE' ? 'ultimo_numero_nfce' : 'ultimo_numero_nfe');
    const nextNumber = Math.max(1, Number(nota.numero || 0) || (Number(config[numCol] || 0) + 1));

    const providerName = config.provedor_fiscal || 'sandbox';
    const provider = getFiscalProvider(providerName);

    await this.addNotaEvent(query, {
      tenantId,
      notaFiscalId: nota.id,
      tipoEvento: 'EMISSAO_TENTATIVA',
      descricao: `Enviando ${nota.tipo_nota} #${nextNumber} (${nota.ambiente}) via provedor ${providerName}`,
      userId
    });

    const emitRes = await provider.emitir({
      config,
      nota,
      itens: itemsRes.rows,
      numero: nextNumber
    });

    if (!emitRes.ok) {
      const translated = emitRes.motivo_rejeicao_traduzido || translateFiscalRejection(emitRes.motivo_rejeicao);
      await query(
        `UPDATE notas_fiscais
         SET status = 'rejeitada', motivo_rejeicao = $1, motivo_rejeicao_traduzido = $2,
             resposta_sefaz = $3, updated_at = now()
         WHERE id = $4 AND tenant_id = $5`,
        [emitRes.motivo_rejeicao || 'Rejeitada pelo autorizador', translated, JSON.stringify(emitRes.resposta_sefaz || {}), nota.id, tenantId]
      );
      await this.addNotaEvent(query, {
        tenantId,
        notaFiscalId: nota.id,
        tipoEvento: 'REJEITADA',
        descricao: translated,
        detalhes: { original: emitRes.motivo_rejeicao },
        userId
      });
      return {
        ok: false,
        status: 422,
        rejeitada: true,
        error: translated,
        motivo_original: emitRes.motivo_rejeicao,
        nota_id: nota.id
      };
    }

    const createFin = Boolean(payload?.criar_financeiro);
    let defaultCategories = null;
    let defaultAccount = null;
    if (createFin) {
      [defaultCategories, defaultAccount] = await Promise.all([
        financialService.ensureDefaultCategories(tenantId),
        financialService.ensureDefaultAccount(tenantId)
      ]);
    }

    const client = await getClient();
    let authorizedNota;
    let cashflowSync = { linked_existing: 0, created_new: false };
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE empresa_config_fiscal SET ${numCol} = $1, updated_at = now() WHERE tenant_id = $2`,
        [Math.max(Number(config[numCol] || 0), Number(emitRes.numero || nextNumber)), tenantId]
      );

      const upd = await client.query(
        `UPDATE notas_fiscais SET
           status = 'autorizada',
           numero = $1,
           chave_acesso = $2,
           protocolo_autorizacao = $3,
           codigo_verificacao = $4,
           xml_url = $5,
           pdf_url = $6,
           xml_base64 = $7,
           pdf_base64 = $8,
           provedor_utilizado = $9,
           resposta_sefaz = $10,
           motivo_rejeicao = NULL,
           motivo_rejeicao_traduzido = NULL,
           autorizada_em = now(),
           updated_at = now()
         WHERE id = $11 AND tenant_id = $12
         RETURNING *`,
        [
          emitRes.numero || nextNumber,
          emitRes.chave_acesso || null,
          emitRes.protocolo_autorizacao || null,
          emitRes.codigo_verificacao || null,
          emitRes.xml_url || null,
          emitRes.pdf_url || null,
          emitRes.xml_base64 || null,
          emitRes.pdf_base64 || null,
          providerName,
          JSON.stringify(emitRes.resposta_sefaz || {}),
          nota.id,
          tenantId
        ]
      );
      authorizedNota = upd.rows[0];

      cashflowSync = await this._syncAuthorizedNotaWithCashflow({
        client,
        tenantId,
        nota: authorizedNota,
        config,
        createFinancial: createFin,
        userId,
        defaultCategories,
        defaultAccount
      });

      await this.addNotaEvent(client, {
        tenantId,
        notaFiscalId: nota.id,
        tipoEvento: 'AUTORIZADA',
        protocolo: authorizedNota.protocolo_autorizacao,
        descricao: `Nota autorizada (#${authorizedNota.numero}) • Chave: ${authorizedNota.chave_acesso}`,
        detalhes: cashflowSync,
        userId
      });

      await this.logAudit(client, {
        tenantId,
        userId,
        action: 'EMITIR_NOTA_AUTORIZADA',
        entityType: 'notas_fiscais',
        entityId: nota.id,
        summary: `${authorizedNota.tipo_nota} #${authorizedNota.numero} autorizada (${formatBRL(authorizedNota.valor_liquido)})`
      });

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    let autoWhatsappSent = false;
    if (config.auto_enviar_whatsapp && authorizedNota.tomador_whatsapp) {
      try {
        const waRes = await this.sendNotaViaWhatsApp({
          tenantId,
          userId,
          notaId: authorizedNota.id,
          testOnlyWhitelist
        });
        autoWhatsappSent = Boolean(waRes.ok);
      } catch {}
    }

    const detail = await this.getNotaFiscalDetail(tenantId, authorizedNota.id);
    return {
      ok: true,
      nota: detail.nota,
      itens: detail.itens,
      eventos: detail.eventos,
      cashflow_sync: cashflowSync,
      auto_whatsapp_sent: autoWhatsappSent
    };
  }

  async cancelarNotaFiscal({ tenantId, userId = null, notaId, justificativa = '' }) {
    const cleanJust = String(justificativa || '').trim();
    if (cleanJust.length < 15) {
      return { ok: false, status: 400, error: 'A justificativa de cancelamento deve ter no mínimo 15 caracteres.' };
    }
    const nRes = await query(`SELECT * FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`, [notaId, tenantId]);
    if (nRes.rowCount === 0) return { ok: false, status: 404, error: 'Nota fiscal não encontrada neste tenant.' };
    const nota = nRes.rows[0];
    if (nota.status !== 'autorizada') {
      return { ok: false, status: 400, error: 'Apenas notas fiscais autorizadas podem ser canceladas.' };
    }

    const config = await this.getFiscalConfigRaw(tenantId);
    const provider = getFiscalProvider(nota.provedor_utilizado || config.provedor_fiscal);
    const cancelRes = await provider.cancelar({ config, nota, justificativa: cleanJust });
    if (!cancelRes.ok) {
      return { ok: false, status: 422, error: cancelRes.error || 'Falha ao cancelar nota no provedor.' };
    }

    await query(
      `UPDATE notas_fiscais SET status = 'cancelada', motivo_cancelamento = $1, cancelada_em = now(), updated_at = now()
       WHERE id = $2 AND tenant_id = $3`,
      [cleanJust, notaId, tenantId]
    );

    await this.addNotaEvent(query, {
      tenantId,
      notaFiscalId: notaId,
      tipoEvento: 'CANCELAMENTO',
      protocolo: cancelRes.protocolo,
      descricao: `Nota fiscal cancelada: ${cleanJust}`,
      userId
    });

    // Verifica se há cobrança financeira em aberto vinculada a esta nota para alertar no painel
    const openFinRes = await query(
      `SELECT id, status, amount_cents, due_date FROM financial_transactions
       WHERE tenant_id = $1 AND nota_fiscal_id = $2 AND status IN ('pendente', 'atrasado')`,
      [tenantId, notaId]
    );
    if (openFinRes.rowCount > 0) {
      await query(
        `UPDATE financial_transactions
         SET notes = COALESCE(notes || ' | ', '') || $1, updated_at = now()
         WHERE tenant_id = $2 AND nota_fiscal_id = $3`,
        [`[ATENÇÃO: NF #${nota.numero} CANCELADA]`, tenantId, notaId]
      );
    }

    await this.logAudit(query, {
      tenantId,
      userId,
      action: 'CANCELAR_NOTA',
      entityType: 'notas_fiscais',
      entityId: notaId,
      summary: `${nota.tipo_nota} #${nota.numero} cancelada (${cleanJust})`
    });

    return {
      ok: true,
      open_receivable_alert: openFinRes.rowCount > 0,
      open_receivables_count: openFinRes.rowCount,
      message: openFinRes.rowCount > 0
        ? `Nota cancelada! Atenção: existem ${openFinRes.rowCount} lançamento(s) em aberto no Fluxo de Caixa vinculados a esta nota.`
        : 'Nota fiscal cancelada com sucesso!'
    };
  }

  async emitirCartaCorrecao({ tenantId, userId = null, notaId, correcao = '' }) {
    const cleanText = String(correcao || '').trim();
    if (cleanText.length < 15) {
      return { ok: false, status: 400, error: 'A Carta de Correção (CC-e) exige texto explicativo de pelo menos 15 caracteres.' };
    }
    const nRes = await query(`SELECT * FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`, [notaId, tenantId]);
    if (nRes.rowCount === 0) return { ok: false, status: 404, error: 'Nota fiscal não encontrada neste tenant.' };
    const nota = nRes.rows[0];
    if (nota.status !== 'autorizada') return { ok: false, status: 400, error: 'CC-e disponível apenas para notas autorizadas.' };

    const config = await this.getFiscalConfigRaw(tenantId);
    const provider = getFiscalProvider(nota.provedor_utilizado || config.provedor_fiscal);
    const cceRes = await provider.cartaCorrecao({ config, nota, correcao: cleanText });
    if (!cceRes.ok) return { ok: false, status: 400, error: cceRes.error || 'Falha ao emitir CC-e.' };

    await this.addNotaEvent(query, {
      tenantId,
      notaFiscalId: notaId,
      tipoEvento: 'CCE',
      protocolo: cceRes.protocolo,
      descricao: `Carta de Correção: ${cleanText}`,
      userId
    });
    return { ok: true, protocolo: cceRes.protocolo, message: 'Carta de Correção registrada com sucesso!' };
  }

  async duplicarNotaFiscal({ tenantId, userId = null, notaId }) {
    const detail = await this.getNotaFiscalDetail(tenantId, notaId);
    if (!detail) return { ok: false, status: 404, error: 'Nota fiscal não encontrada.' };
    const n = detail.nota;
    return this.saveNotaDraft({
      tenantId,
      userId,
      payload: {
        ...n,
        data_competencia: financialService.todaySaoPauloYmd(),
        itens: detail.itens
      }
    });
  }

  // ============================================================================
  // ENVIO DE DANFE/DANFSe POR WHATSAPP & TOOL DE 2ª VIA PARA IA (NAT)
  // ============================================================================
  async sendNotaViaWhatsApp({ tenantId, userId = null, notaId, overridePhone = null, customMessage = null, testOnlyWhitelist = false }) {
    const nRes = await query(`SELECT * FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`, [notaId, tenantId]);
    if (nRes.rowCount === 0) return { ok: false, status: 404, error: 'Nota fiscal não encontrada neste tenant.' };
    const nota = nRes.rows[0];
    if (!nota.pdf_base64) return { ok: false, status: 400, error: 'PDF (DANFE/DANFSe) não gerado para esta nota ainda.' };

    const target = overridePhone || nota.tomador_whatsapp;
    if (!target) return { ok: false, status: 400, error: 'Cliente sem número de WhatsApp cadastrado para envio.' };

    if (testOnlyWhitelist && !crmAdvancedService.isAllowedTestWhatsAppPhone(target)) {
      return { ok: false, status: 403, error: 'Envio bloqueado pela trava de segurança: apenas 3198357-9692 é permitido em modo de teste.' };
    }

    const instRes = await query(
      `SELECT instance_name FROM tenant_whatsapp_instances WHERE tenant_id = $1 ORDER BY (CASE WHEN status = 'open' THEN 0 ELSE 1 END), updated_at DESC LIMIT 1`,
      [tenantId]
    );
    if (instRes.rowCount === 0 || !instRes.rows[0].instance_name) {
      return { ok: false, status: 400, error: 'Nenhuma instância WhatsApp configurada neste tenant.' };
    }

    const config = await this.getFiscalConfigRaw(tenantId);
    const caption = customMessage ||
      config.mensagem_whatsapp_padrao ||
      `Olá ${nota.tomador_nome || ''}! Segue em anexo o PDF da sua ${nota.tipo_nota} nº ${nota.numero || 'Rascunho'} no valor de ${formatBRL(nota.valor_liquido)}.`;

    const fileName = `${nota.tipo_nota}_${nota.numero || 'nota'}.pdf`;
    const sendRes = await evolutionService.sendMediaMessage(instRes.rows[0].instance_name, target, nota.pdf_base64, {
      mediatype: 'document',
      mimetype: 'application/pdf',
      fileName,
      caption
    });

    if (!sendRes || sendRes.simulated) {
      return { ok: false, status: 502, error: sendRes?.error || 'Falha ao entregar PDF da nota via Evolution API.' };
    }

    if (sendRes.messageId) {
      await messageCache.setBotSent(sendRes.messageId, 60);
    }

    await query(
      `UPDATE notas_fiscais SET enviada_whatsapp = true, enviada_whatsapp_at = now(), updated_at = now() WHERE id = $1 AND tenant_id = $2`,
      [notaId, tenantId]
    );
    await this.addNotaEvent(query, {
      tenantId,
      notaFiscalId: notaId,
      tipoEvento: 'WHATSAPP_ENVIADO',
      descricao: `PDF enviado por WhatsApp para ${onlyDigits(target)}`,
      userId
    });

    return { ok: true, messageId: sendRes.messageId, to: onlyDigits(target) };
  }

  async findAndSendSegundaViaForAi({ tenantId, sessionId = null, remoteJid = null, testOnlyWhitelist = false }) {
    const cleanPhone = onlyDigits(remoteJid || '');
    const nRes = await query(
      `SELECT n.*, s.remote_jid as session_remote_jid
       FROM notas_fiscais n
       LEFT JOIN chat_sessions s ON s.id = n.cliente_id AND s.tenant_id = n.tenant_id
       WHERE n.tenant_id = $1 AND n.status = 'autorizada'
       ORDER BY n.autorizada_em DESC, n.created_at DESC
       LIMIT 100`,
      [tenantId]
    );
    const nota = nRes.rows.find(n =>
      (sessionId && n.cliente_id === sessionId) ||
      (remoteJid && n.session_remote_jid === remoteJid) ||
      (cleanPhone && n.tomador_whatsapp && phonesMatch(n.tomador_whatsapp, cleanPhone))
    );
    if (!nota) {
      return { ok: false, found: false, error: 'Nenhuma nota fiscal autorizada foi encontrada para o seu cadastro.' };
    }
    const sendRes = await this.sendNotaViaWhatsApp({
      tenantId,
      notaId: nota.id,
      overridePhone: remoteJid || nota.tomador_whatsapp,
      customMessage: `Segue a 2ª via da sua ${nota.tipo_nota} nº ${nota.numero} (${formatBRL(nota.valor_liquido)}), emitida em ${String(nota.data_competencia)}.`,
      testOnlyWhitelist
    });
    return {
      ok: sendRes.ok,
      found: true,
      nota_id: nota.id,
      numero: nota.numero,
      tipo_nota: nota.tipo_nota,
      valor_liquido: Number(nota.valor_liquido || 0),
      error: sendRes.error || null
    };
  }

  // ============================================================================
  // CONSULTAS, LISTAGENS & DASHBOARD FISCAL (MEI + CERTIFICADO A1)
  // ============================================================================
  async listNotasFiscais(tenantId, filters = {}) {
    const res = await query(
      `SELECT n.id, n.tenant_id, n.tipo_nota, n.natureza_operacao, n.ambiente, n.provedor_utilizado,
              n.serie, n.numero, n.chave_acesso, n.protocolo_autorizacao, n.data_emissao, n.data_competencia,
              n.cliente_id, n.contrato_id, n.orcamento_id, n.transacao_financeira_id,
              n.tomador_documento, n.tomador_nome, n.tomador_whatsapp,
              n.valor_servicos, n.valor_produtos, n.valor_desconto, n.valor_liquido,
              n.ibs_valor, n.cbs_valor, n.status, n.motivo_rejeicao, n.motivo_rejeicao_traduzido,
              n.enviada_whatsapp, n.autorizada_em, n.cancelada_em, n.created_at
       FROM notas_fiscais n
       WHERE n.tenant_id = $1
       ORDER BY n.created_at DESC`,
      [tenantId]
    );
    let rows = res.rows;
    if (filters.tipo_nota && filters.tipo_nota !== 'all') rows = rows.filter(r => r.tipo_nota === filters.tipo_nota);
    if (filters.status && filters.status !== 'all') rows = rows.filter(r => r.status === filters.status);
    if (filters.cliente_id) rows = rows.filter(r => r.cliente_id === filters.cliente_id);
    if (filters.start_date) rows = rows.filter(r => String(r.data_competencia).slice(0, 10) >= filters.start_date);
    if (filters.end_date) rows = rows.filter(r => String(r.data_competencia).slice(0, 10) <= filters.end_date);
    if (filters.origem === 'contrato') rows = rows.filter(r => Boolean(r.contrato_id));
    if (filters.origem === 'orcamento') rows = rows.filter(r => Boolean(r.orcamento_id));
    if (filters.origem === 'avulsa') rows = rows.filter(r => !r.contrato_id && !r.orcamento_id);
    if (filters.search) {
      const q = String(filters.search).toLowerCase().trim();
      rows = rows.filter(r =>
        String(r.numero || '').includes(q) ||
        (r.tomador_nome || '').toLowerCase().includes(q) ||
        (r.tomador_documento || '').toLowerCase().includes(q) ||
        (r.chave_acesso || '').toLowerCase().includes(q)
      );
    }
    return rows;
  }

  async getNotaFiscalDetail(tenantId, notaId) {
    const nRes = await query(`SELECT * FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`, [notaId, tenantId]);
    if (nRes.rowCount === 0) return null;
    const [itemsRes, eventsRes] = await Promise.all([
      query(`SELECT * FROM notas_fiscais_itens WHERE nota_fiscal_id = $1 AND tenant_id = $2 ORDER BY line_order ASC`, [notaId, tenantId]),
      query(`SELECT * FROM notas_fiscais_eventos WHERE nota_fiscal_id = $1 AND tenant_id = $2 ORDER BY created_at DESC`, [notaId, tenantId])
    ]);
    const nota = { ...nRes.rows[0] };
    const hasXml = Boolean(nota.xml_base64);
    const hasPdf = Boolean(nota.pdf_base64);
    delete nota.xml_base64;
    delete nota.pdf_base64;
    return {
      nota: { ...nota, has_xml: hasXml, has_pdf: hasPdf },
      itens: itemsRes.rows,
      eventos: eventsRes.rows
    };
  }

  async getFiscalDashboard(tenantId) {
    const [config, notas] = await Promise.all([
      this.getFiscalConfig(tenantId),
      this.listNotasFiscais(tenantId)
    ]);
    const today = financialService.todaySaoPauloYmd();
    const curYear = today.slice(0, 4);
    const curMonth = today.slice(0, 7);

    const authNotes = notas.filter(n => n.status === 'autorizada');
    const authMonthTotal = roundMoney(
      authNotes.filter(n => String(n.data_competencia || '').startsWith(curMonth)).reduce((s, n) => s + Number(n.valor_liquido || 0), 0)
    );
    const authYearTotal = roundMoney(
      authNotes.filter(n => String(n.data_competencia || '').startsWith(curYear)).reduce((s, n) => s + Number(n.valor_liquido || 0), 0)
    );

    const meiLimit = Math.max(1, Number(config.limite_anual_mei || 81000));
    const meiPercent = Number(((authYearTotal / meiLimit) * 100).toFixed(1));
    let meiAlert = 'ok';
    if (meiPercent >= 95) meiAlert = 'critical_95';
    else if (meiPercent >= 85) meiAlert = 'high_85';
    else if (meiPercent >= 70) meiAlert = 'warning_70';

    return {
      config,
      kpis: {
        faturado_mes: authMonthTotal,
        notas_autorizadas: authNotes.length,
        notas_rascunho: notas.filter(n => n.status === 'rascunho').length,
        notas_rejeitadas: notas.filter(n => n.status === 'rejeitada').length,
        notas_canceladas: notas.filter(n => n.status === 'cancelada').length
      },
      mei_thermometer: {
        year: curYear,
        acumulado_ano: authYearTotal,
        limite_anual: meiLimit,
        saldo_restante: roundMoney(meiLimit - authYearTotal),
        percent_used: meiPercent,
        alert_level: meiAlert
      }
    };
  }
}

module.exports = new FiscalService();
module.exports.FiscalService = FiscalService;
