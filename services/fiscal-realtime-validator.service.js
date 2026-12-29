/**
 * @fileoverview Motor de Validação Fiscal em Tempo Real (Pre-Flight Validator)
 * Analisa rascunhos de notas fiscais (NFS-e, NF-e, NFC-e) ao vivo, validando
 * emitente/MEI, tomador, regra de ouro Serviço vs. Equipamentos, NCM/CFOP/CSOSN,
 * Reforma Tributária (IBS/CBS LC 214/2025) e gerando prévia estruturada JSON/XML.
 */

'use strict';

const {
  onlyDigits,
  isValidCPF,
  isValidCNPJ,
  isValidCpfCnpj,
  isValidCEP,
  isValidIBGE,
  isValidNCM,
  roundMoney,
  formatBRL,
  computeReformaTributariaForValue,
  buildFiscalXml,
  generateAccessKey,
} = require('./fiscal-provider.adapter');

// Caracteres de controle proibidos em XML 1.0 (exceto tab, LF, CR)
const INVALID_XML_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function addDiagnostic(diagnostics, { codigo, campo, severidade, mensagem, acao_correcao }) {
  diagnostics.push({
    codigo,
    campo,
    severidade, // 'ok' | 'aviso' | 'erro'
    mensagem,
    acao_correcao: acao_correcao || null,
  });
}

/**
 * Executa validação fiscal em tempo real sobre um rascunho de nota fiscal.
 *
 * @param {object} params
 * @param {object} params.config Configuração fiscal da empresa emitente
 * @param {object} params.payload Dados atuais do formulário/rascunho da nota
 * @param {number} [params.meiAcumuladoAno=0] Faturamento acumulado de notas de produção autorizadas no ano
 * @returns {object} Diagnóstico estruturado com lista de regras, semáforo e prévia JSON/XML
 */
function validateDraft({ config = {}, payload = {}, meiAcumuladoAno = 0 }) {
  const diagnostics = [];

  const tipoNota = String(payload.tipo_nota || 'NFSE').toUpperCase();
  const isServ = tipoNota === 'NFSE';
  const regime = String(config.regime_tributario || 'mei').toLowerCase();
  const crt = Number(config.crt || (regime === 'mei' ? 4 : regime === 'simples_nacional' ? 1 : 3));
  const emitterUf = String(config.uf || '').toUpperCase().trim();
  const emitterCnpj = onlyDigits(config.cnpj || '');
  const emitterIbge = onlyDigits(config.codigo_ibge_municipio || '');
  const emitterCnae = onlyDigits(config.cnae_principal || '');
  const isTest = Boolean(payload.is_teste || payload.ambiente === 'homologacao' || config.ambiente === 'homologacao');

  // ---------------------------------------------------------------------------
  // 1. EMITENTE & REGIME TRIBUTÁRIO (MEI / SIMPLES / NORMAL)
  // ---------------------------------------------------------------------------
  if (!emitterCnpj || !isValidCNPJ(emitterCnpj)) {
    addDiagnostic(diagnostics, {
      codigo: 'EMIT_CNPJ_INVALIDO',
      campo: 'config_cnpj',
      severidade: 'erro',
      mensagem: emitterCnpj ? 'CNPJ da empresa emitente inválido.' : 'CNPJ da empresa emitente não cadastrado em Config. Fiscal.',
      acao_correcao: 'Ir para Config. Fiscal e informar o CNPJ válido da empresa.',
    });
  } else {
    addDiagnostic(diagnostics, {
      codigo: 'EMIT_CNPJ_OK',
      campo: 'config_cnpj',
      severidade: 'ok',
      mensagem: 'CNPJ do emitente validado.',
    });
  }

  if (!String(config.razao_social || '').trim()) {
    addDiagnostic(diagnostics, {
      codigo: 'EMIT_RAZAO_AUSENTE',
      campo: 'config_razao_social',
      severidade: 'erro',
      mensagem: 'Razão Social do emitente não preenchida em Config. Fiscal.',
      acao_correcao: 'Preencher Razão Social nas configurações fiscais.',
    });
  }

  if (!isValidIBGE(emitterIbge)) {
    addDiagnostic(diagnostics, {
      codigo: 'EMIT_IBGE_INVALIDO',
      campo: 'config_ibge',
      severidade: 'erro',
      mensagem: 'Código IBGE do município do emitente deve ter 7 dígitos válidos.',
      acao_correcao: 'Informar código IBGE de 7 dígitos nas configurações fiscais (ex.: Belo Horizonte = 3106200).',
    });
  }

  if (!emitterCnae || emitterCnae.length < 7) {
    addDiagnostic(diagnostics, {
      codigo: 'EMIT_CNAE_AUSENTE',
      campo: 'config_cnae',
      severidade: 'aviso',
      mensagem: 'CNAE principal não informado ou incompleto nas configurações fiscais.',
      acao_correcao: 'Informar CNAE principal de 7 dígitos para checagem de compatibilidade.',
    });
  } else if (regime === 'mei') {
    // Alerta preventivo sobre compatibilidade CNAE vs Tipo de Nota (comércio/varejo 47xx vs serviço)
    const isComercioCnae = emitterCnae.startsWith('47') || emitterCnae.startsWith('45') || emitterCnae.startsWith('46');
    const secCnaes = Array.isArray(config.cnaes_secundarios)
      ? config.cnaes_secundarios.map((c) => onlyDigits(c))
      : [];
    const hasComercioSec = secCnaes.some((c) => c.startsWith('47') || c.startsWith('45') || c.startsWith('46'));
    const hasServicoCnae = !emitterCnae.startsWith('47') && !emitterCnae.startsWith('46');
    const hasServicoSec = secCnaes.some((c) => c && !c.startsWith('47') && !c.startsWith('46'));

    if (!isServ && !isComercioCnae && !hasComercioSec) {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_CNAE_PRODUTO_AVISO',
        campo: 'tipo_nota',
        severidade: 'aviso',
        mensagem: `CNAE principal (${emitterCnae}) típico de serviços; para NF-e de produtos confirme se possui CNAE de comércio e Inscrição Estadual ativa.`,
        acao_correcao: 'Verifique se esta operação deve ser faturada como NFS-e (serviço) ou inclua CNAE de comércio.',
      });
    } else if (isServ && !hasServicoCnae && !hasServicoSec) {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_CNAE_SERVICO_AVISO',
        campo: 'tipo_nota',
        severidade: 'aviso',
        mensagem: `CNAE principal (${emitterCnae}) não aparenta ser de prestação de serviços.`,
        acao_correcao: 'Adicione CNAE secundário compatível com o serviço em Config. Fiscal.',
      });
    }
  }

  // Cálculo prévio dos valores da nota para checar teto MEI e somas
  const rawItens = Array.isArray(payload.itens) ? payload.itens : [];
  const rawDesconto = roundMoney(payload.valor_desconto || 0);
  const rawFrete = roundMoney(payload.valor_frete || 0);
  const rawOutras = roundMoney(payload.valor_outras_despesas || 0);

  let calcServ = 0;
  let calcProd = 0;
  const prodItemsDetected = [];
  const servItemsDetected = [];

  for (let i = 0; i < rawItens.length; i++) {
    const it = rawItens[i] || {};
    const tItem = String(it.tipo_item || (isServ ? 'SERVICO' : 'PRODUTO')).toUpperCase();
    const qty = Number(it.quantidade || 1);
    const vUnit = roundMoney(it.valor_unitario ?? it.valor_total ?? 0);
    const vTot = it.valor_total != null && Number(it.valor_total) > 0 && it.valor_unitario == null
      ? roundMoney(it.valor_total)
      : roundMoney(qty * vUnit);
    if (tItem === 'PRODUTO') {
      prodItemsDetected.push({ index: i, item: it, vTot });
      calcProd = roundMoney(calcProd + vTot);
    } else {
      servItemsDetected.push({ index: i, item: it, vTot });
      calcServ = roundMoney(calcServ + vTot);
    }
  }

  if (isServ && calcServ === 0 && Number(payload.valor_servicos || 0) > 0) {
    calcServ = roundMoney(payload.valor_servicos);
  }
  if (!isServ && calcProd === 0 && Number(payload.valor_produtos || 0) > 0) {
    calcProd = roundMoney(payload.valor_produtos);
  }

  const valorLiquidoNota = Math.max(
    0,
    roundMoney((isServ ? calcServ : calcProd) - rawDesconto + rawFrete + rawOutras)
  );

  if (regime === 'mei') {
    if (crt !== 4) {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_CRT_DIVERGENTE',
        campo: 'config_crt',
        severidade: 'erro',
        mensagem: `Empresa configurada como MEI deve usar CRT = 4 (atual: ${crt}).`,
        acao_correcao: 'Ajuste o CRT para 4 nas configurações fiscais.',
      });
    } else {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_CRT_OK',
        campo: 'config_crt',
        severidade: 'ok',
        mensagem: 'Regime MEI com CRT 4 configurado corretamente.',
      });
    }

    const limiteMei = Number(config.limite_anual_mei || 81000);
    const projetadoMei = roundMoney(Number(meiAcumuladoAno || 0) + (payload.is_teste ? 0 : valorLiquidoNota));
    const pctProjetado = limiteMei > 0 ? roundMoney((projetadoMei / limiteMei) * 100) : 0;

    if (pctProjetado > 100) {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_TETO_EXCEDIDO',
        campo: isServ ? 'valor_servico' : 'produtos',
        severidade: 'erro',
        mensagem: `TETO MEI ULTRAPASSADO (${pctProjetado.toFixed(1)}%): acumulado (${formatBRL(meiAcumuladoAno)}) + esta nota (${formatBRL(valorLiquidoNota)}) = ${formatBRL(projetadoMei)} acima do limite de ${formatBRL(limiteMei)}.`,
        acao_correcao: 'Reduza o valor, utilize faturamento direto de equipamentos ou avalie desenquadramento MEI.',
      });
    } else if (pctProjetado >= 80) {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_TETO_ALERTA',
        campo: isServ ? 'valor_servico' : 'produtos',
        severidade: 'aviso',
        mensagem: `Atenção ao Teto MEI (${pctProjetado.toFixed(1)}%): com esta nota o faturamento anual atingirá ${formatBRL(projetadoMei)} de ${formatBRL(limiteMei)}.`,
        acao_correcao: 'Monitore próximas emissões ou comunique seu contador sobre proximidade do limite.',
      });
    } else {
      addDiagnostic(diagnostics, {
        codigo: 'MEI_TETO_OK',
        campo: 'mei_limite',
        severidade: 'ok',
        mensagem: `Teto anual MEI saudável (${pctProjetado.toFixed(1)}% projetado).`,
      });
    }
  }

  // Certificado Digital A1
  const provedor = String(config.provedor_fiscal || 'sandbox');
  if (provedor !== 'sandbox') {
    if (!config.certificado_a1_encrypted && !config.certificado_pfx_base64 && !config.certificado_validade) {
      addDiagnostic(diagnostics, {
        codigo: 'CERT_A1_AUSENTE',
        campo: 'config_cert',
        severidade: 'erro',
        mensagem: `Provedor "${provedor}" requer Certificado Digital A1 (.pfx/.p12) configurado.`,
        acao_correcao: 'Envie o Certificado Digital A1 em Configurações Fiscais.',
      });
    } else if (config.certificado_validade) {
      const exp = new Date(config.certificado_validade);
      const diffDays = Math.ceil((exp.getTime() - Date.now()) / 86400000);
      if (diffDays < 0) {
        addDiagnostic(diagnostics, {
          codigo: 'CERT_A1_VENCIDO',
          campo: 'config_cert',
          severidade: 'erro',
          mensagem: `Certificado Digital A1 vencido há ${Math.abs(diffDays)} dias.`,
          acao_correcao: 'Renove e envie o novo arquivo .pfx em Configurações Fiscais.',
        });
      } else if (diffDays <= 30) {
        addDiagnostic(diagnostics, {
          codigo: 'CERT_A1_EXPIRANDO',
          campo: 'config_cert',
          severidade: 'aviso',
          mensagem: `Certificado Digital A1 vence em ${diffDays} dia(s).`,
        });
      } else {
        addDiagnostic(diagnostics, {
          codigo: 'CERT_A1_OK',
          campo: 'config_cert',
          severidade: 'ok',
          mensagem: `Certificado Digital A1 válido (${diffDays} dias restantes).`,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2. TOMADOR / DESTINATÁRIO
  // ---------------------------------------------------------------------------
  const tomDoc = onlyDigits(payload.tomador_documento || '');
  const tomNome = String(payload.tomador_nome || '').trim();
  const tomEnd = payload.tomador_endereco && typeof payload.tomador_endereco === 'object'
    ? payload.tomador_endereco
    : {};
  const tomCep = onlyDigits(tomEnd.cep || '');
  const tomIbge = onlyDigits(tomEnd.codigo_ibge_municipio || tomEnd.codigo_ibge || '');
  const tomUf = String(tomEnd.uf || '').toUpperCase().trim();

  if (!tomNome || tomNome.length < 3) {
    addDiagnostic(diagnostics, {
      codigo: 'TOM_NOME_INVALIDO',
      campo: 'tomador_nome',
      severidade: 'erro',
      mensagem: 'Nome / Razão Social do tomador é obrigatório (mín. 3 caracteres).',
      acao_correcao: 'Preencha o nome completo ou Razão Social do cliente.',
    });
  }

  if (!tomDoc) {
    if (tipoNota === 'NFCE' && valorLiquidoNota <= 10000) {
      addDiagnostic(diagnostics, {
        codigo: 'TOM_DOC_OPCIONAL_NFCE',
        campo: 'tomador_documento',
        severidade: 'aviso',
        mensagem: 'NFC-e sem CPF/CNPJ identificado (permitido até limite estadual).',
      });
    } else {
      addDiagnostic(diagnostics, {
        codigo: 'TOM_DOC_OBRIGATORIO',
        campo: 'tomador_documento',
        severidade: 'erro',
        mensagem: 'CPF ou CNPJ do tomador/destinatário não informado.',
        acao_correcao: 'Complete o CPF/CNPJ do cliente no cadastro ou no Passo 2.',
      });
    }
  } else if (tomDoc.length === 11 && !isValidCPF(tomDoc)) {
    addDiagnostic(diagnostics, {
      codigo: 'TOM_CPF_INVALIDO',
      campo: 'tomador_documento',
      severidade: 'erro',
      mensagem: `CPF do tomador (${payload.tomador_documento}) possui dígito verificador inválido.`,
      acao_correcao: 'Corrija os 11 dígitos do CPF do tomador.',
    });
  } else if (tomDoc.length === 14 && !isValidCNPJ(tomDoc)) {
    addDiagnostic(diagnostics, {
      codigo: 'TOM_CNPJ_INVALIDO',
      campo: 'tomador_documento',
      severidade: 'erro',
      mensagem: `CNPJ do tomador (${payload.tomador_documento}) possui dígito verificador inválido.`,
      acao_correcao: 'Corrija os 14 dígitos do CNPJ do tomador.',
    });
  } else if (tomDoc.length !== 11 && tomDoc.length !== 14) {
    addDiagnostic(diagnostics, {
      codigo: 'TOM_DOC_TAMANHO',
      campo: 'tomador_documento',
      severidade: 'erro',
      mensagem: 'Documento do tomador deve ter 11 dígitos (CPF) ou 14 dígitos (CNPJ).',
      acao_correcao: 'Informe um CPF ou CNPJ válido.',
    });
  } else {
    addDiagnostic(diagnostics, {
      codigo: 'TOM_DOC_OK',
      campo: 'tomador_documento',
      severidade: 'ok',
      mensagem: `${tomDoc.length === 14 ? 'CNPJ' : 'CPF'} do tomador validado matematicamente.`,
    });
  }

  if (tipoNota !== 'NFCE') {
    if (!isValidCEP(tomCep)) {
      addDiagnostic(diagnostics, {
        codigo: 'TOM_CEP_INVALIDO',
        campo: 'tomador_cep',
        severidade: 'erro',
        mensagem: tomCep ? `CEP do tomador (${tomEnd.cep}) deve ter 8 dígitos numéricos.` : 'CEP do tomador não informado.',
        acao_correcao: 'Informe o CEP com 8 dígitos para buscar o endereço e IBGE.',
      });
    }

    if (!isValidIBGE(tomIbge)) {
      addDiagnostic(diagnostics, {
        codigo: 'TOM_IBGE_INVALIDO',
        campo: 'tomador_ibge',
        severidade: 'erro',
        mensagem: tomIbge
          ? `Código IBGE do tomador (${tomEnd.codigo_ibge}) deve conter exatamente 7 dígitos numéricos.`
          : 'Código IBGE do município do tomador é obrigatório (7 dígitos) para NFS-e e NF-e.',
        acao_correcao: 'Use a busca por CEP ou complete o Código IBGE no cadastro do cliente.',
      });
    } else {
      addDiagnostic(diagnostics, {
        codigo: 'TOM_IBGE_OK',
        campo: 'tomador_ibge',
        severidade: 'ok',
        mensagem: `Código IBGE do tomador validado (${tomIbge}).`,
      });
    }

    if (!String(tomEnd.logradouro || '').trim() || !String(tomEnd.cidade || '').trim() || tomUf.length !== 2) {
      addDiagnostic(diagnostics, {
        codigo: 'TOM_ENDERECO_INCOMPLETO',
        campo: 'tomador_logradouro',
        severidade: 'erro',
        mensagem: 'Endereço do tomador incompleto (Logradouro, Cidade e UF são obrigatórios).',
        acao_correcao: 'Preencha logradouro, cidade e UF no Passo 2 ou no cadastro rápido.',
      });
    }
  }

  if (!String(payload.tomador_email || '').trim()) {
    addDiagnostic(diagnostics, {
      codigo: 'TOM_EMAIL_AVISO',
      campo: 'tomador_email',
      severidade: 'aviso',
      mensagem: 'E-mail do cliente vazio (opcional, mas recomendado para envio do PDF/XML).',
    });
  }

  // ---------------------------------------------------------------------------
  // 3. VALIDAÇÃO POR TIPO DE NOTA & REGRA DE OURO (SERVIÇO vs. PRODUTOS)
  // ---------------------------------------------------------------------------
  if (isServ) {
    const disc = String(payload.discriminacao_servico || (servItemsDetected[0]?.item?.descricao) || '').trim();
    if (disc.length < 10) {
      addDiagnostic(diagnostics, {
        codigo: 'NFSE_DISCRIMINACAO_CURTA',
        campo: 'discriminacao_servico',
        severidade: 'erro',
        mensagem: 'Discriminação do Serviço Prestado muito curta ou vazia (mínimo 10 caracteres).',
        acao_correcao: 'Detalhe o serviço prestado ou clique em "Melhorar Descrição com IA".',
      });
    } else if (INVALID_XML_CHARS_RE.test(disc)) {
      addDiagnostic(diagnostics, {
        codigo: 'NFSE_XML_CHARS',
        campo: 'discriminacao_servico',
        severidade: 'erro',
        mensagem: 'Discriminação contém caracteres de controle inválidos para XML.',
        acao_correcao: 'Remova símbolos ou quebras binárias da discriminação do serviço.',
      });
    } else {
      addDiagnostic(diagnostics, {
        codigo: 'NFSE_DISCRIMINACAO_OK',
        campo: 'discriminacao_servico',
        severidade: 'ok',
        mensagem: 'Discriminação do serviço validada para XML.',
      });
    }

    const lc116 = String(payload.codigo_servico_lc116 || servItemsDetected[0]?.item?.codigo_servico_lc116 || '').trim();
    if (!/^\d{2}\.\d{2}$/.test(lc116)) {
      addDiagnostic(diagnostics, {
        codigo: 'NFSE_LC116_INVALIDO',
        campo: 'codigo_servico_lc116',
        severidade: 'erro',
        mensagem: lc116 ? `Código LC 116 ("${lc116}") fora do padrão XX.XX (ex.: 14.01).` : 'Código do Serviço (LC 116) é obrigatório.',
        acao_correcao: 'Informe um código LC 116 válido no formato XX.XX (ex.: 14.01 ou 07.02).',
      });
    }

    if (regime === 'mei' && Boolean(payload.iss_retido)) {
      addDiagnostic(diagnostics, {
        codigo: 'NFSE_ISS_RETIDO_MEI',
        campo: 'iss_retido',
        severidade: 'aviso',
        mensagem: 'ISS Retido marcado para empresa MEI: pela LC 123/2006, o MEI recolhe ISS fixo no DAS e não deve sofrer retenção salvo exceções legais.',
        acao_correcao: 'Desmarque "ISS Retido" se não houver exigência específica do tomador.',
      });
    }

    // AUDITORIA DA REGRA DE OURO: Nenhum produto/equipamento permitido no payload da NFS-e!
    if (prodItemsDetected.length > 0) {
      addDiagnostic(diagnostics, {
        codigo: 'REGRA_OURO_EQUIPAMENTO_NFSE',
        campo: 'tipo_nota',
        severidade: 'erro',
        mensagem: `Violação da Regra de Ouro: foram detectados ${prodItemsDetected.length} item(ns) de equipamento/produto dentro do payload de NFS-e de serviço.`,
        acao_correcao: 'Remova itens de equipamento da NFS-e deixando apenas a discriminação do serviço, ou utilize NF-e para faturar produtos.',
      });
    } else if (payload.contrato_id || payload.orcamento_id) {
      addDiagnostic(diagnostics, {
        codigo: 'REGRA_OURO_OK',
        campo: 'discriminacao_servico',
        severidade: 'ok',
        mensagem: 'Regra de Ouro verificada: equipamentos internos ocultados com segurança; apenas serviço será enviado na NFS-e.',
      });
    }

    if (calcServ <= 0) {
      addDiagnostic(diagnostics, {
        codigo: 'NFSE_VALOR_ZERO',
        campo: 'valor_servico',
        severidade: 'erro',
        mensagem: 'O valor do serviço na NFS-e deve ser maior que R$ 0,00.',
        acao_correcao: 'Informe um valor positivo para o serviço prestado.',
      });
    }
  } else {
    // NF-e / NFC-e (PRODUTO)
    if (prodItemsDetected.length === 0) {
      addDiagnostic(diagnostics, {
        codigo: 'NFE_SEM_PRODUTOS',
        campo: 'produtos',
        severidade: 'erro',
        mensagem: `Nota ${tipoNota} exige ao menos 1 produto/equipamento listado.`,
        acao_correcao: 'Adicione os produtos no Passo 3 antes de emitir.',
      });
    } else {
      let somaDeclaradaItens = 0;
      let itensInvalidos = 0;
      for (const entry of prodItemsDetected) {
        const idx = entry.index + 1;
        const it = entry.item;
        const desc = String(it.descricao || '').trim();
        const ncm = onlyDigits(it.ncm || '');
        const cfop = onlyDigits(it.cfop || '');
        const csosn = String(it.csosn_cst || '').trim();
        const qty = Number(it.quantidade || 0);
        const unit = Number(it.valor_unitario || 0);

        if (!desc) {
          itensInvalidos++;
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_DESC`,
            campo: `item_desc_${entry.index}`,
            severidade: 'erro',
            mensagem: `Item #${idx}: descrição do produto não informada.`,
            acao_correcao: `Preencha a descrição do produto na linha #${idx}.`,
          });
        }
        if (!isValidNCM(ncm)) {
          itensInvalidos++;
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_NCM`,
            campo: `item_ncm_${entry.index}`,
            severidade: 'erro',
            mensagem: `Item #${idx} ("${desc || 'Produto'}"): NCM "${it.ncm || ''}" inválido (exige 8 dígitos numéricos).`,
            acao_correcao: `Informe os 8 dígitos do NCM na linha #${idx} (ex.: 85258929).`,
          });
        }
        if (!/^\d{4}$/.test(cfop)) {
          itensInvalidos++;
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_CFOP`,
            campo: `item_cfop_${entry.index}`,
            severidade: 'erro',
            mensagem: `Item #${idx}: CFOP "${it.cfop || ''}" inválido (exige 4 dígitos, ex.: 5102 ou 6102).`,
            acao_correcao: `Informe um CFOP válido de 4 dígitos na linha #${idx}.`,
          });
        } else if (emitterUf && tomUf && tipoNota === 'NFE') {
          const sameUf = emitterUf === tomUf;
          if (sameUf && !cfop.startsWith('5')) {
            addDiagnostic(diagnostics, {
              codigo: `NFE_ITEM_${idx}_CFOP_UF`,
              campo: `item_cfop_${entry.index}`,
              severidade: 'erro',
              mensagem: `Item #${idx}: operação interna (${emitterUf} -> ${tomUf}) exige CFOP iniciado por 5 (atual: ${cfop}).`,
              acao_correcao: `Altere o CFOP da linha #${idx} para operação interna (ex.: 5102).`,
            });
          } else if (!sameUf && !cfop.startsWith('6')) {
            addDiagnostic(diagnostics, {
              codigo: `NFE_ITEM_${idx}_CFOP_UF_INTER`,
              campo: `item_cfop_${entry.index}`,
              severidade: 'erro',
              mensagem: `Item #${idx}: operação interestadual (${emitterUf} -> ${tomUf}) exige CFOP iniciado por 6 (atual: ${cfop}).`,
              acao_correcao: `Altere o CFOP da linha #${idx} para operação interestadual (ex.: 6102).`,
            });
          }
        }
        if (!csosn) {
          itensInvalidos++;
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_CSOSN`,
            campo: `item_csosn_${entry.index}`,
            severidade: 'erro',
            mensagem: `Item #${idx}: CSOSN/CST não informado.`,
            acao_correcao: `Informe CSOSN (ex.: 102 para MEI/Simples) na linha #${idx}.`,
          });
        } else if ((regime === 'mei' || regime === 'simples_nacional') && csosn.length === 2) {
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_CSOSN_SIMPLES`,
            campo: `item_csosn_${entry.index}`,
            severidade: 'aviso',
            mensagem: `Item #${idx}: regime ${regime.toUpperCase()} normalmente utiliza CSOSN de 3 dígitos (ex.: 102) ao invés de CST (${csosn}).`,
          });
        }
        if (!(qty > 0)) {
          itensInvalidos++;
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_QTD`,
            campo: `item_qtd_${entry.index}`,
            severidade: 'erro',
            mensagem: `Item #${idx}: quantidade deve ser maior que zero.`,
          });
        }
        if (!(unit > 0)) {
          itensInvalidos++;
          addDiagnostic(diagnostics, {
            codigo: `NFE_ITEM_${idx}_UNIT`,
            campo: `item_unit_${entry.index}`,
            severidade: 'erro',
            mensagem: `Item #${idx}: valor unitário deve ser maior que zero.`,
          });
        }
        somaDeclaradaItens = roundMoney(somaDeclaradaItens + roundMoney(qty * unit));
      }

      if (itensInvalidos === 0) {
        addDiagnostic(diagnostics, {
          codigo: 'NFE_ITENS_OK',
          campo: 'produtos',
          severidade: 'ok',
          mensagem: `${prodItemsDetected.length} produto(s) validado(s) (NCM, CFOP, CSOSN e valores).`,
        });
      }

      if (payload.valor_produtos != null && Number(payload.valor_produtos) > 0) {
        const diff = Math.abs(roundMoney(payload.valor_produtos) - somaDeclaradaItens);
        if (diff > 0.05) {
          addDiagnostic(diagnostics, {
            codigo: 'NFE_SOMA_DIVERGENTE',
            campo: 'produtos',
            severidade: 'erro',
            mensagem: `Soma dos itens (${formatBRL(somaDeclaradaItens)}) diverge do total informado (${formatBRL(payload.valor_produtos)}).`,
            acao_correcao: 'Recalcule os valores dos itens.',
          });
        }
      }
    }
  }

  if (valorLiquidoNota <= 0) {
    addDiagnostic(diagnostics, {
      codigo: 'VALOR_LIQUIDO_INVALIDO',
      campo: isServ ? 'valor_servico' : 'produtos',
      severidade: 'erro',
      mensagem: 'Valor líquido final da nota deve ser maior que R$ 0,00.',
      acao_correcao: 'Verifique valores e desconto aplicado.',
    });
  }

  // ---------------------------------------------------------------------------
  // 4. REFORMA TRIBUTÁRIA (IBS / CBS / IS — LC 214/2025)
  // ---------------------------------------------------------------------------
  const rt = computeReformaTributariaForValue(valorLiquidoNota, regime, {
    ibs_cst: payload.ibs_cst,
    ibs_cclass_trib: payload.ibs_cclass_trib,
    ibs_aliquota_uf: payload.ibs_aliquota_uf,
    ibs_aliquota_mun: payload.ibs_aliquota_mun,
    cbs_cst: payload.cbs_cst,
    cbs_cclass_trib: payload.cbs_cclass_trib,
    cbs_aliquota: payload.cbs_aliquota,
  });

  if (!rt.ibs_cst || !rt.cbs_cst) {
    addDiagnostic(diagnostics, {
      codigo: 'RT_CST_AUSENTE',
      campo: 'ibs_cst',
      severidade: 'erro',
      mensagem: 'CST de IBS e CBS da Reforma Tributária (LC 214/2025) devem estar preenchidos.',
      acao_correcao: 'Para MEI/Simples na transição 2026 utilize CST 410 (Dispensa/Imunidade).',
    });
  } else if ((regime === 'mei' || regime === 'simples_nacional') && (rt.ibs_aliquota_uf > 0 || rt.cbs_aliquota > 0)) {
    addDiagnostic(diagnostics, {
      codigo: 'RT_MEI_TRANSICAO_AVISO',
      campo: 'ibs_aliquota',
      severidade: 'aviso',
      mensagem: `Regime ${regime.toUpperCase()} possui dispensa na transição IBS/CBS 2026 (LC 214/2025); alíquotas > 0 configuradas manualmente serão aplicadas.`,
    });
  } else {
    addDiagnostic(diagnostics, {
      codigo: 'RT_CONFORME',
      campo: 'ibs_cst',
      severidade: 'ok',
      mensagem: `Reforma Tributária (${rt.regime_reforma_tributaria}): IBS CST ${rt.ibs_cst} / CBS CST ${rt.cbs_cst} válidos.`,
    });
  }

  // ---------------------------------------------------------------------------
  // 5. SEMÁFORO & PRÉVIA DO PAYLOAD / XML
  // ---------------------------------------------------------------------------
  const erros = diagnostics.filter((d) => d.severidade === 'erro');
  const avisos = diagnostics.filter((d) => d.severidade === 'aviso');
  const oks = diagnostics.filter((d) => d.severidade === 'ok');

  let semaforo = 'verde';
  if (erros.length > 0) semaforo = 'vermelho';
  else if (avisos.length > 0) semaforo = 'amarelo';

  const previewItens = isServ
    ? [
        {
          ordem: 1,
          tipo_item: 'SERVICO',
          descricao: String(payload.discriminacao_servico || 'Prestação de Serviços Técnicos').trim(),
          codigo_servico_lc116: String(payload.codigo_servico_lc116 || config.codigo_servico_padrao || config.lc116_padrao || '14.01'),
          unidade: 'UN',
          quantidade: 1,
          valor_unitario: calcServ,
          valor_total: calcServ,
          ibs_cst: rt.ibs_cst,
          ibs_cclass_trib: rt.ibs_cclass_trib,
          cbs_cst: rt.cbs_cst,
          cbs_cclass_trib: rt.cbs_cclass_trib,
        },
      ]
    : prodItemsDetected.map((e, i) => ({
        ordem: i + 1,
        tipo_item: 'PRODUTO',
        descricao: String(e.item.descricao || '').trim(),
        ncm: onlyDigits(e.item.ncm || ''),
        cfop: onlyDigits(e.item.cfop || '5102'),
        csosn_cst: String(e.item.csosn_cst || '102'),
        unidade: String(e.item.unidade || 'UN').toUpperCase(),
        quantidade: Number(e.item.quantidade || 1),
        valor_unitario: roundMoney(e.item.valor_unitario || 0),
        valor_total: roundMoney(Number(e.item.quantidade || 1) * roundMoney(e.item.valor_unitario || 0)),
        ibs_cst: rt.ibs_cst,
        ibs_cclass_trib: rt.ibs_cclass_trib,
        cbs_cst: rt.cbs_cst,
        cbs_cclass_trib: rt.cbs_cclass_trib,
      }));

  const previewNota = {
    tipo_nota: tipoNota,
    ambiente: isTest ? 'homologacao' : (payload.ambiente || config.ambiente || 'homologacao'),
    is_teste: Boolean(payload.is_teste),
    natureza_operacao: String(payload.natureza_operacao || (isServ ? 'Prestação de Serviços' : 'Venda de Mercadoria')),
    serie: String(isServ ? (config.serie_nfse || '1') : (config.serie_nfe || '1')),
    tomador_documento: tomDoc,
    tomador_nome: tomNome,
    tomador_endereco: tomEnd,
    tomador_email: payload.tomador_email || null,
    valor_servicos: calcServ,
    valor_produtos: calcProd,
    valor_desconto: rawDesconto,
    valor_frete: rawFrete,
    valor_outras_despesas: rawOutras,
    valor_liquido: valorLiquidoNota,
    iss_retido: Boolean(payload.iss_retido),
    aliquota_iss: Number(payload.aliquota_iss || 0),
    ...rt,
  };

  let previewXml = '';
  try {
    const mockNum = isTest ? 999999 : Number((isServ ? config.ultimo_numero_nfse : config.ultimo_numero_nfe) || 0) + 1;
    const chave = generateAccessKey(config, previewNota, mockNum);
    previewXml = buildFiscalXml({
      config,
      nota: previewNota,
      itens: previewItens,
      numero: mockNum,
      chaveAcesso: chave,
      protocolo: 'PREVIEW-NAO-EMITIDA',
    });
  } catch {
    previewXml = '';
  }

  return {
    valid: erros.length === 0,
    semaforo,
    resumo: {
      erros: erros.length,
      avisos: avisos.length,
      aprovados: oks.length,
      valor_liquido: valorLiquidoNota,
    },
    diagnostics,
    preview_payload: {
      emitente: {
        cnpj: emitterCnpj,
        razao_social: config.razao_social || '',
        regime_tributario: regime,
        crt,
        codigo_ibge: emitterIbge,
        uf: emitterUf,
      },
      nota: previewNota,
      itens: previewItens,
      regra_ouro_respeitada: isServ ? prodItemsDetected.length === 0 : true,
    },
    preview_xml: previewXml,
  };
}

module.exports = {
  validateDraft,
};
