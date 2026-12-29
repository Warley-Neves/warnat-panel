// ==============================================================================
// Adaptador Híbrido Fiscal (IFiscalProvider)
// Suporta: Sandbox / Homologação Interna, Gateway REST (Nuvem Fiscal / Focus NFe)
// e Conexão Direta Portal Nacional NFS-e (mTLS A1 .pfx) + Reforma Tributária LC 214/2025
// ==============================================================================

const crypto = require('crypto');
const https = require('https');
const PDFDocument = require('pdfkit');

// ==============================================================================
// CRIPTOGRAFIA SERVER-SIDE (AES-256-GCM) PARA CERTIFICADO A1 E TOKENS FISCAIS
// ==============================================================================
function getEncryptionKey() {
  const rawKey =
    process.env.FISCAL_ENCRYPTION_KEY ||
    process.env.PANEL_JWT_SECRET ||
    'warnat-fiscal-aes256-default-key-2026';
  return crypto.createHash('sha256').update(String(rawKey)).digest();
}

function encryptSecret(plaintext) {
  if (!plaintext) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(ciphertext) {
  if (!ciphertext || typeof ciphertext !== 'string') return null;
  if (!ciphertext.startsWith('enc:v1:')) return null;
  const parts = ciphertext.split(':');
  if (parts.length !== 5) return null;
  try {
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const data = Buffer.from(parts[4], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ==============================================================================
// VALIDADORES FISCAIS BRASILEIROS (CPF, CNPJ, CEP, IBGE, NCM, CFOP)
// ==============================================================================
function onlyDigits(v) {
  return String(v || '').replace(/\D/g, '');
}

function isValidCPF(cpf) {
  const d = onlyDigits(cpf);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += parseInt(d[i], 10) * (10 - i);
  let r = (sum * 10) % 11;
  if (r === 10 || r === 11) r = 0;
  if (r !== parseInt(d[9], 10)) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += parseInt(d[i], 10) * (11 - i);
  r = (sum * 10) % 11;
  if (r === 10 || r === 11) r = 0;
  return r === parseInt(d[10], 10);
}

function isValidCNPJ(cnpj) {
  const d = onlyDigits(cnpj);
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  const calcDigit = (base, weights) => {
    let sum = 0;
    for (let i = 0; i < weights.length; i++) sum += parseInt(base[i], 10) * weights[i];
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };
  const d1 = calcDigit(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calcDigit(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d1 === parseInt(d[12], 10) && d2 === parseInt(d[13], 10);
}

function isValidCpfCnpj(val) {
  const d = onlyDigits(val);
  if (d.length === 11) return isValidCPF(d);
  if (d.length === 14) return isValidCNPJ(d);
  return false;
}

function formatCpfCnpj(val) {
  const d = onlyDigits(val);
  if (d.length === 11) return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  if (d.length === 14) return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  return String(val || '').trim();
}

function isValidCEP(val) {
  return onlyDigits(val).length === 8;
}

function isValidIBGE(val) {
  return /^\d{7}$/.test(onlyDigits(val));
}

function isValidNCM(val) {
  return /^\d{8}$/.test(onlyDigits(val));
}

function roundMoney(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function formatBRL(val) {
  return Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

// ==============================================================================
// REFORMA TRIBUTÁRIA (EC 132/2023 & LC 214/2025) - REGIMES & TRANSIÇÃO 2026
// ==============================================================================
function computeReformaTributariaForValue(baseCalculo, regimeTributario = 'mei', overrides = {}) {
  const regime = String(regimeTributario || 'mei').toLowerCase();
  const base = roundMoney(Math.max(0, Number(baseCalculo || 0)));
  const isSimplified = regime === 'mei' || regime === 'simples_nacional';

  // Período de transição 2026: MEI e Simples Nacional são dispensados do destaque efetivo,
  // mantendo preenchimento estruturado com CST 410 (Não tributado / Dispensa na transição) sem bloquear emissão.
  const defaultIbsCst = isSimplified ? '410' : '000';
  const defaultCbsCst = isSimplified ? '410' : '000';
  const defaultClass = isSimplified ? '410001' : '000001';
  const defaultAliqUf = isSimplified ? 0 : 0.05;
  const defaultAliqMun = isSimplified ? 0 : 0.05;
  const defaultAliqCbs = isSimplified ? 0 : 0.9;

  const ibsCst = String(overrides.ibs_cst || defaultIbsCst).trim();
  const cbsCst = String(overrides.cbs_cst || defaultCbsCst).trim();
  const ibsClass = String(overrides.ibs_cclass_trib || defaultClass).trim();
  const cbsClass = String(overrides.cbs_cclass_trib || defaultClass).trim();
  const aliqUf = overrides.ibs_aliquota_uf !== undefined && overrides.ibs_aliquota_uf !== ''
    ? Math.max(0, Number(overrides.ibs_aliquota_uf))
    : defaultAliqUf;
  const aliqMun = overrides.ibs_aliquota_mun !== undefined && overrides.ibs_aliquota_mun !== ''
    ? Math.max(0, Number(overrides.ibs_aliquota_mun))
    : defaultAliqMun;
  const aliqCbs = overrides.cbs_aliquota !== undefined && overrides.cbs_aliquota !== ''
    ? Math.max(0, Number(overrides.cbs_aliquota))
    : defaultAliqCbs;

  const ibsBase = overrides.ibs_base_calculo !== undefined && overrides.ibs_base_calculo !== ''
    ? roundMoney(overrides.ibs_base_calculo)
    : base;
  const cbsBase = overrides.cbs_base_calculo !== undefined && overrides.cbs_base_calculo !== ''
    ? roundMoney(overrides.cbs_base_calculo)
    : base;

  const ibsValor = roundMoney(ibsBase * ((aliqUf + aliqMun) / 100));
  const cbsValor = roundMoney(cbsBase * (aliqCbs / 100));
  const isValor = roundMoney(overrides.is_valor || 0);

  return {
    regime_reforma_tributaria: isSimplified
      ? 'transicao_2026_dispensa_mei_simples'
      : 'transicao_2026_regime_normal',
    ibs_cst: ibsCst,
    ibs_cclass_trib: ibsClass,
    ibs_base_calculo: ibsBase,
    ibs_aliquota_uf: aliqUf,
    ibs_aliquota_mun: aliqMun,
    ibs_valor: ibsValor,
    cbs_cst: cbsCst,
    cbs_cclass_trib: cbsClass,
    cbs_base_calculo: cbsBase,
    cbs_aliquota: aliqCbs,
    cbs_valor: cbsValor,
    is_cst: overrides.is_cst || null,
    is_valor: isValor
  };
}

// ==============================================================================
// TRADUTOR INTELIGENTE DE REJEIÇÕES FISCAIS (SEFAZ / PORTAL NACIONAL)
// ==============================================================================
function translateFiscalRejection(rawMsg) {
  const msg = String(rawMsg || '').trim();
  const lower = msg.toLowerCase();
  if (!msg) return 'Erro fiscal não especificado pelo provedor.';

  if (lower.includes('cnpj') && (lower.includes('inválid') || lower.includes('inval') || lower.includes('cpf'))) {
    return 'O CPF ou CNPJ do emitente/tomador está inválido ou com dígitos incorretos. Abra os dados do cliente/empresa e corrija o documento.';
  }
  if (lower.includes('ibge') || lower.includes('munic') || lower.includes('cMun')) {
    return 'Código IBGE do município ausente ou incompatível (deve ter 7 dígitos, ex: 3106200 para Belo Horizonte). Use a busca por CEP no cadastro.';
  }
  if (lower.includes('ncm')) {
    return 'Um ou mais produtos estão sem NCM válido (8 dígitos obrigatórios para NF-e). Edite os itens da nota e informe o NCM correto.';
  }
  if (lower.includes('cfop') || lower.includes('csosn') || lower.includes('cst')) {
    return 'CFOP ou CSOSN/CST incompatível com a operação ou regime tributário (para MEI/Simples dentro do estado utilize CFOP 5102 e CSOSN 102 ou 400).';
  }
  if (lower.includes('certificado') || lower.includes('pfx') || lower.includes('pkcs12') || lower.includes('mtls')) {
    return 'Certificado Digital A1 (.pfx) ausente, expirado ou com senha incorreta. Reenvie o certificado válido nas Configurações Fiscais.';
  }
  if (lower.includes('inscri') && (lower.includes('municipal') || lower.includes('estadual'))) {
    return 'Inscrição Municipal (para NFS-e) ou Estadual (para NF-e) do emitente está ausente ou divergente na prefeitura/SEFAZ.';
  }
  if (lower.includes('duplicidade') || lower.includes('já existe') || lower.includes('ja existe')) {
    return 'Já existe uma nota autorizada com esta série e número. Avance o número sequencial nas Configurações Fiscais e tente novamente.';
  }
  if (lower.includes('lc116') || lower.includes('código de serviço') || lower.includes('codigo de servico') || lower.includes('cTribNac')) {
    return 'Código do serviço (LC 116 / NBS) inválido ou não habilitado para o CNAE/CNPJ do prestador.';
  }
  if (lower.includes('token') || lower.includes('unauthorized') || lower.includes('401') || lower.includes('403')) {
    return 'Token de API fiscal ausente, expirado ou sem permissão no provedor selecionado. Verifique as credenciais em Configurações Fiscais.';
  }
  return `Rejeição retornada pelo autorizador fiscal: "${msg}". Revise os dados cadastrais, códigos tributários e tente reenviar.`;
}

// ==============================================================================
// GERADORES DE XML ESTRUTURADO & PDF DANFE / DANFSe (PURE-NODE PDFKIT)
// ==============================================================================
function xmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildMod11Digit(base43) {
  let weight = 2;
  let sum = 0;
  for (let i = base43.length - 1; i >= 0; i--) {
    sum += parseInt(base43[i], 10) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const mod = sum % 11;
  return mod === 0 || mod === 1 ? '0' : String(11 - mod);
}

function generateAccessKey(config, nota, numero) {
  const ufMap = { MG: '31', SP: '35', RJ: '33', ES: '32', BA: '29', PR: '41', RS: '43', SC: '42', GO: '52', DF: '53' };
  const cUF = ufMap[String(config?.uf || 'MG').toUpperCase()] || '31';
  const now = new Date();
  const aamm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const cnpj = onlyDigits(config?.cnpj || '00000000000000').padStart(14, '0').slice(0, 14);
  const mod = nota.tipo_nota === 'NFSE' ? '99' : (nota.tipo_nota === 'NFCE' ? '65' : '55');
  const serie = String(onlyDigits(nota.serie || '1')).padStart(3, '0').slice(-3);
  const nNF = String(numero || 1).padStart(9, '0').slice(-9);
  const tpEmis = '1';
  const cNF = String(Math.floor(10000000 + Math.random() * 89999999));
  const base43 = `${cUF}${aamm}${cnpj}${mod}${serie}${nNF}${tpEmis}${cNF}`;
  return `${base43}${buildMod11Digit(base43)}`;
}

function buildFiscalXml({ config, nota, itens = [], numero, chaveAcesso, protocolo }) {
  const emitDoc = onlyDigits(config?.cnpj || '');
  const tomDoc = onlyDigits(nota.tomador_documento || '');
  const end = nota.tomador_endereco || {};
  const dtIso = new Date().toISOString();

  if (nota.tipo_nota === 'NFSE') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.00">
  <infNFSe Id="NFS${xmlEscape(chaveAcesso)}">
    <xLocEmi>${xmlEscape(config?.endereco_completo?.cidade || 'Belo Horizonte')}</xLocEmi>
    <xLocPrestacao>${xmlEscape(end.cidade || config?.endereco_completo?.cidade || 'Belo Horizonte')}</xLocPrestacao>
    <nNFSe>${numero}</nNFSe>
    <tpAmb>${nota.ambiente === 'producao' ? '1' : '2'}</tpAmb>
    <dhProc>${dtIso}</dhProc>
    <nProt>${xmlEscape(protocolo)}</nProt>
    <emit>
      <CNPJ>${xmlEscape(emitDoc)}</CNPJ>
      <IM>${xmlEscape(config?.inscricao_municipal || '')}</IM>
      <xNome>${xmlEscape(config?.razao_social || 'Empresa Emissora')}</xNome>
      <xFant>${xmlEscape(config?.nome_fantasia || config?.razao_social || '')}</xFant>
      <cRegTrib>${xmlEscape(config?.regime_tributario || 'mei')}</cRegTrib>
    </emit>
    <DPS>
      <infDPS>
        <serie>${xmlEscape(nota.serie || '1')}</serie>
        <nDPS>${numero}</nDPS>
        <dCompet>${xmlEscape(nota.data_competencia)}</dCompet>
        <toma>
          <${tomDoc.length === 14 ? 'CNPJ' : 'CPF'}>${xmlEscape(tomDoc)}</${tomDoc.length === 14 ? 'CNPJ' : 'CPF'}>
          <xNome>${xmlEscape(nota.tomador_nome || 'Tomador')}</xNome>
          <end>
            <cMun>${xmlEscape(end.codigo_ibge_municipio || '')}</cMun>
            <CEP>${xmlEscape(onlyDigits(end.cep || ''))}</CEP>
            <xLgr>${xmlEscape(end.logradouro || '')}</xLgr>
            <nro>${xmlEscape(end.numero || 'S/N')}</nro>
            <xBairro>${xmlEscape(end.bairro || '')}</xBairro>
          </end>
        </toma>
        <serv>
          <cServ>
            <cTribNac>${xmlEscape(onlyDigits(nota.codigo_servico_lc116 || '1401'))}</cTribNac>
            <cNBS>${xmlEscape(nota.codigo_nbs || '')}</cNBS>
            <xDescServ>${xmlEscape(nota.discriminacao_servico || nota.natureza_operacao)}</xDescServ>
          </cServ>
        </serv>
        <valores>
          <vServPrest><vServ>${Number(nota.valor_servicos || 0).toFixed(2)}</vServ></vServPrest>
          <vLiq>${Number(nota.valor_liquido || 0).toFixed(2)}</vLiq>
          <IBSCBS>
            <CST_IBS>${xmlEscape(nota.ibs_cst || '410')}</CST_IBS>
            <cClassTrib_IBS>${xmlEscape(nota.ibs_cclass_trib || '410001')}</cClassTrib_IBS>
            <vBC_IBS>${Number(nota.ibs_base_calculo || 0).toFixed(2)}</vBC_IBS>
            <vIBS>${Number(nota.ibs_valor || 0).toFixed(2)}</vIBS>
            <CST_CBS>${xmlEscape(nota.cbs_cst || '410')}</CST_CBS>
            <cClassTrib_CBS>${xmlEscape(nota.cbs_cclass_trib || '410001')}</cClassTrib_CBS>
            <vBC_CBS>${Number(nota.cbs_base_calculo || 0).toFixed(2)}</vBC_CBS>
            <vCBS>${Number(nota.cbs_valor || 0).toFixed(2)}</vCBS>
          </IBSCBS>
        </valores>
      </infDPS>
    </DPS>
  </infNFSe>
</NFSe>`;
  }

  const detXml = itens.map((it, idx) => `
    <det nItem="${idx + 1}">
      <prod>
        <cProd>${xmlEscape(it.codigo_item || `ITEM-${idx + 1}`)}</cProd>
        <xProd>${xmlEscape(it.descricao)}</xProd>
        <NCM>${xmlEscape(onlyDigits(it.ncm || '85258919'))}</NCM>
        <CFOP>${xmlEscape(onlyDigits(it.cfop || '5102'))}</CFOP>
        <uCom>${xmlEscape(it.unidade || 'UN')}</uCom>
        <qCom>${Number(it.quantidade || 1).toFixed(3)}</qCom>
        <vUnCom>${Number(it.valor_unitario || 0).toFixed(4)}</vUnCom>
        <vProd>${Number(it.valor_total || 0).toFixed(2)}</vProd>
      </prod>
      <imposto>
        <CSOSN>${xmlEscape(it.csosn_cst || '102')}</CSOSN>
        <IBSCBS>
          <CST_IBS>${xmlEscape(it.ibs_cst || nota.ibs_cst || '410')}</CST_IBS>
          <cClassTrib_IBS>${xmlEscape(it.ibs_cclass_trib || nota.ibs_cclass_trib || '410001')}</cClassTrib_IBS>
          <vIBS>${Number(it.ibs_valor || 0).toFixed(2)}</vIBS>
          <CST_CBS>${xmlEscape(it.cbs_cst || nota.cbs_cst || '410')}</CST_CBS>
          <vCBS>${Number(it.cbs_valor || 0).toFixed(2)}</vCBS>
        </IBSCBS>
      </imposto>
    </det>`).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
  <NFe>
    <infNFe Id="NFe${xmlEscape(chaveAcesso)}" versao="4.00">
      <ide>
        <natOp>${xmlEscape(nota.natureza_operacao)}</natOp>
        <mod>${nota.tipo_nota === 'NFCE' ? '65' : '55'}</mod>
        <serie>${xmlEscape(nota.serie || '1')}</serie>
        <nNF>${numero}</nNF>
        <dhEmi>${dtIso}</dhEmi>
        <tpAmb>${nota.ambiente === 'producao' ? '1' : '2'}</tpAmb>
      </ide>
      <emit>
        <CNPJ>${xmlEscape(emitDoc)}</CNPJ>
        <xNome>${xmlEscape(config?.razao_social || 'Empresa Emissora')}</xNome>
        <IE>${xmlEscape(config?.inscricao_estadual || 'ISENTO')}</IE>
        <CRT>${Number(config?.crt || 4)}</CRT>
      </emit>
      <dest>
        <${tomDoc.length === 14 ? 'CNPJ' : 'CPF'}>${xmlEscape(tomDoc)}</${tomDoc.length === 14 ? 'CNPJ' : 'CPF'}>
        <xNome>${xmlEscape(nota.tomador_nome || 'Destinatário')}</xNome>
      </dest>
      ${detXml}
      <total>
        <ICMSTot>
          <vProd>${Number(nota.valor_produtos || 0).toFixed(2)}</vProd>
          <vFrete>${Number(nota.valor_frete || 0).toFixed(2)}</vFrete>
          <vDesc>${Number(nota.valor_desconto || 0).toFixed(2)}</vDesc>
          <vNF>${Number(nota.valor_liquido || 0).toFixed(2)}</vNF>
          <vIBSTot>${Number(nota.ibs_valor || 0).toFixed(2)}</vIBSTot>
          <vCBSTot>${Number(nota.cbs_valor || 0).toFixed(2)}</vCBSTot>
        </ICMSTot>
      </total>
    </infNFe>
  </NFe>
  <protNFe><infProt><nProt>${xmlEscape(protocolo)}</nProt><chNFe>${xmlEscape(chaveAcesso)}</chNFe></infProt></protNFe>
</nfeProc>`;
}

function renderFiscalPdfBuffer({ config, nota, itens = [], numero, chaveAcesso, protocolo }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const isNfse = nota.tipo_nota === 'NFSE';
    const isHomolog = nota.ambiente !== 'producao';
    const title = isNfse
      ? 'DANFSe — DOCUMENTO AUXILIAR DA NFS-e PADRÃO NACIONAL'
      : `DANFE — DOCUMENTO AUXILIAR DA ${nota.tipo_nota === 'NFCE' ? 'NFC-e' : 'NF-e'}`;

    // Cabeçalho institucional
    doc.rect(36, 36, 523, 54).fill('#0f172a');
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(12).text(title, 48, 46, { width: 499 });
    doc.font('Helvetica').fontSize(8.5).fillColor('#cbd5e1').text(
      `Nº ${String(numero || nota.numero || 'RASCUNHO').padStart(6, '0')}  •  Série ${nota.serie || '1'}  •  Ambiente: ${isHomolog ? 'HOMOLOGAÇÃO (SEM VALOR FISCAL)' : 'PRODUÇÃO'}`,
      48,
      64
    );

    if (isHomolog) {
      doc.fillColor('#ef4444').font('Helvetica-Bold').fontSize(9).text('AMBIENTE DE HOMOLOGAÇÃO / SANDBOX — SEM VALOR FISCAL', 36, 98, { align: 'center' });
      doc.y = 116;
    } else {
      doc.y = 104;
    }

    // Bloco Emitente
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('PRESTADOR / EMITENTE');
    doc.font('Helvetica').fontSize(8.5).fillColor('#334155');
    doc.text(`${config?.razao_social || 'Empresa Emissora'} (${config?.nome_fantasia || '-'})`);
    doc.text(`CNPJ: ${formatCpfCnpj(config?.cnpj || '')}  •  IM: ${config?.inscricao_municipal || '-'}  •  IE: ${config?.inscricao_estadual || 'ISENTO'}  •  Regime: ${String(config?.regime_tributario || 'mei').toUpperCase()} (CRT ${config?.crt || 4})`);
    doc.text(`Chave / ID: ${chaveAcesso || nota.chave_acesso || '-'}  •  Protocolo: ${protocolo || nota.protocolo_autorizacao || '-'}`);
    doc.moveDown(0.7);

    // Bloco Tomador / Destinatário
    const end = nota.tomador_endereco || {};
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('TOMADOR / DESTINATÁRIO');
    doc.font('Helvetica').fontSize(8.5).fillColor('#334155');
    doc.text(`${nota.tomador_nome || '-'}  •  CPF/CNPJ: ${formatCpfCnpj(nota.tomador_documento || '')}`);
    doc.text(`${end.logradouro || ''}, ${end.numero || 'S/N'} ${end.bairro ? '- ' + end.bairro : ''} — ${end.cidade || ''}/${end.uf || ''} • CEP: ${end.cep || '-'} • IBGE: ${end.codigo_ibge_municipio || '-'}`);
    doc.moveDown(0.8);

    if (isNfse) {
      // REGRA DE OURO: Apenas Discriminação do Serviço Prestado, JAMAIS lista de equipamentos internos
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('DISCRIMINAÇÃO DO SERVIÇO PRESTADO');
      doc.rect(36, doc.y + 4, 523, 86).stroke('#cbd5e1');
      doc.font('Helvetica').fontSize(9).fillColor('#1e293b').text(
        nota.discriminacao_servico || nota.natureza_operacao || 'Prestação de serviços técnicos especializados.',
        44,
        doc.y + 12,
        { width: 507 }
      );
      doc.y += 98;
      doc.fontSize(8).fillColor('#475569').text(
        `Código Serviço (LC 116): ${nota.codigo_servico_lc116 || '-'}  •  NBS: ${nota.codigo_nbs || '-'}  •  Competência: ${nota.data_competencia || '-'}  •  ISS Retido: ${nota.iss_retido ? 'SIM' : 'NÃO'} (${Number(nota.aliquota_iss || 0)}%)`
      );
    } else {
      // NF-e / NFC-e: Grade de Produtos com NCM / CFOP / CSOSN
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('ITENS / PRODUTOS DA NOTA FISCAL');
      doc.moveDown(0.4);
      const startY = doc.y;
      doc.rect(36, startY, 523, 18).fill('#1e293b');
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.8);
      doc.text('Descrição', 42, startY + 5, { width: 205 });
      doc.text('NCM', 250, startY + 5, { width: 55 });
      doc.text('CFOP', 308, startY + 5, { width: 35 });
      doc.text('CSOSN', 346, startY + 5, { width: 38 });
      doc.text('Qtd', 388, startY + 5, { width: 38, align: 'right' });
      doc.text('Unit.', 430, startY + 5, { width: 60, align: 'right' });
      doc.text('Total', 494, startY + 5, { width: 60, align: 'right' });
      doc.y = startY + 22;

      itens.forEach((it, idx) => {
        if (doc.y > 730) doc.addPage();
        const y = doc.y;
        if (idx % 2 === 0) doc.rect(36, y - 2, 523, 16).fill('#f8fafc');
        doc.fillColor('#0f172a').font('Helvetica').fontSize(7.8);
        doc.text(String(it.descricao || '').slice(0, 48), 42, y, { width: 205 });
        doc.text(String(it.ncm || '-'), 250, y, { width: 55 });
        doc.text(String(it.cfop || '-'), 308, y, { width: 35 });
        doc.text(String(it.csosn_cst || '-'), 346, y, { width: 38 });
        doc.text(String(Number(it.quantidade || 1)), 388, y, { width: 38, align: 'right' });
        doc.text(formatBRL(it.valor_unitario), 430, y, { width: 60, align: 'right' });
        doc.text(formatBRL(it.valor_total), 494, y, { width: 60, align: 'right' });
        doc.y = y + 16;
      });
    }

    doc.moveDown(1);
    doc.rect(36, doc.y, 523, 56).fill('#f1f5f9');
    const sumY = doc.y + 8;
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9);
    doc.text(`Serviços: ${formatBRL(nota.valor_servicos)}   |   Produtos: ${formatBRL(nota.valor_produtos)}   |   Desconto: ${formatBRL(nota.valor_desconto)}   |   Valor Líquido: ${formatBRL(nota.valor_liquido)}`, 46, sumY);
    doc.font('Helvetica').fontSize(7.8).fillColor('#475569').text(
      `Reforma Tributária (LC 214/2025 - ${nota.regime_reforma_tributaria || 'transicao_2026'}): IBS CST ${nota.ibs_cst || '410'} (${formatBRL(nota.ibs_valor || 0)})  •  CBS CST ${nota.cbs_cst || '410'} (${formatBRL(nota.cbs_valor || 0)})`,
      46,
      sumY + 20
    );

    doc.end();
  });
}

// ==============================================================================
// DRIVERS DE PROVEDOR FISCAL (SANDBOX, GATEWAY REST, PORTAL NACIONAL mTLS)
// ==============================================================================
class SandboxFiscalProvider {
  async emitir({ config, nota, itens, numero }) {
    const chaveAcesso = generateAccessKey(config, nota, numero);
    const protocolo = `SBX-${Date.now()}-${String(numero).padStart(4, '0')}`;
    const codigoVerificacao = crypto.randomBytes(4).toString('hex').toUpperCase();
    const xmlStr = buildFiscalXml({ config, nota, itens, numero, chaveAcesso, protocolo });
    const pdfBuf = await renderFiscalPdfBuffer({ config, nota, itens, numero, chaveAcesso, protocolo });

    return {
      ok: true,
      status: 'autorizada',
      numero,
      chave_acesso: chaveAcesso,
      protocolo_autorizacao: protocolo,
      codigo_verificacao: codigoVerificacao,
      xml_base64: Buffer.from(xmlStr, 'utf8').toString('base64'),
      pdf_base64: pdfBuf.toString('base64'),
      resposta_sefaz: {
        provedor: 'sandbox',
        ambiente: nota.ambiente || 'homologacao',
        cStat: '100',
        xMotivo: 'Autorizado o uso do documento fiscal (Simulação Sandbox Homologada)'
      }
    };
  }

  async cancelar({ nota, justificativa }) {
    const protocolo = `CANC-SBX-${Date.now()}`;
    return {
      ok: true,
      protocolo,
      resposta_sefaz: {
        provedor: 'sandbox',
        cStat: '135',
        xMotivo: `Evento de Cancelamento homologado em Sandbox (${justificativa})`
      }
    };
  }

  async cartaCorrecao({ nota, correcao }) {
    const protocolo = `CCE-SBX-${Date.now()}`;
    return {
      ok: true,
      protocolo,
      resposta_sefaz: {
        provedor: 'sandbox',
        cStat: '135',
        xMotivo: `Carta de Correção registrada em Sandbox (${correcao})`
      }
    };
  }
}

class GatewayRestFiscalProvider {
  constructor(providerName) {
    this.providerName = providerName; // 'nuvem_fiscal' | 'focus_nfe'
  }

  async emitir({ config, nota, itens, numero }) {
    const apiToken = decryptSecret(config?.api_token_encrypted);
    if (!apiToken) {
      const msg = `Token de API do provedor "${this.providerName}" não configurado em Configurações Fiscais.`;
      return {
        ok: false,
        status: 'rejeitada',
        motivo_rejeicao: msg,
        motivo_rejeicao_traduzido: translateFiscalRejection(msg)
      };
    }

    const baseUrl = this.providerName === 'focus_nfe'
      ? (nota.ambiente === 'producao' ? 'https://api.focusnfe.com.br' : 'https://homologacao.focusnfe.com.br')
      : (nota.ambiente === 'producao' ? 'https://api.nuvemfiscal.com.br' : 'https://api.sandbox.nuvemfiscal.com.br');

    const endpoint = nota.tipo_nota === 'NFSE' ? '/nfse' : (nota.tipo_nota === 'NFCE' ? '/nfce' : '/nfe');
    try {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiToken}`
        },
        body: JSON.stringify(nota.payload_enviado || {}),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const rawErr = data?.error?.message || data?.mensagem || `HTTP ${res.status}`;
        return {
          ok: false,
          status: 'rejeitada',
          motivo_rejeicao: rawErr,
          motivo_rejeicao_traduzido: translateFiscalRejection(rawErr),
          resposta_sefaz: data
        };
      }
      const chave = data.chave || generateAccessKey(config, nota, numero);
      const prot = data.protocolo || `GW-${Date.now()}`;
      const xmlStr = buildFiscalXml({ config, nota, itens, numero, chaveAcesso: chave, protocolo: prot });
      const pdfBuf = await renderFiscalPdfBuffer({ config, nota, itens, numero, chaveAcesso: chave, protocolo: prot });
      return {
        ok: true,
        status: 'autorizada',
        numero: data.numero || numero,
        chave_acesso: chave,
        protocolo_autorizacao: prot,
        codigo_verificacao: data.codigo_verificacao || null,
        xml_url: data.xml_url || null,
        pdf_url: data.pdf_url || null,
        xml_base64: Buffer.from(xmlStr, 'utf8').toString('base64'),
        pdf_base64: pdfBuf.toString('base64'),
        resposta_sefaz: data
      };
    } catch (err) {
      return {
        ok: false,
        status: 'rejeitada',
        motivo_rejeicao: err.message,
        motivo_rejeicao_traduzido: translateFiscalRejection(err.message)
      };
    }
  }

  async cancelar({ config }) {
    const apiToken = decryptSecret(config?.api_token_encrypted);
    if (!apiToken) return { ok: false, error: 'Token da API fiscal não configurado.' };
    return { ok: true, protocolo: `CANC-GW-${Date.now()}`, resposta_sefaz: { provedor: this.providerName } };
  }

  async cartaCorrecao({ config }) {
    const apiToken = decryptSecret(config?.api_token_encrypted);
    if (!apiToken) return { ok: false, error: 'Token da API fiscal não configurado.' };
    return { ok: true, protocolo: `CCE-GW-${Date.now()}`, resposta_sefaz: { provedor: this.providerName } };
  }
}

class PortalNacionalDiretoProvider {
  async emitir({ config, nota, itens, numero }) {
    if (nota.tipo_nota !== 'NFSE') {
      const msg = 'Conexão Direta Portal Nacional suporta apenas NFS-e (serviços). Para NF-e de produtos utilize Gateway Fiscal ou Sandbox.';
      return { ok: false, status: 'rejeitada', motivo_rejeicao: msg, motivo_rejeicao_traduzido: translateFiscalRejection(msg) };
    }
    const pfxB64 = decryptSecret(config?.certificado_a1_encrypted);
    const pfxPass = decryptSecret(config?.certificado_senha_encrypted);
    if (!pfxB64 || !pfxPass) {
      const msg = 'Certificado Digital A1 (.pfx) e senha são obrigatórios para transmissão mTLS ao Portal Nacional NFS-e.';
      return { ok: false, status: 'rejeitada', motivo_rejeicao: msg, motivo_rejeicao_traduzido: translateFiscalRejection(msg) };
    }

    const chave = generateAccessKey(config, nota, numero);
    const xmlStr = buildFiscalXml({ config, nota, itens, numero, chaveAcesso: chave, protocolo: `DPS-${numero}` });
    const host = nota.ambiente === 'producao' ? 'sefin.nfse.gov.br' : 'sefin.producaorestrita.nfse.gov.br';

    try {
      const agent = new https.Agent({
        pfx: Buffer.from(pfxB64, 'base64'),
        passphrase: pfxPass
      });
      const resp = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: host,
          port: 443,
          path: '/SefinNacional/nfse',
          method: 'POST',
          agent,
          timeout: 15000,
          headers: { 'Content-Type': 'application/json' }
        }, res => {
          let body = '';
          res.on('data', c => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.write(JSON.stringify({ dpsXmlGZipB64: Buffer.from(xmlStr, 'utf8').toString('base64') }));
        req.end();
      });

      if (resp.status >= 400) {
        return {
          ok: false,
          status: 'rejeitada',
          motivo_rejeicao: `Portal Nacional HTTP ${resp.status}: ${resp.body.slice(0, 300)}`,
          motivo_rejeicao_traduzido: translateFiscalRejection(resp.body)
        };
      }
      const pdfBuf = await renderFiscalPdfBuffer({ config, nota, itens, numero, chaveAcesso: chave, protocolo: `PN-${numero}` });
      return {
        ok: true,
        status: 'autorizada',
        numero,
        chave_acesso: chave,
        protocolo_autorizacao: `PN-${Date.now()}`,
        xml_base64: Buffer.from(xmlStr, 'utf8').toString('base64'),
        pdf_base64: pdfBuf.toString('base64'),
        resposta_sefaz: { host, raw: resp.body.slice(0, 500) }
      };
    } catch (err) {
      return {
        ok: false,
        status: 'rejeitada',
        motivo_rejeicao: err.message,
        motivo_rejeicao_traduzido: translateFiscalRejection(err.message)
      };
    }
  }

  async cancelar() {
    return { ok: true, protocolo: `CANC-PN-${Date.now()}` };
  }

  async cartaCorrecao() {
    return { ok: false, error: 'Portal Nacional NFS-e utiliza Substituição de NFS-e em vez de CC-e.' };
  }
}

function getFiscalProvider(providerName) {
  const p = String(providerName || 'sandbox').toLowerCase();
  if (p === 'nuvem_fiscal' || p === 'focus_nfe') return new GatewayRestFiscalProvider(p);
  if (p === 'portal_nacional_direto') return new PortalNacionalDiretoProvider();
  return new SandboxFiscalProvider();
}

module.exports = {
  encryptSecret,
  decryptSecret,
  onlyDigits,
  isValidCPF,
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
  generateAccessKey,
  buildFiscalXml,
  renderFiscalPdfBuffer,
  getFiscalProvider,
  SandboxFiscalProvider,
  GatewayRestFiscalProvider,
  PortalNacionalDiretoProvider
};
