// ==============================================================================
// Webhook Controller - Multi-Tenant SaaS
// Proteção Anti-Loop (fromMe), Detecção de Operador Humano, Mídia e Debounce
// ==============================================================================

const { query } = require('../database/db');
const evolutionService = require('../services/evolution.service');
const messageCache = require('../services/message-cache.service');
const audioTranscriptionService = require('../services/audio-transcription.service');
const ttsService = require('../services/tts.service');
const entitlementsService = require('../services/entitlements.service');
const supplierService = require('../services/supplier.service');
const crmAdvancedService = require('../services/crm-advanced.service');
const { normalizePhoneDigits } = supplierService;
const { buildBrJidCandidates } = crmAdvancedService;
const historySyncService = require('../services/history-sync.service');
const { formatAutomationStartSignature } = require('../services/ai-engine.service');

class WebhookController {
  constructor() {
    // Mapa de buffer para debounce de mensagens rápidas (3 segundos)
    // Key: `${tenantId}:${remoteJid}` -> { timer, messages: [], tenant, session }
    this.debounceBuffers = new Map();
    this.DEBOUNCE_DELAY_MS = 3000;
    this.seenIncomingMessageIds = new Map();

    // Callback para processamento da LLM (injetado pela Engine de IA ou padrão)
    try {
      const aiEngine = require('../services/ai-engine.service');
      this.aiProcessor = (params) => aiEngine.processTurn(params);
    } catch (e) {
      this.aiProcessor = null;
    }
  }

  /**
   * Permite que a Engine de IA registre seu manipulador para processamento de turnos
   */
  setAIProcessor(processorFn) {
    this.aiProcessor = processorFn;
  }

  /**
   * Valida se a automação está autorizada a responder com base no dia e horário configurados (Horário de Brasília)
   */
  checkAutomationOperatingHours(aiConfig, referenceDate = null) {
    if (!aiConfig) return { isOpen: true, reason: 'no_config_fallback' };

    // Se a restrição de horário estiver desligada (automacao_horario_ativo === false), opera 24/7
    if (aiConfig.automacao_horario_ativo === false) {
      return { isOpen: true, reason: '24_7_always_active' };
    }

    const baseDate = referenceDate ? new Date(referenceDate) : new Date();
    const brDate = new Date(baseDate.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    const DAYS_MAP = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
    const currentDayName = DAYS_MAP[brDate.getDay()];
    const hours = String(brDate.getHours()).padStart(2, '0');
    const minutes = String(brDate.getMinutes()).padStart(2, '0');
    const currentTime = `${hours}:${minutes}`;

    const normalizeDay = (d) => String(d || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace('-feira', '')
      .trim();

    const rawDays = aiConfig.automacao_dias_semana ||
      aiConfig.regras_agendamento?.dias_atendimento ||
      aiConfig.regras_agendamento?.dias ||
      ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

    const activeDays = (Array.isArray(rawDays) ? rawDays : []).map(normalizeDay);

    const inicio = aiConfig.automacao_horario_inicio || aiConfig.regras_agendamento?.horario_inicio || '08:00';
    const fim = aiConfig.automacao_horario_fim || aiConfig.regras_agendamento?.horario_fim || '18:00';

    const isDayAllowed = activeDays.includes(currentDayName);
    const isTimeAllowed = inicio <= fim
      ? (currentTime >= inicio && currentTime <= fim)
      : (currentTime >= inicio || currentTime <= fim);

    return {
      isOpen: isDayAllowed && isTimeAllowed,
      currentDay: currentDayName,
      currentTime,
      inicio,
      fim,
      activeDays,
      isDayAllowed,
      isTimeAllowed
    };
  }

  /**
   * Resolve o tenant e a sessão a partir do payload da Evolution API
   */
  async resolveTenantAndSession(payload) {
    const instanceName = payload.instance || payload.instanceName || payload.data?.instance || payload.data?.instanceName;
    let tenantId = null;

    if (instanceName) {
      const instRes = await query(
        `SELECT tenant_id FROM tenant_whatsapp_instances WHERE LOWER(instance_name) = LOWER($1) LIMIT 1`,
        [instanceName]
      );
      if (instRes.rowCount > 0) {
        tenantId = instRes.rows[0].tenant_id;
      } else {
        // Tenta resolver por sufixo de 6 caracteres do tenant ID no slug da instância (ex: wn-velas-artesanais-a4e769)
        const suffixMatch = String(instanceName).match(/-([a-f0-9]{6})$/i);
        if (suffixMatch) {
          const tenantBySuffix = await query(
            `SELECT id FROM tenants WHERE CAST(id AS text) LIKE $1 LIMIT 1`,
            [`${suffixMatch[1]}%`]
          );
          if (tenantBySuffix.rowCount > 0) {
            tenantId = tenantBySuffix.rows[0].id;
            // Auto-vincula a instância no banco se estava pendente
            await query(
              `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, status)
               VALUES ($1, $2, 'open')
               ON CONFLICT (tenant_id) DO UPDATE SET instance_name = EXCLUDED.instance_name, status = 'open', updated_at = now()`,
              [tenantId, instanceName]
            ).catch(() => {});
          }
        }
      }
    }

    if (!tenantId) {
      throw new Error(`Instância WhatsApp "${instanceName || 'desconhecida'}" não está associada a nenhuma empresa cadastrada.`);
    }

    return { tenantId, instanceName };
  }

  /**
   * Processador principal do webhook da Evolution API
   */
  async handleWebhook(payload) {
    if (!payload || !payload.event) {
      return { handled: false, reason: 'payload_sem_evento' };
    }

    const eventName = String(payload.event).toLowerCase().replace(/_/g, '.');

    // 1. Atualização de estado da conexão
    if (eventName === 'connection.update') {
      const instanceName = payload.instance || payload.instanceName || payload.data?.instance;
      const state = payload.data?.state;
      if (instanceName && state) {
        const normalizedState = state === 'open' ? 'open' : state === 'connecting' ? 'connecting' : 'disconnected';
        await query(
          `UPDATE tenant_whatsapp_instances 
           SET status = $1, updated_at = now() 
           WHERE LOWER(instance_name) = LOWER($2)`,
          [normalizedState, instanceName]
        );

        // Se conectou, garante que o webhook está ativo na Evolution API
        if (normalizedState === 'open') {
          const defaultWebhook = evolutionService.getDefaultWebhookUrl ? evolutionService.getDefaultWebhookUrl() : 'https://warnat-panel-zro1.onrender.com/api/webhook/whatsapp';
          evolutionService.setWebhook(instanceName, defaultWebhook).catch(() => {});
        }
      }
      return { handled: true, event: 'connection.update' };
    }

    // ============================================================================
    // 2. ATENDIMENTO E LOG DE CHAMADAS DE VOZ E VÍDEO NO WHATSAPP
    // ============================================================================
    if (eventName === 'call') {
      const callData = payload.data || {};
      const callStatus = callData.status; // 'offer', 'ringing', 'reject', etc.
      const isVideo = !!callData.isVideo;
      const rawCallerJid = callData.from || callData.id;
      const altCallerPn = callData.fromPn || callData.callerPn || callData.remoteJidAlt;
      const callerJid = (rawCallerJid && String(rawCallerJid).includes('@lid') && altCallerPn && String(altCallerPn).includes('@s.whatsapp.net'))
        ? altCallerPn
        : rawCallerJid;

      if (!callerJid || callerJid.includes('@g.us')) {
        return { handled: true, action: 'call_ignored' };
      }

      const effectiveJid = callerJid.includes('@') ? callerJid : `${callerJid}@s.whatsapp.net`;
      const { tenantId, instanceName } = await this.resolveTenantAndSession(payload);

      // Rejeita a chamada na Evolution API para não tocar infinitamente
      if (callData.id) {
        await evolutionService.rejectCall(instanceName, callData.id).catch(() => {});
      }

      // Se for apenas encerramento/recusa, não duplica mensagens
      if (callStatus && callStatus !== 'offer' && callStatus !== 'ringing') {
        return { handled: true, event: 'call_status_update', status: callStatus };
      }

      const callTypeDesc = isVideo ? 'vídeo' : 'voz';
      const callMediaType = isVideo ? 'call_video' : 'call_voice';
      const callText = `[Chamada de ${callTypeDesc} recebida]`;

      console.log(`[Webhook] Chamada de ${callTypeDesc} recebida de ${effectiveJid} para tenant ${tenantId}`);

      // Obtém ou cria a sessão no CRM
      let sessionRes = await query(
        `SELECT id, status_atendimento, paused_until, dados_lead 
         FROM chat_sessions 
         WHERE tenant_id = $1 AND remote_jid = $2`,
        [tenantId, effectiveJid]
      );

      // Busca configurações de chamada e IA do tenant
      const aiConfigRes = await query(
        `SELECT atender_chamadas, mensagem_chamada, responder_com_audio, voz_ia, modo_atendimento,
                nome_assistente, incluir_assinatura_inicio, assinatura_inicio_texto
         FROM tenant_ai_configs WHERE tenant_id = $1`,
        [tenantId]
      );
      const aiConfig = aiConfigRes.rows[0] || {};
      const isManualTenant = aiConfig.modo_atendimento === 'manual';
      const initialStatus = isManualTenant ? 'manual' : 'ia_ativa';
      const initialPausedUntil = isManualTenant ? new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000) : null;
      const initialStage = isManualTenant ? 'manual' : 'novo';

      let session;
      if (sessionRes.rowCount === 0) {
        const newSession = await query(
          `INSERT INTO chat_sessions (tenant_id, remote_jid, client_name, status_atendimento, etapa_funil, paused_until, last_interaction)
           VALUES ($1, $2, $3, $4, $5, $6, now())
           RETURNING id, status_atendimento, paused_until, dados_lead`,
          [tenantId, effectiveJid, null, initialStatus, initialStage, initialPausedUntil]
        );
        session = newSession.rows[0];
      } else {
        session = sessionRes.rows[0];
        await query(
          `UPDATE chat_sessions SET last_interaction = now() WHERE id = $1 AND tenant_id = $2`,
          [session.id, tenantId]
        );
      }

      // Registra a tentativa de chamada no histórico
      await query(
        `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, message_id)
         VALUES ($1, $2, 'user', $3, $4, $5)`,
        [session.id, tenantId, callText, callMediaType, `call_${Date.now()}`]
      );

      // Se o tenant estiver em modo 100% manual, não envia resposta automática
      if (aiConfig.modo_atendimento === 'manual') {
        console.log(`[Webhook] Tenant em modo manual. Chamada registrada sem resposta automática.`);
        return { handled: true, action: 'call_logged_manual_mode', isVideo, callerJid: effectiveJid };
      }

      // Se o contato estiver em pausa humana ou manual
      const isContactManual = Boolean(
        session.status_atendimento === 'manual' ||
        session.status_atendimento === 'pausa_humana' ||
        session.status_atendimento === 'transbordado' ||
        session.etapa_funil === 'manual' ||
        (session.paused_until && new Date(session.paused_until).getTime() > Date.now())
      );
      if (isContactManual) {
        console.log(`[Webhook] Contato ${effectiveJid} em atendimento manual. Chamada registrada.`);
        return { handled: true, action: 'call_logged_contact_manual', isVideo, callerJid: effectiveJid };
      }

      // Se atender_chamadas estiver ativo (padrão true), envia resposta acolhedora da Nat
      if (aiConfig.atender_chamadas !== false) {
        let msgChamada = aiConfig.mensagem_chamada ||
          `Olá! Vi que você me ligou por chamada de ${callTypeDesc}. 😊 Como sou a Nat, assistente virtual da WarNat Tech, e nossos especialistas costumam estar em atendimentos externos e visitas técnicas em campo, nosso atendimento aqui pelo WhatsApp é realizado com total agilidade por mensagens de áudio e texto!\n\nComo posso te ajudar agora? Pode me mandar um áudio ou escrever por aqui que já te oriento imediatamente!`;

        msgChamada = msgChamada.replace(/chamada(\s+de\s+(voz|vídeo))?/i, `chamada de ${callTypeDesc}`);
        msgChamada = formatAutomationStartSignature(msgChamada, aiConfig);

        let sendRes;
        let sentMediaType = 'text';

        if (aiConfig.responder_com_audio === 'sempre') {
          try {
            await evolutionService.sendPresence(instanceName, effectiveJid, 'recording');
            const speech = await ttsService.generateSpeech(msgChamada, { voice: aiConfig.voz_ia || 'nova' });
            sendRes = await evolutionService.sendWhatsAppAudio(instanceName, effectiveJid, speech.base64);
            sentMediaType = 'audio';
          } catch (ttsErr) {
            console.warn('[Webhook] Falha no TTS para chamada, enviando texto:', ttsErr.message);
            sendRes = await evolutionService.sendTextMessage(instanceName, effectiveJid, msgChamada);
          }
        } else {
          await evolutionService.sendPresence(instanceName, effectiveJid, 'composing');
          sendRes = await evolutionService.sendTextMessage(instanceName, effectiveJid, msgChamada);
        }

        if (sendRes?.messageId) {
          await messageCache.setBotSent(sendRes.messageId, 60);
          await query(
            `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, message_id)
             VALUES ($1, $2, 'assistant', $3, $4, $5)`,
            [session.id, tenantId, msgChamada, sentMediaType, sendRes.messageId]
          );
        }

        return {
          handled: true,
          action: 'call_answered_with_bot_notice',
          isVideo,
          callerJid: effectiveJid,
          sentMediaType
        };
      }

      return { handled: true, action: 'call_logged_no_auto_reply', isVideo, callerJid: effectiveJid };
    }

    // Aceita apenas eventos de mensagens novas
    if (eventName !== 'messages.upsert') {
      return { handled: false, reason: 'evento_ignorado' };
    }

    const data = payload.data;
    if (!data || !data.key) {
      return { handled: false, reason: 'dados_de_mensagem_ausentes' };
    }

    const { remoteJid, fromMe, id: messageId } = data.key;
    const remoteJidAlt = data.key.remoteJidAlt || data.key.senderPn || data.key.participantAlt || (data.key.participant && String(data.key.participant).includes('@s.whatsapp.net') ? data.key.participant : null);

    // Ignora grupos e transmissões de status
    if (!remoteJid || remoteJid.includes('@g.us') || remoteJid === 'status@broadcast') {
      return { handled: true, action: 'grupo_ou_broadcast_ignorado' };
    }

    // Resolve LID para número real do WhatsApp
    let effectiveJid = remoteJid;
    if (remoteJid.includes('@lid') && remoteJidAlt && String(remoteJidAlt).includes('@s.whatsapp.net')) {
      effectiveJid = remoteJidAlt;
    }

    const { tenantId, instanceName } = await this.resolveTenantAndSession(payload);
    const sanitizePushName = (raw) => {
      if (!raw || typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const lower = trimmed.toLowerCase();
      if (['você', 'voce', 'eu', 'cliente', 'null', 'undefined'].includes(lower)) return null;
      if (trimmed.includes('@lid') || /^\+?[\d\s().-]+$/.test(trimmed)) return null;
      return trimmed;
    };
    const pushName = fromMe ? null : sanitizePushName(data.pushName);

    // ============================================================================
    // 1. TRAVA DE AUTO-LOOP E DETECÇÃO DE OPERADOR HUMANO (fromMe: true)
    // ============================================================================
    if (fromMe) {
      // Checa se a mensagem foi originada pelo nosso bot
      const isFromBot = await messageCache.isBotSent(messageId);

      if (isFromBot) {
        // Disparado pela nossa própria IA: ignora para evitar loop infinito
        return { handled: true, action: 'ignored_bot_sent', messageId };
      }

      // NÃO está no cache do bot: OPERADOR HUMANO enviou pelo WhatsApp físico!
      console.log(`[Webhook] Operador humano detectado no celular físico para ${effectiveJid}!`);

      // Busca configuração de tempo de pausa do tenant
      const aiConfigRes = await query(
        `SELECT pausa_automatica_minutos FROM tenant_ai_configs WHERE tenant_id = $1`,
        [tenantId]
      );
      const pausaMinutos = aiConfigRes.rowCount > 0 ? (aiConfigRes.rows[0].pausa_automatica_minutos || 45) : 45;

      // Atualiza ou cria a sessão de chat ativando a pausa humana
      const pausedUntil = new Date(Date.now() + (pausaMinutos * 60 * 1000));

      const sessionRes = await query(
        `INSERT INTO chat_sessions (tenant_id, remote_jid, client_name, telefone_normalizado, status_atendimento, paused_until, pending_after_hours_followup, after_hours_last_user_msg, last_outbound_at, last_contact_at, last_interaction, first_human_reply_at)
         VALUES ($1, $2, $3, $4, 'pausa_humana', $5, false, NULL, now(), now(), now(), now())
         ON CONFLICT (tenant_id, remote_jid) 
         DO UPDATE SET 
           status_atendimento = 'pausa_humana',
           paused_until = $5,
           pending_after_hours_followup = false,
           after_hours_last_user_msg = NULL,
           last_outbound_at = now(),
           last_contact_at = now(),
           last_interaction = now(),
           first_human_reply_at = (CASE
             WHEN chat_sessions.first_human_reply_at IS NULL
               OR (chat_sessions.queued_at IS NOT NULL AND chat_sessions.first_human_reply_at < chat_sessions.queued_at)
             THEN now()
             ELSE chat_sessions.first_human_reply_at
           END)
         RETURNING id`,
        [tenantId, effectiveJid, pushName, effectiveJid.includes('@lid') ? null : normalizePhoneDigits(effectiveJid), pausedUntil]
      );

      const sessionId = sessionRes.rows[0].id;

      // Registra a mensagem enviada pelo humano no banco
      const humanText = data.message?.conversation || data.message?.extendedTextMessage?.text || '[Mensagem humana no celular]';
      await query(
        `INSERT INTO chat_messages (session_id, tenant_id, role, content, message_id)
         VALUES ($1, $2, 'assistant', $3, $4)`,
        [sessionId, tenantId, humanText, messageId]
      );

      console.log(`[Webhook] IA pausada para ${effectiveJid} até ${pausedUntil.toISOString()} (${pausaMinutos} min).`);

      return {
        handled: true,
        action: 'human_operator_takeover_activated',
        pausedUntil,
        pausaMinutos
      };
    }

    // Resolve JID equivalente brasileiro (8 vs 9 dígitos após DDD) via helper único centralizado
    const jidCandidates = buildBrJidCandidates(effectiveJid);
    const normPhone = effectiveJid.includes('@lid') ? null : normalizePhoneDigits(effectiveJid);

    // ============================================================================
    // 2. OBTÉM OU CRIA A SESSÃO DO CLIENTE NO BANCO DE DADOS
    // ============================================================================
    let sessionRes = await query(
      `SELECT id, remote_jid, status_atendimento, paused_until, etapa_funil, lifecycle_status, motivo_perda, dados_lead, pending_after_hours_followup, after_hours_notice_sent_at 
       FROM chat_sessions 
       WHERE tenant_id = $1 AND remote_jid = ANY($2::text[])
       ORDER BY (CASE WHEN remote_jid = $3 THEN 0 ELSE 1 END), last_interaction DESC
       LIMIT 1`,
      [tenantId, jidCandidates, effectiveJid]
    );

    let session;
    if (sessionRes.rowCount === 0) {
      // Verifica o modo de atendimento do tenant para inicializar a sessão corretamente
      const aiConfigRes = await query(
        `SELECT modo_atendimento FROM tenant_ai_configs WHERE tenant_id = $1`,
        [tenantId]
      );
      const isManualTenant = aiConfigRes.rows[0]?.modo_atendimento === 'manual';
      const initialStatus = isManualTenant ? 'manual' : 'ia_ativa';
      const initialPausedUntil = isManualTenant ? new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000) : null;

      const newSession = await query(
        `INSERT INTO chat_sessions (
           tenant_id, remote_jid, client_name, telefone_normalizado, origem, lifecycle_status,
           status_atendimento, etapa_funil, paused_until, last_inbound_at, last_contact_at, last_interaction
         )
         VALUES ($1, $2, $3, $4, 'WhatsApp Automático', 'ativo', $5, $6, $7, now(), now(), now())
         RETURNING id, remote_jid, status_atendimento, paused_until, etapa_funil, lifecycle_status, motivo_perda, dados_lead, pending_after_hours_followup, after_hours_notice_sent_at`,
        [tenantId, effectiveJid, pushName, normPhone, initialStatus, isManualTenant ? 'manual' : 'novo', initialPausedUntil]
      );
      session = newSession.rows[0];
    } else {
      session = sessionRes.rows[0];
      if (session.remote_jid && session.remote_jid !== effectiveJid) {
        effectiveJid = session.remote_jid;
      }
      await query(
        `UPDATE chat_sessions 
         SET last_inbound_at = now(),
             last_contact_at = now(),
             last_interaction = now(),
             telefone_normalizado = COALESCE(NULLIF(telefone_normalizado, ''), $4),
             client_name = COALESCE($1, NULLIF(TRIM(client_name), ''))
         WHERE id = $2 AND tenant_id = $3`,
        [pushName || null, session.id, tenantId, normPhone]
      );
    }

    // ============================================================================
    // 3. TRATAMENTO DE CONTEÚDO E EDGE CASES (ÁUDIO, FOTOS, TEXTO VAZIO)
    // ============================================================================
    let text = '';
    let isMediaAcknowledgmentNeeded = false;
    let mediaResponseText = '';
    let isAudioMessage = false;

    if (data.message?.conversation) {
      text = data.message.conversation;
    } else if (data.message?.extendedTextMessage?.text) {
      text = data.message.extendedTextMessage.text;
    } else if (data.message?.speechToText) {
      // Áudio transcrito previamente
      const speech = typeof data.message.speechToText === 'string'
        ? data.message.speechToText
        : (data.message.speechToText?.text || '');
      text = speech ? (speech.startsWith('[audio]') ? speech : `[audio] ${speech}`) : '';
      isAudioMessage = true;
    } else if (data.message?.audioMessage) {
      // Mensagem de Áudio / Nota de Voz do WhatsApp
      isAudioMessage = true;
      let audioBase64 = data.message.base64 || data.base64 || data.message.audioMessage.base64;

      if (!audioBase64) {
        audioBase64 = await evolutionService.getBase64FromMediaMessage(instanceName, data.key, data.message);
      }

      if (audioBase64) {
        console.log(`[Webhook] Transcrevendo áudio recebido de ${effectiveJid} via OpenAI Whisper...`);
        const transcription = await audioTranscriptionService.transcribeAudio(audioBase64, {
          mimetype: data.message.audioMessage.mimetype || 'audio/ogg'
        });

        if (transcription && transcription.trim()) {
          console.log(`[Webhook] Áudio transcrito com sucesso: "${transcription}"`);
          text = `[audio] ${transcription.trim()}`;
        }
      }

      // Se não conseguiu transcrever por áudio vazio ou falha externa
      if (!text || !text.trim()) {
        text = '[áudio do cliente]';
        isMediaAcknowledgmentNeeded = true;
        mediaResponseText = 'Recebi seu áudio! Nossa equipe já está atenta e ouvindo a sua mensagem.';
      }
    } else if (data.message?.imageMessage) {
      // Imagem / Foto do local com legenda ou avulsa
      if (data.message.imageMessage.caption && data.message.imageMessage.caption.trim()) {
        text = data.message.imageMessage.caption.trim();
      } else {
        text = '[foto/imagem enviada pelo cliente]';
        isMediaAcknowledgmentNeeded = true;
        mediaResponseText = 'Recebi a sua foto! Imagens e fotos do local são analisadas detalhadamente pelo nosso especialista técnico.';
      }
    } else if (data.message?.videoMessage) {
      // Vídeo enviado pelo cliente
      if (data.message.videoMessage.caption && data.message.videoMessage.caption.trim()) {
        text = data.message.videoMessage.caption.trim();
      } else {
        text = '[vídeo enviado pelo cliente]';
        isMediaAcknowledgmentNeeded = true;
        mediaResponseText = 'Recebi o seu vídeo! Nossa equipe já está verificando os detalhes da gravação.';
      }
    } else if (data.message?.documentMessage) {
      const doc = data.message.documentMessage;
      const fileName = doc.fileName || doc.filename || 'documento';
      if (doc.caption && doc.caption.trim()) {
        text = `[Documento: ${fileName}] ${doc.caption.trim()}`;
      } else {
        text = `[Documento anexado: ${fileName}]`;
      }
    } else if (data.message?.locationMessage) {
      // Localização geográfica compartilhada (Google Maps link)
      const loc = data.message.locationMessage;
      const lat = loc.degreesLatitude;
      const long = loc.degreesLongitude;
      const name = loc.name ? ` (${loc.name})` : '';
      const address = loc.address ? ` - ${loc.address}` : '';
      text = `[Localização compartilhada: https://maps.google.com/?q=${lat},${long}${name}${address}]`;
    } else if (data.message?.contactMessage || data.message?.contactsArrayMessage) {
      // Contato ou lista de contatos (vCard)
      const contact = data.message.contactMessage || data.message.contactsArrayMessage?.contacts?.[0];
      const dispName = contact?.displayName || 'Contato';
      text = `[Contato compartilhado: ${dispName}]`;
    } else if (data.message?.stickerMessage) {
      // Figurinha / Sticker
      text = '[Figurinha enviada pelo cliente]';
    }

    // Proteção contra payload vazio: não deixa quebrar a LLM
    if (!text || !text.trim()) {
      return { handled: true, action: 'empty_payload_ignored' };
    }

    // Deduplicação atômica de webhook (impede processamento dobrado se webhook global + instância dispararem juntos)
    if (messageId) {
      const dedupKey = `${tenantId}:${messageId}`;
      const nowMs = Date.now();
      const prevTs = this.seenIncomingMessageIds.get(dedupKey);
      if (prevTs && (nowMs - prevTs) < 120000) {
        return { handled: true, action: 'duplicate_webhook_ignored', messageId };
      }
      this.seenIncomingMessageIds.set(dedupKey, nowMs);
      if (this.seenIncomingMessageIds.size > 2000) {
        for (const [k, ts] of this.seenIncomingMessageIds.entries()) {
          if (nowMs - ts > 120000) this.seenIncomingMessageIds.delete(k);
        }
      }
      const dupDb = await query(
        `SELECT id FROM chat_messages WHERE tenant_id = $1 AND message_id = $2 LIMIT 1`,
        [tenantId, messageId]
      ).catch(() => ({ rowCount: 0 }));
      if (dupDb.rowCount > 0) {
        return { handled: true, action: 'duplicate_message_ignored', messageId };
      }
    }

    // Determina o tipo de mídia exato para persistência
    let detectedMediaType = 'text';
    if (isAudioMessage) detectedMediaType = 'audio';
    else if (data.message?.imageMessage) detectedMediaType = 'image';
    else if (data.message?.videoMessage) detectedMediaType = 'video';
    else if (data.message?.documentMessage) detectedMediaType = 'document';
    else if (data.message?.locationMessage) detectedMediaType = 'location';
    else if (data.message?.contactMessage || data.message?.contactsArrayMessage) detectedMediaType = 'contact';
    else if (data.message?.stickerMessage) detectedMediaType = 'sticker';

    // Salva a mensagem recebida no histórico do banco de dados (não lida)
    await query(
      `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, message_id, is_read)
       VALUES ($1, $2, 'user', $3, $4, $5, false)`,
      [session.id, tenantId, text.trim(), detectedMediaType, messageId]
    );

    // Atualiza queued_at para cálculo preciso de TME (inicia nova contagem se ticket estava fechado ou antes do último reset) e incrementa não lidas
    const resetRes = await query(
      `SELECT analytics_reset_at FROM tenant_ai_configs WHERE tenant_id = $1`,
      [tenantId]
    ).catch(() => ({ rows: [] }));
    const resetAt = resetRes.rows[0]?.analytics_reset_at || null;

    const isLostLeadReturning = Boolean(
      session.etapa_funil === 'perdido' ||
      session.lifecycle_status === 'perdido'
    );

    await query(
      `UPDATE chat_sessions 
       SET queued_at = (CASE
             WHEN queued_at IS NULL
               OR closed_at IS NOT NULL
               OR ($3::timestamptz IS NOT NULL AND queued_at < $3::timestamptz)
             THEN now()
             ELSE queued_at
           END),
           first_human_reply_at = (CASE
             WHEN closed_at IS NOT NULL
               OR ($3::timestamptz IS NOT NULL AND (queued_at IS NULL OR queued_at < $3::timestamptz))
             THEN NULL
             ELSE first_human_reply_at
           END),
           closed_at = (CASE WHEN $4::boolean THEN closed_at ELSE NULL END),
           lost_returned_contact = (CASE WHEN $4::boolean THEN true ELSE lost_returned_contact END),
           last_inbound_at = now(),
           last_contact_at = now(),
           last_interaction = now(),
           unread_count = COALESCE(unread_count, 0) + 1
       WHERE id = $1 AND tenant_id = $2`,
      [session.id, tenantId, resetAt, isLostLeadReturning]
    );

    if (isLostLeadReturning) {
      await crmAdvancedService.logActivity(query, {
        tenantId,
        sessionId: session.id,
        activityType: 'whatsapp_inbound',
        channel: 'whatsapp',
        title: 'Lead perdido retornou contato no WhatsApp',
        description: text.trim().slice(0, 300),
        metadata: { messageId: messageId || null, preserved_loss_reason: session.motivo_perda || null }
      }).catch(() => {});
    }

    // Cancela automaticamente follow-ups pendentes quando o cliente responde
    await query(
      `UPDATE crm_followups
       SET status = 'cancelado_resposta'
       WHERE session_id = $1 AND tenant_id = $2 AND status = 'pendente'`,
      [session.id, tenantId]
    ).catch((err) => {
      console.warn('[Webhook] Aviso ao cancelar follow-up pendente:', err.message);
    });

    // ============================================================================
    // 3B. BLOQUEIO DE AUTOMAÇÃO PARA FORNECEDORES CADASTRADOS DO TENANT
    // ============================================================================
    const activeSupplier = await supplierService.findActiveSupplier(tenantId, effectiveJid, remoteJidAlt);
    if (activeSupplier) {
      const farFuture = new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000);
      await query(
        `UPDATE chat_sessions
         SET status_atendimento = 'manual',
             etapa_funil = 'manual',
             paused_until = $1,
             pending_after_hours_followup = false,
             after_hours_last_user_msg = NULL,
             queued_at = NULL
         WHERE id = $2 AND tenant_id = $3`,
        [farFuture, session.id, tenantId]
      ).catch(() => {});

      console.log(`[Webhook] Fornecedor "${activeSupplier.nome}" (${effectiveJid}) detectado no tenant ${tenantId}. Automação silenciada permanentemente.`);
      return {
        handled: true,
        action: 'supplier_automation_bypassed',
        supplierId: activeSupplier.id,
        supplierName: activeSupplier.nome
      };
    }

    // ============================================================================
    // 4. VERIFICAÇÃO DE ATENDIMENTO MANUAL GLOBAL (TENANT) OU POR CONTATO INDIVIDUAL
    // ============================================================================
    // A0) Checa se o tenant possui a feature 'automation_bots' liberada pelo plano (Regra 4)
    const canUseBots = await entitlementsService.canUseFeature(tenantId, 'automation_bots');
    if (!canUseBots) {
      console.log(`[Webhook] Tenant ${tenantId} sem permissão de automação (Plano Básico ou assinatura inativa). Mensagem salva para atendimento humano.`);
      return {
        handled: true,
        action: 'message_saved_human_queue_only',
        reason: 'automation_bots_feature_gated',
        tenantId
      };
    }

    // A) Busca configurações de IA e horários de atendimento do tenant
    const aiConfigRes = await query(
      `SELECT 
         c.modo_atendimento,
         c.nome_assistente,
         c.incluir_assinatura_inicio,
         c.assinatura_inicio_texto,
         c.nicho_atuacao,
         c.servicos_oferecidos,
         c.automacao_horario_ativo,
         c.automacao_dias_semana,
         c.automacao_horario_inicio,
         c.automacao_horario_fim,
         c.automacao_enviar_msg_fora_expediente,
         c.automacao_fora_expediente_msg,
         c.regras_agendamento,
         t.nome_empresa
       FROM tenant_ai_configs c
       JOIN tenants t ON t.id = c.tenant_id
       WHERE c.tenant_id = $1`,
      [tenantId]
    );
    const aiConfig = aiConfigRes.rows[0] || {};

    // Classifica interesse do contato em tempo real conforme sua solicitação (nunca usa categoria de outro nicho)
    try {
      const currentLeadData = typeof session.dados_lead === 'string'
        ? JSON.parse(session.dados_lead)
        : (session.dados_lead || {});
      const curServ = currentLeadData.servico || '';
      const isLegacyDecor = /^(?:Decoração de Festas & Eventos|Locação de Lustre|Decoração de Pergolado|Decoração com Painel|Decoração de Casamento|Festa de 15 Anos|Aniversário Infantil|Formatura \/ Evento|Decoração de Batizado|Chá Revelação \/ Bebê)$/i.test(curServ);
      if (!curServ || isLegacyDecor) {
        const inferred = historySyncService.inferRequestedInterest([{ role: 'user', content: text }], aiConfig);
        if (inferred || isLegacyDecor) {
          const mergedLeadData = { ...currentLeadData, servico: inferred || null };
          await query(
            `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2 AND tenant_id = $3`,
            [JSON.stringify(mergedLeadData), session.id, tenantId]
          );
          session.dados_lead = mergedLeadData;
        }
      }
    } catch {}
    const tenantModo = aiConfig.modo_atendimento || 'automacao';

    if (tenantModo === 'manual') {
      console.log(`[Webhook] Tenant ${tenantId} configurado em ATENDIMENTO 100% MANUAL GLOBAL. IA silenciada para todos os clientes.`);
      return {
        handled: true,
        action: 'tenant_manual_mode_active',
        tenantId
      };
    }

    // B) Checa se este contato específico está em atendimento manual ou com IA pausada
    const isContactManual = Boolean(
      session.status_atendimento === 'manual' ||
      session.status_atendimento === 'pausa_humana' ||
      session.status_atendimento === 'transbordado' ||
      session.etapa_funil === 'manual' ||
      (session.paused_until && new Date(session.paused_until).getTime() > Date.now())
    );

    if (isContactManual) {
      console.log(`[Webhook] Contato ${effectiveJid} em ATENDIMENTO MANUAL EXCLUSIVO (status: ${session.status_atendimento}, etapa: ${session.etapa_funil}, paused_until: ${session.paused_until}). Automação 100% silenciada.`);
      return {
        handled: true,
        action: 'message_saved_human_in_control',
        reason: 'contact_manual_mode_active',
        status: session.status_atendimento,
        pausedUntil: session.paused_until
      };
    }

    // C) Validação de Dias da Semana e Horários de Atendimento da Automação (Horário de Brasília)
    const scheduleCheck = this.checkAutomationOperatingHours(aiConfig);
    if (!scheduleCheck.isOpen) {
      console.log(`[Webhook] Fora do expediente da automação para o Tenant ${tenantId} (${scheduleCheck.currentDay} ${scheduleCheck.currentTime}). Dias ativos: ${JSON.stringify(scheduleCheck.activeDays)} Horário: ${scheduleCheck.inicio}-${scheduleCheck.fim}`);

      const shouldSendNotice = aiConfig.automacao_enviar_msg_fora_expediente !== false;
      let noticeDispatched = false;
      let followupQueued = false;

      if (shouldSendNotice) {
        const cooldownKey = `outside_notice:${tenantId}:${effectiveJid}`;
        const recentlyNotifiedInDb = Boolean(
          session.pending_after_hours_followup &&
          session.after_hours_notice_sent_at &&
          (Date.now() - new Date(session.after_hours_notice_sent_at).getTime()) < (2 * 60 * 60 * 1000)
        );
        const alreadySent = (await messageCache.has(cooldownKey)) || recentlyNotifiedInDb;

        if (!alreadySent) {
          const defaultOutsideMsg = 'Olá! Nosso atendimento no momento está fora do nosso horário de funcionamento. Registramos sua mensagem e responderemos assim que retornarmos!';
          const outsideMsgRaw = (aiConfig.automacao_fora_expediente_msg && aiConfig.automacao_fora_expediente_msg.trim())
            ? aiConfig.automacao_fora_expediente_msg.trim()
            : defaultOutsideMsg;
          const outsideMsg = formatAutomationStartSignature(outsideMsgRaw, aiConfig);

          try {
            const sendRes = await evolutionService.sendTextMessage(instanceName, effectiveJid, outsideMsg);
            const wasDelivered = Boolean(sendRes && sendRes.success === true && !sendRes.simulated);

            if (wasDelivered) {
              if (sendRes.messageId) {
                await messageCache.setBotSent(sendRes.messageId, 120);
                await query(
                  `INSERT INTO chat_messages (session_id, tenant_id, role, content, message_id)
                   VALUES ($1, $2, 'assistant', $3, $4)`,
                  [session.id, tenantId, outsideMsg, sendRes.messageId]
                );
              }
              // Cooldown de 2 horas (7200 segundos) para não bombardear o mesmo cliente fora do expediente
              await messageCache.set(cooldownKey, 7200);

              // REGRA ESTRITA: Somente quando o cliente manda mensagem fora do horário E a automação retorna
              // avisando que está fora do horário, agenda a retomada automática para o início do expediente.
              await query(
                `UPDATE chat_sessions
                 SET pending_after_hours_followup = true,
                     after_hours_notice_sent_at = now(),
                     after_hours_notice_msg_id = $1,
                     last_outbound_at = now(),
                     last_contact_at = now(),
                     after_hours_last_user_msg = CASE
                       WHEN pending_after_hours_followup = true AND after_hours_last_user_msg IS NOT NULL AND after_hours_last_user_msg <> ''
                         THEN after_hours_last_user_msg || E'\n' || $2
                       ELSE $2
                     END
                 WHERE id = $3 AND tenant_id = $4`,
                [sendRes.messageId || null, text.trim(), session.id, tenantId]
              );

              noticeDispatched = true;
              followupQueued = true;
              try {
                require('../services/after-hours-followup.service').notifyPendingQueued();
              } catch {}
              console.log(`[Webhook] Mensagem de fora do expediente enviada para ${effectiveJid} e retomada agendada para o início do expediente.`);
            } else {
              console.warn(`[Webhook] Mensagem de fora do expediente não foi entregue para ${effectiveJid}. Retomada NÃO agendada.`);
            }
          } catch (sendErr) {
            console.warn('[Webhook] Falha ao enviar mensagem de fora do expediente:', sendErr.message);
          }
        } else if (session.pending_after_hours_followup) {
          // Cliente já recebeu o aviso fora do expediente e enviou mais detalhes: acumula o contexto para a retomada
          await query(
            `UPDATE chat_sessions
             SET after_hours_last_user_msg = CASE
               WHEN after_hours_last_user_msg IS NOT NULL AND after_hours_last_user_msg <> ''
                 THEN after_hours_last_user_msg || E'\n' || $1
               ELSE $1
             END
             WHERE id = $2 AND tenant_id = $3 AND pending_after_hours_followup = true`,
            [text.trim(), session.id, tenantId]
          );
          followupQueued = true;
        }
      }

      return {
        handled: true,
        action: 'outside_operating_hours',
        tenantId,
        remoteJid: effectiveJid,
        currentDay: scheduleCheck.currentDay,
        currentTime: scheduleCheck.currentTime,
        noticeDispatched,
        followupQueued,
        reason: 'outside_business_hours'
      };
    }

    // Dentro do horário de atendimento: se havia retomada pendente, limpa para evitar envio duplicado pelo worker
    if (session.pending_after_hours_followup) {
      await query(
        `UPDATE chat_sessions
         SET pending_after_hours_followup = false, after_hours_last_user_msg = NULL
         WHERE id = $1 AND tenant_id = $2`,
        [session.id, tenantId]
      );
      session.pending_after_hours_followup = false;
    }

    // Se a mensagem for exclusivamente foto ou áudio não transcrito, responde com o aviso amigável
    if (isMediaAcknowledgmentNeeded && mediaResponseText) {
      const signedMediaText = formatAutomationStartSignature(mediaResponseText, aiConfig);
      const sendRes = await evolutionService.sendTextMessage(instanceName, effectiveJid, signedMediaText);
      if (sendRes.messageId) {
        await messageCache.setBotSent(sendRes.messageId, 60);
        await query(
          `INSERT INTO chat_messages (session_id, tenant_id, role, content, message_id)
           VALUES ($1, $2, 'assistant', $3, $4)`,
          [session.id, tenantId, signedMediaText, sendRes.messageId]
        );
      }
      return { handled: true, action: 'media_fallback_dispatched' };
    }

    // ============================================================================
    // 5. DEBOUNCE DE MENSAGENS (BUFFER DE 3 SEGUNDOS)
    // Consolidar mensagens picadas enviadas rapidamente antes de invocar a IA
    // ============================================================================
    const bufferKey = `${tenantId}:${effectiveJid}`;
    let buffer = this.debounceBuffers.get(bufferKey);

    if (buffer) {
      clearTimeout(buffer.timer);
      buffer.messages.push(text.trim());
      if (isAudioMessage) buffer.isAudio = true;
    } else {
      buffer = {
        tenantId,
        instanceName,
        sessionId: session.id,
        remoteJid: effectiveJid,
        pushName,
        messages: [text.trim()],
        isAudio: isAudioMessage,
        timer: null
      };
      this.debounceBuffers.set(bufferKey, buffer);
    }

    buffer.timer = setTimeout(async () => {
      this.debounceBuffers.delete(bufferKey);
      await this.dispatchDebouncedTurn(buffer);
    }, this.DEBOUNCE_DELAY_MS);

    return {
      handled: true,
      action: 'buffered_in_debounce',
      bufferLength: buffer.messages.length
    };
  }

  /**
   * Dispara a rodada consolidada de mensagens após o tempo de debounce
   */
  async dispatchDebouncedTurn(buffer) {
    const consolidatedText = buffer.messages.join('\n');
    console.log(`[Webhook] Debounce concluído para ${buffer.remoteJid}. Mensagem consolidada (${buffer.messages.length} partes, isAudio=${!!buffer.isAudio}):\n"${consolidatedText}"`);

    // Notifica presença "digitando..." ou gravando áudio no WhatsApp
    if (buffer.isAudio) {
      await evolutionService.sendPresence(buffer.instanceName, buffer.remoteJid, 'recording');
    } else {
      await evolutionService.sendPresence(buffer.instanceName, buffer.remoteJid, 'composing');
    }

    if (this.aiProcessor) {
      try {
        await this.aiProcessor({
          tenantId: buffer.tenantId,
          instanceName: buffer.instanceName,
          sessionId: buffer.sessionId,
          remoteJid: buffer.remoteJid,
          pushName: buffer.pushName,
          userMessage: consolidatedText,
          isAudio: !!buffer.isAudio
        });
      } catch (err) {
        console.error(`[Webhook] Erro no processamento da IA para ${buffer.remoteJid}:`, err.message);
      }
    } else {
      console.log(`[Webhook] Engine de IA (Fase 4) não conectada. Mensagem persistida.`);
    }
  }
}

module.exports = new WebhookController();
module.exports.WebhookController = WebhookController;
