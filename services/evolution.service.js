// ==============================================================================
// Evolution API Service - Multi-Tenant SaaS
// Gerenciamento de Instâncias WhatsApp, Conexão e Disparo de Mensagens com key.id
// ==============================================================================

const path = require('path');
const fs = require('fs');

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

class EvolutionApiService {
  constructor(baseUrl = null, apiKey = null) {
    this.primaryUrl = (baseUrl || process.env.SERVER_URL || envMap['SERVER_URL'] || 'https://warnat-evo-api.onrender.com').replace(/\/+$/, '');
    this.fallbackUrl = (process.env.FALLBACK_SERVER_URL || envMap['FALLBACK_SERVER_URL'] || '').replace(/\/+$/, '') || null;
    this.baseUrl = this.primaryUrl;
    this.apiKey = apiKey || process.env.AUTHENTICATION_API_KEY || envMap['AUTHENTICATION_API_KEY'] || 'SUA_CHAVE_GLOBAL_AQUI_123456';
    this._qrInFlight = new Map();
    this._lastRestartAt = new Map();
  }

  _extractErrorDetail(data) {
    if (!data) return 'Erro desconhecido';
    if (typeof data === 'string') return data;
    const nested = data?.response?.message;
    if (Array.isArray(nested)) return nested.map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join('; ');
    if (nested) return typeof nested === 'object' ? JSON.stringify(nested) : String(nested);
    return data.message || data.error || JSON.stringify(data);
  }

  _getBrAlternateNumber(digits) {
    const m = String(digits || '').match(/^55(\d{2})(9?)(\d{8})$/);
    if (!m) return null;
    const [, ddd, nine, core] = m;
    return nine ? `55${ddd}${core}` : `55${ddd}9${core}`;
  }

  /**
   * Determina a URL oficial do webhook para recepção de mensagens do WhatsApp
   */
  getDefaultWebhookUrl() {
    const rawUrl = process.env.WEBHOOK_URL ||
      envMap['WEBHOOK_URL'] ||
      (process.env.RENDER_EXTERNAL_URL ? `${process.env.RENDER_EXTERNAL_URL}/api/webhook/whatsapp` : null) ||
      (process.env.PANEL_URL ? `${process.env.PANEL_URL}/api/webhook/whatsapp` : null) ||
      'https://warnat-panel-zro1.onrender.com/api/webhook/whatsapp';
    return rawUrl.trim();
  }

  /**
   * Helper genérico para requisições HTTP à Evolution API com resiliência e fallback automático
   */
  async request(endpoint, options = {}) {
    const url = `${this.baseUrl}${endpoint}`;
    const headers = {
      'apikey': this.apiKey,
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'application/json',
      ...(options.headers || {})
    };

    const timeoutMs = options.timeout || 45000;
    const signal = options.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);

    try {
      const response = await fetch(url, {
        ...options,
        signal,
        headers
      });

      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        data = text;
      }

      return {
        status: response.status,
        ok: response.ok,
        data
      };
    } catch (fetchErr) {
      // Tenta fallback explícito apenas se configurado e sem sobrescrever permanentemente primaryUrl
      if (this.fallbackUrl && this.baseUrl !== this.fallbackUrl) {
        console.warn(`[EvolutionAPI] Falha em ${this.baseUrl} (${fetchErr.message}). Tentando fallback em ${this.fallbackUrl}...`);
        try {
          const fallbackSignal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
          const fallbackRes = await fetch(`${this.fallbackUrl}${endpoint}`, {
            ...options,
            signal: fallbackSignal,
            headers
          });
          const text = await fallbackRes.text();
          let data;
          try {
            data = JSON.parse(text);
          } catch (e) {
            data = text;
          }
          return {
            status: fallbackRes.status,
            ok: fallbackRes.ok,
            data
          };
        } catch (fbErr) {
          return {
            status: 503,
            ok: false,
            data: { error: fbErr.message }
          };
        }
      }

      return {
        status: 503,
        ok: false,
        data: { error: fetchErr.message }
      };
    }
  }

  /**
   * Cria uma nova instância na Evolution API para um tenant
   * @param {string} instanceName Nome único da instância
   * @param {object} options Opções adicionais (qrcode, webhook, etc.)
   */
  async createInstance(instanceName, options = {}) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');

    const payload = {
      instanceName,
      token: options.token || `token-${instanceName}-${Date.now()}`,
      qrcode: options.qrcode !== undefined ? options.qrcode : true,
      integration: options.integration || 'WHATSAPP-BAILEYS',
      reject_calls: options.rejectCalls || false,
      groupsIgnore: options.groupsIgnore !== undefined ? options.groupsIgnore : true,
      alwaysOnline: options.alwaysOnline !== undefined ? options.alwaysOnline : false,
      readMessages: options.readMessages || false,
      readStatus: options.readStatus || false,
      syncFullHistory: options.syncFullHistory !== undefined ? options.syncFullHistory : false
    };

    const res = await this.request('/instance/create', {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      throw new Error(`Falha ao criar instância: ${JSON.stringify(res.data)}`);
    }

    // Auto-configura o webhook imediatamente após a criação da instância
    this._lastRestartAt.set(instanceName, Date.now());
    const webhookUrl = options.webhookUrl || this.getDefaultWebhookUrl();
    try {
      await this.setWebhook(instanceName, webhookUrl);
      console.log(`[EvolutionAPI] Webhook auto-configurado para ${instanceName}: ${webhookUrl}`);
    } catch (whErr) {
      console.warn(`[EvolutionAPI] Aviso ao auto-configurar webhook para ${instanceName}:`, whErr.message);
    }

    return {
      success: true,
      instanceName,
      data: res.data
    };
  }

  /**
   * Reinicia a instância do WhatsApp (fecha sockets e reabre conexão Baileys)
   * @param {string} instanceName
   */
  async restartInstance(instanceName) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    this._lastRestartAt.set(instanceName, Date.now());
    try {
      const res = await this.request(`/instance/restart/${instanceName}`, {
        method: 'POST',
        timeout: 30000
      });
      return { success: res.ok, data: res.data };
    } catch (e) {
      console.warn(`[EvolutionAPI] Erro ao reiniciar instância ${instanceName}:`, e.message);
      return { success: false, error: e.message };
    }
  }

  /**
   * Recria a instância do WhatsApp do zero (útil quando Baileys trava com 401/440)
   * Aguarda a remoção efetiva antes de recriar para evitar corrida 403/404.
   * @param {string} instanceName
   */
  async recreateInstance(instanceName) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    try {
      await this.request(`/instance/logout/${instanceName}`, {
        method: 'DELETE',
        timeout: 15000
      }).catch(() => {});

      await this.request(`/instance/delete/${instanceName}`, {
        method: 'DELETE',
        timeout: 20000
      }).catch(() => {});

      let lastErr = null;
      for (let attempt = 1; attempt <= 5; attempt++) {
        await new Promise(r => setTimeout(r, attempt === 1 ? 1800 : 2000));
        try {
          const createRes = await this.createInstance(instanceName, { qrcode: true, syncFullHistory: false });
          return { success: true, data: createRes.data };
        } catch (crErr) {
          lastErr = crErr;
          if (!/already in use|403/i.test(crErr.message || '')) {
            throw crErr;
          }
        }
      }
      throw lastErr || new Error('Tempo limite ao recriar instância WhatsApp.');
    } catch (e) {
      console.warn(`[EvolutionAPI] Erro ao recriar instância ${instanceName}:`, e.message);
      return { success: false, error: e.message };
    }
  }

  /**
   * Obtém o QR Code ou status de pareamento da instância com proteção contra concorrência.
   * Nunca destrói uma sessão já pareada nem dispara sockets duplicados em paralelo.
   * @param {string} instanceName
   */
  async getQRCode(instanceName) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    if (this._qrInFlight.has(instanceName)) {
      return this._qrInFlight.get(instanceName);
    }

    const promise = (async () => {
      // 1. Verifica se a instância já está com conexão 'open' (já conectada)
      try {
        const statusCheck = await this.getInstanceStatus(instanceName);
        if (statusCheck && statusCheck.state === 'open') {
          return {
            success: true,
            instanceName,
            state: 'open',
            qrcode: null,
            base64: null,
            code: null,
            pairingCode: null
          };
        }
      } catch (stErr) {
        // Continua para tentativa de connect
      }

      // 2. Tenta obter QR Code da instância atual
      let res = await this.request(`/instance/connect/${instanceName}`, {
        method: 'GET',
        timeout: 35000
      });

      const resString = JSON.stringify(res.data || {});
      const isNotFound = !res.ok && (
        res.status === 404 ||
        resString.includes('not found') ||
        resString.includes('não encontrada') ||
        resString.includes('does not exist')
      );

      if (isNotFound) {
        console.log(`[EvolutionAPI] Instância ${instanceName} não encontrada na API. Criando automaticamente...`);
        try {
          const createRes = await this.createInstance(instanceName, { qrcode: true, syncFullHistory: false });
          const createQr = createRes.data?.qrcode;
          if (createQr?.base64 || createRes.data?.base64) {
            const base64Raw = createQr?.base64 || createRes.data?.base64;
            const formattedBase64 = base64Raw.startsWith('data:') ? base64Raw : `data:image/png;base64,${base64Raw}`;
            return {
              success: true,
              instanceName,
              state: 'connecting',
              pairingCode: createQr?.pairingCode || null,
              code: createQr?.code || null,
              base64: formattedBase64,
              raw: createRes.data
            };
          }
        } catch (crErr) {
          console.warn(`[EvolutionAPI] Erro ao auto-criar ${instanceName}:`, crErr.message);
        }
        res = await this.request(`/instance/connect/${instanceName}`, { method: 'GET', timeout: 35000 });
      }

      if (!res.ok && res.status >= 500) {
        throw new Error(`Servidor Evolution API (${this.baseUrl}) indisponível ou suspenso (HTTP ${res.status}).`);
      }

      // 3. Verifica se já conectou
      let qrRaw = res.data;
      const isAlreadyOpen = qrRaw?.instance?.state === 'open' || qrRaw?.state === 'open' || qrRaw?.connectionStatus === 'open';
      if (isAlreadyOpen) {
        return {
          success: true,
          instanceName,
          state: 'open',
          qrcode: null,
          base64: null,
          code: null,
          pairingCode: null
        };
      }

      // 4. Verifica se veio QR Code; se vier { count: 0 }, aguarda brevemente antes de um único restart
      let base64Raw = qrRaw?.base64 || qrRaw?.qrcode?.base64 || null;
      let code = qrRaw?.code || qrRaw?.qrcode?.code || null;
      let pairingCode = qrRaw?.pairingCode || qrRaw?.qrcode?.pairingCode || null;

      if (!base64Raw && !code) {
        await new Promise(r => setTimeout(r, 2500));
        res = await this.request(`/instance/connect/${instanceName}`, { method: 'GET', timeout: 35000 });
        qrRaw = res.data;
        base64Raw = qrRaw?.base64 || qrRaw?.qrcode?.base64 || null;
        code = qrRaw?.code || qrRaw?.qrcode?.code || null;
        pairingCode = qrRaw?.pairingCode || qrRaw?.qrcode?.pairingCode || null;
      }

      if (!base64Raw && !code) {
        const msSinceReset = Date.now() - (this._lastRestartAt.get(instanceName) || 0);
        if (msSinceReset >= 25000) {
          console.log(`[EvolutionAPI] Instância ${instanceName} sem QR Code (${JSON.stringify(qrRaw)}). Reiniciando socket Baileys...`);
          await this.restartInstance(instanceName);
          await new Promise(r => setTimeout(r, 2500));
        } else {
          console.log(`[EvolutionAPI] Instância ${instanceName} recém-iniciada (${Math.round(msSinceReset / 1000)}s). Aguardando QR sem reiniciar socket duplicado...`);
          await new Promise(r => setTimeout(r, 2500));
        }
        res = await this.request(`/instance/connect/${instanceName}`, { method: 'GET', timeout: 35000 });
        qrRaw = res.data;
        base64Raw = qrRaw?.base64 || qrRaw?.qrcode?.base64 || null;
        code = qrRaw?.code || qrRaw?.qrcode?.code || null;
        pairingCode = qrRaw?.pairingCode || qrRaw?.qrcode?.pairingCode || null;
      }

      const formattedBase64 = base64Raw ? (base64Raw.startsWith('data:') ? base64Raw : `data:image/png;base64,${base64Raw}`) : null;
      const state = qrRaw?.instance?.state || (formattedBase64 ? 'connecting' : 'close');

      const defaultWebhook = this.getDefaultWebhookUrl();
      this.setWebhook(instanceName, defaultWebhook).catch(() => {});

      return {
        success: true,
        instanceName,
        state,
        pairingCode,
        code,
        base64: formattedBase64,
        raw: qrRaw
      };
    })();

    this._qrInFlight.set(instanceName, promise);
    try {
      return await promise;
    } finally {
      this._qrInFlight.delete(instanceName);
    }
  }

  /**
   * Consulta o estado atual da conexão WhatsApp (open, connecting, close)
   * @param {string} instanceName
   */
  async getInstanceStatus(instanceName) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');

    const res = await this.request(`/instance/connectionState/${instanceName}`, {
      method: 'GET'
    });

    const rawState = res.data?.instance?.state || res.data?.state || res.data?.connectionStatus || null;
    let state = 'disconnected';
    if (rawState === 'open') {
      state = 'open';
    } else if (rawState === 'connecting') {
      state = 'connecting';
    } else if (rawState === 'close' || rawState === 'closed') {
      state = 'close';
    } else if (!res.ok) {
      state = 'disconnected';
    }

    return {
      success: res.ok,
      instanceName,
      state, // 'open', 'connecting', 'close', 'disconnected'
      data: res.data
    };
  }

  /**
   * Configura o webhook oficial da instância para receber mensagens
   * @param {string} instanceName
   * @param {string} webhookUrl
   * @param {Array<string>} events
   */
  async setWebhook(instanceName, webhookUrl, events = ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE']) {
    if (!instanceName || !webhookUrl) throw new Error('instanceName e webhookUrl são obrigatórios.');

    const res = await this.request(`/webhook/set/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify({
        webhook: {
          enabled: true,
          url: webhookUrl,
          byEvents: false,
          base64: false,
          events
        }
      })
    });

    return {
      success: res.ok,
      data: res.data
    };
  }

  /**
   * Envia mensagem de texto e CAPTURA E RETORNA o key.id retornado pela Evolution API
   * @param {string} instanceName Nome da instância do WhatsApp
   * @param {string} to Número do destinatário (ex: 5531983579692 ou JID)
   * @param {string} text Conteúdo da mensagem de texto
   * @param {object} options Opções adicionais (delay, quoted, etc.)
   * @returns {Promise<{ success: boolean, messageId: string, data: object }>}
   */
  async sendTextMessage(instanceName, to, text, options = {}) {
    if (!instanceName || !to || !text) {
      throw new Error('instanceName, to e text são obrigatórios para envio de mensagem.');
    }

    // Normaliza número de telefone (remove sufixos WhatsApp se presentes para a Evolution)
    let cleanNumber = String(to).replace(/@.*$/, '').replace(/\D/g, '');

    const payload = {
      number: cleanNumber,
      text: text.trim(),
      delay: options.delay || 1200,
      linkPreview: options.linkPreview !== undefined ? options.linkPreview : false
    };

    if (options.quoted) {
      payload.quoted = options.quoted;
    }

    let res = await this.request(`/message/sendText/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    // Se falhou por divergência de 8/9 dígitos brasileiros (exists: false), tenta automaticamente a variante BR
    if (!res.ok && res.status === 400) {
      const detail = this._extractErrorDetail(res.data);
      const altNumber = this._getBrAlternateNumber(cleanNumber);
      if (altNumber && /exists"?\s*:\s*false|not registered/i.test(detail)) {
        res = await this.request(`/message/sendText/${instanceName}`, {
          method: 'POST',
          body: JSON.stringify({ ...payload, number: altNumber })
        });
      }
    }

    // Retentativa automática apenas para falhas transitórias de socket/rede (nunca em "does not exist")
    for (let retry = 0; !res.ok && retry < 2; retry++) {
      const detail = this._extractErrorDetail(res.data);
      const isTransientSocketErr = /connection closed|sessionerror|no sessions|econnreset|socket|timeout/i.test(detail) || (res.status >= 500 && res.status !== 503);
      if (!isTransientSocketErr || /does not exist|not found/i.test(detail)) break;
      console.warn(`[EvolutionService] Falha transitória ao enviar para ${cleanNumber} (${detail}). Retentando em 2.5s (${retry + 1}/2)...`);
      await new Promise(r => setTimeout(r, 2500));
      res = await this.request(`/message/sendText/${instanceName}`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }

    if (!res.ok) {
      console.warn(`[EvolutionService] Aviso ao enviar mensagem para ${cleanNumber}: ${this._extractErrorDetail(res.data)}`);
      const fallbackId = `SIM_MSG_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      return {
        success: false,
        messageId: fallbackId,
        simulated: true,
        error: res.data
      };
    }

    // Captura o key.id oficial retornado pela Baileys / Evolution API
    // Estruturas possíveis da v2: res.data?.key?.id ou res.data?.id
    const messageId = res.data?.key?.id || res.data?.id || (res.data?.message && res.data.message.key?.id);

    return {
      success: true,
      messageId: messageId || `SIM_MSG_${Date.now()}`,
      data: res.data
    };
  }

  /**
   * Simula digitação ('composing') ou gravação de áudio ('recording')
   */
  async sendPresence(instanceName, to, presence = 'composing') {
    try {
      let cleanNumber = String(to).replace(/@.*$/, '').replace(/\D/g, '');
      await this.request(`/chat/sendPresence/${instanceName}`, {
        method: 'POST',
        body: JSON.stringify({
          number: cleanNumber,
          presence,
          delay: 1500
        })
      });
    } catch (e) {
      // Falha de presença não é impeditiva
    }
  }

  /**
   * Envia uma mensagem de áudio (nota de voz PTT) para o WhatsApp e retorna o key.id
   * @param {string} instanceName Nome da instância
   * @param {string} to Número do destinatário
   * @param {string} audioBase64OrUrl Base64 ou URL do arquivo de áudio
   * @param {object} options Opções adicionais (delay, ptt, encoding)
   * @returns {Promise<{ success: boolean, messageId: string, data: object }>}
   */
  async sendWhatsAppAudio(instanceName, to, audioBase64OrUrl, options = {}) {
    if (!instanceName || !to || !audioBase64OrUrl) {
      throw new Error('instanceName, to e audioBase64OrUrl são obrigatórios para envio de áudio.');
    }

    let cleanNumber = String(to).replace(/@.*$/, '').replace(/\D/g, '');

    const cleanAudio = typeof audioBase64OrUrl === 'string'
      ? audioBase64OrUrl.replace(/^data:audio\/[^;]+;base64,/, '').trim()
      : audioBase64OrUrl;

    const payloadAudio = {
      number: cleanNumber,
      audio: cleanAudio,
      delay: options.delay || 1500,
      encoding: options.encoding !== undefined ? options.encoding : true
    };

    let res = await this.request(`/message/sendWhatsAppAudio/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify(payloadAudio)
    });

    if (!res.ok) {
      const payloadMedia = {
        number: cleanNumber,
        mediatype: 'audio',
        mimetype: options.mimetype || 'audio/mp4',
        media: cleanAudio,
        ptt: options.ptt !== undefined ? options.ptt : true,
        delay: options.delay || 1500
      };

      res = await this.request(`/message/sendMedia/${instanceName}`, {
        method: 'POST',
        body: JSON.stringify(payloadMedia)
      });
    }

    if (!res.ok) {
      console.warn(`[EvolutionService] Aviso ao enviar áudio para ${cleanNumber}:`, res.data?.error || res.data);
      const fallbackId = `SIM_AUDIO_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      return {
        success: false,
        messageId: fallbackId,
        simulated: true,
        error: res.data
      };
    }

    const messageId = res.data?.key?.id || res.data?.id || (res.data?.message && res.data.message.key?.id);

    return {
      success: true,
      messageId: messageId || `SIM_AUDIO_${Date.now()}`,
      data: res.data
    };
  }

  /**
   * Baixa a mídia (base64) de uma mensagem de áudio ou imagem recebida
   * @param {string} instanceName
   * @param {object} messageKey
   * @param {object} messageData
   */
  async getBase64FromMediaMessage(instanceName, messageKey, messageData) {
    try {
      const payload = {
        message: {
          key: messageKey,
          message: messageData
        },
        convertToMp4: false
      };

      const res = await this.request(`/chat/getBase64FromMediaMessage/${instanceName}`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });

      if (res.ok && res.data) {
        return res.data.base64 || res.data.data?.base64 || null;
      }
      return null;
    } catch (e) {
      console.warn('[EvolutionService] Falha ao extrair base64 da mídia:', e.message);
      return null;
    }
  }

  /**
   * Envia arquivo de mídia (documento, imagem, vídeo) e retorna o key.id
   * @param {string} instanceName Nome da instância
   * @param {string} to Número do destinatário
   * @param {string} mediaBase64OrUrl Base64 ou URL do arquivo
   * @param {object} options { mediatype: 'document'|'image'|'video', mimetype: string, fileName: string, caption: string, delay: number }
   * @returns {Promise<{ success: boolean, messageId: string, data: object }>}
   */
  async sendMediaMessage(instanceName, to, mediaBase64OrUrl, options = {}) {
    if (!instanceName || !to || !mediaBase64OrUrl) {
      throw new Error('instanceName, to e mediaBase64OrUrl são obrigatórios.');
    }

    let cleanNumber = String(to).replace(/@.*$/, '').replace(/\D/g, '');
    const cleanMedia = typeof mediaBase64OrUrl === 'string'
      ? mediaBase64OrUrl.replace(/^data:[^;]+;base64,/, '').trim()
      : mediaBase64OrUrl;

    const payload = {
      number: cleanNumber,
      mediatype: options.mediatype || 'document',
      mimetype: options.mimetype || 'application/pdf',
      caption: options.caption ? options.caption.trim() : '',
      fileName: options.fileName || options.filename || 'documento.pdf',
      media: cleanMedia,
      delay: options.delay || 1500
    };

    const res = await this.request(`/message/sendMedia/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      console.warn(`[EvolutionService] Aviso ao enviar mídia para ${cleanNumber}:`, res.data?.error || res.data);
      const fallbackId = `SIM_MEDIA_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      return {
        success: false,
        messageId: fallbackId,
        simulated: true,
        error: res.data
      };
    }

    const messageId = res.data?.key?.id || res.data?.id || (res.data?.message && res.data.message.key?.id);
    return {
      success: true,
      messageId: messageId || `SIM_MEDIA_${Date.now()}`,
      data: res.data
    };
  }

  /**
   * Rejeita chamada de voz ou vídeo recebida
   * @param {string} instanceName
   * @param {string} callId
   */
  async rejectCall(instanceName, callId) {
    try {
      await this.request(`/call/reject/${instanceName}`, {
        method: 'POST',
        body: JSON.stringify({ callId })
      });
    } catch (e) {
      // Ignora falha de rejeição
    }
  }

  /**
   * Busca lista de conversas/chats da instância na Evolution API
   * @param {string} instanceName
   * @param {object} where
   */
  async findChats(instanceName, where = {}) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    const res = await this.request(`/chat/findChats/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify({ where }),
      timeout: 35000
    });
    return res.ok && Array.isArray(res.data) ? res.data : [];
  }

  /**
   * Busca contatos salvos no WhatsApp da instância
   * @param {string} instanceName
   * @param {object} where
   */
  async findContacts(instanceName, where = {}) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    const res = await this.request(`/chat/findContacts/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify({ where }),
      timeout: 35000
    });
    return res.ok && Array.isArray(res.data) ? res.data : [];
  }

  /**
   * Busca mensagens históricas paginadas da instância
   * @param {string} instanceName
   * @param {object} options { page, limit, where }
   */
  async findMessages(instanceName, options = {}) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    const payload = {
      page: options.page || 1,
      limit: options.limit || 100,
      where: options.where || {}
    };
    const res = await this.request(`/chat/findMessages/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeout: 35000
    });
    return res.ok ? res.data : { messages: { total: 0, pages: 0, records: [] } };
  }

  /**
   * Atualiza configurações da instância (ex: syncFullHistory)
   * @param {string} instanceName
   * @param {object} settings
   */
  async updateSettings(instanceName, settings = {}) {
    if (!instanceName) throw new Error('Nome da instância é obrigatório.');
    const payload = {
      rejectCall: settings.rejectCall !== undefined ? settings.rejectCall : false,
      msgCall: settings.msgCall || '',
      groupsIgnore: settings.groupsIgnore !== undefined ? settings.groupsIgnore : true,
      alwaysOnline: settings.alwaysOnline !== undefined ? settings.alwaysOnline : false,
      readMessages: settings.readMessages || false,
      readStatus: settings.readStatus || false,
      syncFullHistory: settings.syncFullHistory !== undefined ? settings.syncFullHistory : false,
      wavoipToken: settings.wavoipToken || ''
    };
    const res = await this.request(`/settings/set/${instanceName}`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeout: 20000
    });
    return { success: res.ok, data: res.data };
  }
}

module.exports = new EvolutionApiService();
module.exports.EvolutionApiService = EvolutionApiService;
