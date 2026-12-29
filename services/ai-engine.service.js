// ==============================================================================
// AI Engine & Tool Calling Especialista - Multi-Tenant SaaS
// Prompt Compiler Dinâmico, Ferramentas Comerciais, Agenda Interna e GPT-4o mini
// ==============================================================================

const OpenAI = require('openai');
const path = require('path');
const fs = require('fs');
const { query, getClient } = require('../database/db');
const evolutionService = require('./evolution.service');
const messageCache = require('./message-cache.service');
const promptCompiler = require('./prompt-compiler.service');
const leadsCrm = require('../crm/leads-crm');
const ttsService = require('./tts.service');

// Carregar variáveis de ambiente
const envPath = path.resolve(__dirname, '..', '.env');
const envMap = {};
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      envMap[trimmed.substring(0, eqIdx).trim()] = trimmed.substring(eqIdx + 1).trim();
    }
  });
}

const OPENAI_API_KEY = process.env.OPENAI_API_KEY || envMap['OPENAI_API_KEY'];

/**
 * Insere a identificação/assinatura configurada no início das mensagens enviadas pela automação.
 * Ativo por padrão somente na WarNat Tech ("Assistente virtual Nat") e configurável por tenant no painel.
 */
function formatAutomationStartSignature(text, aiConfig) {
  const raw = String(text || '');
  const body = raw.trim();
  if (!body || !aiConfig || !aiConfig.incluir_assinatura_inicio) return text;
  const customPrefix = String(aiConfig.assinatura_inicio_texto || '').trim();
  const assistantName = String(aiConfig.nome_assistente || '').trim();
  const prefix = customPrefix || (assistantName ? `Assistente virtual ${assistantName}` : '');
  if (!prefix) return text;

  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alreadyHasPrefix = new RegExp(`^\\s*\\*?${escaped}\\*?\\s*[:\\-–—]?\\s*(?:\\r?\\n|$|\\s)`, 'i');
  if (alreadyHasPrefix.test(body)) return body;
  return `${prefix}\n${body}`;
}

// Dias da semana em português (0 = Domingo, 1 = Segunda-feira, ..., 6 = Sábado)
const DIAS_SEMANA_NOMES = [
  'Domingo',
  'Segunda-feira',
  'Terça-feira',
  'Quarta-feira',
  'Quinta-feira',
  'Sexta-feira',
  'Sábado'
];

const DIAS_SEMANA_SLUGS = [
  'domingo',
  'segunda',
  'terca',
  'quarta',
  'quinta',
  'sexta',
  'sabado'
];

// Mapeamento dos identificadores configurados no painel
const DIA_KEY_TO_INDEX = {
  'domingo': 0,
  'segunda': 1,
  'segunda-feira': 1,
  'terca': 2,
  'terça': 2,
  'terca-feira': 2,
  'terça-feira': 2,
  'quarta': 3,
  'quarta-feira': 3,
  'quinta': 4,
  'quinta-feira': 4,
  'sexta': 5,
  'sexta-feira': 5,
  'sabado': 6,
  'sábado': 6
};

/**
 * Retorna a data de hoje no fuso de Brasília (America/Sao_Paulo) no formato YYYY-MM-DD
 */
function getTodaySaoPauloIso(refDate = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(refDate);
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  const d = parts.find(p => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

function parseDiasSemana(val) {
  if (Array.isArray(val)) return val.map(v => String(v).toLowerCase().trim());
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map(v => String(v).toLowerCase().trim());
    } catch {}
    return val.split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
  }
  return [];
}

/**
 * Avalia regras de agenda_bloqueios seguindo exatamente a precedência do painel/SQL:
 * liberar > bloquear, horário específico > dia inteiro, única > intervalo > semanal
 */
function resolveLockFromList(locks, isoDate, daySlug, cleanTime = null) {
  if (!Array.isArray(locks) || locks.length === 0) return null;
  const matches = locks.filter(l => {
    const rec = l.tipo_recorrencia || 'unica';
    let dateMatch = false;
    if (rec === 'intervalo') {
      dateMatch = Boolean(l.data && isoDate >= l.data && (!l.data_fim || isoDate <= l.data_fim));
    } else if (rec === 'semanal') {
      const diasList = parseDiasSemana(l.dias_semana);
      dateMatch = l.dia_semana === daySlug || diasList.includes(daySlug);
    } else {
      dateMatch = l.data === isoDate;
    }
    if (!dateMatch) return false;
    if (cleanTime === null) return !l.horario;
    return !l.horario || l.horario === cleanTime;
  });
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const aAct = (a.tipo_acao || 'bloquear') === 'liberar' ? 0 : 1;
    const bAct = (b.tipo_acao || 'bloquear') === 'liberar' ? 0 : 1;
    if (aAct !== bAct) return aAct - bAct;
    if (cleanTime !== null) {
      const aTime = a.horario === cleanTime ? 0 : 1;
      const bTime = b.horario === cleanTime ? 0 : 1;
      if (aTime !== bTime) return aTime - bTime;
    }
    const rank = r => ((r || 'unica') === 'unica' ? 0 : (r === 'intervalo' ? 1 : 2));
    return rank(a.tipo_recorrencia) - rank(b.tipo_recorrencia);
  });
  return matches[0];
}

/**
 * Identifica exclusivamente o tenant WarNat Tech por ID oficial ou razão social
 */
function isWarNatTechTenant(tenantId, nomeEmpresa) {
  const lower = String(nomeEmpresa || '').toLowerCase();
  return (
    tenantId === 'd30b3dfc-a653-41b4-b0ff-158c58278c6f' ||
    tenantId === '3300fe19-9979-4339-969f-741f6e6bbe15' ||
    lower.includes('warnat tech') ||
    lower.includes('warnat-tech')
  );
}

/**
 * Cria um objeto Date seguro no meio-dia (12:00) para evitar desvio de timezone UTC-3
 */
function parseLocalDate(dateVal) {
  if (!dateVal) return new Date();
  if (dateVal instanceof Date) {
    if (isNaN(dateVal.getTime())) return new Date();
    return new Date(dateVal.getFullYear(), dateVal.getMonth(), dateVal.getDate(), 12, 0, 0);
  }
  const str = String(dateVal).trim();
  const ymdMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymdMatch) {
    return new Date(parseInt(ymdMatch[1], 10), parseInt(ymdMatch[2], 10) - 1, parseInt(ymdMatch[3], 10), 12, 0, 0);
  }
  const dmyMatch = str.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (dmyMatch) {
    const d = parseInt(dmyMatch[1], 10);
    const m = parseInt(dmyMatch[2], 10);
    let y = dmyMatch[3] ? parseInt(dmyMatch[3], 10) : new Date().getFullYear();
    if (y < 100) y += 2000;
    return new Date(y, m - 1, d, 12, 0, 0);
  }
  const fallback = new Date(str);
  if (!isNaN(fallback.getTime())) {
    if (str.includes('T')) {
      const brStr = fallback.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      const [dd, mm, yyyy] = brStr.split('/').map(Number);
      return new Date(yyyy, mm - 1, dd, 12, 0, 0);
    }
    return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate(), 12, 0, 0);
  }
  return new Date();
}

/**
 * Retorna o dia da semana correto em português e a data formatada no padrão brasileiro
 */
function getDayOfWeekInfo(dateVal) {
  const d = parseLocalDate(dateVal);
  const dayIndex = d.getDay();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return {
    dayOfWeek: DIAS_SEMANA_NOMES[dayIndex],
    dayIndex,
    formattedBr: `${dd}/${mm}`,
    formattedFullBr: `${dd}/${mm}/${yyyy}`,
    isoDate: `${yyyy}-${mm}-${dd}`
  };
}

/**
 * Padrões de regex para identificar quando o cliente quer outra data / outro dia / outro sábado
 */
const ANOTHER_DATE_INTENTS = [
  /outro\s+dia/i,
  /outra\s+data/i,
  /outro\s+s[aá]bado/i,
  /outros?\s+dias?/i,
  /outras?\s+datas?/i,
  /outra\s+semana/i,
  /semana\s+que\s+vem/i,
  /pr[oó]xim[ao]\s+semana/i,
  /pr[oó]xim[ao]\s+s[aá]bado/i,
  /pr[oó]xim[ao]\s+fim\s+de\s+semana/i,
  /pr[oó]xim[ao]\s+final\s+de\s+semana/i,
  /mais\s+pra\s+frente/i,
  /mais\s+para\s+frente/i,
  /mais\s+adiante/i,
  /mais\s+al[eé]m/i,
  /mudar\s+(de\s+)?data/i,
  /trocar\s+(de\s+)?data/i,
  /data\s+diferente/i,
  /dia\s+diferente/i,
  /tem\s+outro\s+dia/i,
  /tem\s+outra\s+data/i,
  /tem\s+outro\s+s[aá]bado/i,
  /algum\s+outro\s+dia/i,
  /alguma\s+outra\s+data/i,
  /n[aã]o\s+posso\s+(no|nesse|naquele|neste|nessa|nesta)\s+(dia|data|s[aá]bado|semana)/i,
  /n[aã]o\s+d[aá]\s+(no|nesse|naquele|neste|nessa|nesta)\s+(dia|data|s[aá]bado|semana)/i,
  /n[aã]o\s+consigo\s+(no|nesse|naquele|neste|nessa|nesta)\s+(dia|data|s[aá]bado|semana)/i,
  /n[aã]o\s+posso\s+dia/i,
  /n[aã]o\s+posso\s+no\s+dia/i,
  /n[aã]o\s+d[aá]\s+dia/i,
  /n[aã]o\s+d[aá]\s+no\s+dia/i,
  /n[aã]o\s+consigo\s+dia/i,
  /n[aã]o\s+consigo\s+no\s+dia/i,
  /ocupad[ao]\s+(no|nesse|naquele|neste)\s+(dia|s[aá]bado)/i,
  /indispon[ií]vel\s+(no|nesse|naquele|neste)\s+(dia|s[aá]bado)/i,
  /sem\s+disponibilidade\s+(no|nesse|naquele|neste)\s+(dia|s[aá]bado)/i,
  /n[aã]o\s+tenho\s+como\s+(no|nesse|naquele|neste|nessa|nesta)\s+(dia|data|s[aá]bado|semana)/i,
  /n[aã]o\s+tenho\s+disponibilidade\s+(no|nesse|naquele|neste|nessa|nesta)\s+(dia|data|s[aá]bado|semana)/i,
  /nesse\s+s[aá]bado\s+n[aã]o\s+(posso|d[aá]|consigo)/i,
  /nessa\s+data\s+n[aã]o\s+(posso|d[aá]|consigo)/i,
  /nesse\s+dia\s+n[aã]o\s+(posso|d[aá]|consigo)/i,
  /(dia|data|s[aá]bado)[\s\S]{0,15}n[aã]o\s+(d[aá]|posso|consigo)/i,
  /n[aã]o\s+(d[aá]|posso|consigo)[\s\S]{0,15}(dia|data|s[aá]bado)/i,
  /s[aá]bado\s+seguinte/i,
  /dia\s+seguinte/i,
  /semana\s+seguinte/i,
  /tem\s+outr[ao]\??$/i,
  /algum\s+outr[ao]\??$/i,
  /n[aã]o\s+posso\s+em\s+nenhum/i,
  /n[aã]o\s+posso\s+ness[ae]s/i,
  /n[aã]o\s+posso\s*,?\s*tem/i
];

/**
 * Extrai datas no formato YYYY-MM-DD e DD/MM de mensagens de texto
 */
function extractDatesFromText(text) {
  const dates = [];
  if (!text || typeof text !== 'string') return dates;
  const now = new Date();

  // YYYY-MM-DD
  const isoMatches = text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g);
  for (const m of isoMatches) {
    if (!dates.includes(m[0])) dates.push(m[0]);
  }

  // DD/MM/YYYY ou DD/MM
  const brMatches = text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g);
  for (const m of brMatches) {
    const d = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) {
      let y = m[3] ? parseInt(m[3], 10) : now.getFullYear();
      if (y < 100) y += 2000;
      const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (!dates.includes(iso)) dates.push(iso);
    }
  }

  return dates;
}

function buildToolsDefinitions(aiConfig = {}) {
  const requiresFull = promptCompiler.aiConfigRequiresFullAddress(aiConfig);
  const locText = requiresFull
    ? 'endereço completo (rua, número, bairro e cidade em BH ou RMBH)'
    : 'bairro/cidade em BH ou RMBH';

  return TOOLS_DEFINITIONS.map((tool) => {
    if (tool.function?.name === 'salvar_lead_qualificado') {
      return {
        ...tool,
        function: {
          ...tool.function,
          description: `Salva os dados do lead após qualificação comercial (nome, serviço de interesse, ${locText}, tipo de imóvel, principal preocupação, faixa de investimento pretendida, urgência e observações). Dispara alerta estruturado para o WhatsApp da equipe técnica.`,
          parameters: {
            ...tool.function.parameters,
            properties: {
              ...tool.function.parameters.properties,
              bairro_cidade: {
                type: 'string',
                description: requiresFull
                  ? 'Endereço completo do imóvel (rua, número, bairro e cidade em BH ou RMBH) conforme exigido no painel'
                  : 'Bairro e cidade (ou endereço completo com rua, número, bairro e cidade quando configurado/informado)'
              }
            }
          }
        }
      };
    }
    if (tool.function?.name === 'get_available_calendar_slots') {
      return {
        ...tool,
        function: {
          ...tool.function,
          description: `Consulta a agenda interna do painel da automação em tempo real (respeitando dias, horários, bloqueios, liberações e compromissos já marcados) e retorna SEMPRE 2 opções de dias livres e horários livres verificados. ATENÇÃO OBRIGATÓRIA: Use esta função SOMENTE DEPOIS que o cliente já tiver esclarecido se o serviço é para NOVA INSTALAÇÃO ou MANUTENÇÃO E, para a WarNat Tech, SOMENTE APÓS os 4 dados essenciais terem sido coletados (${locText}, tipo de imóvel, principal preocupação e faixa de investimento). NUNCA chame em saudações iniciais.`
        }
      };
    }
    return tool;
  });
}

// ------------------------------------------------------------------------------
// DEFINIÇÃO DAS 6 TOOLS OFICIAIS (FUNCTION CALLING)
// ------------------------------------------------------------------------------
const TOOLS_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'salvar_lead_qualificado',
      description: 'Salva os dados do lead após qualificação comercial (nome, serviço de interesse, localização/endereço completo em BH ou RMBH, tipo de imóvel, principal preocupação, faixa de investimento pretendida, urgência e observações). Dispara alerta estruturado para o WhatsApp da equipe técnica.',
      parameters: {
        type: 'object',
        properties: {
          nome: {
            type: 'string',
            description: 'Nome completo ou primeiro nome do cliente identificado na conversa'
          },
          servico: {
            type: 'string',
            description: 'Tipo de serviço desejado pelo cliente (ex: Nova Instalação CFTV, Manutenção de Câmeras, Configuração de Acesso Remoto, etc.)'
          },
          bairro_cidade: {
            type: 'string',
            description: 'Bairro e cidade (ou endereço completo com rua, número, bairro e cidade quando configurado/informado)'
          },
          endereco_completo: {
            type: 'string',
            description: 'Endereço completo do imóvel (rua, número, bairro e cidade) quando informado pelo cliente ou exigido na configuração'
          },
          tipo_imovel: {
            type: 'string',
            description: 'Tipo de imóvel onde será realizado o serviço (ex: casa, apartamento ou comércio)'
          },
          principal_preocupacao: {
            type: 'string',
            description: 'Principal preocupação ou foco do cliente (ex: prevenção a roubos, visão noturna, acesso pelo celular, pontos cegos)'
          },
          faixa_investimento: {
            type: 'string',
            description: 'Faixa de investimento pretendida (ex: linha econômica, intermediária, avançada, até R$ 1.500, R$ 2.000 a 4.000)'
          },
          urgencia: {
            type: 'string',
            enum: ['baixa', 'media', 'alta', 'imediata'],
            description: 'Nível de urgência da solicitação'
          },
          detalhes: {
            type: 'string',
            description: 'Observações adicionais (quantidade de câmeras, defeito apresentado, preferências de data ou horários)'
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_available_calendar_slots',
      description: 'Consulta a agenda interna do painel da automação em tempo real (respeitando dias, horários, bloqueios, liberações e compromissos já marcados) e retorna SEMPRE 2 opções de dias livres e horários livres verificados. ATENÇÃO OBRIGATÓRIA: Use esta função SOMENTE DEPOIS que o cliente já tiver esclarecido se o serviço é para NOVA INSTALAÇÃO ou MANUTENÇÃO E, para a WarNat Tech, SOMENTE APÓS os 4 dados essenciais terem sido coletados (bairro/cidade, tipo de imóvel, principal preocupação e faixa de investimento). NUNCA chame em saudações iniciais.',
      parameters: {
        type: 'object',
        properties: {
          fromDate: {
            type: 'string',
            description: 'Data de início no formato YYYY-MM-DD. Se omitido, busca a partir do próximo dia útil.'
          },
          excludeSlots: {
            type: 'array',
            items: { type: 'string' },
            description: 'Lista de horários ou datas específicas que o cliente já recusou anteriormente (ex: ["08:00", "10:00"]).'
          },
          excludeDates: {
            type: 'array',
            items: { type: 'string' },
            description: 'Lista de DATAS inteiras (YYYY-MM-DD ou DD/MM) que devem ser TOTALMENTE IGNORADAS.'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_specific_slot_availability',
      description: 'Consulta se uma data (e opcionalmente um horário específico) sugerida pelo cliente está LIVRE no calendário do sistema. Se estiver livre, permite marcar; se estiver bloqueado ou já tiver compromisso marcado, informa indisponibilidade na data em questão e retorna 2 opções de datas e horários livres alternativos.',
      parameters: {
        type: 'object',
        properties: {
          date: {
            type: 'string',
            description: 'Data no formato YYYY-MM-DD (ex: "2026-12-16")'
          },
          time: {
            type: 'string',
            description: 'Horário opcional no formato HH:mm (ex: "10:00" ou "14:00"). Se omitido, verifica todos os horários livres da data informada.'
          }
        },
        required: ['date']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'book_appointment',
      description: 'Grava e reserva um agendamento diretamente no calendário interno do painel da automação e no banco de dados. ANALISE O CONTEXTO: use appointmentType: "VISITA_TECNICA" para diagnóstico e orçamento prévio, OU appointmentType: "INSTALACAO_CFTV" quando o cliente já aprovou o orçamento e está agendando a instalação definitiva das câmeras.',
      parameters: {
        type: 'object',
        properties: {
          appointmentType: {
            type: 'string',
            enum: ['VISITA_TECNICA', 'INSTALACAO_CFTV'],
            description: 'Tipo de agendamento: VISITA_TECNICA (avaliação inicial de pontos cegos e orçamento) ou INSTALACAO_CFTV (montagem/instalação das câmeras após serviço fechado).'
          },
          date: {
            type: 'string',
            description: 'Data confirmada no formato YYYY-MM-DD'
          },
          time: {
            type: 'string',
            description: 'Horário confirmado no formato HH:mm'
          },
          clientName: {
            type: 'string',
            description: 'Nome do cliente'
          },
          address: {
            type: 'string',
            description: 'Endereço completo (com número e bairro) onde o técnico comparecerá'
          },
          serviceType: {
            type: 'string',
            description: 'Descrição do serviço (ex: "Visita Técnica Gratuita", "Manutenção e Diagnóstico" ou "Instalação de Câmeras de Segurança")'
          },
          notes: {
            type: 'string',
            description: 'Observações adicionais (quantidade de câmeras, modelo, detalhes do local)'
          }
        },
        required: ['date', 'time', 'clientName', 'appointmentType']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_client_details',
      description: 'Grava o ENDEREÇO (e nome/observações) informados pelo cliente no evento da agenda e no CRM, depois que o agendamento já foi criado. Chame assim que o cliente informar o endereço do local da visita/instalação.',
      parameters: {
        type: 'object',
        properties: {
          address: {
            type: 'string',
            description: 'Endereço completo informado pelo cliente (rua, número, bairro, referência)'
          },
          clientName: {
            type: 'string',
            description: 'Nome do cliente (se informado)'
          },
          notes: {
            type: 'string',
            description: 'Observações úteis (ponto de referência, quantidade de câmeras, etc.)'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cancel_appointment',
      description: 'Cancela e desmarca DEFINITIVAMENTE o agendamento da visita técnica ou instalação. DEVE ser chamada sempre que o cliente pedir para desmarcar, cancelar ou adiar ("desmarcar", "cancelar", "não vou poder", "vou aguardar outro dia"). Retorna automaticamente os próximos 2 horários livres verificados de OUTRO DIA para remarcação imediata.',
      parameters: {
        type: 'object',
        properties: {
          clientName: {
            type: 'string',
            description: 'Nome do cliente'
          },
          date: {
            type: 'string',
            description: 'Data do agendamento cancelado no formato YYYY-MM-DD (se mencionada)'
          },
          reason: {
            type: 'string',
            description: 'Motivo do cancelamento (opcional)'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'consultar_historico_cliente',
      description: 'Consulta no banco de dados o histórico completo deste cliente (visitas agendadas, concluídas, canceladas, endereço e perfil cadastrado). Chame sempre que o cliente perguntar sobre seus agendamentos, quiser verificar o que foi marcado ou detalhes de atendimentos anteriores.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gerar_proposta',
      description: 'Registra formalmente uma proposta comercial consultiva no CRM (com Tiers Essential, Plus ⭐ ou Premium) para o cliente. Use quando o cliente solicitar valores, escopo formal de projeto de câmeras ou aprovação de proposta.',
      parameters: {
        type: 'object',
        properties: {
          tier: {
            type: 'string',
            enum: ['Essential', 'Plus ⭐', 'Premium', 'Personalizado'],
            description: 'Nível da proposta comercial (Essential = Full HD básico, Plus ⭐ = IA Perimetral e Visão Colorida 24h, Premium = 4K e Nobreak dedicado)'
          },
          titulo: {
            type: 'string',
            description: 'Título resumido da proposta'
          },
          descricao: {
            type: 'string',
            description: 'Detalhes dos equipamentos inclusos, instalação limpa e suporte'
          },
          valor_total: {
            type: 'number',
            description: 'Valor total em reais da proposta'
          },
          condicoes_pagamento: {
            type: 'string',
            description: 'Condições de pagamento (ex: Até 6x sem juros no cartão ou 12x com taxa 1,5% a.m.)'
          }
        },
        required: ['tier']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'avancar_etapa_funil',
      description: 'Registra o avanço ou alteração da etapa do cliente no Funil CRM (novo, qualificacao, agendado, proposta, negociacao, ganho, instalacao, validacao, pos_venda, perdido).',
      parameters: {
        type: 'object',
        properties: {
          etapa_funil: {
            type: 'string',
            enum: ['novo', 'qualificacao', 'agendado', 'proposta', 'negociacao', 'ganho', 'instalacao', 'validacao', 'pos_venda', 'perdido'],
            description: 'Nova etapa do funil comercial'
          },
          motivo_perda: {
            type: 'string',
            description: 'Se a etapa for "perdido", motivo da recusa ou desistência'
          }
        },
        required: ['etapa_funil']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'agendar_followup',
      description: 'Agenda um follow-up automático ou pós-venda para o cliente (ex: validação assistida 48h, pós-venda D+7 ou D+30 para manutenção recorrente e indicação).',
      parameters: {
        type: 'object',
        properties: {
          tipo: {
            type: 'string',
            enum: ['validacao_48h', 'pos_venda_d7', 'pos_venda_d30', 'reativacao'],
            description: 'Tipo de follow-up'
          },
          dias_apos: {
            type: 'number',
            description: 'Quantidade de dias a partir de hoje para o envio do contato'
          },
          mensagem_planejada: {
            type: 'string',
            description: 'Texto planejado da mensagem de acompanhamento ou checagem de satisfação'
          }
        },
        required: ['tipo']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'transfer_to_human',
      description: 'Transfere imediatamente a conversa para a equipe técnica humana e pausa a assistente virtual por 45 minutos. Chame quando o cliente pedir expressamente para falar com uma pessoa, especialista ou atendente humano, ou em caso de negociações excepcionais fora de escopo.',
      parameters: {
        type: 'object',
        properties: {
          motivo: {
            type: 'string',
            description: 'Motivo da transferência para o atendente humano'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'enviar_segunda_via_nota_fiscal',
      description: 'Localiza a última nota fiscal autorizada (NFS-e ou NF-e) do cliente atual e envia o PDF (DANFE/DANFSe) diretamente no WhatsApp quando o cliente solicitar 2ª via da nota fiscal ou comprovante fiscal.',
      parameters: {
        type: 'object',
        properties: {
          confirmacao: {
            type: 'string',
            description: 'Contexto opcional da solicitação do cliente (ex: 2a via nota fiscal)'
          }
        }
      }
    }
  }
];

class AiEngineService {
  constructor() {
    this.openai = OPENAI_API_KEY
      ? new OpenAI({ apiKey: OPENAI_API_KEY })
      : null;
  }

  /**
   * Detecta se a mensagem do cliente confirma data/horário para agendamento
   */
  detectBookingRequest(text, historyMessages = [], aiConfig = {}) {
    if (!text) return null;
    const lower = text.toLowerCase().trim();

    if (lower.includes('desmarqu') || lower.includes('cancel') || lower.includes('outro dia') || lower.includes('não posso') || lower.includes('nao posso')) {
      return null;
    }

    const isQuestion = lower.includes('?') || lower.includes('tem vaga') || lower.includes('teria vaga') || lower.includes('consegue') || lower.includes('quais horários') || lower.includes('quais horarios');
    if (isQuestion) return null;

    // Se o cliente estiver expressando recusa ou pedindo outro dia, NÃO é confirmação de agendamento
    const isRejectionOrAnotherDate = (
      lower.includes('não posso') ||
      lower.includes('nao posso') ||
      lower.includes('não dá') ||
      lower.includes('nao da') ||
      lower.includes('não consigo') ||
      lower.includes('nao consigo') ||
      lower.includes('outro dia') ||
      lower.includes('outra data') ||
      lower.includes('outro sábado') ||
      lower.includes('outro sabado') ||
      lower.includes('outros horários') ||
      lower.includes('outros horarios')
    );
    if (isRejectionOrAnotherDate) return null;

    const timeMatch = lower.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/) ||
                      lower.match(/\b([01]?\d|2[0-3])h([0-5]\d)?(?:\s*horas?)?\b/) ||
                      lower.match(/\b([01]?\d|2[0-3])\s*horas?\b/) ||
                      lower.match(/\b[aà]s\s*([01]?\d|2[0-3])(?::([0-5]\d))?\b/);

    let targetTime = null;
    if (timeMatch) {
      const hour = String(timeMatch[1]).padStart(2, '0');
      const minute = timeMatch[2] ? String(timeMatch[2]).padStart(2, '0') : '00';
      targetTime = `${hour}:${minute}`;
    }

    const weekdayPatterns = [
      { idx: 0, re: /\bdomingo\b/i },
      { idx: 1, re: /\bsegunda(?:-feira)?\b/i },
      { idx: 2, re: /\bter[çc]a(?:-feira)?\b/i },
      { idx: 3, re: /\bquarta(?:-feira)?\b/i },
      { idx: 4, re: /\bquinta(?:-feira)?\b/i },
      { idx: 5, re: /\bsexta(?:-feira)?\b/i },
      { idx: 6, re: /\bs[aá]bado\b/i }
    ];
    const requestedWeekday = weekdayPatterns.find(p => p.re.test(lower));
    const hasExplicitDateOrRelative = /\b(\d{1,2}\/\d{1,2}|\d{4}-\d{2}-\d{2}|amanh[aã]|hoje)\b/i.test(lower) || Boolean(requestedWeekday);

    const hasBookingVerb = (
      lower.includes('pode marcar') ||
      lower.includes('pode agendar') ||
      lower.includes('pode ser') ||
      lower.includes('marca') ||
      lower.includes('agendar') ||
      lower.includes('confirmo') ||
      lower.includes('fica bom') ||
      lower.includes('fechado') ||
      lower.includes('combinado') ||
      lower.includes('quero') ||
      lower.includes('prefiro') ||
      lower.includes('perfeito') ||
      lower.startsWith('as ') ||
      lower.startsWith('às ') ||
      hasExplicitDateOrRelative
    );

    if (!hasBookingVerb || !targetTime) return null;

    const todayBrIso = getTodaySaoPauloIso();
    const todayBrDate = parseLocalDate(todayBrIso);
    const brYear = todayBrDate.getFullYear();

    // 1. Data explícita YYYY-MM-DD ou DD/MM(/YYYY) no texto do cliente
    let targetDate = null;
    const isoExplicit = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    const dateMatch = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
    if (isoExplicit) {
      targetDate = isoExplicit[0];
    } else if (dateMatch) {
      const d = parseInt(dateMatch[1], 10);
      const m = parseInt(dateMatch[2], 10);
      let y = dateMatch[3] ? parseInt(dateMatch[3], 10) : brYear;
      if (y < 100) y += 2000;
      const candidateIso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (!dateMatch[3] && (parseLocalDate(candidateIso).getTime() + 60 * 86400000) < todayBrDate.getTime()) {
        y += 1;
      }
      targetDate = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }

    // 2. Expressões relativas (hoje / amanhã / depois de amanhã)
    if (!targetDate) {
      if (/\bdepois de amanh[aã]\b/i.test(lower)) {
        const d = parseLocalDate(todayBrIso);
        d.setDate(d.getDate() + 2);
        targetDate = getDayOfWeekInfo(d).isoDate;
      } else if (/\bamanh[aã]\b/i.test(lower)) {
        const d = parseLocalDate(todayBrIso);
        d.setDate(d.getDate() + 1);
        targetDate = getDayOfWeekInfo(d).isoDate;
      } else if (/\bhoje\b/i.test(lower)) {
        targetDate = todayBrIso;
      }
    }

    // 3. Dia da semana explícito citado pelo cliente ("terça às 10h", "quinta 14:00", etc.)
    if (!targetDate && requestedWeekday) {
      // Se o assistente já ofereceu uma data que cai exatamente nesse dia da semana, prioriza-a
      if (Array.isArray(historyMessages)) {
        for (let i = historyMessages.length - 1; i >= 0; i--) {
          const m = historyMessages[i];
          if (m.role === 'assistant' && m.content) {
            const histDates = extractDatesFromText(m.content);
            const matchingHist = histDates.find(hd => getDayOfWeekInfo(hd).dayIndex === requestedWeekday.idx);
            if (matchingHist) {
              targetDate = matchingHist;
              break;
            }
          }
        }
      }
      if (!targetDate) {
        const cur = parseLocalDate(todayBrIso);
        cur.setDate(cur.getDate() + 1);
        for (let step = 0; step < 14; step++) {
          if (cur.getDay() === requestedWeekday.idx) break;
          cur.setDate(cur.getDate() + 1);
        }
        targetDate = getDayOfWeekInfo(cur).isoDate;
      }
    }

    // 4. Fallback nas últimas mensagens do assistente quando o cliente respondeu só o horário ("pode ser às 14h")
    if (!targetDate && Array.isArray(historyMessages)) {
      for (let i = historyMessages.length - 1; i >= 0; i--) {
        const m = historyMessages[i];
        if (m.role === 'assistant' && m.content) {
          const histDates = extractDatesFromText(m.content);
          if (histDates.length > 0) {
            targetDate = histDates[0];
            break;
          }
        }
      }
    }

    if (!targetDate) {
      const r = aiConfig?.regras_agendamento || {};
      const allowedDaysList = (Array.isArray(r.dias_atendimento) && r.dias_atendimento.length > 0)
        ? r.dias_atendimento
        : ((Array.isArray(r.dias) && r.dias.length > 0) ? r.dias : ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado']);
      const allowedIndices = allowedDaysList.map(k => DIA_KEY_TO_INDEX[String(k).toLowerCase().trim()]).filter(v => v !== undefined);
      const targetIdx = allowedIndices.length > 0 ? allowedIndices[0] : 6;

      const cur = parseLocalDate(todayBrIso);
      cur.setDate(cur.getDate() + 1);
      for (let step = 0; step < 14; step++) {
        if (cur.getDay() === targetIdx) break;
        cur.setDate(cur.getDate() + 1);
      }
      targetDate = getDayOfWeekInfo(cur).isoDate;
    } else {
      targetDate = getDayOfWeekInfo(targetDate).isoDate;
    }

    return {
      date: targetDate,
      time: targetTime
    };
  }

  /**
   * Detecta se o cliente deseja cancelar / desmarcar
   */
  detectCancelRequest(text) {
    if (!text) return false;
    const lower = text.toLowerCase().trim();

    // Se o cliente estiver pedindo outro dia/outra data, NÃO é cancelamento puro e sim reagendamento/troca de data
    if (
      lower.includes('outro dia') ||
      lower.includes('outra data') ||
      lower.includes('outro sábado') ||
      lower.includes('outro sabado') ||
      lower.includes('tem outro') ||
      lower.includes('tem outra') ||
      lower.includes('algum outro') ||
      lower.includes('alguma outra')
    ) {
      return false;
    }

    return (
      lower.includes('desmarqu') ||
      lower.includes('desmarca') ||
      lower.includes('cancel') ||
      lower.includes('não posso mais comparecer') ||
      lower.includes('nao posso mais comparecer') ||
      lower.includes('não vou poder comparecer') ||
      lower.includes('nao vou poder comparecer') ||
      lower.includes('não posso mais') ||
      lower.includes('nao posso mais')
    );
  }

  /**
   * Detecta se o cliente deseja consultar seus agendamentos / histórico
   */
  detectConsultarHistoricoRequest(text) {
    if (!text) return false;
    const lower = text.toLowerCase().trim();
    return (
      lower.includes('consultar agendamento') ||
      lower.includes('consultar agenda') ||
      lower.includes('meus agendamentos') ||
      lower.includes('minhas visitas') ||
      lower.includes('minha visita') ||
      lower.includes('o que foi marcado') ||
      lower.includes('o que está agendado') ||
      lower.includes('o que esta agendado') ||
      lower.includes('qual dia foi marcado') ||
      lower.includes('qual horário foi marcado') ||
      lower.includes('qual horario foi marcado') ||
      lower.includes('quando é minha visita') ||
      lower.includes('quando e minha visita') ||
      lower.includes('agendamento confirmado?') ||
      lower.includes('visita confirmada?') ||
      lower.includes('tenho visita marcada') ||
      lower.includes('histórico de visita') ||
      lower.includes('historico de visita') ||
      lower.includes('visita anterior') ||
      lower.includes('visitas anteriores') ||
      lower.includes('visitas cumpridas') ||
      lower.includes('visitas canceladas')
    );
  }

  /**
   * Executa Tool: salvar_lead_qualificado (suporta salvamento incremental sem sobrescrever dados anteriores)
   */
  async executeQualificationTool({ tenantId, instanceName, sessionId, remoteJid, args }) {
    const {
      nome,
      servico,
      bairro_cidade,
      endereco_completo = '',
      tipo_imovel = '',
      principal_preocupacao = '',
      faixa_investimento = '',
      urgencia,
      detalhes = ''
    } = args || {};

    console.log(`[AIEngine] Executando tool salvar_lead_qualificado para ${nome || remoteJid}...`);

    // Carrega dados anteriores da sessão para mesclagem incremental
    let existingDadosLead = {};
    let existingClientName = '';
    let existingEtapa = 'novo';
    if (sessionId) {
      const prevRes = await query(
        `SELECT dados_lead, client_name, etapa_funil FROM chat_sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );
      if (prevRes.rowCount > 0) {
        existingDadosLead = (prevRes.rows[0].dados_lead && typeof prevRes.rows[0].dados_lead === 'object')
          ? prevRes.rows[0].dados_lead
          : {};
        existingClientName = prevRes.rows[0].client_name || '';
        existingEtapa = prevRes.rows[0].etapa_funil || 'novo';
      }
    }

    const pickVal = (incoming, previous) => {
      const inc = incoming !== undefined && incoming !== null ? String(incoming).trim() : '';
      if (inc) return inc;
      return previous !== undefined && previous !== null ? String(previous).trim() : '';
    };

    const incomingFullAddr = pickVal(endereco_completo, '');
    const incomingBairro = pickVal(bairro_cidade, '');
    const resolvedFullAddr = pickVal(
      incomingFullAddr || (promptCompiler.hasFullStreetAddress(incomingBairro) ? incomingBairro : ''),
      existingDadosLead.endereco_completo
    );
    const resolvedBairro = pickVal(incomingBairro || resolvedFullAddr, existingDadosLead.bairro_cidade);

    const dadosLead = {
      ...existingDadosLead,
      nome: pickVal(nome, existingDadosLead.nome || existingClientName),
      servico: pickVal(servico, existingDadosLead.servico),
      bairro_cidade: resolvedBairro,
      endereco_completo: resolvedFullAddr,
      tipo_imovel: pickVal(tipo_imovel, existingDadosLead.tipo_imovel),
      principal_preocupacao: pickVal(principal_preocupacao, existingDadosLead.principal_preocupacao || existingDadosLead.preocupacao),
      faixa_investimento: pickVal(faixa_investimento, existingDadosLead.faixa_investimento || existingDadosLead.investimento),
      urgencia: pickVal(urgencia, existingDadosLead.urgencia) || 'media',
      detalhes: pickVal(detalhes, existingDadosLead.detalhes),
      qualificado_em: new Date().toISOString()
    };

    let leadScore = 0;
    if (dadosLead.endereco_completo || dadosLead.bairro_cidade) leadScore += 25;
    if (dadosLead.tipo_imovel) leadScore += 25;
    if (dadosLead.principal_preocupacao) leadScore += 25;
    if (dadosLead.faixa_investimento) leadScore += 25;

    const nextEtapa = (!existingEtapa || existingEtapa === 'novo') ? 'qualificacao' : existingEtapa;
    const localQualificado = dadosLead.endereco_completo || dadosLead.bairro_cidade || null;

    await query(
      `UPDATE chat_sessions 
       SET dados_lead = $1,
           client_name = COALESCE(NULLIF($2, ''), client_name),
           etapa_funil = $3,
           lead_score = $4,
           cidade_bairro = COALESCE(NULLIF($5, ''), cidade_bairro),
           last_contact_at = GREATEST(COALESCE(last_contact_at, last_interaction, created_at), now()),
           last_interaction = now()
       WHERE id = $6 AND tenant_id = $7`,
      [JSON.stringify(dadosLead), dadosLead.nome, nextEtapa, leadScore, localQualificado, sessionId, tenantId]
    );

    // Atualiza ou cria customer_profile
    const resumoPartes = [];
    if (dadosLead.servico) resumoPartes.push(`Interesse: ${dadosLead.servico}`);
    if (dadosLead.endereco_completo || dadosLead.bairro_cidade) resumoPartes.push(`Local: ${dadosLead.endereco_completo || dadosLead.bairro_cidade}`);
    resumoPartes.push(`Urgência: ${dadosLead.urgencia}`);
    if (dadosLead.tipo_imovel) resumoPartes.push(`Imóvel: ${dadosLead.tipo_imovel}`);
    if (dadosLead.principal_preocupacao) resumoPartes.push(`Preocupação: ${dadosLead.principal_preocupacao}`);
    if (dadosLead.faixa_investimento) resumoPartes.push(`Investimento: ${dadosLead.faixa_investimento}`);
    const perfilResumo = resumoPartes.join(' | ') + '.';

    await query(
      `INSERT INTO customer_profiles (tenant_id, remote_jid, nome, endereco_completo, perfil_resumo)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, remote_jid)
       DO UPDATE SET nome = COALESCE(NULLIF(EXCLUDED.nome, ''), customer_profiles.nome),
                     endereco_completo = COALESCE(NULLIF(EXCLUDED.endereco_completo, ''), customer_profiles.endereco_completo),
                     perfil_resumo = COALESCE(customer_profiles.perfil_resumo || E'\n', '') || EXCLUDED.perfil_resumo,
                     updated_at = now()`,
      [tenantId, remoteJid, dadosLead.nome || 'Cliente WhatsApp', dadosLead.endereco_completo || null, perfilResumo]
    );

    const configRes = await query(
      `SELECT t.nome_empresa, c.whatsapp_notificacao_humana, c.objetivo_funil, c.tipo_negocio,
              c.pergunta_inicial_qualificacao, c.diretrizes_funil, c.politicas_comerciais,
              c.instrucoes_personalizadas, c.regras_agendamento
       FROM tenants t
       LEFT JOIN tenant_ai_configs c ON c.tenant_id = t.id
       WHERE t.id = $1`,
      [tenantId]
    );

    const tenantInfo = configRes.rows[0];
    const isWarNatTech = String(tenantInfo?.nome_empresa || '').toLowerCase().includes('warnat tech');
    const hasLocation = promptCompiler.isLeadAddressSatisfied(dadosLead, tenantInfo);
    const has4Essential = Boolean(
      hasLocation &&
      dadosLead.tipo_imovel &&
      dadosLead.principal_preocupacao &&
      dadosLead.faixa_investimento
    );
    const readyToNotify = isWarNatTech
      ? has4Essential
      : Boolean(dadosLead.servico && (dadosLead.endereco_completo || dadosLead.bairro_cidade));

    const notifPhone = tenantInfo?.whatsapp_notificacao_humana;
    let notifSent = false;

    if (readyToNotify && !existingDadosLead.alerta_enviado && notifPhone && notifPhone.trim()) {
      const cleanPhone = notifPhone.replace(/\D/g, '');
      const clientPhone = remoteJid.replace(/@.*$/, '').replace(/\D/g, '');

      let camposExtras = '';
      if (dadosLead.tipo_imovel) camposExtras += `\n🏠 *Imóvel:* ${dadosLead.tipo_imovel}`;
      if (dadosLead.principal_preocupacao) camposExtras += `\n🎯 *Preocupação:* ${dadosLead.principal_preocupacao}`;
      if (dadosLead.faixa_investimento) camposExtras += `\n💰 *Investimento Pretendido:* ${dadosLead.faixa_investimento}`;

      const alertMessage =
`🚨 *NOVO LEAD QUALIFICADO (IA)* 🚨
━━━━━━━━━━━━━━━━━━━━━━━━━━
🏢 *Empresa:* ${tenantInfo.nome_empresa}
👤 *Cliente:* ${dadosLead.nome || 'Cliente WhatsApp'}
📱 *WhatsApp:* +${clientPhone}
🛠️ *Serviço:* ${dadosLead.servico || 'A definir'}
📍 *Local:* ${dadosLead.bairro_cidade || 'A definir'}${camposExtras}
⚡ *Urgência:* ${String(dadosLead.urgencia || 'media').toUpperCase()}
📝 *Detalhes:* ${dadosLead.detalhes || 'Nenhuma observação extra informada.'}
⏰ *Data/Hora:* ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}
━━━━━━━━━━━━━━━━━━━━━━━━━━
_Lead salvo no banco de dados e sincronizado no CRM._`;

      try {
        const sendAlertRes = await evolutionService.sendTextMessage(instanceName, cleanPhone, alertMessage);
        if (sendAlertRes && sendAlertRes.success !== false && !sendAlertRes.simulated && sendAlertRes.messageId) {
          await messageCache.setBotSent(sendAlertRes.messageId, 60);
          notifSent = true;
          dadosLead.alerta_enviado = true;
          dadosLead.notificado_em = new Date().toISOString();
          await query(
            `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2 AND tenant_id = $3`,
            [JSON.stringify(dadosLead), sessionId, tenantId]
          );
          console.log(`[AIEngine] Alerta de lead enviado com sucesso para a equipe (+${cleanPhone})!`);
        }
      } catch (alertErr) {
        console.warn(`[AIEngine] Falha ao enviar notificação para +${cleanPhone}:`, alertErr.message);
      }
    }

    let calendarSlots = null;
    const isSchedulingTenant = tenantInfo?.objetivo_funil === 'agendamento' || (!tenantInfo?.objetivo_funil && tenantInfo?.tipo_negocio !== 'produtos');
    if (has4Essential && isSchedulingTenant) {
      try {
        const svcHint = String(dadosLead.servico || '').toLowerCase();
        const isMaintHint = svcHint.includes('manuten') || svcHint.includes('repar') || svcHint.includes('consert');
        const syntheticMsg = isMaintHint ? 'manutenção' : 'nova instalação';
        const slotsRes = await this.executeGetSlotsTool({
          tenantId,
          sessionId,
          historyMessages: [{ role: 'user', content: syntheticMsg }],
          args: { skipQualificationGate: true }
        });
        if (slotsRes && slotsRes.success) {
          calendarSlots = {
            freeDays: slotsRes.freeDays || [],
            slots: slotsRes.slots || [],
            instruction: slotsRes.instruction
          };
        }
      } catch (slotErr) {
        console.warn('[AIEngine] Aviso ao pré-carregar slots após qualificação:', slotErr.message);
      }
    }

    return {
      success: true,
      message: has4Essential
        ? 'Lead qualificado com sucesso! Todos os 4 dados essenciais registrados no CRM.'
        : 'Dados parciais do lead salvos no CRM. Continue coletando os dados essenciais faltantes.',
      leadScore,
      has4Essential,
      notifSent,
      lead: dadosLead,
      ...(calendarSlots ? { calendarSlots } : {})
    };
  }

  /**
   * Verifica o gate de qualificação obrigatória da WarNat Tech (4 dados essenciais)
   */
  async checkWarNatQualificationGate({ tenantId, sessionId, skipQualificationGate = false }) {
    let isWarNatTech = false;
    try {
      const tenantRes = await query(`SELECT nome_empresa FROM tenants WHERE id = $1`, [tenantId]);
      isWarNatTech = isWarNatTechTenant(tenantId, tenantRes.rows[0]?.nome_empresa);

      if (isWarNatTech && sessionId && !skipQualificationGate) {
        const [sessRes, cfgRes] = await Promise.all([
          query(`SELECT dados_lead, remote_jid FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]),
          query(`SELECT pergunta_inicial_qualificacao, diretrizes_funil, politicas_comerciais, instrucoes_personalizadas, regras_agendamento FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId])
        ]);
        const dl = sessRes.rows[0]?.dados_lead || {};
        const aiCfgRow = cfgRes.rows[0] || {};
        const requiresFull = promptCompiler.aiConfigRequiresFullAddress(aiCfgRow);

        let profileRow = null;
        if (sessRes.rows[0]?.remote_jid && !promptCompiler.isLeadAddressSatisfied(dl, aiCfgRow)) {
          const profRes = await query(
            `SELECT endereco_completo FROM customer_profiles WHERE tenant_id = $1 AND remote_jid = $2`,
            [tenantId, sessRes.rows[0].remote_jid]
          );
          profileRow = profRes.rows[0] || null;
        }

        const hasLocation = promptCompiler.isLeadAddressSatisfied(dl, aiCfgRow, profileRow);
        const hasImovel = Boolean(dl.tipo_imovel && String(dl.tipo_imovel).trim());
        const hasPreocupacao = Boolean((dl.principal_preocupacao || dl.preocupacao) && String(dl.principal_preocupacao || dl.preocupacao).trim());
        const hasInvestimento = Boolean((dl.faixa_investimento || dl.investimento) && String(dl.faixa_investimento || dl.investimento).trim());

        if (!(hasLocation && hasImovel && hasPreocupacao && hasInvestimento)) {
          const missingFields = [];
          if (!hasLocation) {
            missingFields.push(requiresFull
              ? 'endereço completo (rua, número, bairro e cidade em BH ou RMBH)'
              : 'bairro/cidade em BH ou RMBH');
          }
          if (!hasImovel) missingFields.push('tipo de imóvel (casa, apartamento, comércio, condomínio ou escritório)');
          if (!hasPreocupacao) missingFields.push('principal preocupação (roubos, visão noturna, acesso pelo celular, pontos cegos)');
          if (!hasInvestimento) missingFields.push('faixa de investimento pretendida');
          return { blocked: true, isWarNatTech, missingFields };
        }
      }
    } catch (qualErr) {
      console.warn('[AIEngine] Aviso ao verificar qualificação:', qualErr.message);
    }
    return { blocked: false, isWarNatTech, missingFields: [] };
  }

  /**
   * Carrega regras únicas de calendário do tenant (dias permitidos, slots fixos, antecedência)
   */
  async getTenantScheduleRules(tenantId) {
    const cfgRes = await query(`SELECT regras_agendamento FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
    const aiCfg = cfgRes.rows[0]?.regras_agendamento || {};

    const configuredSlots = (Array.isArray(aiCfg.slots_agendamento) && aiCfg.slots_agendamento.length > 0)
      ? aiCfg.slots_agendamento
      : ((Array.isArray(aiCfg.slots_disponiveis) && aiCfg.slots_disponiveis.length > 0)
          ? aiCfg.slots_disponiveis
          : ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00']);

    const allowedDaysList = (Array.isArray(aiCfg.dias_atendimento) && aiCfg.dias_atendimento.length > 0)
      ? aiCfg.dias_atendimento
      : ((Array.isArray(aiCfg.dias) && aiCfg.dias.length > 0)
          ? aiCfg.dias
          : ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado']);

    const allowedIndices = allowedDaysList
      .map(k => DIA_KEY_TO_INDEX[String(k).toLowerCase().trim()])
      .filter(idx => idx !== undefined);

    const minHoursRaw = Number(aiCfg.antecedencia_minima_horas);
    const minLeadHours = Number.isFinite(minHoursRaw) && minHoursRaw >= 0 ? minHoursRaw : 2;
    const minLeadMs = minLeadHours * 60 * 60 * 1000;

    return {
      configuredSlots: configuredSlots.map(s => String(s).substring(0, 5)),
      allowedDaysList,
      allowedIndices,
      allowedDaysNames: allowedIndices.map(idx => DIAS_SEMANA_NOMES[idx]),
      minLeadMs
    };
  }

  /**
   * Carrega bloqueios e liberações ativos em agenda_bloqueios para o tenant
   */
  async getActiveScheduleLocks(tenantId, includeDateIso = null) {
    try {
      const params = [tenantId];
      let extraDateFilter = '';
      if (includeDateIso && /^\d{4}-\d{2}-\d{2}$/.test(includeDateIso)) {
        params.push(includeDateIso);
        extraDateFilter = ` OR data = $2`;
      }
      const panelLocksRes = await query(
        `SELECT id,
                TO_CHAR(data, 'YYYY-MM-DD') as data,
                TO_CHAR(data_fim, 'YYYY-MM-DD') as data_fim,
                horario,
                COALESCE(tipo_recorrencia, 'unica') as tipo_recorrencia,
                dia_semana,
                dias_semana,
                COALESCE(tipo_acao, 'bloquear') as tipo_acao,
                motivo 
         FROM agenda_bloqueios 
         WHERE tenant_id = $1
           AND (
             tipo_recorrencia = 'semanal'
             OR (tipo_recorrencia = 'intervalo' AND (data_fim >= CURRENT_DATE - INTERVAL '1 day' OR data_fim IS NULL))
             OR (data IS NOT NULL AND data >= CURRENT_DATE - INTERVAL '1 day')${extraDateFilter}
           )`,
        params
      );
      return panelLocksRes.rows || [];
    } catch (lockErr) {
      console.warn('[AIEngine] Aviso ao consultar agenda_bloqueios:', lockErr.message);
      return [];
    }
  }

  /**
   * Avalia os horários livres e eventuais bloqueios/compromissos de uma data específica
   */
  async evaluateDateAvailability({ tenantId, dateInfo, rules, activeLocks, normExcludeSlots = [] }) {
    const daySlug = DIAS_SEMANA_SLUGS[dateInfo.dayIndex];
    const dayLevelLock = resolveLockFromList(activeLocks, dateInfo.isoDate, daySlug, null);

    const hasAnySlotRelease = activeLocks.some(l => l.tipo_acao === 'liberar' && l.horario && (
      (l.tipo_recorrencia === 'intervalo' && l.data && dateInfo.isoDate >= l.data && (!l.data_fim || dateInfo.isoDate <= l.data_fim)) ||
      (l.tipo_recorrencia === 'semanal' && (l.dia_semana === daySlug || (Array.isArray(l.dias_semana) && l.dias_semana.includes(daySlug)))) ||
      ((!l.tipo_recorrencia || l.tipo_recorrencia === 'unica') && l.data === dateInfo.isoDate)
    ));

    if (dayLevelLock && dayLevelLock.tipo_acao === 'bloquear') {
      return { isDayOpen: false, blockReason: 'dia_bloqueado_painel', blockMotivo: dayLevelLock.motivo, freeSlots: [], occupiedSlots: [] };
    }

    const dayAllowed = rules.allowedIndices.includes(dateInfo.dayIndex) || (dayLevelLock && dayLevelLock.tipo_acao === 'liberar') || hasAnySlotRelease;
    if (!dayAllowed) {
      return { isDayOpen: false, blockReason: 'dia_nao_permitido', blockMotivo: null, freeSlots: [], occupiedSlots: [] };
    }

    const freeSlots = [];
    const occupiedSlots = [];
    let blockedSlotsCount = 0;

    for (const cleanTime of rules.configuredSlots) {
      const slotKey = `${dateInfo.isoDate} ${cleanTime}`;
      const slotLock = resolveLockFromList(activeLocks, dateInfo.isoDate, daySlug, cleanTime);

      if (!rules.allowedIndices.includes(dateInfo.dayIndex) && (!slotLock || slotLock.tipo_acao !== 'liberar')) {
        continue;
      }
      if (slotLock && slotLock.tipo_acao === 'bloquear') {
        blockedSlotsCount++;
        continue;
      }
      if (normExcludeSlots.includes(slotKey) || normExcludeSlots.includes(cleanTime)) {
        continue;
      }

      const slotTimestamp = new Date(`${dateInfo.isoDate}T${cleanTime}:00-03:00`);
      if (slotTimestamp.getTime() < Date.now() + rules.minLeadMs) {
        continue;
      }

      const busyCheck = await query(
        `SELECT id FROM appointments 
         WHERE tenant_id = $1 AND status = 'agendado'
           AND data_agendada > $2::timestamptz - INTERVAL '90 minutes'
           AND data_agendada < $2::timestamptz + INTERVAL '90 minutes'
         LIMIT 1`,
        [tenantId, slotTimestamp]
      );

      if (busyCheck.rowCount === 0) {
        freeSlots.push({
          date: dateInfo.isoDate,
          formattedBr: dateInfo.formattedBr,
          dayOfWeek: dateInfo.dayOfWeek,
          time: cleanTime,
          description: `${dateInfo.dayOfWeek} (${dateInfo.formattedBr}) às ${cleanTime}`
        });
      } else {
        occupiedSlots.push(cleanTime);
      }
    }

    const blockReason = freeSlots.length === 0
      ? (occupiedSlots.length > 0 ? 'data_ocupada_compromisso' : (blockedSlotsCount > 0 ? 'dia_bloqueado_painel' : 'horario_passado'))
      : null;

    return { isDayOpen: true, blockReason, blockMotivo: null, freeSlots, occupiedSlots };
  }

  /**
   * Gera um retrato exato dos próximos N dias do calendário do sistema no banco de dados (Horário de Brasília)
   * em uma única consulta de agendamentos para eliminar confusão de dia da semana x data pela IA.
   */
  async getCalendarSnapshot(tenantId, daysAhead = 30) {
    try {
      const todayBrIso = getTodaySaoPauloIso();
      const startTs = new Date(`${todayBrIso}T00:00:00-03:00`);
      const endTs = new Date(startTs.getTime() + (daysAhead + 2) * 86400000);

      const [rules, activeLocks, apptsRes] = await Promise.all([
        this.getTenantScheduleRules(tenantId),
        this.getActiveScheduleLocks(tenantId),
        query(
          `SELECT data_agendada FROM appointments
           WHERE tenant_id = $1 AND status = 'agendado'
             AND data_agendada >= $2::timestamptz AND data_agendada <= $3::timestamptz`,
          [tenantId, startTs, endTs]
        )
      ]);

      const bookedTimestamps = (apptsRes.rows || [])
        .map(r => new Date(r.data_agendada).getTime())
        .filter(t => Number.isFinite(t));

      const effectiveOpenDaysNames = [];
      const blockedWeeklyDaysNames = [];
      for (let idx = 0; idx < 7; idx++) {
        const slug = DIAS_SEMANA_SLUGS[idx];
        const weeklyLock = resolveLockFromList(activeLocks, '9999-12-31', slug, null);
        const hasWeeklyBlock = weeklyLock && weeklyLock.tipo_recorrencia === 'semanal' && !weeklyLock.horario && weeklyLock.tipo_acao === 'bloquear';
        const hasWeeklyRelease = activeLocks.some(l => l.tipo_recorrencia === 'semanal' && l.tipo_acao === 'liberar' && (l.dia_semana === slug || parseDiasSemana(l.dias_semana).includes(slug)));
        if (hasWeeklyBlock && !hasWeeklyRelease) {
          blockedWeeklyDaysNames.push(DIAS_SEMANA_NOMES[idx]);
        } else if (rules.allowedIndices.includes(idx) || hasWeeklyRelease) {
          effectiveOpenDaysNames.push(DIAS_SEMANA_NOMES[idx]);
        }
      }

      const cursor = parseLocalDate(todayBrIso);
      const days = [];
      const overlapWindowMs = 90 * 60 * 1000;

      for (let i = 0; i < daysAhead; i++) {
        const info = getDayOfWeekInfo(cursor);
        const daySlug = DIAS_SEMANA_SLUGS[info.dayIndex];
        const dayLevelLock = resolveLockFromList(activeLocks, info.isoDate, daySlug, null);

        const hasAnySlotRelease = activeLocks.some(l => l.tipo_acao === 'liberar' && l.horario && (
          (l.tipo_recorrencia === 'intervalo' && l.data && info.isoDate >= l.data && (!l.data_fim || info.isoDate <= l.data_fim)) ||
          (l.tipo_recorrencia === 'semanal' && (l.dia_semana === daySlug || parseDiasSemana(l.dias_semana).includes(daySlug))) ||
          ((!l.tipo_recorrencia || l.tipo_recorrencia === 'unica') && l.data === info.isoDate)
        ));

        if (dayLevelLock && dayLevelLock.tipo_acao === 'bloquear') {
          days.push({
            date: info.isoDate,
            formattedBr: info.formattedBr,
            formattedFullBr: info.formattedFullBr,
            dayOfWeek: info.dayOfWeek,
            isDayOpen: false,
            blockReason: 'dia_bloqueado_painel',
            blockMotivo: dayLevelLock.motivo,
            freeTimes: [],
            occupiedTimes: []
          });
        } else if (!(rules.allowedIndices.includes(info.dayIndex) || (dayLevelLock && dayLevelLock.tipo_acao === 'liberar') || hasAnySlotRelease)) {
          days.push({
            date: info.isoDate,
            formattedBr: info.formattedBr,
            formattedFullBr: info.formattedFullBr,
            dayOfWeek: info.dayOfWeek,
            isDayOpen: false,
            blockReason: 'dia_nao_permitido',
            blockMotivo: null,
            freeTimes: [],
            occupiedTimes: []
          });
        } else {
          const freeTimes = [];
          const occupiedTimes = [];
          let blockedSlotsCount = 0;

          for (const cleanTime of rules.configuredSlots) {
            const slotLock = resolveLockFromList(activeLocks, info.isoDate, daySlug, cleanTime);
            if (!rules.allowedIndices.includes(info.dayIndex) && (!slotLock || slotLock.tipo_acao !== 'liberar')) {
              continue;
            }
            if (slotLock && slotLock.tipo_acao === 'bloquear') {
              blockedSlotsCount++;
              continue;
            }
            const slotTs = new Date(`${info.isoDate}T${cleanTime}:00-03:00`).getTime();
            if (slotTs < Date.now() + rules.minLeadMs) {
              continue;
            }
            const hasConflict = bookedTimestamps.some(bt => Math.abs(bt - slotTs) < overlapWindowMs);
            if (hasConflict) {
              occupiedTimes.push(cleanTime);
            } else {
              freeTimes.push(cleanTime);
            }
          }

          const blockReason = freeTimes.length === 0
            ? (occupiedTimes.length > 0 ? 'data_ocupada_compromisso' : (blockedSlotsCount > 0 ? 'dia_bloqueado_painel' : 'horario_passado'))
            : null;

          days.push({
            date: info.isoDate,
            formattedBr: info.formattedBr,
            formattedFullBr: info.formattedFullBr,
            dayOfWeek: info.dayOfWeek,
            isDayOpen: true,
            blockReason,
            blockMotivo: null,
            freeTimes,
            occupiedTimes
          });
        }

        cursor.setDate(cursor.getDate() + 1);
      }

      return {
        todayBrIso,
        effectiveOpenDaysNames,
        blockedWeeklyDaysNames,
        days
      };
    } catch (err) {
      console.warn('[AIEngine] Aviso ao gerar snapshot do calendário:', err.message);
      return null;
    }
  }

  /**
   * Executa Tool: get_available_calendar_slots
   */
  async executeGetSlotsTool({ tenantId, sessionId, historyMessages = [], args = {} }) {
    let { fromDate = null, excludeSlots = [], excludeDates = [] } = args;

    if (!Array.isArray(excludeDates)) {
      excludeDates = excludeDates ? [excludeDates] : [];
    }
    if (!Array.isArray(excludeSlots)) {
      excludeSlots = excludeSlots ? [excludeSlots] : [];
    }

    // Regra Fundamental: Verificar se o cliente já identificou se é Nova Instalação ou Manutenção
    const allUserText = historyMessages
      .filter(m => m.role === 'user')
      .map(m => m.content.toLowerCase())
      .join(' ');

    const allAssistantText = historyMessages
      .filter(m => m.role === 'assistant')
      .map(m => m.content.toLowerCase())
      .join(' ');

    const isClearlyNew = allUserText.includes('nova instala') || allUserText.includes('instalar do zero') || allUserText.includes('câmeras novas') || allUserText.includes('não tenho câmera') || allUserText.includes('nao tenho camera') || allUserText.includes('instalação nova') || allUserText.includes('projeto novo') || allUserText.includes('quero instalar') || allAssistantText.includes('nova instalação') || allAssistantText.includes('nova instalacao');
    const isClearlyMaintenance = allUserText.includes('manuten') || allUserText.includes('consert') || allUserText.includes('repar') || allUserText.includes('parou de') || allUserText.includes('câmera queim') || allUserText.includes('arrumar') || allUserText.includes('já tenho câmera') || allUserText.includes('ja tenho') || allAssistantText.includes('manutenção') || allAssistantText.includes('manutencao');

    if (!args?.skipServiceCheck && !isClearlyNew && !isClearlyMaintenance) {
      console.log('[AIEngine] Bloqueio get_available_calendar_slots: cliente ainda não especificou se é Nova Instalação ou Manutenção.');
      return {
        success: false,
        requiresQualification: true,
        instruction: 'O cliente ainda NÃO esclareceu se a visita técnica é para NOVA INSTALAÇÃO ou MANUTENÇÃO. NÃO passe horários e NÃO fale de gratuidade! Pergunte primeiro exatamente: "Opa! Com certeza, realizamos sim. Só para eu te orientar certinho: a visita técnica seria para uma *nova instalação* de câmeras ou para *manutenção / conserto* de câmeras que você já tem no local?"'
      };
    }

    // Regra Crítica WarNat Tech: Bloquear consulta de agenda se os 4 dados de qualificação não foram coletados
    const qualGate = await this.checkWarNatQualificationGate({
      tenantId,
      sessionId,
      skipQualificationGate: Boolean(args?.skipQualificationGate)
    });
    const isWarNatTech = qualGate.isWarNatTech;
    if (qualGate.blocked) {
      console.log(`[AIEngine] Bloqueio get_available_calendar_slots: dados pendentes na WarNat Tech (${qualGate.missingFields.join(', ')}).`);
      return {
        success: false,
        requiresQualification: true,
        missingFields: qualGate.missingFields,
        instruction: `ATENÇÃO CRÍTICA WARNAT TECH: Agenda BLOQUEADA porque faltam os dados essenciais de qualificação (${qualGate.missingFields.join('; ')}). NÃO passe horários ainda! Pergunte UMA informação por vez (sem repetir o que já foi respondido) e salve com "salvar_lead_qualificado".`
      };
    }

    // 1. Extrai todas as datas previamente sugeridas pelo assistente no histórico da conversa
    const previouslyOfferedDates = [];
    for (const msg of historyMessages) {
      if (msg.role === 'assistant' && msg.content) {
        const found = extractDatesFromText(msg.content);
        for (const f of found) {
          if (!previouslyOfferedDates.includes(f)) previouslyOfferedDates.push(f);
        }
      }
    }

    // 2. Analisa as mensagens recentes do cliente para detectar se pediu outro dia / recusou a data anterior
    const recentUserMsgs = historyMessages
      .filter(m => m.role === 'user')
      .slice(-2)
      .map(m => m.content || '')
      .join(' ');

    const isAskingAnotherDate = ANOTHER_DATE_INTENTS.some(regex => regex.test(recentUserMsgs));
    const userMentionedDates = extractDatesFromText(recentUserMsgs);

    if (isAskingAnotherDate || excludeDates.length > 0) {
      for (const d of previouslyOfferedDates) {
        if (!excludeDates.includes(d)) excludeDates.push(d);
      }
      for (const d of userMentionedDates) {
        if (!excludeDates.includes(d)) excludeDates.push(d);
      }

      if (!fromDate && excludeDates.length > 0) {
        const sortedDates = [...excludeDates].sort();
        const latestDateStr = sortedDates[sortedDates.length - 1];
        const latestDate = parseLocalDate(latestDateStr);
        latestDate.setDate(latestDate.getDate() + 1);
        fromDate = getDayOfWeekInfo(latestDate).isoDate;
      }
    }

    if (!isAskingAnotherDate && userMentionedDates.length > 0 && !fromDate) {
      fromDate = userMentionedDates[0];
    }

    if ((recentUserMsgs.toLowerCase().includes('mês que vem') || recentUserMsgs.toLowerCase().includes('mes que vem') || recentUserMsgs.toLowerCase().includes('próximo mês') || recentUserMsgs.toLowerCase().includes('proximo mes')) && !fromDate) {
      const now = new Date();
      const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1, 12, 0, 0);
      fromDate = getDayOfWeekInfo(nextMonth).isoDate;
    }

    // 3. Lê bloqueios/liberações e regras de calendário do tenant
    const [activeLocks, rules] = await Promise.all([
      this.getActiveScheduleLocks(tenantId),
      this.getTenantScheduleRules(tenantId)
    ]);

    const normExcludeDates = (excludeDates || []).map(d => String(d).trim());
    const normExcludeSlots = (excludeSlots || []).map(s => String(s).trim());

    const todayBrIso = getTodaySaoPauloIso();
    let cursorDate;
    if (fromDate) {
      const parsedFrom = parseLocalDate(fromDate);
      const fromIso = getDayOfWeekInfo(parsedFrom).isoDate;
      cursorDate = fromIso < todayBrIso ? parseLocalDate(todayBrIso) : parsedFrom;
    } else if (/\bhoje\b/i.test(recentUserMsgs)) {
      cursorDate = parseLocalDate(todayBrIso);
    } else {
      cursorDate = parseLocalDate(todayBrIso);
      cursorDate.setDate(cursorDate.getDate() + 1);
    }

    const requestedDateIso = (!isAskingAnotherDate && fromDate) ? getDayOfWeekInfo(parseLocalDate(fromDate)).isoDate : null;
    let requestedDateStatus = null;

    const freeSlots = [];
    const freeDays = [];
    let daysChecked = 0;

    // Garante sempre até 2 dias livres com até 2 horários livres por dia (mantendo slots[0..1] retrocompatíveis)
    while ((freeSlots.length < 2 || freeDays.length < 2) && daysChecked < 60) {
      const info = getDayOfWeekInfo(cursorDate);
      const isDayManuallyExcluded = normExcludeDates.some(ex => ex === info.isoDate || ex === info.formattedBr || info.isoDate.endsWith(ex));

      if (!isDayManuallyExcluded) {
        const dayEval = await this.evaluateDateAvailability({
          tenantId,
          dateInfo: info,
          rules,
          activeLocks,
          normExcludeSlots
        });

        if (requestedDateIso && info.isoDate === requestedDateIso && dayEval.freeSlots.length === 0) {
          requestedDateStatus = {
            date: info.isoDate,
            formattedBr: info.formattedBr,
            dayOfWeek: info.dayOfWeek,
            available: false,
            reason: dayEval.blockReason || 'data_ocupada_compromisso',
            message: `Na data ${info.dayOfWeek} (${info.formattedBr}) não temos disponibilidade.`
          };
        }

        if (dayEval.freeSlots.length > 0) {
          for (const slot of dayEval.freeSlots) {
            if (freeSlots.length < 2) {
              freeSlots.push(slot);
            }
          }
          if (freeDays.length < 2) {
            const topTwoForDay = dayEval.freeSlots.slice(0, 2);
            freeDays.push({
              date: info.isoDate,
              formattedBr: info.formattedBr,
              dayOfWeek: info.dayOfWeek,
              times: topTwoForDay.map(s => s.time),
              allFreeTimes: dayEval.freeSlots.map(s => s.time),
              slots: topTwoForDay,
              description: `${info.dayOfWeek} (${info.formattedBr}) às ${topTwoForDay.map(s => s.time).join(' ou ')}`
            });
          }
        }
      }

      cursorDate.setDate(cursorDate.getDate() + 1);
      daysChecked++;
    }

    const daysSummaryText = freeDays.map(d => d.description).join(' | ');
    let instructionMsg;
    if (requestedDateStatus) {
      instructionMsg = `ATENÇÃO: Na data solicitada (${requestedDateStatus.dayOfWeek}, ${requestedDateStatus.formattedBr}) não temos disponibilidade. NUNCA diga ao cliente que a data está "bloqueada" ou "travada" — informe educadamente que na data ou horário em questão não temos disponibilidade e sugira SEMPRE DUAS opções de dias e horários livres reais conforme \`freeDays\`: ${daysSummaryText}.`;
    } else if (isAskingAnotherDate) {
      instructionMsg = `O cliente pediu outra data ou não pode na data anterior. NUNCA insista nem repita a data já recusada! Apresente com simpatia DUAS novas opções de dias e horários livres do calendário conforme \`freeDays\`: ${daysSummaryText}.`;
    } else if (isClearlyMaintenance) {
      instructionMsg = `Atenção obrigatória para MANUTENÇÃO: informe com clareza a taxa de visita técnica de R$ 140,00 e que esse valor é 100% aproveitado e abatido no conserto. Ofereça SEMPRE DUAS opções de dias e horários livres reais do calendário conforme \`freeDays\`: ${daysSummaryText}.`;
    } else if (isWarNatTech) {
      instructionMsg = `Para NOVA INSTALAÇÃO na WarNat Tech: deixe 100% claro que JAMAIS instalamos no mesmo dia — primeiro fazemos a visita técnica gratuita e sem compromisso para avaliação e orçamento, e somente após a aprovação do cliente para o orçamento marcamos a instalação! Em seguida, apresente SEMPRE DUAS opções de dias livres e horários livres reais para a VISITA TÉCNICA conforme \`freeDays\`: ${daysSummaryText}.`;
    } else {
      instructionMsg = `Para NOVA INSTALAÇÃO: informe que a visita técnica de avaliação de pontos cegos e cabeamento é 100% gratuita e sem compromisso. Apresente SEMPRE DUAS opções de dias e horários livres reais do calendário conforme \`freeDays\`: ${daysSummaryText}.`;
    }

    return {
      success: true,
      totalFound: freeSlots.length,
      totalFreeDays: freeDays.length,
      requestedDateStatus,
      instruction: instructionMsg,
      slots: freeSlots,
      freeDays,
      resolvedArgs: {
        fromDate,
        excludeDates: Array.from(new Set(normExcludeDates)),
        excludeSlots: normExcludeSlots
      }
    };
  }

  /**
   * Consulta bloqueios ou liberações aplicáveis a uma data e horário (pontual, intervalo ou recorrente semanal)
   */
  async getMatchingScheduleLock(tenantId, cleanDate, cleanTime = null) {
    try {
      const dayIndex = new Date(`${cleanDate}T12:00:00-03:00`).getDay();
      const daySlug = DIAS_SEMANA_SLUGS[dayIndex] || 'sabado';
      const activeLocks = await this.getActiveScheduleLocks(tenantId, cleanDate);
      return resolveLockFromList(activeLocks, cleanDate, daySlug, cleanTime);
    } catch (err) {
      console.warn('[AIEngine] Erro ao consultar bloqueio na agenda:', err.message);
      return null;
    }
  }

  /**
   * Executa Tool: check_specific_slot_availability
   */
  async executeCheckSlotTool({ tenantId, sessionId = null, date, time = null, historyMessages = [], args = {} }) {
    const qualGate = await this.checkWarNatQualificationGate({
      tenantId,
      sessionId,
      skipQualificationGate: Boolean(args?.skipQualificationGate)
    });
    if (qualGate.blocked) {
      return {
        available: false,
        requiresQualification: true,
        missingFields: qualGate.missingFields,
        instruction: `ATENÇÃO CRÍTICA WARNAT TECH: Agenda BLOQUEADA porque faltam os dados essenciais de qualificação (${qualGate.missingFields.join('; ')}). Colete uma informação por vez antes de consultar a agenda.`
      };
    }

    const info = getDayOfWeekInfo(date);
    const [rules, activeLocks] = await Promise.all([
      this.getTenantScheduleRules(tenantId),
      this.getActiveScheduleLocks(tenantId)
    ]);

    const dayEval = await this.evaluateDateAvailability({
      tenantId,
      dateInfo: info,
      rules,
      activeLocks
    });

    const baseHistory = historyMessages.length > 0 ? historyMessages : [{ role: 'user', content: 'nova instalação' }];

    // Caso 1: Cliente sugeriu apenas a DATA (sem horário específico)
    if (!time || !String(time).trim()) {
      const nextSlots = await this.executeGetSlotsTool({
        tenantId,
        sessionId,
        historyMessages: baseHistory,
        args: { excludeDates: [info.isoDate], skipQualificationGate: true, skipServiceCheck: true }
      });

      if (dayEval.freeSlots.length > 0) {
        const dayTimes = dayEval.freeSlots.slice(0, 2).map(s => s.time);
        const secondFreeDay = (nextSlots.freeDays || [])[0] || null;
        return {
          available: true,
          date: info.isoDate,
          dayOfWeek: info.dayOfWeek,
          formattedBr: `${info.formattedBr} (${info.dayOfWeek})`,
          slots: dayEval.freeSlots.slice(0, 2),
          availableTimesOnDate: dayEval.freeSlots.map(s => s.time),
          suggestedFreeDays: [
            {
              date: info.isoDate,
              formattedBr: info.formattedBr,
              dayOfWeek: info.dayOfWeek,
              times: dayTimes,
              description: `${info.dayOfWeek} (${info.formattedBr}) às ${dayTimes.join(' ou ')}`
            },
            ...(secondFreeDay ? [secondFreeDay] : [])
          ],
          suggestedSlots: nextSlots.slots || [],
          message: `A data ${info.dayOfWeek} (${info.formattedBr}) está LIVRE com horários disponíveis: ${dayTimes.join(' ou ')}.`,
          instruction: `A data solicitada (${info.dayOfWeek}, ${info.formattedBr}) está LIVRE no sistema! Ofereça os horários livres desse dia (${dayTimes.join(' ou ')})${secondFreeDay ? ` e, se quiser dar uma segunda opção de dia livre, mencione também ${secondFreeDay.description}` : ''}. Assim que o cliente escolher o horário (e confirmar nome e endereço), chame "book_appointment".`
        };
      }

      const altText = (nextSlots.freeDays || []).map(d => d.description).join(' | ');
      return {
        available: false,
        date: info.isoDate,
        dayOfWeek: info.dayOfWeek,
        formattedBr: info.formattedBr,
        reason: dayEval.blockReason || 'data_ocupada_compromisso',
        message: `Na data ${info.dayOfWeek} (${info.formattedBr}) não temos disponibilidade.`,
        suggestedSlots: nextSlots.slots || [],
        suggestedFreeDays: nextSlots.freeDays || [],
        instruction: `ATENÇÃO: Na data solicitada (${info.dayOfWeek}, ${info.formattedBr}) não temos disponibilidade! NUNCA diga ao cliente que a data está "bloqueada" ou "travada". Informe com simpatia que na data em questão não temos disponibilidade e sugira outras duas opções de dias e horários livres: ${altText}.`
      };
    }

    // Caso 2: Cliente sugeriu DATA + HORÁRIO específico
    const cleanTime = String(time).trim().substring(0, 5);
    const slotTimestamp = new Date(`${info.isoDate}T${cleanTime}:00-03:00`);
    const lock = await this.getMatchingScheduleLock(tenantId, info.isoDate, cleanTime);

    let unavailableReason = null;
    let unavailableMotivo = null;
    if (lock && lock.tipo_acao === 'bloquear') {
      unavailableReason = lock.horario ? 'horario_bloqueado_painel' : 'dia_bloqueado_painel';
      unavailableMotivo = lock.motivo;
    } else if (!rules.allowedIndices.includes(info.dayIndex)) {
      const hasRelease = lock && lock.tipo_acao === 'liberar';
      if (!hasRelease) {
        unavailableReason = 'dia_nao_permitido';
      }
    }

    if (!unavailableReason && slotTimestamp.getTime() < Date.now() + rules.minLeadMs) {
      unavailableReason = 'horario_passado';
    }

    if (!unavailableReason) {
      const busyCheck = await query(
        `SELECT id, servico FROM appointments 
         WHERE tenant_id = $1 AND status = 'agendado'
           AND data_agendada > $2::timestamptz - INTERVAL '90 minutes'
           AND data_agendada < $2::timestamptz + INTERVAL '90 minutes'
         LIMIT 1`,
        [tenantId, slotTimestamp]
      );
      if (busyCheck.rowCount > 0) {
        unavailableReason = 'horario_ocupado';
      }
    }

    if (unavailableReason) {
      const sameDayFree = dayEval.freeSlots.filter(s => s.time !== cleanTime).slice(0, 2);
      const nextSlots = await this.executeGetSlotsTool({
        tenantId,
        sessionId,
        historyMessages: baseHistory,
        args: {
          excludeDates: sameDayFree.length === 0 ? [info.isoDate] : [],
          excludeSlots: [`${info.isoDate} ${cleanTime}`],
          skipQualificationGate: true,
          skipServiceCheck: true
        }
      });

      const suggestedFreeDays = nextSlots.freeDays || [];
      const altText = suggestedFreeDays.map(d => d.description).join(' | ');
      const sameDayText = sameDayFree.length > 0 ? `No mesmo dia ainda há horário livre (${sameDayFree.map(s => s.time).join(' ou ')}). ` : '';

      return {
        available: false,
        date: info.isoDate,
        dayOfWeek: info.dayOfWeek,
        formattedBr: info.formattedBr,
        time: cleanTime,
        reason: unavailableReason,
        motivo: unavailableMotivo,
        allowedDays: rules.allowedDaysNames,
        message: `Na data ${info.dayOfWeek} (${info.formattedBr}) às ${cleanTime} não temos disponibilidade.`,
        sameDayFreeSlots: sameDayFree,
        suggestedSlots: nextSlots.slots || [],
        suggestedFreeDays,
        instruction: `ATENÇÃO: Na data/horário solicitado (${info.dayOfWeek}, ${info.formattedBr} às ${cleanTime}) não temos disponibilidade! NUNCA diga que está "bloqueado" ou "travado". Informe com educação que nessa data ou horário não temos disponibilidade. ${sameDayText}Sugira imediatamente outras duas opções de datas e horários livres reais: ${altText}.`
      };
    }

    return {
      available: true,
      date: info.isoDate,
      dayOfWeek: info.dayOfWeek,
      formattedBr: `${info.formattedBr} (${info.dayOfWeek})`,
      time: cleanTime,
      message: `Horário das ${cleanTime} de ${info.dayOfWeek} (${info.formattedBr}) confirmado como 100% LIVRE.`
    };
  }

  /**
   * Valida exclusivamente para o tenant WarNat Tech a regra:
   * JAMAIS instalamos no mesmo dia. Primeiro fazemos uma visita técnica;
   * somente após a aprovação do orçamento pelo cliente marcamos a instalação.
   */
  async validateWarNatTechInstallationPolicy({ tenantId, sessionId, remoteJid, cleanDate, appointmentType, notes = '', historyMessages = [] }) {
    if (appointmentType !== 'INSTALACAO_CFTV') return { allowed: true };

    const tenantRes = await query(`SELECT nome_empresa FROM tenants WHERE id = $1`, [tenantId]);
    if (!isWarNatTechTenant(tenantId, tenantRes.rows[0]?.nome_empresa)) {
      return { allowed: true };
    }

    const todayBr = getDayOfWeekInfo(new Date()).isoDate;
    if (cleanDate === todayBr) {
      return {
        allowed: false,
        error: 'instalacao_mesmo_dia_proibida',
        message: 'Na WarNat Tech jamais realizamos instalação no mesmo dia. Primeiro fazemos uma visita técnica de avaliação e orçamento; somente após a aprovação do orçamento marcamos a instalação.'
      };
    }

    const priorVisitRes = await query(
      `SELECT id, TO_CHAR(data_agendada AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') as visit_date
       FROM appointments
       WHERE tenant_id = $1 AND remote_jid = $2
         AND COALESCE(tipo_agendamento, 'VISITA_TECNICA') = 'VISITA_TECNICA'
         AND status != 'cancelado'
       ORDER BY data_agendada DESC LIMIT 5`,
      [tenantId, remoteJid]
    );
    const priorVisits = priorVisitRes.rows || [];

    if (priorVisits.some(v => v.visit_date === cleanDate)) {
      return {
        allowed: false,
        error: 'instalacao_mesmo_dia_proibida',
        message: 'Na WarNat Tech jamais instalamos no mesmo dia da visita técnica. Primeiro fazemos a visita técnica e, após a aprovação do cliente para o orçamento, marcamos a instalação em outra data.'
      };
    }

    let etapaFunil = 'novo';
    if (sessionId) {
      const sessRes = await query(`SELECT etapa_funil FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
      etapaFunil = sessRes.rows[0]?.etapa_funil || 'novo';
    }

    let hasApprovedProposal = false;
    if (sessionId) {
      const propRes = await query(
        `SELECT id FROM crm_proposals WHERE tenant_id = $1 AND session_id = $2 AND status = 'aprovada' LIMIT 1`,
        [tenantId, sessionId]
      );
      hasApprovedProposal = propRes.rowCount > 0;
    }

    const approvedStages = ['ganho', 'instalacao', 'validacao', 'pos_venda'];
    const historyText = (historyMessages || []).map(m => m?.content || '').join(' ');
    const hasBudgetApprovalText = /\b(aprovo|aprovado|aprovei|fechado|pode instalar|orçamento aprovado|orcamento aprovado)\b/i.test(`${notes} ${historyText}`);
    const hasApprovedBudget = hasApprovedProposal || approvedStages.includes(etapaFunil) || hasBudgetApprovalText;

    if (priorVisits.length === 0 && !hasApprovedProposal && !approvedStages.includes(etapaFunil)) {
      return {
        allowed: false,
        error: 'visita_tecnica_previa_obrigatoria',
        message: 'Na WarNat Tech jamais instalamos no mesmo dia nem direto sem avaliação prévia: primeiro fazemos a visita técnica no local e, somente após você aprovar o orçamento, marcamos a instalação.'
      };
    }

    if (!hasApprovedBudget) {
      return {
        allowed: false,
        error: 'aprovacao_orcamento_obrigatoria',
        message: 'Na WarNat Tech, após a visita técnica é obrigatório aguardar a aprovação do orçamento pelo cliente antes de marcar a instalação.'
      };
    }

    return { allowed: true };
  }

  /**
   * Executa Tool: book_appointment
   */
  async executeBookAppointmentTool({ tenantId, sessionId, remoteJid, pushName, historyMessages = [], args }) {
    const { date, time, clientName, address = 'Endereço a confirmar', appointmentType = 'VISITA_TECNICA', serviceType, notes = '' } = args;

    let resolvedAddress = (address && address !== 'Endereço a confirmar') ? String(address).trim() : '';
    if (!resolvedAddress && sessionId) {
      try {
        const sAddrRes = await query(`SELECT dados_lead FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
        const dl = sAddrRes.rows[0]?.dados_lead || {};
        resolvedAddress = String(dl.endereco_completo || dl.bairro_cidade || '').trim();
      } catch (e) {}
    }
    if (!resolvedAddress) resolvedAddress = 'Endereço a confirmar';

    const info = getDayOfWeekInfo(date);
    const cleanDate = info.isoDate;
    const cleanTime = (time || '08:00').substring(0, 5);
    const apptDate = new Date(`${cleanDate}T${cleanTime}:00-03:00`);

    const finalClientName = (clientName && clientName !== 'Cliente') ? clientName : (pushName || 'Cliente WhatsApp');
    const finalServiceType = serviceType || (appointmentType === 'INSTALACAO_CFTV' ? 'Instalação de Câmeras de Segurança' : 'Visita Técnica Gratuita');

    // -1.5. Trava de consistência Dia da Semana x Data (impede a IA de agendar Sábado dizendo que é Terça)
    const lastUserMessageObj = [...(historyMessages || [])].reverse().find(m => m && m.role === 'user' && m.content);
    if (lastUserMessageObj) {
      const uLower = String(lastUserMessageObj.content).toLowerCase();
      const explicitDatesInMsg = extractDatesFromText(lastUserMessageObj.content);
      const weekdayChecks = [
        { idx: 0, name: 'Domingo', re: /\bdomingo\b/i },
        { idx: 1, name: 'Segunda-feira', re: /\bsegunda(?:-feira)?\b/i },
        { idx: 2, name: 'Terça-feira', re: /\bter[çc]a(?:-feira)?\b/i },
        { idx: 3, name: 'Quarta-feira', re: /\bquarta(?:-feira)?\b/i },
        { idx: 4, name: 'Quinta-feira', re: /\bquinta(?:-feira)?\b/i },
        { idx: 5, name: 'Sexta-feira', re: /\bsexta(?:-feira)?\b/i },
        { idx: 6, name: 'Sábado', re: /\bs[aá]bado\b/i }
      ];
      const namedWeekdays = weekdayChecks.filter(w => w.re.test(uLower));
      if (namedWeekdays.length === 1 && explicitDatesInMsg.length === 0 && info.dayIndex !== namedWeekdays[0].idx) {
        console.warn(`[AIEngine] Bloqueio book_appointment (dia_semana_divergente): cliente pediu "${namedWeekdays[0].name}" mas IA tentou agendar ${cleanDate} (${info.dayOfWeek}).`);
        const curW = parseLocalDate(getTodaySaoPauloIso());
        curW.setDate(curW.getDate() + 1);
        for (let st = 0; st < 14; st++) {
          if (curW.getDay() === namedWeekdays[0].idx) break;
          curW.setDate(curW.getDate() + 1);
        }
        const targetWeekdayIso = getDayOfWeekInfo(curW).isoDate;
        const nextSlots = await this.executeGetSlotsTool({
          tenantId,
          sessionId,
          historyMessages: historyMessages.length > 0 ? historyMessages : [{ role: 'user', content: 'nova instalação' }],
          args: { fromDate: targetWeekdayIso, skipQualificationGate: true, skipServiceCheck: true }
        });
        return {
          success: false,
          error: 'dia_semana_divergente',
          date: cleanDate,
          actualDayOfWeek: info.dayOfWeek,
          requestedWeekday: namedWeekdays[0].name,
          suggestedSlots: nextSlots.slots || [],
          suggestedFreeDays: nextSlots.freeDays || [],
          message: `A data ${info.formattedBr} é ${info.dayOfWeek}, não ${namedWeekdays[0].name}. O agendamento não foi gravado.`,
          instruction: `ERRO DE CALENDÁRIO BLOQUEADO PELO SISTEMA: você tentou marcar em ${info.formattedBr}, que cai em *${info.dayOfWeek}*, enquanto o cliente pediu *${namedWeekdays[0].name}*! NÃO confirme ${info.formattedBr} como ${namedWeekdays[0].name}. Consulte o calendário oficial, informe se em ${namedWeekdays[0].name} não temos disponibilidade (sem dizer "bloqueado") e ofereça as opções reais de \`suggestedFreeDays\`.`
        };
      }
    }

    // -1. Regra Exclusiva WarNat Tech: Jamais instalar no mesmo dia; exige Visita Técnica prévia e aprovação do orçamento
    const installCheck = await this.validateWarNatTechInstallationPolicy({
      tenantId,
      sessionId,
      remoteJid,
      cleanDate,
      appointmentType,
      notes,
      historyMessages
    });
    if (!installCheck.allowed) {
      console.warn(`[AIEngine] Bloqueio book_appointment (${installCheck.error}) na WarNat Tech para ${remoteJid} (${cleanDate}).`);
      const nextSlots = await this.executeGetSlotsTool({
        tenantId,
        sessionId,
        historyMessages: historyMessages.length > 0 ? historyMessages : [{ role: 'user', content: 'nova instalação' }],
        args: { skipQualificationGate: true }
      });
      return {
        success: false,
        error: installCheck.error,
        date: cleanDate,
        dayOfWeek: info.dayOfWeek,
        time: cleanTime,
        message: installCheck.message,
        suggestedSlots: nextSlots.slots || [],
        instruction: `${installCheck.message} Explique isso com total clareza e simpatia ao cliente e, se ainda não houver visita técnica agendada, ofereça os horários livres de suggestedSlots para a *Visita Técnica*!`
      };
    }

    // 0. Trava de Bloqueio Manual / Regras de Recorrência pelo Painel
    try {
      const lock = await this.getMatchingScheduleLock(tenantId, cleanDate, cleanTime);

      if (lock && lock.tipo_acao === 'bloquear') {
        console.warn(`[AIEngine] Bloqueio book_appointment: ${cleanDate} ${cleanTime} bloqueado pelo painel (${lock.motivo}).`);
        const nextSlots = await this.executeGetSlotsTool({
          tenantId,
          sessionId,
          historyMessages: historyMessages.length > 0 ? historyMessages : [{ role: 'user', content: 'nova instalação' }],
          args: {
            excludeDates: lock.horario ? [] : [cleanDate],
            excludeSlots: lock.horario ? [`${cleanDate} ${cleanTime}`] : [],
            skipQualificationGate: true,
            skipServiceCheck: true
          }
        });
        const altText = (nextSlots.freeDays || []).map(d => d.description).join(' | ');

        return {
          success: false,
          error: lock.horario ? 'horario_bloqueado_painel' : 'dia_bloqueado_painel',
          motivo: lock.motivo,
          date: cleanDate,
          dayOfWeek: info.dayOfWeek,
          time: cleanTime,
          message: lock.horario
            ? `Na data ${info.dayOfWeek} (${info.formattedBr}) às ${cleanTime} não temos disponibilidade.`
            : `Na data ${info.dayOfWeek} (${info.formattedBr}) não temos disponibilidade.`,
          suggestedSlots: nextSlots.slots || [],
          suggestedFreeDays: nextSlots.freeDays || [],
          instruction: `Atenção: O agendamento não pôde ser concluído porque na data ou horário em questão não temos disponibilidade. NUNCA diga ao cliente que está "bloqueado" ou "travado"! Informe educadamente que nessa data ou horário não temos disponibilidade e ofereça duas opções de dias e horários livres de suggestedFreeDays: ${altText}.`
        };
      }
    } catch (lockErr) {
      console.warn('[AIEngine] Aviso ao verificar bloqueio de agendamento no painel:', lockErr.message);
    }

    // 1. Validação de Dias Permitidos do Tenant (verificando se não há liberação explícita do dia ou horário)
    let hasExplicitRelease = false;
    try {
      const daySlug = DIAS_SEMANA_SLUGS[info.dayIndex];
      const relRes = await query(
        `SELECT id FROM agenda_bloqueios 
         WHERE tenant_id = $1 AND tipo_acao = 'liberar'
           AND (horario IS NULL OR horario = $5)
           AND (
             ((tipo_recorrencia = 'unica' OR tipo_recorrencia IS NULL) AND data = $2) OR
             (tipo_recorrencia = 'intervalo' AND data <= $2 AND (data_fim >= $2 OR data_fim IS NULL)) OR
             (tipo_recorrencia = 'semanal' AND (dia_semana = $3 OR dias_semana @> $4::jsonb))
           ) LIMIT 1`,
        [tenantId, cleanDate, daySlug, JSON.stringify([daySlug]), cleanTime]
      );
      hasExplicitRelease = relRes.rowCount > 0;
    } catch (relErr) {
      // Ignora erro
    }

    const rules = await this.getTenantScheduleRules(tenantId);

    if (!rules.allowedIndices.includes(info.dayIndex) && !hasExplicitRelease) {
      console.warn(`[AIEngine] Bloqueio book_appointment: ${info.dayOfWeek} (${cleanDate}) não é permitido para este tenant.`);
      const nextSlots = await this.executeGetSlotsTool({
        tenantId,
        sessionId,
        historyMessages: historyMessages.length > 0 ? historyMessages : [{ role: 'user', content: 'nova instalação' }],
        args: { excludeDates: [cleanDate], skipQualificationGate: true, skipServiceCheck: true }
      });
      const altText = (nextSlots.freeDays || []).map(d => d.description).join(' | ');

      return {
        success: false,
        error: 'dia_nao_permitido',
        date: cleanDate,
        dayOfWeek: info.dayOfWeek,
        formattedBr: `${info.dayOfWeek} (${info.formattedBr})`,
        allowedDays: rules.allowedDaysNames,
        message: `Na data ${info.dayOfWeek} (${info.formattedBr}) não temos expediente disponível. Nossos dias de atendimento são: ${rules.allowedDaysNames.join(', ')}.`,
        suggestedSlots: nextSlots.slots || [],
        suggestedFreeDays: nextSlots.freeDays || [],
        instruction: `Atenção: O agendamento para ${info.dayOfWeek} (${info.formattedBr}) foi recusado porque a data não está disponível no calendário da equipe (${rules.allowedDaysNames.join(', ')}). Explique educadamente ao cliente e ofereça duas opções de dias e horários livres de suggestedFreeDays: ${altText}.`
      };
    }

    // 2. Transação Atômica Anti-Choque: Lock consultivo no slot para evitar dupla reserva concorrente
    const client = await getClient();
    let apptId;
    let isReschedule = false;
    let isOccupiedConflict = false;

    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`appt:${tenantId}:${apptDate.toISOString()}`]);

      const occupiedCheck = await client.query(
        `SELECT id, remote_jid FROM appointments 
         WHERE tenant_id = $1 AND status = 'agendado' AND remote_jid != $3
           AND data_agendada > $2::timestamptz - INTERVAL '90 minutes'
           AND data_agendada < $2::timestamptz + INTERVAL '90 minutes'
         LIMIT 1`,
        [tenantId, apptDate, remoteJid]
      );

      if (occupiedCheck.rowCount > 0) {
        await client.query('ROLLBACK');
        isOccupiedConflict = true;
      } else {
        console.log(`[AIEngine] Agendando ${appointmentType} para ${finalClientName} (${cleanDate} às ${cleanTime})...`);

        // Evita duplicidade de agenda para o mesmo serviço do mesmo cliente
        const existingApptRes = await client.query(
          `SELECT id, data_agendada, status FROM appointments 
           WHERE tenant_id = $1 AND remote_jid = $2 AND servico = $3 AND status = 'agendado'
           ORDER BY data_agendada DESC LIMIT 1`,
          [tenantId, remoteJid, finalServiceType]
        );

        if (existingApptRes.rowCount > 0) {
          const existing = existingApptRes.rows[0];
          const existingTime = new Date(existing.data_agendada).getTime();
          const newTime = apptDate.getTime();

          if (Math.abs(existingTime - newTime) < 60000) {
            console.log(`[AIEngine] Agendamento já existente identificado (${existing.id}). Evitando duplicata.`);
            apptId = existing.id;
          } else {
            console.log(`[AIEngine] Reagendando visita existente (${existing.id}) para ${apptDate.toISOString()} sem duplicidade.`);
            await client.query(
              `UPDATE appointments 
               SET data_agendada = $1, tipo_agendamento = $2, endereco = COALESCE(NULLIF($3, 'Endereço a confirmar'), endereco), observacoes = $4
               WHERE id = $5 AND tenant_id = $6`,
              [apptDate, appointmentType, resolvedAddress, notes, existing.id, tenantId]
            );
            apptId = existing.id;
            isReschedule = true;
          }
        } else {
          const apptDbRes = await client.query(
            `INSERT INTO appointments (
               tenant_id, remote_jid, servico, data_agendada, status, tipo_agendamento, endereco, observacoes
             ) VALUES ($1, $2, $3, $4, 'agendado', $5, $6, $7)
             RETURNING id`,
            [tenantId, remoteJid, finalServiceType, apptDate, appointmentType, resolvedAddress, notes]
          );
          apptId = apptDbRes.rows[0].id;
        }

        await client.query(
          `UPDATE chat_sessions 
           SET etapa_funil = CASE WHEN etapa_funil IN ('ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido') THEN etapa_funil ELSE 'agendado' END,
               client_name = COALESCE($1, client_name),
               last_contact_at = now(),
               last_interaction = now()
           WHERE id = $2 AND tenant_id = $3`,
          [finalClientName, sessionId, tenantId]
        );

        await client.query('COMMIT');
      }
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    if (isOccupiedConflict) {
      console.warn(`[AIEngine] Bloqueio book_appointment: horário ${cleanDate} às ${cleanTime} já ocupado por outro cliente.`);
      const nextSlots = await this.executeGetSlotsTool({
        tenantId,
        sessionId,
        historyMessages: historyMessages.length > 0 ? historyMessages : [{ role: 'user', content: 'nova instalação' }],
        args: { excludeSlots: [`${cleanDate} ${cleanTime}`], excludeDates: [cleanDate], skipQualificationGate: true, skipServiceCheck: true }
      });
      const altText = (nextSlots.freeDays || []).map(d => d.description).join(' | ');

      return {
        success: false,
        error: 'horario_ocupado',
        date: cleanDate,
        dayOfWeek: info.dayOfWeek,
        time: cleanTime,
        message: `Na data ${info.dayOfWeek} (${info.formattedBr}) às ${cleanTime} não temos disponibilidade.`,
        suggestedSlots: nextSlots.slots || [],
        suggestedFreeDays: nextSlots.freeDays || [],
        instruction: `Atenção: Na data ou horário em questão não temos disponibilidade! Não confirme. NUNCA diga que está "bloqueado" ou "travado". Informe educadamente que nessa data ou horário não temos disponibilidade e ofereça duas opções de dias e horários livres de suggestedFreeDays: ${altText}.`
      };
    }

    return {
      success: true,
      appointmentId: apptId,
      internalCalendar: true,
      date: cleanDate,
      dayOfWeek: info.dayOfWeek,
      formattedBr: `${info.dayOfWeek} (${info.formattedBr})`,
      time: cleanTime,
      clientName: finalClientName,
      appointmentType,
      isReschedule,
      message: isReschedule
        ? `Reagendamento de ${finalServiceType} confirmado com sucesso para ${info.dayOfWeek} (${info.formattedBr}) às ${cleanTime}!`
        : `Agendamento de ${finalServiceType} confirmado com sucesso para ${info.dayOfWeek} (${info.formattedBr}) às ${cleanTime}!`
    };
  }

  /**
   * Executa Tool: save_client_details
   */
  async executeSaveClientDetailsTool({ tenantId, sessionId, remoteJid, args }) {
    const { address, clientName, notes } = args;

    console.log(`[AIEngine] Salvando detalhes do cliente para ${remoteJid}: endereço="${address}"`);

    // Atualiza último agendamento do cliente
    if (address) {
      await query(
        `UPDATE appointments 
         SET endereco = $1 
         WHERE id = (
           SELECT id FROM appointments 
           WHERE tenant_id = $2 AND remote_jid = $3 
           ORDER BY created_at DESC LIMIT 1
         )`,
        [address.trim(), tenantId, remoteJid]
      );
    }

    // Atualiza customer_profiles
    await query(
      `INSERT INTO customer_profiles (tenant_id, remote_jid, nome, endereco_completo)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, remote_jid)
       DO UPDATE SET 
         endereco_completo = COALESCE(EXCLUDED.endereco_completo, customer_profiles.endereco_completo),
         nome = COALESCE(EXCLUDED.nome, customer_profiles.nome),
         updated_at = now()`,
      [tenantId, remoteJid, clientName ? clientName.trim() : null, address ? address.trim() : null]
    );

    // Atualiza session
    if (clientName) {
      await query(
        `UPDATE chat_sessions SET client_name = $1, last_interaction = now() WHERE id = $2 AND tenant_id = $3`,
        [clientName.trim(), sessionId, tenantId]
      );
    }

    return {
      success: true,
      address,
      clientName,
      instruction: 'Dados cadastrais e endereço gravados no sistema com sucesso. Confirme educadamente ao cliente que o endereço e ponto de referência foram anotados!'
    };
  }

  /**
   * Executa Tool: cancel_appointment
   */
  async executeCancelAppointmentTool({ tenantId, sessionId, remoteJid, args }) {
    const { clientName, date } = args;

    console.log(`[AIEngine] Cancelando agendamento na agenda interna para ${remoteJid}...`);

    // Atualiza no banco
    await query(
      `UPDATE appointments 
       SET status = 'cancelado' 
       WHERE tenant_id = $1 AND remote_jid = $2 AND status = 'agendado'`,
      [tenantId, remoteJid]
    );

    await query(
      `UPDATE chat_sessions SET etapa_funil = 'qualificacao', last_interaction = now() WHERE id = $1 AND tenant_id = $2`,
      [sessionId, tenantId]
    );

    // Obtém 2 opções de dias e horários livres para reagendamento imediato
    const nextSlotsResult = await this.executeGetSlotsTool({
      tenantId,
      sessionId,
      historyMessages: [{ role: 'user', content: 'nova instalação' }],
      args: { excludeDates: date ? [date] : [], skipQualificationGate: true }
    });
    const altText = (nextSlotsResult.freeDays || []).map(d => d.description).join(' | ');

    return {
      success: true,
      cancelled: true,
      message: 'Agendamento desmarcado com sucesso.',
      suggestedAlternativeSlots: nextSlotsResult.slots || [],
      suggestedFreeDays: nextSlotsResult.freeDays || [],
      instruction: `Confirme a desmarcação com acolhimento e simpatia. Em seguida, ofereça imediatamente duas novas opções de dias e horários livres retornados em suggestedFreeDays (${altText}) para que o cliente possa remarcar se desejar.`
    };
  }

  /**
   * Executa Tool: consultar_historico_cliente
   */
  async executeConsultarHistoricoTool({ tenantId, remoteJid }) {
    console.log(`[AIEngine] Consultando histórico no banco de dados para ${remoteJid}...`);
    const apptsRes = await query(
      `SELECT id, servico, data_agendada, status, tipo_agendamento, endereco, observacoes
       FROM appointments 
       WHERE tenant_id = $1 AND remote_jid = $2
       ORDER BY data_agendada DESC LIMIT 20`,
      [tenantId, remoteJid]
    );

    const profileRes = await query(
      `SELECT nome, endereco_completo, perfil_resumo 
       FROM customer_profiles 
       WHERE tenant_id = $1 AND remote_jid = $2 LIMIT 1`,
      [tenantId, remoteJid]
    );

    const agendasMarcadas = [];
    const agendasCumpridas = [];
    const agendasCanceladas = [];

    apptsRes.rows.forEach(a => {
      const info = getDayOfWeekInfo(a.data_agendada);
      const timeStr = !isNaN(new Date(a.data_agendada).getTime())
        ? new Date(a.data_agendada).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
        : '08:00';

      const item = {
        id: a.id,
        servico: a.servico,
        data: info.isoDate,
        dia_da_semana: info.dayOfWeek,
        horario: timeStr,
        descricao_formatada: `${info.dayOfWeek} (${info.formattedBr}) às ${timeStr}`,
        status: a.status,
        tipo_agendamento: a.tipo_agendamento,
        endereco: a.endereco || 'A confirmar',
        observacoes: a.observacoes || ''
      };

      if (a.status === 'agendado') {
        agendasMarcadas.push(item);
      } else if (a.status === 'concluido') {
        agendasCumpridas.push(item);
      } else if (a.status === 'cancelado') {
        agendasCanceladas.push(item);
      }
    });

    let instruction = '';
    if (agendasMarcadas.length > 0) {
      instruction += `O cliente possui ${agendasMarcadas.length} agenda(s) marcada(s) e ativa(s): ${agendasMarcadas.map(a => `${a.servico} em ${a.descricao_formatada}`).join(', ')}. `;
    } else {
      instruction += 'O cliente não possui nenhuma visita técnica agendada ativa no momento. ';
    }
    if (agendasCumpridas.length > 0) {
      instruction += `Já realizou ${agendasCumpridas.length} visita(s) técnica(s) cumprida(s)/concluída(s) no passado (${agendasCumpridas.map(a => `${a.servico} em ${a.descricao_formatada}`).join(', ')}). `;
    }
    if (agendasCanceladas.length > 0) {
      instruction += `Possui ${agendasCanceladas.length} agendamento(s) cancelado(s) anteriormente (${agendasCanceladas.map(a => `${a.servico} em ${a.descricao_formatada}`).join(', ')}). `;
    }
    instruction += 'Responda com total clareza, simpatia e precisão, informando dia da semana e horário corretos!';

    return {
      success: true,
      cliente: profileRes.rows[0]?.nome || 'Cliente',
      endereco_cadastrado: profileRes.rows[0]?.endereco_completo || 'Não informado',
      agendas_marcadas_ativas: agendasMarcadas,
      agendas_cumpridas_concluidas: agendasCumpridas,
      agendas_canceladas: agendasCanceladas,
      agendamentos_ativos: agendasMarcadas,
      historico_passado: [...agendasCumpridas, ...agendasCanceladas],
      instruction
    };
  }

  /**
   * Executa Tool: gerar_proposta (CRM Propostas / Tiers)
   */
  async executeGerarPropostaTool({ tenantId, sessionId, remoteJid, args }) {
    const { tier, titulo, descricao, valor_total, condicoes_pagamento, itens } = args;
    console.log(`[AIEngine] Registrando proposta Linha ${tier} para ${remoteJid}...`);

    const custRes = await query(`SELECT id FROM customer_profiles WHERE tenant_id = $1 AND remote_jid = $2 LIMIT 1`, [tenantId, remoteJid]);
    const customerId = custRes.rows[0]?.id || null;

    const propRes = await query(
      `INSERT INTO crm_proposals (tenant_id, session_id, customer_id, tier, titulo, descricao, valor_total, condicoes_pagamento, status, itens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'enviada', $9)
       RETURNING id, tier, valor_total, condicoes_pagamento, created_at`,
      [
        tenantId,
        sessionId,
        customerId,
        tier || 'Plus ⭐',
        titulo || `Proposta Técnica CFTV - Linha ${tier || 'Plus ⭐'}`,
        descricao || 'Sistema profissional com instalação limpa, suporte e garantia.',
        valor_total || null,
        condicoes_pagamento || 'Até 6x sem juros ou 12x com taxa 1,5% a.m.',
        JSON.stringify(itens || [])
      ]
    );

    const prop = propRes.rows[0];

    await query(
      `UPDATE chat_sessions
       SET proposta_ativa_id = $1, etapa_funil = 'proposta', last_interaction = now()
       WHERE id = $2 AND tenant_id = $3`,
      [prop.id, sessionId, tenantId]
    );

    return {
      success: true,
      proposalId: prop.id,
      tier: prop.tier,
      valor_total: prop.valor_total,
      condicoes_pagamento: prop.condicoes_pagamento,
      message: `Proposta comercial (Linha ${prop.tier}) gravada no CRM com sucesso.`
    };
  }

  /**
   * Executa Tool: avancar_etapa_funil
   */
  async executeAvancarEtapaFunilTool({ tenantId, sessionId, args }) {
    const { etapa_funil, motivo_perda } = args;
    if (!etapa_funil) return { success: false, error: 'etapa_funil é obrigatória' };

    console.log(`[AIEngine] Alterando etapa do funil da sessão ${sessionId} para "${etapa_funil}"...`);

    const sessRes = await query(`SELECT etapa_funil FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
    const previousStage = sessRes.rows[0]?.etapa_funil || 'novo';

    await query(
      `UPDATE chat_sessions
       SET etapa_funil = $1,
           lifecycle_status = CASE
             WHEN $1 = 'perdido' THEN 'perdido'
             WHEN $1 IN ('ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido') THEN 'ganho'
             ELSE lifecycle_status
           END,
           motivo_perda = COALESCE($2, motivo_perda),
           lost_at = CASE WHEN $1 = 'perdido' THEN COALESCE(lost_at, now()) ELSE lost_at END,
           last_contact_at = now(),
           last_interaction = now()
       WHERE id = $3 AND tenant_id = $4`,
      [etapa_funil, motivo_perda || null, sessionId, tenantId]
    );

    if (etapa_funil === 'perdido') {
      const reasonText = (motivo_perda && String(motivo_perda).trim()) || 'Outro';
      await query(
        `INSERT INTO lead_losses (tenant_id, session_id, loss_reason, loss_details, lost_from_stage, lost_at)
         VALUES ($1, $2, $3, $4, $5, now())`,
        [tenantId, sessionId, reasonText.slice(0, 120), reasonText, previousStage]
      ).catch(() => {});
    }

    return {
      success: true,
      previousStage,
      newStage: etapa_funil,
      message: `Etapa do funil atualizada de "${previousStage}" para "${etapa_funil}".`
    };
  }

  /**
   * Executa Tool: agendar_followup
   */
  async executeAgendarFollowupTool({ tenantId, sessionId, args }) {
    const { tipo, dias_apos, mensagem_planejada } = args;
    const days = parseInt(dias_apos || (tipo === 'validacao_48h' ? 2 : (tipo === 'pos_venda_d7' ? 7 : 30)), 10);
    const dataPrevista = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    console.log(`[AIEngine] Agendando follow-up "${tipo}" (+${days} dias) para a sessão ${sessionId}...`);

    const folRes = await query(
      `INSERT INTO crm_followups (tenant_id, session_id, tipo, data_prevista, mensagem_planejada, status)
       VALUES ($1, $2, $3, $4, $5, 'pendente')
       RETURNING id, tipo, data_prevista`,
      [
        tenantId,
        sessionId,
        tipo || 'pos_venda_d7',
        dataPrevista,
        mensagem_planejada || 'Olá! Como está o funcionamento das suas câmeras de segurança?'
      ]
    );

    return {
      success: true,
      followupId: folRes.rows[0].id,
      tipo: folRes.rows[0].tipo,
      data_prevista: folRes.rows[0].data_prevista,
      message: `Follow-up (${folRes.rows[0].tipo}) agendado para ${dataPrevista.toLocaleDateString('pt-BR')}.`
    };
  }

  /**
   * Executa Tool: transfer_to_human
   */
  async executeTransferToHumanTool({ tenantId, sessionId, args }) {
    const motivo = args?.motivo || 'Solicitação de atendente humano';
    console.log(`[AIEngine] Transbordando sessão ${sessionId} para atendente humano (${motivo})...`);

    const pauseMinutes = 45;
    const pausedUntil = new Date(Date.now() + pauseMinutes * 60 * 1000);

    await query(
      `UPDATE chat_sessions
       SET status_atendimento = 'transbordado',
           paused_until = $1,
           last_interaction = now()
       WHERE id = $2 AND tenant_id = $3`,
      [pausedUntil, sessionId, tenantId]
    );

    return {
      success: true,
      message: 'Atendimento transferido para a equipe humana. Automação pausada por 45 minutos.'
    };
  }

  async executeSegundaViaNotaFiscalTool({ tenantId, sessionId, remoteJid }) {
    try {
      const fiscalService = require('./fiscal.service');
      const res = await fiscalService.findAndSendSegundaViaForAi({
        tenantId,
        sessionId,
        remoteJid
      });
      if (!res.found) {
        return { success: false, message: res.error || 'Nenhuma nota fiscal autorizada localizada para este contato.' };
      }
      if (!res.ok) {
        return { success: false, message: `Nota nº ${res.numero} encontrada, mas houve falha no envio do PDF: ${res.error}` };
      }
      return {
        success: true,
        message: `2ª via da ${res.tipo_nota} nº ${res.numero} enviada com sucesso em PDF no WhatsApp!`
      };
    } catch (err) {
      return { success: false, message: `Erro ao consultar nota fiscal: ${err.message}` };
    }
  }

  /**
   * Processa a rodada de atendimento (turn) da IA para a mensagem do cliente
   */
  async processTurn({ tenantId, instanceName, sessionId, remoteJid, pushName, userMessage, isAudio, isAfterHoursResume = false }) {
    // 1. Carrega dados do Tenant e Configuração de IA
    const tenantRes = await query(`SELECT id, nome_empresa, plano FROM tenants WHERE id = $1`, [tenantId]);
    if (tenantRes.rowCount === 0) throw new Error(`Tenant não encontrado: ${tenantId}`);
    const tenant = tenantRes.rows[0];

    const aiConfigRes = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
    const aiConfig = aiConfigRes.rows[0] || {};

    const sessionRes = await query(`SELECT * FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
    const session = sessionRes.rows[0] || {};

    const profileRes = await query(`SELECT * FROM customer_profiles WHERE tenant_id = $1 AND remote_jid = $2`, [tenantId, remoteJid]);
    const customerProfile = profileRes.rows[0] || null;

    const apptsRes = await query(`SELECT * FROM appointments WHERE tenant_id = $1 AND remote_jid = $2 ORDER BY created_at DESC LIMIT 15`, [tenantId, remoteJid]);
    const appointments = apptsRes.rows;

    // 2. Busca trechos relevantes na Base de Conhecimento (RAG)
    let relevantKnowledge = [];
    try {
      const knowledgeBaseService = require('./knowledge-base.service');
      relevantKnowledge = await knowledgeBaseService.searchRelevantChunks(tenantId, userMessage, 3);
    } catch (ragErr) {
      console.warn('[AIEngine] Aviso ao buscar Base de Conhecimento:', ragErr.message);
    }

    // 2.5 Snapshot real do calendário do banco de dados (próximos 30 dias em Brasília)
    const calendarSnapshot = await this.getCalendarSnapshot(tenantId, 30);

    // Compila System Prompt Dinâmico de Alto Nível com RAG e Calendário Real do Banco
    const systemPrompt = promptCompiler.compileSystemPrompt(tenant, aiConfig, session, customerProfile, appointments, relevantKnowledge, calendarSnapshot);

    // 3. Carrega Histórico Recente expandido (até 50 mensagens para leitura completa do contexto)
    const historyRes = await query(
      `SELECT role, content 
       FROM chat_messages 
       WHERE session_id = $1 
       ORDER BY created_at DESC 
       LIMIT 50`,
      [sessionId]
    );

    const historyMessages = historyRes.rows.reverse().map(m => ({
      role: m.role === 'tool' ? 'tool' : m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content
    }));

    // Monta mensagens para a API OpenAI
    const messagesToSend = [
      { role: 'system', content: systemPrompt },
      ...historyMessages
    ];

    const isFirstAssistantTurn = !historyMessages.some(m => m.role === 'assistant');
    if (isFirstAssistantTurn && !isAfterHoursResume) {
      const isWarNatTechFirst = String(tenant?.nome_empresa || '').toLowerCase().includes('warnat tech');
      const lembreteConteudo = isWarNatTechFirst
        ? `LEMBRETE OBRIGATÓRIO (PRIMEIRA MENSAGEM WARNAT TECH): Esta é a sua primeira mensagem neste atendimento. Você DEVE: 1) Apresentar-se como ${aiConfig.nome_assistente || 'Nat'}, assistente virtual (IA) da ${tenant.nome_empresa}; 2) Avisar com simpatia que o cliente pode solicitar atendimento por um atendente humano a qualquer momento e que disponibilidade/valores dependem da confirmação do sistema ou especialista; 3) Perguntar se ele precisa de *nova instalação de câmeras* ou *manutenção / reparo* em sistema existente. NUNCA ofereça horários de agenda e NUNCA mencione a taxa de R$ 140,00 na saudação inicial!`
        : `LEMBRETE OBRIGATÓRIO (PRIMEIRA MENSAGEM): Esta é a sua primeira mensagem neste atendimento. Você DEVE se apresentar como a ${aiConfig.nome_assistente || 'Nat'}, assistente virtual da ${tenant.nome_empresa || 'WarNat Tech'}, e avisar com simpatia que se o cliente preferir pode solicitar o atendimento por um atendente/especialista humano a qualquer momento.`;
      messagesToSend.push({
        role: 'system',
        content: lembreteConteudo
      });
    }

    if (isAfterHoursResume) {
      const brDate = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
      const brHour = brDate.getHours();
      const saudacao = brHour < 12 ? 'Bom dia' : (brHour < 18 ? 'Boa tarde' : 'Boa noite');
      const assistenteNome = aiConfig.nome_assistente || 'Nat';
      const empresaNome = tenant.nome_empresa || 'nossa empresa';
      const cleanName = (pushName && !/^\d+$/.test(String(pushName).trim())) ? String(pushName).trim() : '';

      messagesToSend.push({
        role: 'system',
        content: `RETOMADA AUTOMÁTICA NO INÍCIO DO HORÁRIO DE ATENDIMENTO:
Este cliente${cleanName ? ` (${cleanName})` : ''} enviou mensagem fora do horário de atendimento e recebeu nosso aviso automático de ausência.
Agora nosso horário de atendimento acabou de iniciar (${saudacao}) e você está entrando em contato para iniciar o atendimento imediatamente!

REGRAS OBRIGATÓRIAS PARA ESTA MENSAGEM DE RETOMADA:
1. Cumprimente o cliente com simpatia usando "${saudacao}", apresente-se como ${assistenteNome} da ${empresaNome} e diga que já estamos em horário de atendimento retornando a mensagem que ele enviou fora do expediente.
2. Analise a(s) mensagem(ns) que o cliente deixou fora do horário no histórico acima:
   - Se ele já informou o que precisa (orçamento, serviço, produto, dúvida, agendamento), responda diretamente ao assunto e já inicie a condução do atendimento sem fazê-lo repetir o que já disse.
   - Se ele mandou apenas uma saudação genérica (ex: "Oi", "Olá"), pergunte gentilmente como pode ajudá-lo agora.
3. NUNCA diga que está fora do expediente — agora o expediente está ABERTO e funcionando normalmente!
4. Seja natural, cordial, humano e objetivo.`
      });
    } else {
      const lastMsg = messagesToSend[messagesToSend.length - 1];
      if (!lastMsg || lastMsg.role !== 'user' || lastMsg.content !== userMessage) {
        messagesToSend.push({ role: 'user', content: userMessage });
      }
    }

    const dynamicTools = buildToolsDefinitions(aiConfig);
    const dlSess = session?.dados_lead || {};
    const requiresFullAddressForTurn = promptCompiler.aiConfigRequiresFullAddress(aiConfig);
    const hasValidAddressForTurn = promptCompiler.isLeadAddressSatisfied(dlSess, aiConfig, customerProfile);

    const isWarNatTechTenantCtx = isWarNatTechTenant(tenantId, tenant?.nome_empresa);
    const qualificacaoCompleta = Boolean(
      hasValidAddressForTurn &&
      dlSess.tipo_imovel &&
      (dlSess.principal_preocupacao || dlSess.preocupacao) &&
      (dlSess.faixa_investimento || dlSess.investimento)
    );
    const canProactiveSchedule = !isWarNatTechTenantCtx || qualificacaoCompleta;

    // Reforço pós-histórico: garante que edições recentes no painel + travas do calendário + estado do CRM prevaleçam sobre histórico antigo e RAG
    const activePanelDirectives = [];
    if (aiConfig?.nome_assistente) activePanelDirectives.push(`Nome da assistente: ${aiConfig.nome_assistente}`);
    if (aiConfig?.taxa_manutencao_reais !== undefined && aiConfig?.taxa_manutencao_reais !== null) {
      activePanelDirectives.push(`Taxa de manutenção configurada: R$ ${Number(aiConfig.taxa_manutencao_reais).toFixed(2).replace('.', ',')}`);
    }
    if (aiConfig?.diretrizes_funil) activePanelDirectives.push(`Diretrizes do funil configuradas: ${aiConfig.diretrizes_funil}`);
    if (aiConfig?.pergunta_inicial_qualificacao) activePanelDirectives.push(`Pergunta inicial configurada: ${aiConfig.pergunta_inicial_qualificacao}`);
    if (aiConfig?.politicas_comerciais) activePanelDirectives.push(`Políticas comerciais: ${aiConfig.politicas_comerciais}`);
    if (aiConfig?.instrucoes_personalizadas) activePanelDirectives.push(`Instruções adicionais: ${aiConfig.instrucoes_personalizadas}`);
    if (aiConfig?.servicos_recusados) activePanelDirectives.push(`Serviços fora de escopo/recusados: ${aiConfig.servicos_recusados}`);
    if (aiConfig?.regras_agendamento?.politica_agendamento) activePanelDirectives.push(`Política de agendamento: ${aiConfig.regras_agendamento.politica_agendamento}`);
    if (calendarSnapshot) {
      const openWeekdays = Array.isArray(calendarSnapshot.effectiveOpenDaysNames) ? calendarSnapshot.effectiveOpenDaysNames : [];
      const blockedWeekdays = Array.isArray(calendarSnapshot.blockedWeeklyDaysNames) ? calendarSnapshot.blockedWeeklyDaysNames : [];
      const blockedDates14d = (calendarSnapshot.days || [])
        .slice(0, 14)
        .filter(d => !d.isDayOpen || d.freeTimes.length === 0)
        .map(d => `${d.dayOfWeek} (${d.formattedBr})`)
        .join(', ');
      const freeDays14d = (calendarSnapshot.days || [])
        .filter(d => d.isDayOpen && d.freeTimes.length > 0)
        .slice(0, 2)
        .map(d => `${d.dayOfWeek} (${d.formattedBr}) às ${d.freeTimes.slice(0, 2).join(' ou ')}`)
        .join(' | ');
      activePanelDirectives.push(
        `CALENDÁRIO REAL ATUAL DO PAINEL: Dias abertos na semana = [${openWeekdays.join(', ') || 'nenhum'}]; Dias da semana TRAVADOS/SEM DISPONIBILIDADE = [${blockedWeekdays.join(', ') || 'nenhum'}]; Datas sem disponibilidade nos próximos 14 dias = [${blockedDates14d || 'nenhuma'}]; Próximos horários livres = [${freeDays14d || 'consultar get_available_calendar_slots'}]. JAMAIS diga "temos horários de segunda a sábado" se houver dias travados acima, e JAMAIS ofereça dias ou horários travados!`
      );
    }
    if (requiresFullAddressForTurn && !hasValidAddressForTurn) {
      activePanelDirectives.push('OBRIGATÓRIO AGORA: A configuração atual exige ENDEREÇO COMPLETO (rua, número, bairro e cidade em BH ou RMBH). Ao perguntar a localização, peça explicitamente o *endereço completo (rua, número, bairro e cidade)* — JAMAIS peça apenas bairro e cidade! Colete UMA pergunta por vez.');
    }
    if (isWarNatTechTenantCtx && !qualificacaoCompleta) {
      const addrLabel = hasValidAddressForTurn ? (dlSess.endereco_completo || dlSess.bairro_cidade) : 'PENDENTE';
      const imovelLabel = dlSess.tipo_imovel || 'PENDENTE';
      const preocLabel = dlSess.principal_preocupacao || dlSess.preocupacao || 'PENDENTE';
      const investLabel = dlSess.faixa_investimento || dlSess.investimento || 'PENDENTE';
      activePanelDirectives.push(
        `ESTADO DA QUALIFICAÇÃO ATUAL NO CRM (dados_lead): Localização=${addrLabel} | Imóvel=${imovelLabel} | Preocupação=${preocLabel} | Faixa de Investimento=${investLabel}. AÇÃO OBRIGATÓRIA: 1) Se o cliente já respondeu QUALQUER um desses campos nas mensagens acima ou nesta mensagem, chame IMEDIATAMENTE "salvar_lead_qualificado" para gravar no CRM antes de responder; 2) Enquanto houver QUALQUER campo PENDENTE acima, NÃO convide para agendar e NÃO pergunte "qual dia e horário prefere" — faça apenas a PRÓXIMA pergunta pendente (1 pergunta por vez)!`
      );
    }

    if (activePanelDirectives.length > 0) {
      const panelEnforcementMsg = {
        role: 'system',
        content: `ATUALIZAÇÃO E PRECEDÊNCIA DO PAINEL: Mesmo que respostas anteriores do assistente no histórico acima tenham seguido regras antigas (como pedir apenas "bairro e cidade" ou ignorar travas do calendário), IGNORE os padrões antigos do histórico e responda seguindo ESTRITAMENTE as configurações atuais do painel:\n- ${activePanelDirectives.join('\n- ')}`
      };
      const insertIdx = (!isAfterHoursResume && messagesToSend.length > 1 && messagesToSend[messagesToSend.length - 1]?.role === 'user')
        ? messagesToSend.length - 1
        : messagesToSend.length;
      messagesToSend.splice(insertIdx, 0, panelEnforcementMsg);
    }

    console.log(`[AIEngine] Chamando OpenAI (gpt-4o-mini) para ${remoteJid} com histórico de ${historyMessages.length} msgs...`);

    // ============================================================================
    // GATILHOS PROATIVOS DE FERRAMENTAS (GARANTE DISPARO SEM ALUCINAÇÃO)
    // ============================================================================
    const isCancel = this.detectCancelRequest(userMessage);
    const bookingReq = this.detectBookingRequest(userMessage, historyMessages, aiConfig);
    const isConsultar = this.detectConsultarHistoricoRequest(userMessage);

    let bookingBlockedThisTurn = false;
    let lastBlockedBookResult = null;

    if (isCancel) {
      console.log(`[AIEngine] Gatilho proativo: Intenção de cancelamento detectada para ${remoteJid}.`);
      const cancelResult = await this.executeCancelAppointmentTool({
        tenantId,
        sessionId,
        remoteJid,
        args: { clientName: pushName || session.client_name }
      });

      messagesToSend.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_proactive_cancel',
          type: 'function',
          function: { name: 'cancel_appointment', arguments: JSON.stringify({}) }
        }]
      });
      messagesToSend.push({
        role: 'tool',
        tool_call_id: 'call_proactive_cancel',
        content: JSON.stringify(cancelResult)
      });
    } else if (bookingReq && canProactiveSchedule) {
      console.log(`[AIEngine] Gatilho proativo: Confirmação de agendamento detectada (${bookingReq.date} às ${bookingReq.time}).`);
      const recentConvoText = [...historyMessages.slice(-4).map(m => (m.content || '').toLowerCase()), userMessage.toLowerCase()].join(' ');
      const explicitVisitaInRecent = recentConvoText.includes('visita técnica') || recentConvoText.includes('visita tecnica') || recentConvoText.includes('manutenção') || recentConvoText.includes('manutencao');
      const isInstallation = !explicitVisitaInRecent && (
        recentConvoText.includes('agendar a instalação') ||
        recentConvoText.includes('marcar a instalação') ||
        recentConvoText.includes('instalação das câmeras') ||
        recentConvoText.includes('orçamento aprovado')
      );
      const appointmentType = isInstallation ? 'INSTALACAO_CFTV' : 'VISITA_TECNICA';
      const namedInMsg = userMessage.match(/(?:meu nome [eé]|me chamo|sou o|sou a)\s+([A-Za-zÀ-ÿ]+(?:\s+[A-Za-zÀ-ÿ]+){0,3})/i);
      const cleanLeadName = (dlSess.nome && !/^\+?\d+$/.test(String(dlSess.nome).trim())) ? String(dlSess.nome).trim() : '';
      const resolvedClientName = (namedInMsg && namedInMsg[1].trim()) || cleanLeadName || pushName || session.client_name || 'Cliente WhatsApp';
      const resolvedAddr = dlSess.endereco_completo || dlSess.bairro_cidade || customerProfile?.endereco_completo || 'Endereço a confirmar';

      const bookResult = await this.executeBookAppointmentTool({
        tenantId,
        sessionId,
        remoteJid,
        pushName: resolvedClientName,
        historyMessages: [...historyMessages, { role: 'user', content: userMessage }],
        args: {
          date: bookingReq.date,
          time: bookingReq.time,
          clientName: resolvedClientName,
          address: resolvedAddr,
          appointmentType,
          serviceType: isInstallation ? 'Instalação de Câmeras de Segurança' : (dlSess.servico || 'Visita Técnica Gratuita')
        }
      });

      if (!bookResult || bookResult.success === false) {
        bookingBlockedThisTurn = true;
        lastBlockedBookResult = bookResult;
      }

      messagesToSend.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_proactive_book',
          type: 'function',
          function: {
            name: 'book_appointment',
            arguments: JSON.stringify({
              date: bookingReq.date,
              time: bookingReq.time,
              clientName: resolvedClientName,
              address: resolvedAddr,
              appointmentType
            })
          }
        }]
      });
      messagesToSend.push({
        role: 'tool',
        tool_call_id: 'call_proactive_book',
        content: JSON.stringify(bookResult)
      });
    } else if (isConsultar) {
      console.log(`[AIEngine] Gatilho proativo: Consulta de histórico/agendamentos solicitada por ${remoteJid}.`);
      const historicoResult = await this.executeConsultarHistoricoTool({
        tenantId,
        remoteJid
      });

      messagesToSend.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_proactive_consultar',
          type: 'function',
          function: {
            name: 'consultar_historico_cliente',
            arguments: JSON.stringify({})
          }
        }]
      });
      messagesToSend.push({
        role: 'tool',
        tool_call_id: 'call_proactive_consultar',
        content: JSON.stringify(historicoResult)
      });
    }

    // 3. Gatilho Proativo de Horários Livres (evita adiamento ou "vou verificar a agenda... um momento")
    const allUserText = historyMessages.map(m => m.content.toLowerCase()).join(' ') + ' ' + userMessage.toLowerCase();
    const isClearlyNew = allUserText.includes('nova instala') || allUserText.includes('instalar do zero') || allUserText.includes('câmeras novas') || allUserText.includes('não tenho câmera') || allUserText.includes('nao tenho camera') || allUserText.includes('instalação nova') || allUserText.includes('projeto novo') || allUserText.includes('quero instalar');
    const isClearlyMaintenance = allUserText.includes('manuten') || allUserText.includes('consert') || allUserText.includes('repar') || allUserText.includes('parou de') || allUserText.includes('câmera queim') || allUserText.includes('arrumar') || allUserText.includes('já tenho câmera') || allUserText.includes('ja tenho');
    const hasMentionedDateInCurrentMsg = extractDatesFromText(userMessage).length > 0;
    const curWeekdayPatterns = [
      { idx: 0, re: /\bdomingo\b/i },
      { idx: 1, re: /\bsegunda(?:-feira)?\b/i },
      { idx: 2, re: /\bter[çc]a(?:-feira)?\b/i },
      { idx: 3, re: /\bquarta(?:-feira)?\b/i },
      { idx: 4, re: /\bquinta(?:-feira)?\b/i },
      { idx: 5, re: /\bsexta(?:-feira)?\b/i },
      { idx: 6, re: /\bs[aá]bado\b/i }
    ];
    const mentionedWeekdayMatch = curWeekdayPatterns.find(p => p.re.test(userMessage));
    const isAppointmentReq = hasMentionedDateInCurrentMsg || Boolean(mentionedWeekdayMatch) || allUserText.includes('agendar visita') || allUserText.includes('marcar visita') || allUserText.includes('horário livre') || allUserText.includes('horario livre') || allUserText.includes('vaga na agenda') || allUserText.includes('outro dia') || allUserText.includes('outra data') || allUserText.includes('outro sábado') || allUserText.includes('outro sabado') || allUserText.includes('mais pra frente') || allUserText.includes('mais para frente');

    const isSchedulingTenant = aiConfig.objetivo_funil === 'agendamento' || (!aiConfig.objetivo_funil && !String(tenant.nome_empresa).toLowerCase().includes('velas') && aiConfig.tipo_negocio !== 'produtos');
    const needsSlots = isSchedulingTenant && (isClearlyNew || isClearlyMaintenance || isAppointmentReq) && !isCancel && !(bookingReq && canProactiveSchedule) && !isConsultar
      && canProactiveSchedule;

    if (needsSlots) {
      console.log(`[AIEngine] Gatilho proativo: Cliente qualificado para horários. Consultando agenda em tempo real...`);
      let proactiveFromDate = null;
      if (!hasMentionedDateInCurrentMsg && mentionedWeekdayMatch && !ANOTHER_DATE_INTENTS.some(r => r.test(userMessage))) {
        const wdCur = parseLocalDate(getTodaySaoPauloIso());
        wdCur.setDate(wdCur.getDate() + 1);
        for (let st = 0; st < 14; st++) {
          if (wdCur.getDay() === mentionedWeekdayMatch.idx) break;
          wdCur.setDate(wdCur.getDate() + 1);
        }
        proactiveFromDate = getDayOfWeekInfo(wdCur).isoDate;
      }
      const slotsResult = await this.executeGetSlotsTool({
        tenantId,
        sessionId,
        historyMessages: [...historyMessages, { role: 'user', content: userMessage }],
        args: proactiveFromDate ? { fromDate: proactiveFromDate } : {}
      });

      if (slotsResult && slotsResult.success) {
        messagesToSend.push({
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_proactive_slots',
            type: 'function',
            function: {
              name: 'get_available_calendar_slots',
              arguments: JSON.stringify(slotsResult.resolvedArgs || {})
            }
          }]
        });
        messagesToSend.push({
          role: 'tool',
          tool_call_id: 'call_proactive_slots',
          content: JSON.stringify(slotsResult)
        });
      }
    }

    if (!this.openai) {
      console.warn('[AIEngine] OPENAI_API_KEY ausente ou não configurada. Retornando fallback gracioso (BLOQUEADA POR CREDENCIAL).');
      return {
        success: false,
        blockedByCredential: true,
        reason: 'OPENAI_API_KEY não configurada',
        replyText: null,
        mediaType: 'text'
      };
    }

    let toolCallCount = 0;
    let finalAssistantText = '';

    // Loop de chamada de ferramentas (até no máximo 4 iterações)
    while (toolCallCount < 4) {
      let response;
      try {
        response = await this.openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: messagesToSend,
          tools: dynamicTools,
          tool_choice: 'auto',
          temperature: 0.3
        });
      } catch (openaiErr) {
        console.warn('[AIEngine] Falha na chamada OpenAI (fallback gracioso):', openaiErr.message);
        return {
          success: false,
          blockedByCredential: true,
          reason: 'Falha ao consultar OpenAI',
          replyText: null,
          mediaType: 'text'
        };
      }

      const responseMessage = response.choices[0].message;

      if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
        toolCallCount++;
        messagesToSend.push(responseMessage);

        for (const toolCall of responseMessage.tool_calls) {
          const fnName = toolCall.function.name;
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(toolCall.function.arguments);
          } catch (e) {
            fnArgs = {};
          }

          let toolResult = { success: false, error: 'Ferramenta desconhecida' };

          if (fnName === 'salvar_lead_qualificado') {
            toolResult = await this.executeQualificationTool({
              tenantId,
              instanceName,
              sessionId,
              remoteJid,
              args: fnArgs
            });
          } else if (fnName === 'get_available_calendar_slots') {
            toolResult = await this.executeGetSlotsTool({
              tenantId,
              sessionId,
              historyMessages: [...historyMessages, { role: 'user', content: userMessage }],
              args: fnArgs
            });
          } else if (fnName === 'check_specific_slot_availability') {
            toolResult = await this.executeCheckSlotTool({
              ...fnArgs,
              tenantId,
              sessionId,
              historyMessages: [...historyMessages, { role: 'user', content: userMessage }]
            });
          } else if (fnName === 'book_appointment') {
            if (bookingBlockedThisTurn) {
              console.warn(`[AIEngine] Bloqueio de segurança: IA tentou re-agendar outra data (${fnArgs?.date}) no mesmo turno sem confirmação do cliente.`);
              toolResult = {
                success: false,
                error: 'confirmacao_cliente_obrigatoria',
                message: 'Na data ou horário pedido pelo cliente não temos disponibilidade. NÃO é permitido agendar outra data automaticamente sem o cliente aceitar primeiro!',
                suggestedSlots: lastBlockedBookResult?.suggestedSlots || [],
                suggestedFreeDays: lastBlockedBookResult?.suggestedFreeDays || [],
                instruction: 'Informe claramente que na data ou horário pedido pelo cliente não temos disponibilidade (NUNCA diga "bloqueado" ou "travado") e apresente as 2 opções de dias e horários livres para ele escolher.'
              };
            } else {
              toolResult = await this.executeBookAppointmentTool({
                tenantId,
                sessionId,
                remoteJid,
                pushName,
                historyMessages: [...historyMessages, { role: 'user', content: userMessage }],
                args: fnArgs
              });
              if (!toolResult || toolResult.success === false) {
                bookingBlockedThisTurn = true;
                lastBlockedBookResult = toolResult;
              }
            }
          } else if (fnName === 'save_client_details') {
            toolResult = await this.executeSaveClientDetailsTool({
              tenantId,
              sessionId,
              remoteJid,
              args: fnArgs
            });
          } else if (fnName === 'cancel_appointment') {
            toolResult = await this.executeCancelAppointmentTool({
              tenantId,
              sessionId,
              remoteJid,
              args: fnArgs
            });
          } else if (fnName === 'consultar_historico_cliente') {
            toolResult = await this.executeConsultarHistoricoTool({
              tenantId,
              remoteJid
            });
          } else if (fnName === 'gerar_proposta') {
            toolResult = await this.executeGerarPropostaTool({
              tenantId,
              sessionId,
              remoteJid,
              args: fnArgs
            });
          } else if (fnName === 'avancar_etapa_funil') {
            toolResult = await this.executeAvancarEtapaFunilTool({
              tenantId,
              sessionId,
              args: fnArgs
            });
          } else if (fnName === 'agendar_followup') {
            toolResult = await this.executeAgendarFollowupTool({
              tenantId,
              sessionId,
              args: fnArgs
            });
          } else if (fnName === 'transfer_to_human') {
            toolResult = await this.executeTransferToHumanTool({
              tenantId,
              sessionId,
              args: fnArgs
            });
          } else if (fnName === 'enviar_segunda_via_nota_fiscal') {
            toolResult = await this.executeSegundaViaNotaFiscalTool({
              tenantId,
              sessionId,
              remoteJid
            });
          }

          messagesToSend.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify(toolResult)
          });
        }
      } else {
        finalAssistantText = responseMessage.content || '';
        break;
      }
    }

    if (!finalAssistantText || !finalAssistantText.trim()) {
      console.warn('[AIEngine] LLM não retornou texto final legível.');
      return null;
    }

    // Releitura pós-tools para verificar o estado atualizado de dados_lead nesta rodada
    let postToolDadosLead = dlSess;
    if (sessionId) {
      try {
        const freshSessRes = await query(`SELECT dados_lead FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
        if (freshSessRes.rowCount > 0 && freshSessRes.rows[0].dados_lead && typeof freshSessRes.rows[0].dados_lead === 'object') {
          postToolDadosLead = freshSessRes.rows[0].dados_lead;
        }
      } catch (e) {}
    }
    const postToolHasValidAddress = promptCompiler.isLeadAddressSatisfied(postToolDadosLead, aiConfig, customerProfile);
    const postToolQualCompleta = Boolean(
      postToolHasValidAddress &&
      postToolDadosLead.tipo_imovel &&
      (postToolDadosLead.principal_preocupacao || postToolDadosLead.preocupacao) &&
      (postToolDadosLead.faixa_investimento || postToolDadosLead.investimento)
    );

    // Guardas de conformidade pós-geração:
    // 1) Endereço completo quando exigido pelo painel
    // 2) Travas de calendário (nunca prometer "segunda a sábado" ou dias travados)
    // 3) Não ofertar agenda/perguntar dia/horário na WarNat Tech antes dos 4 dados essenciais
    const complianceIssues = [];
    const askedBairroWithoutStreet =
      requiresFullAddressForTurn &&
      !postToolHasValidAddress &&
      /\bbairro\b/i.test(finalAssistantText) &&
      !/(endere[cç]o\s+completo|\brua\b|logradouro|rua\s*,?\s*n[uú]mero)/i.test(finalAssistantText);

    if (askedBairroWithoutStreet) {
      complianceIssues.push('Pediu apenas bairro em vez do *endereço completo (rua, número, bairro e cidade em BH ou RMBH)* exigido no painel.');
    }

    const blockedNamesList = Array.isArray(calendarSnapshot?.blockedWeeklyDaysNames) ? calendarSnapshot.blockedWeeklyDaysNames : [];
    const openNamesList = Array.isArray(calendarSnapshot?.effectiveOpenDaysNames) ? calendarSnapshot.effectiveOpenDaysNames : [];
    const promisedSegASabDespiteBlock =
      blockedNamesList.length > 0 &&
      /segunda\s*(?:a|à|at[eé])\s*s[aá]bado/i.test(finalAssistantText);

    if (promisedSegASabDespiteBlock) {
      complianceIssues.push(`Citou disponibilidade de "segunda a sábado", mas no calendário atual do painel os dias [${blockedNamesList.join(', ')}] estão TRAVADOS e apenas [${openNamesList.join(', ') || 'nenhum'}] possuem atendimento aberto.`);
    }

    const askedDayTimeBeforeQual =
      isWarNatTechTenantCtx &&
      !postToolQualCompleta &&
      /(qual\s+(?:dia|data|hor[aá]rio)|vamos\s+agendar|temos\s+hor[aá]rios\s+dispon[ií]veis|melhor\s+dia\s+e\s+hor[aá]rio)/i.test(finalAssistantText);

    if (askedDayTimeBeforeQual) {
      const missingNow = [];
      if (!postToolHasValidAddress) missingNow.push(requiresFullAddressForTurn ? 'endereço completo (rua, número, bairro e cidade)' : 'bairro/cidade');
      if (!postToolDadosLead.tipo_imovel) missingNow.push('tipo de imóvel');
      if (!(postToolDadosLead.principal_preocupacao || postToolDadosLead.preocupacao)) missingNow.push('principal preocupação');
      if (!(postToolDadosLead.faixa_investimento || postToolDadosLead.investimento)) missingNow.push('faixa de investimento pretendida');
      complianceIssues.push(`Convidou para agendar ou perguntou dia/horário antes de concluir os 4 dados essenciais de qualificação (ainda falta: ${missingNow.join(', ')}). NÃO ofereça agenda nem mencione dias disponíveis ainda; faça apenas a próxima pergunta pendente (uma por vez).`);
    }

    if (complianceIssues.length > 0 && this.openai) {
      console.warn(`[AIEngine] Correção automática de conformidade (${complianceIssues.length} ajuste(s)): ${complianceIssues.join(' | ')}`);
      try {
        const rewriteRes = await this.openai.chat.completions.create({
          model: 'gpt-4o-mini',
          temperature: 0.1,
          messages: [
            {
              role: 'system',
              content: `Você é um revisor estrito de conformidade com o painel e calendário do sistema.
Reescreva a resposta rascunho corrigindo TODAS as não conformidades abaixo, mantendo o mesmo acolhimento, valores/taxas e tom natural de WhatsApp:
- ${complianceIssues.join('\n- ')}
Configuração atual do painel: ${aiConfig?.diretrizes_funil || 'Seguir qualificação consultiva (1 pergunta por vez) e respeitar calendário.'}`
            },
            {
              role: 'user',
              content: `Rascunho original para corrigir:\n\n${finalAssistantText}`
            }
          ]
        });
        const rewritten = rewriteRes.choices?.[0]?.message?.content?.trim();
        if (rewritten) {
          finalAssistantText = rewritten;
        }
      } catch (rewriteErr) {
        console.warn('[AIEngine] Falha ao reescrever resposta para conformidade:', rewriteErr.message);
      }

      if (askedBairroWithoutStreet && /\bbairro\b/i.test(finalAssistantText) && !/(endere[cç]o\s+completo|\brua\b|logradouro)/i.test(finalAssistantText)) {
        finalAssistantText = finalAssistantText
          .replace(/Em qual bairro e cidade[^?\n]*\?/gi, 'Qual é o *endereço completo* do imóvel (*rua, número, bairro e cidade em BH ou RMBH*)?')
          .replace(/\bbairro e cidade\b/gi, 'endereço completo (rua, número, bairro e cidade)');
      }
      if (blockedNamesList.length > 0 && /segunda\s*(?:a|à|at[eé])\s*s[aá]bado/i.test(finalAssistantText)) {
        finalAssistantText = finalAssistantText.replace(
          /segunda\s*(?:a|à|at[eé])\s*s[aá]bado/gi,
          openNamesList.length > 0 ? openNamesList.join(' e ') : 'os dias livres no calendário'
        );
      }
    }

    finalAssistantText = formatAutomationStartSignature(finalAssistantText, aiConfig);

    // 4. Decide se a resposta será enviada em Áudio (TTS) ou Texto
    const modoRespostaAudio = aiConfig.responder_com_audio || 'texto';
    const hasAudioInput = !!isAudio || (typeof userMessage === 'string' && userMessage.startsWith('[audio]'));
    const shouldSendAudio = (
      modoRespostaAudio === 'sempre' ||
      (modoRespostaAudio === 'quando_receber_audio' && hasAudioInput)
    );

    const tempoRespostaSeg = Math.max(0, parseInt(aiConfig.tempo_resposta_segundos !== undefined ? aiConfig.tempo_resposta_segundos : 3, 10));
    const delayMs = tempoRespostaSeg * 1000;

    let sendRes;
    let sentMediaType = 'text';

    if (shouldSendAudio) {
      console.log(`[AIEngine] Gerando áudio humanizado (Voz: ${aiConfig.voz_ia || 'nova'}) para ${remoteJid} (delay: ${tempoRespostaSeg}s)...`);
      try {
        await evolutionService.sendPresence(instanceName, remoteJid, 'recording');
        const speech = await ttsService.generateSpeech(finalAssistantText, {
          voice: aiConfig.voz_ia || 'nova'
        });

        sendRes = await evolutionService.sendWhatsAppAudio(instanceName, remoteJid, speech.base64, { delay: delayMs });
        sentMediaType = 'audio';
      } catch (audioErr) {
        console.warn(`[AIEngine] Aviso ao gerar/enviar áudio TTS (${audioErr.message}). Fallback para texto.`);
        sendRes = await evolutionService.sendTextMessage(instanceName, remoteJid, finalAssistantText, { delay: delayMs });
        sentMediaType = 'text';
      }
    } else {
      console.log(`[AIEngine] Enviando resposta humanizada em texto para ${remoteJid} (delay: ${tempoRespostaSeg}s)...`);
      await evolutionService.sendPresence(instanceName, remoteJid, 'composing');
      sendRes = await evolutionService.sendTextMessage(instanceName, remoteJid, finalAssistantText, { delay: delayMs });
      sentMediaType = 'text';
    }

    if (sendRes && sendRes.simulated) {
      console.warn(`[AIEngine] ❌ Falha real na entrega via Evolution API para ${remoteJid} (${sendRes.messageId}). Mensagem NÃO marcada como entregue ao WhatsApp.`);
    } else if (sendRes && sendRes.messageId) {
      // 5. Grava no Cache Anti-Loop (TTL 60s)
      await messageCache.setBotSent(sendRes.messageId, 60);

      // 6. Salva no banco de dados na tabela chat_messages
      await query(
        `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, message_id)
         VALUES ($1, $2, 'assistant', $3, $4, $5)`,
        [sessionId, tenantId, finalAssistantText.trim(), sentMediaType, sendRes.messageId]
      );

      // 7. Atualiza interação e rastreamento exato de último contato (outbound)
      await query(
        `UPDATE chat_sessions
         SET last_outbound_at = now(),
             last_contact_at = now(),
             last_interaction = now(),
             queued_at = (CASE WHEN status_atendimento = 'ia_ativa' THEN NULL ELSE COALESCE(queued_at, now()) END)
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );

      console.log(`[AIEngine] Resposta enviada (${sentMediaType}) e persistida com sucesso (messageId: ${sendRes.messageId}).`);
    }

    return {
      success: true,
      deliveryFailed: Boolean(sendRes && sendRes.simulated),
      messageId: sendRes ? sendRes.messageId : null,
      replyText: finalAssistantText,
      mediaType: sentMediaType
    };
  }

  formatAutomationStartSignature(text, aiConfig) {
    return formatAutomationStartSignature(text, aiConfig);
  }
}

module.exports = new AiEngineService();
module.exports.AiEngineService = AiEngineService;
module.exports.TOOLS_DEFINITIONS = TOOLS_DEFINITIONS;
module.exports.formatAutomationStartSignature = formatAutomationStartSignature;
module.exports.resolveLockFromList = resolveLockFromList;
module.exports.parseDiasSemana = parseDiasSemana;
module.exports.DIAS_SEMANA_SLUGS = DIAS_SEMANA_SLUGS;
module.exports.getDayOfWeekInfo = getDayOfWeekInfo;
