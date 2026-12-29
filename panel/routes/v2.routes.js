// ==============================================================================
// Rotas da API v2 (Multi-Tenant SaaS) - WarNat Tech
// Autenticação JWT, Conexão WhatsApp, Regras de IA e Gestão de Leads/Conversas
// ==============================================================================

const authService = require('../../database/auth.service');
const { query, getClient } = require('../../database/db');
const evolutionService = require('../../services/evolution.service');
const webhookController = require('../../controllers/webhook.controller');
const messageCache = require('../../services/message-cache.service');
const pagarmeService = require('../../services/pagarme.service');
const entitlementsService = require('../../services/entitlements.service');
const rateLimiterService = require('../../services/rate-limiter.service');
const passwordRecoveryService = require('../../services/password-recovery.service');
const historySyncService = require('../../services/history-sync.service');
const knowledgeBaseService = require('../../services/knowledge-base.service');
const supplierService = require('../../services/supplier.service');
const crmAdvancedService = require('../../services/crm-advanced.service');
const quoteCalculatorService = require('../../services/quote-calculator.service');
const supplierQuoteImporterService = require('../../services/supplier-quote-importer.service');
const proposalDocService = require('../../services/proposal-doc.service');
const financialService = require('../../services/financial.service');
const fiscalService = require('../../services/fiscal.service');
const { normalizePhoneDigits } = supplierService;
const {
  LOSS_REASONS,
  LEAD_ORIGINS,
  INSTALLATION_SERVICE_TYPES,
  EQUIPMENT_BILLING_MODES,
  VALID_FUNNEL_STAGES,
  buildBrPhoneVariants,
  buildBrJidCandidates,
  validateCpfCnpj,
  calculateContactAge,
  slugifyCategory
} = crmAdvancedService;
const url = require('url');

async function handleV2Routes(req, res, pathname, method, body) {
  const sendJson = (statusCode, data) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return true;
  };

  try {
    // --------------------------------------------------------------------------
    // 1. AUTENTICAÇÃO PÚBLICA (LOGIN & AUTO-CADASTRO COM RATE LIMITING OWASP)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/auth/register' && method === 'POST') {
      const clientIp = rateLimiterService.getClientIp(req);
      const regRate = rateLimiterService.checkRegisterRate(clientIp);
      if (!regRate.allowed) {
        return sendJson(429, { success: false, error: regRate.error });
      }

      const { nome_empresa, documento, plano, nome, email, password, sobre_empresa, privacy_policy_accepted } = body;
      if (!nome_empresa || !nome || !email || !password) {
        return sendJson(400, { success: false, error: 'Campos obrigatórios: nome_empresa, nome, email e password.' });
      }
      if (!privacy_policy_accepted) {
        return sendJson(400, { success: false, error: 'É obrigatório declarar ciência e consentimento com a Política de Privacidade e Termos da LGPD.' });
      }

      const userAgent = req.headers['user-agent'] || null;

      try {
        const result = await authService.registerTenantAndAdmin({
          nome_empresa,
          documento,
          plano,
          nome,
          email,
          password,
          sobre_empresa,
          privacy_policy_accepted: true,
          ipAddress: clientIp,
          userAgent
        });
        return sendJson(201, {
          success: true,
          message: 'Empresa cadastrada com sucesso!',
          ...result
        });
      } catch (regErr) {
        return sendJson(400, { success: false, error: regErr.message });
      }
    }

    if (pathname === '/api/v2/auth/login' && method === 'POST') {
      const { email, password } = body;
      if (!email || !password) {
        return sendJson(400, { success: false, error: 'E-mail e senha são obrigatórios.' });
      }

      const clientIp = rateLimiterService.getClientIp(req);
      const loginRate = rateLimiterService.checkLoginRate(clientIp, email);
      if (!loginRate.allowed) {
        res.setHeader('Retry-After', String(loginRate.waitSeconds || 60));
        return sendJson(429, {
          success: false,
          error: loginRate.error,
          retryAfterSeconds: loginRate.waitSeconds
        });
      }

      try {
        const result = await authService.login(email, password);
        rateLimiterService.recordLoginSuccess(clientIp, email);
        return sendJson(200, {
          success: true,
          message: 'Autenticado com sucesso!',
          ...result
        });
      } catch (authErr) {
        rateLimiterService.recordLoginFailure(clientIp, email);
        return sendJson(401, { success: false, error: authErr.message });
      }
    }

    // --------------------------------------------------------------------------
    // 1.01 RECUPERAÇÃO DE SENHA MULTICANAL (SOLICITAÇÃO DE CÓDIGO EMAIL/TELEFONE)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/auth/forgot-password' && method === 'POST') {
      const clientIp = rateLimiterService.getClientIp(req);
      const { type, identifier } = body;
      try {
        const result = await passwordRecoveryService.requestResetCode({ type, identifier, clientIp });
        return sendJson(200, result);
      } catch (recErr) {
        const status = recErr.statusCode || 400;
        return sendJson(status, { success: false, error: recErr.message });
      }
    }

    // --------------------------------------------------------------------------
    // 1.02 VALIDAÇÃO DE CÓDIGO OTP & REDEFINIÇÃO DE SENHA (OWASP / NIST SP 800-63B)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/auth/reset-password' && method === 'POST') {
      const clientIp = rateLimiterService.getClientIp(req);
      const { code, new_password } = body;
      try {
        const result = await passwordRecoveryService.verifyAndResetPassword({ code, newPassword: new_password, clientIp });
        return sendJson(200, result);
      } catch (rstErr) {
        const status = rstErr.statusCode || 400;
        return sendJson(status, { success: false, error: rstErr.message });
      }
    }

    // --------------------------------------------------------------------------
    // 1.1 WEBHOOKS PÚBLICOS (WHATSAPP & PAGAR.ME V5 COM HMAC E IDEMPOTÊNCIA)
    // --------------------------------------------------------------------------
    if ((pathname === '/api/v2/webhook/whatsapp' || pathname.startsWith('/api/v2/webhook/whatsapp/') || pathname === '/api/v2/webhooks/whatsapp' || pathname === '/api/webhook/whatsapp' || pathname.startsWith('/api/webhook/whatsapp/')) && method === 'POST') {
      try {
        webhookController.handleWebhook(body).catch(e => console.error('[Webhook] Async error:', e.message));
        return sendJson(200, { received: true });
      } catch (e) {
        console.error('[Panel] Erro ao processar webhook whatsapp:', e.message);
        return sendJson(500, { error: e.message });
      }
    }

    if ((pathname === '/api/v2/webhooks/pagarme' || pathname === '/api/webhooks/pagarme' || pathname === '/api/webhook/pagarme') && method === 'POST') {
      const sig = req.headers['x-hub-signature'] || req.headers['x-pagarme-signature'] || req.headers['x-signature'] || '';
      const rawBody = req.rawBody || JSON.stringify(body);

      // Validação HMAC estrita contra signature stripping se webhookSecret estiver configurado
      if (pagarmeService.webhookSecret) {
        if (!sig || !pagarmeService.verifyWebhookSignature(rawBody, sig)) {
          return sendJson(401, { success: false, error: 'Assinatura HMAC inválida ou ausente no webhook' });
        }
      } else if (sig && !pagarmeService.verifyWebhookSignature(rawBody, sig)) {
        return sendJson(401, { success: false, error: 'Assinatura inválida do webhook' });
      }

      try {
        const result = await pagarmeService.processWebhookEvent(body, rawBody, sig);
        return sendJson(200, { received: true, ...result });
      } catch (whErr) {
        return sendJson(400, { success: false, error: whErr.message });
      }
    }

    // --------------------------------------------------------------------------
    // 1.2 CONSULTA PÚBLICA DE POLÍTICA DE PRIVACIDADE & LGPD
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/privacy-policy' && method === 'GET') {
      return sendJson(200, {
        success: true,
        version: 'v1.0',
        last_updated: '2026-11-08',
        effective_date: '2026-11-08',
        title: 'Política de Privacidade e Termos de Tratamento de Dados (LGPD)',
        dpo_email: 'privacidade@warnattech.com.br',
        company: 'WarNat SaaS - Tecnologia & Inteligência Omnichannel'
      });
    }

    // --------------------------------------------------------------------------
    // MIDDLEWARE DE PROTEÇÃO JWT: Todas as demais rotas /api/v2/* exigem token
    // --------------------------------------------------------------------------
    const decodedUser = authService.authenticateRequest(req);
    if (!decodedUser) {
      return sendJson(401, { success: false, error: 'Acesso negado. Token JWT inválido ou expirado.' });
    }

    const tenantId = decodedUser.tenantId;

    // --------------------------------------------------------------------------
    // GUARD DE SUPERADMIN PARA ROTAS /api/v2/superadmin/* (CONSULTA DIRETA AO BANCO)
    // --------------------------------------------------------------------------
    const isSuperAdminRoute = pathname.startsWith('/api/v2/superadmin');
    if (isSuperAdminRoute) {
      let isSuper = false;
      if (decodedUser.userId) {
        const uCheck = await query(
          `SELECT is_super_admin, email, COALESCE(ativo, true) as ativo FROM users WHERE id = $1`,
          [decodedUser.userId]
        );
        const uRow = uCheck.rows[0];
        isSuper = Boolean(uRow && uRow.ativo && (uRow.is_super_admin || (uRow.email && uRow.email.toLowerCase() === 'admin@warnattech.com.br')));
      }
      if (!isSuper) {
        return sendJson(403, {
          success: false,
          error: 'FORBIDDEN_SUPERADMIN_ONLY',
          message: 'Acesso restrito ao Dono do SaaS (SuperAdmin).'
        });
      }
    }

    // --------------------------------------------------------------------------
    // MOTOR CENTRAL DE ENTITLEMENTS (REGRAS 0-3: BLOQUEIO ADMIN, TRIAL EXPIRED, GRACE PERIOD)
    // Rotas de billing, consentimento e contexto de usuário permanecem abertas
    // --------------------------------------------------------------------------
    const isBillingRoute = pathname.startsWith('/api/v2/tenant/billing');
    const isMeRoute = pathname === '/api/v2/auth/me';
    const isConsentRoute = pathname === '/api/v2/auth/consent';
    const isChangePasswordRoute = pathname === '/api/v2/auth/change-password';

    if (!isSuperAdminRoute && !isBillingRoute && !isMeRoute && !isConsentRoute && !isChangePasswordRoute) {
      const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE';
      const accessResult = await entitlementsService.evaluateAccess(decodedUser, { isWrite });
      if (!accessResult.allowed) {
        return sendJson(accessResult.statusCode || 403, {
          success: false,
          error: accessResult.error,
          message: accessResult.message,
          required_action: accessResult.required_action,
          status: accessResult.status
        });
      }

      // --------------------------------------------------------------------------
      // GUARD DE CONSENTIMENTO OBRIGATÓRIO (LGPD - LEI 13.709/2018)
      // Bloqueia chamadas operacionais se o usuário ainda não tiver aceito os termos
      // --------------------------------------------------------------------------
      const uConsentRes = await query(
        `SELECT privacy_policy_accepted_at, privacy_policy_version FROM users WHERE id = $1`,
        [decodedUser.userId]
      );
      const uConsent = uConsentRes.rows[0];
      const hasAccepted = Boolean(uConsent?.privacy_policy_accepted_at && uConsent?.privacy_policy_version === 'v1.0');
      if (!hasAccepted) {
        return sendJson(403, {
          success: false,
          error: 'PRIVACY_POLICY_CONSENT_REQUIRED',
          message: 'É necessário manifestar consentimento formal com a Política de Privacidade e Termos de Uso (LGPD) para acessar este recurso.',
          required_action: 'CONSENT_PRIVACY_POLICY',
          policy_version: 'v1.0'
        });
      }
    }

    // --------------------------------------------------------------------------
    // 2. CONTEXTO DO USUÁRIO ATUAL (/api/v2/auth/me)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/auth/me' && method === 'GET') {
      const tenantRes = await query(`SELECT id, nome_empresa, plano, limite_conversas_mes, status, trial_ends_at, is_manually_blocked, courtesy_plan FROM tenants WHERE id = $1`, [tenantId]);
      const lifecycle = await entitlementsService.getTenantLifecycle(tenantId);
      const userRes = await query(
        `SELECT id, tenant_id, nome, email, role, COALESCE(is_super_admin, false) as is_super_admin,
                privacy_policy_accepted_at, privacy_policy_version
         FROM users WHERE id = $1`,
        [decodedUser.userId]
      );
      const isSuper = Boolean(decodedUser.isSuperAdmin || userRes.rows[0]?.is_super_admin || (decodedUser.email && decodedUser.email.toLowerCase() === 'admin@warnattech.com.br') || (userRes.rows[0]?.email && userRes.rows[0].email.toLowerCase() === 'admin@warnattech.com.br'));
      const uRow = userRes.rows[0] || {};
      const policyAccepted = Boolean(uRow.privacy_policy_accepted_at && uRow.privacy_policy_version === 'v1.0');

      return sendJson(200, {
        success: true,
        user: {
          ...decodedUser,
          ...uRow,
          isSuperAdmin: isSuper,
          privacyPolicyAccepted: policyAccepted,
          privacy_policy_accepted_at: uRow.privacy_policy_accepted_at,
          privacy_policy_version: uRow.privacy_policy_version
        },
        tenant: tenantRes.rows[0] || null,
        lifecycle
      });
    }

    // --------------------------------------------------------------------------
    // 2.1 REGISTRAR CONSENTIMENTO LGPD (POLÍTICA DE PRIVACIDADE)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/auth/consent' && method === 'POST') {
      const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null;
      const userAgent = req.headers['user-agent'] || null;
      const policyVersion = body.version || 'v1.0';

      try {
        const consentRes = await authService.recordConsent(
          decodedUser.userId,
          decodedUser.tenantId,
          policyVersion,
          clientIp ? String(clientIp).split(',')[0].trim() : null,
          userAgent
        );
        return sendJson(200, {
          success: true,
          message: 'Consentimento à Política de Privacidade registrado com sucesso!',
          ...consentRes
        });
      } catch (cErr) {
        return sendJson(500, { success: false, error: 'Falha ao registrar consentimento: ' + cErr.message });
      }
    }

    // --------------------------------------------------------------------------
    // 2.2 ALTERAR SENHA DO USUÁRIO LOGADO
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/auth/change-password' && method === 'POST') {
      try {
        const { current_password, new_password } = body;
        if (!current_password || !new_password) {
          return sendJson(400, { success: false, error: 'Senha atual e nova senha são obrigatórias.' });
        }
        const result = await authService.changePassword(decodedUser.userId, current_password, new_password);
        return sendJson(200, { success: true, message: result.message });
      } catch (pwErr) {
        return sendJson(400, { success: false, error: pwErr.message });
      }
    }

    // --------------------------------------------------------------------------
    // 3. CONEXÃO WHATSAPP (STATUS E QR CODE COM POLLING & AUTO-PROVISIONAMENTO)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/whatsapp/status' && method === 'GET') {
      let instRes = await query(
        `SELECT id, instance_name, numero_telefone, status FROM tenant_whatsapp_instances WHERE tenant_id = $1 LIMIT 1`,
        [tenantId]
      );

      // Auto-provisionamento de instância se ainda não existir para este tenant
      if (instRes.rowCount === 0) {
        const tRes = await query(`SELECT nome_empresa FROM tenants WHERE id = $1`, [tenantId]);
        const nomeEmpresa = tRes.rows[0]?.nome_empresa || 'empresa';
        const cleanCompanySlug = nomeEmpresa.toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '') || 'empresa';
        const instanceSlug = `${cleanCompanySlug}-${String(tenantId).slice(0, 6)}`;

        await query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, instance_token, status)
           VALUES ($1, $2, $3, 'connecting')
           ON CONFLICT (tenant_id) DO UPDATE SET instance_name = EXCLUDED.instance_name, updated_at = now()`,
          [tenantId, instanceSlug, `token-${instanceSlug}`]
        );

        instRes = await query(
          `SELECT id, instance_name, numero_telefone, status FROM tenant_whatsapp_instances WHERE tenant_id = $1 LIMIT 1`,
          [tenantId]
        );

        try {
          await evolutionService.createInstance(instanceSlug, { qrcode: true });
        } catch (evErr) {
          console.warn(`[WhatsAppStatus] Aviso ao auto-provisionar instância ${instanceSlug}:`, evErr.message);
        }
      }

      const instance = instRes.rows[0];
      let liveStatus = instance.status;

      try {
        const statusRes = await evolutionService.getInstanceStatus(instance.instance_name);
        liveStatus = statusRes.state === 'open' ? 'open' : statusRes.state === 'connecting' ? 'connecting' : 'disconnected';
        await query(`UPDATE tenant_whatsapp_instances SET status = $1 WHERE id = $2`, [liveStatus, instance.id]);
        if (liveStatus === 'open') {
          const defaultWebhook = evolutionService.getDefaultWebhookUrl ? evolutionService.getDefaultWebhookUrl() : 'https://warnat-panel-zro1.onrender.com/api/webhook/whatsapp';
          evolutionService.setWebhook(instance.instance_name, defaultWebhook).catch(() => {});

          // Auto-sincronização de histórico em background caso o tenant ainda não tenha mensagens no banco
          query(`SELECT COUNT(*) as cnt FROM chat_messages WHERE tenant_id = $1`, [tenantId])
            .then(cntRes => {
              const msgCount = parseInt(cntRes.rows[0]?.cnt || 0, 10);
              if (msgCount === 0) {
                console.log(`[WhatsAppStatus] Tenant ${tenantId} conectado sem histórico salvo. Disparando sync inicial de histórico em background...`);
                historySyncService.syncTenantHistory(tenantId, { preserveAutomation: true }).catch(err => {
                  console.warn(`[WhatsAppStatus] Erro no sync automático inicial de histórico (${tenantId}):`, err.message);
                });
              }
            })
            .catch(() => {});
        }
      } catch (e) {
        // Fallback para status salvo no banco se a Evolution API não responder
      }

      return sendJson(200, {
        success: true,
        configured: true,
        instanceName: instance.instance_name,
        numeroTelefone: instance.numero_telefone,
        status: liveStatus
      });
    }

    if (pathname === '/api/v2/whatsapp/qrcode' && method === 'GET') {
      let instRes = await query(
        `SELECT instance_name FROM tenant_whatsapp_instances WHERE tenant_id = $1 LIMIT 1`,
        [tenantId]
      );

      // Auto-provisionamento de instância caso ainda não exista
      if (instRes.rowCount === 0) {
        const tRes = await query(`SELECT nome_empresa FROM tenants WHERE id = $1`, [tenantId]);
        const nomeEmpresa = tRes.rows[0]?.nome_empresa || 'empresa';
        const cleanCompanySlug = nomeEmpresa.toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '') || 'empresa';
        const instanceSlug = `${cleanCompanySlug}-${String(tenantId).slice(0, 6)}`;

        await query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, instance_token, status)
           VALUES ($1, $2, $3, 'connecting')
           ON CONFLICT (tenant_id) DO UPDATE SET instance_name = EXCLUDED.instance_name, updated_at = now()`,
          [tenantId, instanceSlug, `token-${instanceSlug}`]
        );

        instRes = await query(
          `SELECT instance_name FROM tenant_whatsapp_instances WHERE tenant_id = $1 LIMIT 1`,
          [tenantId]
        );

        try {
          await evolutionService.createInstance(instanceSlug, { qrcode: true });
        } catch (evErr) {
          console.warn(`[WhatsAppQRCode] Aviso ao auto-provisionar instância ${instanceSlug}:`, evErr.message);
        }
      }

      const instanceName = instRes.rows[0].instance_name;

      try {
        const qrData = await evolutionService.getQRCode(instanceName);
        return sendJson(200, {
          success: true,
          instanceName,
          qrcode: qrData.base64 || qrData.code,
          pairingCode: qrData.pairingCode,
          state: qrData.state || 'connecting'
        });
      } catch (err) {
        console.warn(`[WhatsAppQRCode] Erro ao obter QR Code (${instanceName}):`, err.message);
        return sendJson(200, {
          success: false,
          instanceName,
          error: err.message || 'Falha temporária ao comunicar com o serviço WhatsApp.',
          retryable: true
        });
      }
    }

    if (pathname === '/api/v2/whatsapp/restart' && method === 'POST') {
      let instRes = await query(
        `SELECT instance_name FROM tenant_whatsapp_instances WHERE tenant_id = $1 LIMIT 1`,
        [tenantId]
      );
      if (instRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Nenhuma instância configurada para este tenant.' });
      }
      const instanceName = instRes.rows[0].instance_name;
      try {
        console.log(`[WhatsAppRestart] Solicitado reinício da instância ${instanceName} pelo tenant ${tenantId}`);
        const recreateRes = await evolutionService.recreateInstance(instanceName);
        const directQr = recreateRes?.data?.qrcode?.base64 || recreateRes?.data?.base64 || null;
        if (directQr) {
          const formattedQr = directQr.startsWith('data:') ? directQr : `data:image/png;base64,${directQr}`;
          return sendJson(200, {
            success: true,
            instanceName,
            message: 'Instância WhatsApp reiniciada com sucesso. Novo QR Code gerado.',
            qrcode: formattedQr,
            pairingCode: recreateRes?.data?.qrcode?.pairingCode || null,
            state: 'connecting'
          });
        }
        await new Promise(r => setTimeout(r, 2000));
        const qrRes = await evolutionService.getQRCode(instanceName);
        return sendJson(200, {
          success: true,
          instanceName,
          message: 'Instância WhatsApp reiniciada com sucesso. Novo QR Code gerado.',
          qrcode: qrRes.base64 || qrRes.code,
          pairingCode: qrRes.pairingCode,
          state: qrRes.state || 'connecting'
        });
      } catch (err) {
        console.warn(`[WhatsAppRestart] Erro ao reiniciar instância (${instanceName}):`, err.message);
        return sendJson(500, { success: false, error: err.message });
      }
    }

    // --------------------------------------------------------------------------
    // 3.1 SINCRONIZAÇÃO COMPLETA DE HISTÓRICO WHATSAPP (MODO 100% MANUAL)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/whatsapp/sync-status' && method === 'GET') {
      const job = historySyncService.getJob(tenantId);
      return sendJson(200, { success: true, job });
    }

    if (pathname === '/api/v2/whatsapp/sync-history' && method === 'POST') {
      try {
        console.log(`[WhatsAppSync] Sincronização manual de histórico solicitada para tenant ${tenantId}`);
        const currentJob = historySyncService.getJob(tenantId);
        if (currentJob.status === 'running') {
          return sendJson(200, {
            success: true,
            status: 'running',
            message: 'Sincronização já em andamento em segundo plano.'
          });
        }

        // Inicia em background preservando modo de automação ativo
        const syncPromise = historySyncService.syncTenantHistory(tenantId, {
          preserveAutomation: body?.forceManual !== true,
          forceManual: body?.forceManual === true
        });

        // Aguarda até 4 segundos: se terminar rápido responde logo, senão avisa que continua em background
        const timeoutPromise = new Promise(resolve => setTimeout(() => resolve('timeout'), 4000));
        const raceResult = await Promise.race([syncPromise, timeoutPromise]);

        if (raceResult !== 'timeout') {
          return sendJson(200, {
            success: true,
            status: 'completed',
            ...raceResult
          });
        } else {
          return sendJson(200, {
            success: true,
            status: 'started',
            message: 'Sincronização iniciada com sucesso em segundo plano.'
          });
        }
      } catch (err) {
        console.error(`[WhatsAppSync] Erro ao sincronizar histórico (${tenantId}):`, err.message);
        return sendJson(500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/v2/whatsapp/enrich-leads' && method === 'POST') {
      try {
        console.log(`[WhatsAppEnrich] Enriquecimento manual solicitado para tenant ${tenantId}`);
        const result = await historySyncService.enrichTenantConversations(tenantId);
        return sendJson(200, {
          success: true,
          message: 'Leads enriquecidos com sucesso!',
          ...result
        });
      } catch (err) {
        console.error(`[WhatsAppEnrich] Erro ao enriquecer leads (${tenantId}):`, err.message);
        return sendJson(500, { success: false, error: err.message });
      }
    }

    // --------------------------------------------------------------------------
    // 4. REGRAS DA IA (tenant_ai_configs) & MODO DE ATENDIMENTO DO TENANT
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/mode' && method === 'GET') {
      const configRes = await query(`SELECT modo_atendimento FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
      const modo = configRes.rows[0]?.modo_atendimento || 'automacao';
      return sendJson(200, { success: true, modo_atendimento: modo });
    }

    if (pathname === '/api/v2/tenant/mode' && method === 'PUT') {
      if (decodedUser.role === 'atendente') {
        return sendJson(403, { success: false, error: 'Apenas Administradores e Supervisores podem alterar o modo de atendimento do tenant.' });
      }

      const { modo_atendimento } = body;
      if (!modo_atendimento || (modo_atendimento !== 'automacao' && modo_atendimento !== 'manual')) {
        return sendJson(400, { success: false, error: 'modo_atendimento deve ser "automacao" ou "manual".' });
      }

      if (modo_atendimento === 'automacao') {
        const canBots = await entitlementsService.canUseFeature(tenantId, 'automation_bots');
        if (!canBots) {
          return sendJson(403, {
            success: false,
            error: 'FEATURE_NOT_AVAILABLE_IN_PLAN',
            required_plan: 'PRO',
            message: 'Automações e bots inteligentes são exclusivos do Plano Pro. Faça o upgrade para ter acesso.'
          });
        }
      }

      await query(
        `UPDATE tenant_ai_configs SET modo_atendimento = $1, updated_at = now() WHERE tenant_id = $2`,
        [modo_atendimento, tenantId]
      );

      if (modo_atendimento === 'automacao' && body.reactivate_all) {
        // Descongela todos os contatos que estavam com trava de modo manual global apenas se solicitado
        await query(
          `UPDATE chat_sessions 
           SET status_atendimento = 'ia_ativa', 
               paused_until = NULL, 
               etapa_funil = (CASE WHEN etapa_funil = 'manual' THEN 'qualificacao' ELSE etapa_funil END),
               last_interaction = now()
           WHERE tenant_id = $1 AND (status_atendimento = 'manual' OR paused_until > now() + INTERVAL '1 day')`,
          [tenantId]
        );
      }

      return sendJson(200, {
        success: true,
        modo_atendimento,
        message: modo_atendimento === 'manual'
          ? 'Atendimento do tenant alterado para 100% MANUAL. A automação foi desativada para todos os clientes.'
          : 'Atendimento do tenant alterado para AUTOMAÇÃO (IA). O assistente responderá aos clientes automaticamente conforme os dias e horários configurados.'
      });
    }

    if (pathname === '/api/v2/tenant/ai-config' && method === 'GET') {
      const canBots = await entitlementsService.canUseFeature(tenantId, 'automation_bots');
      if (!canBots) {
        return sendJson(403, {
          success: false,
          error: 'FEATURE_NOT_AVAILABLE_IN_PLAN',
          required_plan: 'PRO',
          message: 'Automações e bots inteligentes são exclusivos do Plano Pro. Faça o upgrade para ter acesso.'
        });
      }

      let configRes = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
      const tenantRes = await query(`SELECT nome_empresa, plano FROM tenants WHERE id = $1`, [tenantId]);

      if (configRes.rowCount === 0) {
        const empNome = tenantRes.rows[0]?.nome_empresa || 'Nossa Empresa';
        const empLower = empNome.toLowerCase();
        const isVelas = empLower.includes('vela') || empLower.includes('aroma');
        const isCftv = empLower.includes('cftv') || empLower.includes('camera') || empLower.includes('câmera');

        await query(`
          INSERT INTO tenant_ai_configs (
            tenant_id, nome_assistente, responsavel_tecnico, sobre_empresa,
            nicho_atuacao, tipo_negocio, objetivo_funil, tempo_resposta_segundos,
            tom_de_voz, servicos_oferecidos, regras_agendamento
          ) VALUES ($1, 'Nat', 'Responsável', $2, $3, $4, $5, 3, 'profissional_humanizado', '[]'::jsonb,
            '{"dias":["segunda","terca","quarta","quinta","sexta","sabado"],"horario_inicio":"08:00","horario_fim":"18:00","slots_agendamento":["08:00","10:00","14:00","16:00"]}'::jsonb
          ) ON CONFLICT (tenant_id) DO NOTHING;
        `, [
          tenantId,
          `${empNome}: Atendimento e vendas pelo WhatsApp.`,
          isVelas ? 'Velas Artesanais & Aromatizadores' : (isCftv ? 'Segurança Eletrônica & CFTV' : 'Comércio e Atendimento'),
          isVelas ? 'produtos' : 'servicos',
          isVelas ? 'venda_produtos' : 'agendamento'
        ]);
        configRes = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
      }

      return sendJson(200, {
        success: true,
        tenant: tenantRes.rows[0],
        config: configRes.rows[0] || null
      });
    }

    if (pathname === '/api/v2/tenant/ai-config' && method === 'PUT') {
      const canBots = await entitlementsService.canUseFeature(tenantId, 'automation_bots');
      if (!canBots) {
        return sendJson(403, {
          success: false,
          error: 'FEATURE_NOT_AVAILABLE_IN_PLAN',
          required_plan: 'PRO',
          message: 'Automações e bots inteligentes são exclusivos do Plano Pro. Faça o upgrade para ter acesso.'
        });
      }

      if (decodedUser.role === 'atendente') {
        return sendJson(403, { success: false, error: 'Apenas Administradores e Supervisores podem alterar as regras e horários da IA.' });
      }

      const {
        modo_atendimento,
        nome_assistente,
        responsavel_tecnico,
        regiao_atendimento,
        taxa_manutencao_reais,
        tom_de_voz,
        sobre_empresa,
        servicos_oferecidos,
        servicos_recusados,
        regras_agendamento,
        instrucoes_personalizadas,
        whatsapp_notificacao_humana,
        pausa_automatica_minutos,
        atender_chamadas,
        mensagem_chamada,
        responder_com_audio,
        voz_ia,
        nicho_atuacao,
        tipo_negocio,
        objetivo_funil,
        pergunta_inicial_qualificacao,
        diretrizes_funil,
        politicas_comerciais,
        tempo_resposta_segundos,
        automacao_horario_ativo,
        automacao_dias_semana,
        automacao_horario_inicio,
        automacao_horario_fim,
        automacao_enviar_msg_fora_expediente,
        automacao_fora_expediente_msg,
        incluir_assinatura_inicio,
        assinatura_inicio_texto,
        reactivate_leads
      } = body;

      const existingCfgRes = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
      const existingCfg = existingCfgRes.rows[0] || {};
      let existingRegras = existingCfg.regras_agendamento;
      if (typeof existingRegras === 'string') {
        try { existingRegras = JSON.parse(existingRegras); } catch (e) { existingRegras = {}; }
      }
      if (!existingRegras || typeof existingRegras !== 'object') existingRegras = {};

      const mergedRegras = regras_agendamento !== undefined
        ? {
            ...existingRegras,
            ...(typeof regras_agendamento === 'object' && regras_agendamento !== null ? regras_agendamento : {})
          }
        : existingRegras;

      const pickStr = (incoming, fallback, allowNull = false) => {
        if (incoming === undefined) return fallback !== undefined ? fallback : (allowNull ? null : '');
        const trimmed = incoming === null ? '' : String(incoming).trim();
        if (allowNull) return trimmed || null;
        return trimmed;
      };

      const taxaManutencaoVal = taxa_manutencao_reais !== undefined
        ? ((taxa_manutencao_reais !== null && taxa_manutencao_reais !== '') ? Number(taxa_manutencao_reais) : null)
        : (existingCfg.taxa_manutencao_reais !== undefined ? existingCfg.taxa_manutencao_reais : null);

      const tempoRespostaVal = tempo_resposta_segundos !== undefined && tempo_resposta_segundos !== null
        ? Math.max(0, parseInt(tempo_resposta_segundos, 10) || 0)
        : (existingCfg.tempo_resposta_segundos !== undefined && existingCfg.tempo_resposta_segundos !== null ? existingCfg.tempo_resposta_segundos : 3);

      const horarioAtivoVal = automacao_horario_ativo !== undefined
        ? !!automacao_horario_ativo
        : (existingCfg.automacao_horario_ativo !== undefined ? !!existingCfg.automacao_horario_ativo : true);

      const existingDias = existingCfg.automacao_dias_semana
        ? (typeof existingCfg.automacao_dias_semana === 'string' ? existingCfg.automacao_dias_semana : JSON.stringify(existingCfg.automacao_dias_semana))
        : null;
      const diasSemanaVal = Array.isArray(automacao_dias_semana)
        ? JSON.stringify(automacao_dias_semana)
        : (regras_agendamento?.dias_atendimento
            ? JSON.stringify(regras_agendamento.dias_atendimento)
            : (existingDias || '["segunda","terca","quarta","quinta","sexta","sabado"]'));

      const horarioInicioVal = automacao_horario_inicio !== undefined
        ? (automacao_horario_inicio || '08:00')
        : (regras_agendamento?.horario_inicio || existingCfg.automacao_horario_inicio || '08:00');
      const horarioFimVal = automacao_horario_fim !== undefined
        ? (automacao_horario_fim || '18:00')
        : (regras_agendamento?.horario_fim || existingCfg.automacao_horario_fim || '18:00');
      const enviarForaExpVal = automacao_enviar_msg_fora_expediente !== undefined
        ? !!automacao_enviar_msg_fora_expediente
        : (existingCfg.automacao_enviar_msg_fora_expediente !== undefined ? !!existingCfg.automacao_enviar_msg_fora_expediente : true);
      const foraExpMsgVal = automacao_fora_expediente_msg !== undefined
        ? (String(automacao_fora_expediente_msg || '').trim() || null)
        : (existingCfg.automacao_fora_expediente_msg || 'Olá! Nosso horário de atendimento é de segunda a sábado das 08:00 às 18:00. Registramos sua mensagem e responderemos assim que retornarmos!');
      const incluirAssinaturaVal = incluir_assinatura_inicio !== undefined
        ? !!incluir_assinatura_inicio
        : (existingCfg.incluir_assinatura_inicio !== undefined ? !!existingCfg.incluir_assinatura_inicio : false);
      const assinaturaTextoVal = assinatura_inicio_texto !== undefined
        ? (String(assinatura_inicio_texto || '').trim().slice(0, 150) || null)
        : (existingCfg.assinatura_inicio_texto || null);

      const servicosOferecidosVal = servicos_oferecidos !== undefined
        ? JSON.stringify(Array.isArray(servicos_oferecidos) ? servicos_oferecidos : [])
        : (existingCfg.servicos_oferecidos
            ? (typeof existingCfg.servicos_oferecidos === 'string' ? existingCfg.servicos_oferecidos : JSON.stringify(existingCfg.servicos_oferecidos))
            : '[]');

      const modoAtendimentoVal = modo_atendimento !== undefined
        ? (modo_atendimento || 'automacao')
        : (existingCfg.modo_atendimento || 'automacao');
      const nomeAssistenteVal = pickStr(nome_assistente, existingCfg.nome_assistente || 'Nat');
      const responsavelTecnicoVal = pickStr(responsavel_tecnico, existingCfg.responsavel_tecnico || 'Warley Santos');
      const regiaoAtendimentoVal = pickStr(regiao_atendimento, existingCfg.regiao_atendimento || 'Belo Horizonte, Barreiro e Grande BH');
      const tomDeVozVal = tom_de_voz !== undefined ? (tom_de_voz || 'profissional_humanizado') : (existingCfg.tom_de_voz || 'profissional_humanizado');
      const sobreEmpresaVal = pickStr(sobre_empresa, existingCfg.sobre_empresa || '');
      const servicosRecusadosVal = pickStr(servicos_recusados, existingCfg.servicos_recusados || '');
      const instrucoesPersonalizadasVal = pickStr(instrucoes_personalizadas, existingCfg.instrucoes_personalizadas, true);
      const whatsappNotifVal = pickStr(whatsapp_notificacao_humana, existingCfg.whatsapp_notificacao_humana, true);
      const pausaMinutosVal = pausa_automatica_minutos !== undefined
        ? (parseInt(pausa_automatica_minutos, 10) || 45)
        : (existingCfg.pausa_automatica_minutos || 45);
      const atenderChamadasVal = atender_chamadas !== undefined
        ? !!atender_chamadas
        : (existingCfg.atender_chamadas !== undefined ? !!existingCfg.atender_chamadas : true);
      const mensagemChamadaVal = pickStr(mensagem_chamada, existingCfg.mensagem_chamada, true);
      const responderAudioVal = responder_com_audio !== undefined
        ? (responder_com_audio || 'quando_receber_audio')
        : (existingCfg.responder_com_audio || 'quando_receber_audio');
      const vozIaVal = voz_ia !== undefined ? (voz_ia || 'nova') : (existingCfg.voz_ia || 'nova');
      const nichoAtuacaoVal = pickStr(nicho_atuacao, existingCfg.nicho_atuacao, true);
      const tipoNegocioVal = tipo_negocio !== undefined ? (tipo_negocio || 'servicos') : (existingCfg.tipo_negocio || 'servicos');
      const objetivoFunilVal = objetivo_funil !== undefined ? (objetivo_funil || 'agendamento') : (existingCfg.objetivo_funil || 'agendamento');
      const perguntaInicialVal = pickStr(pergunta_inicial_qualificacao, existingCfg.pergunta_inicial_qualificacao, true);
      const diretrizesFunilVal = pickStr(diretrizes_funil, existingCfg.diretrizes_funil, true);
      const politicasComerciaisVal = pickStr(politicas_comerciais, existingCfg.politicas_comerciais, true);

      const savedCfgRes = await query(
        `INSERT INTO tenant_ai_configs (
           tenant_id,
           modo_atendimento,
           nome_assistente,
           responsavel_tecnico,
           regiao_atendimento,
           taxa_manutencao_reais,
           tom_de_voz,
           sobre_empresa,
           servicos_oferecidos,
           servicos_recusados,
           regras_agendamento,
           instrucoes_personalizadas,
           whatsapp_notificacao_humana,
           pausa_automatica_minutos,
           atender_chamadas,
           mensagem_chamada,
           responder_com_audio,
           voz_ia,
           nicho_atuacao,
           tipo_negocio,
           objetivo_funil,
           pergunta_inicial_qualificacao,
           diretrizes_funil,
           politicas_comerciais,
           tempo_resposta_segundos,
           automacao_horario_ativo,
           automacao_dias_semana,
           automacao_horario_inicio,
           automacao_horario_fim,
           automacao_enviar_msg_fora_expediente,
           automacao_fora_expediente_msg,
           incluir_assinatura_inicio,
           assinatura_inicio_texto,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27::jsonb, $28, $29, $30, $31, $32, $33, now())
         ON CONFLICT (tenant_id)
         DO UPDATE SET
           modo_atendimento = EXCLUDED.modo_atendimento,
           nome_assistente = EXCLUDED.nome_assistente,
           responsavel_tecnico = EXCLUDED.responsavel_tecnico,
           regiao_atendimento = EXCLUDED.regiao_atendimento,
           taxa_manutencao_reais = EXCLUDED.taxa_manutencao_reais,
           tom_de_voz = EXCLUDED.tom_de_voz,
           sobre_empresa = EXCLUDED.sobre_empresa,
           servicos_oferecidos = EXCLUDED.servicos_oferecidos,
           servicos_recusados = EXCLUDED.servicos_recusados,
           regras_agendamento = EXCLUDED.regras_agendamento,
           instrucoes_personalizadas = EXCLUDED.instrucoes_personalizadas,
           whatsapp_notificacao_humana = EXCLUDED.whatsapp_notificacao_humana,
           pausa_automatica_minutos = EXCLUDED.pausa_automatica_minutos,
           atender_chamadas = EXCLUDED.atender_chamadas,
           mensagem_chamada = EXCLUDED.mensagem_chamada,
           responder_com_audio = EXCLUDED.responder_com_audio,
           voz_ia = EXCLUDED.voz_ia,
           nicho_atuacao = EXCLUDED.nicho_atuacao,
           tipo_negocio = EXCLUDED.tipo_negocio,
           objetivo_funil = EXCLUDED.objetivo_funil,
           pergunta_inicial_qualificacao = EXCLUDED.pergunta_inicial_qualificacao,
           diretrizes_funil = EXCLUDED.diretrizes_funil,
           politicas_comerciais = EXCLUDED.politicas_comerciais,
           tempo_resposta_segundos = EXCLUDED.tempo_resposta_segundos,
           automacao_horario_ativo = EXCLUDED.automacao_horario_ativo,
           automacao_dias_semana = EXCLUDED.automacao_dias_semana,
           automacao_horario_inicio = EXCLUDED.automacao_horario_inicio,
           automacao_horario_fim = EXCLUDED.automacao_horario_fim,
           automacao_enviar_msg_fora_expediente = EXCLUDED.automacao_enviar_msg_fora_expediente,
           automacao_fora_expediente_msg = EXCLUDED.automacao_fora_expediente_msg,
           incluir_assinatura_inicio = EXCLUDED.incluir_assinatura_inicio,
           assinatura_inicio_texto = EXCLUDED.assinatura_inicio_texto,
           updated_at = now()
         RETURNING *`,
        [
          tenantId,
          modoAtendimentoVal,
          nomeAssistenteVal,
          responsavelTecnicoVal,
          regiaoAtendimentoVal,
          taxaManutencaoVal,
          tomDeVozVal,
          sobreEmpresaVal,
          servicosOferecidosVal,
          servicosRecusadosVal,
          JSON.stringify(mergedRegras),
          instrucoesPersonalizadasVal,
          whatsappNotifVal,
          pausaMinutosVal,
          atenderChamadasVal,
          mensagemChamadaVal,
          responderAudioVal,
          vozIaVal,
          nichoAtuacaoVal,
          tipoNegocioVal,
          objetivoFunilVal,
          perguntaInicialVal,
          diretrizesFunilVal,
          politicasComerciaisVal,
          tempoRespostaVal,
          horarioAtivoVal,
          diasSemanaVal,
          horarioInicioVal,
          horarioFimVal,
          enviarForaExpVal,
          foraExpMsgVal,
          incluirAssinaturaVal,
          assinaturaTextoVal
        ]
      );

      // Apenas descongela contatos em massa se o usuário marcar explicitamente a opção reactivate_leads no formulário
      if (reactivate_leads === true) {
        await query(
          `UPDATE chat_sessions 
           SET status_atendimento = 'ia_ativa', 
               paused_until = NULL, 
               etapa_funil = (CASE WHEN etapa_funil = 'manual' THEN 'qualificacao' ELSE etapa_funil END),
               last_interaction = now()
           WHERE tenant_id = $1 AND (status_atendimento = 'manual' OR paused_until > now() + INTERVAL '1 day')`,
          [tenantId]
        );
      }

      return sendJson(200, {
        success: true,
        message: 'Configurações de IA e regras de agendamento salvas com sucesso!',
        config: savedCfgRes.rows[0] || null
      });
    }

    // --------------------------------------------------------------------------
    // 5. LEADS E CONVERSAS (CRM MULTI-TENANT & DASHBOARD VISUAL)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/leads' && method === 'GET') {
      const leadsRes = await query(
        `SELECT 
           s.id, 
           s.remote_jid, 
           COALESCE(NULLIF(TRIM(s.client_name), ''), NULLIF(TRIM(c.nome), ''), NULLIF(TRIM(s.dados_lead->>'nome'), '')) as client_name,
           s.client_name as raw_client_name,
           c.nome as customer_name,
           s.status_atendimento, 
           COALESCE(s.etapa_funil, 'novo') as etapa_funil,
           s.atendente_id,
           u.nome as atendente_nome,
           s.department_id,
           d.nome as department_nome,
           d.cor as department_cor,
           COALESCE(s.priority, 3) as priority,
           s.locked_by,
           lu.nome as locked_by_nome,
           s.locked_at,
           CASE 
             WHEN s.locked_by IS NOT NULL AND s.locked_at > now() - INTERVAL '15 minutes' THEN true 
             ELSE false 
           END as is_locked,
           s.queued_at,
           s.first_human_reply_at,
           s.closed_at,
           s.paused_until, 
           s.dados_lead, 
           s.lead_score, 
           s.motivo_perda,
           s.proposta_ativa_id,
           s.telefone_normalizado,
           s.email,
           s.empresa,
           s.cpf_cnpj,
           s.segmento,
           s.cidade_bairro,
           COALESCE(NULLIF(TRIM(s.origem), ''), 'WhatsApp Automático') as origem,
           s.valor_estimado,
           s.responsavel_id,
           ru.nome as responsavel_nome,
           COALESCE(s.tags, '[]'::jsonb) as tags,
           s.observacoes_tecnicas,
           COALESCE(NULLIF(TRIM(s.lifecycle_status), ''), 'ativo') as lifecycle_status,
           s.last_inbound_at,
           s.last_outbound_at,
           COALESCE(s.last_contact_at, s.last_interaction, s.created_at, now()) as last_contact_at,
           s.next_followup_at,
           s.lost_at,
           COALESCE(s.lost_returned_contact, false) as lost_returned_contact,
           s.last_interaction, 
           COALESCE(s.created_at, s.last_interaction, now()) as created_at,
           CASE 
             WHEN s.paused_until IS NOT NULL AND s.paused_until > now() THEN true 
             ELSE false 
           END as is_paused,
           (SELECT content FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC LIMIT 1) as ultima_mensagem,
           (SELECT role FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC LIMIT 1) as ultima_mensagem_role,
           (SELECT created_at FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC LIMIT 1) as ultima_mensagem_time,
           COALESCE(s.unread_count, 0) as unread_count,
           s.last_read_at,
           COALESCE(s.pending_after_hours_followup, false) as pending_after_hours_followup,
           s.after_hours_notice_sent_at,
           (SELECT count(*) FROM chat_messages m WHERE m.session_id = s.id)::int as total_mensagens,
           (SELECT count(*) FROM chat_messages m WHERE m.session_id = s.id AND (m.media_type LIKE 'call_%' OR m.content LIKE '%[Chamada%'))::int as total_chamadas,
           (SELECT count(*) FROM chat_messages m WHERE m.session_id = s.id AND (m.media_type = 'audio' OR m.content LIKE '[audio]%'))::int as total_audios,
           (SELECT count(*) FROM installations i WHERE i.session_id = s.id AND i.tenant_id = s.tenant_id)::int as installations_count,
           (SELECT count(*) FROM lead_losses ll WHERE ll.session_id = s.id AND ll.tenant_id = s.tenant_id)::int as losses_count,
           c.telefone as customer_phone,
           c.endereco_completo as customer_endereco
         FROM chat_sessions s
         LEFT JOIN customer_profiles c ON c.tenant_id = s.tenant_id AND c.remote_jid = s.remote_jid
         LEFT JOIN users u ON u.id = s.atendente_id
         LEFT JOIN users ru ON ru.id = s.responsavel_id
         LEFT JOIN users lu ON lu.id = s.locked_by
         LEFT JOIN departments d ON d.id = s.department_id
         WHERE s.tenant_id = $1 
         ORDER BY COALESCE(s.last_contact_at, s.last_interaction, s.created_at) DESC`,
        [tenantId]
      );

      const tenantCfgRes = await query(`SELECT modo_atendimento FROM tenant_ai_configs WHERE tenant_id = $1`, [tenantId]);
      const tenant_modo_atendimento = tenantCfgRes.rows[0]?.modo_atendimento || 'automacao';

      const leads = leadsRes.rows.map(l => {
        const is_manual = l.is_paused || l.status_atendimento === 'manual' || l.status_atendimento === 'pausa_humana' || l.etapa_funil === 'manual';
        const is_lid = l.remote_jid ? l.remote_jid.includes('@lid') : false;

        const extractValidPhone = (val) => {
          if (!val) return null;
          const str = String(val);
          if (str.includes('@lid')) return null;
          const digits = str.replace(/@.*$/, '').replace(/\D/g, '');
          if (
            digits.length >= 10 &&
            digits.length <= 15 &&
            !digits.startsWith('28351') &&
            !digits.endsWith('988000023') &&
            !digits.endsWith('99435307') &&
            !/^0+$/.test(digits)
          ) {
            return digits;
          }
          return null;
        };

        const formatPhoneDisplay = (digits) => {
          if (!digits) return null;
          if (digits.startsWith('55') && digits.length === 13) {
            return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 9)}-${digits.slice(9)}`;
          }
          if (digits.startsWith('55') && digits.length === 12) {
            return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 8)}-${digits.slice(8)}`;
          }
          if (!digits.startsWith('55') && digits.length === 11 && digits[2] === '9' && Number(digits.slice(0, 2)) >= 11) {
            return `+55 (${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
          }
          if (!digits.startsWith('55') && digits.length === 10 && Number(digits.slice(0, 2)) >= 11) {
            return `+55 (${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
          }
          return `+${digits}`;
        };

        // Prioriza o número real do JID WhatsApp quando não for LID; caso contrário usa telefone enriquecido válido
        let realPhone = null;
        if (!is_lid && l.remote_jid) {
          realPhone = extractValidPhone(l.remote_jid);
        }
        if (!realPhone) {
          realPhone =
            extractValidPhone(l.customer_phone) ||
            extractValidPhone(l.dados_lead?.telefone) ||
            extractValidPhone(l.dados_lead?.whatsapp) ||
            null;
        }

        const stopWords = ['tudo', 'como', 'amigo', 'amiga', 'cliente', 'voce', 'você', 'eu', 'atendente', 'pessoal', 'querida', 'querido', 'linda', 'lindo', 'flor', 'meninas', 'moça', 'moca', 'moço', 'moco', 'ola', 'olá', 'oi', 'null', 'undefined'];
        const extractRealName = (val) => {
          if (!val || typeof val !== 'string') return null;
          const trimmed = val.trim();
          if (!trimmed) return null;
          const lower = trimmed.toLowerCase();
          if (
            lower === 'cliente' ||
            lower.startsWith('cliente ') ||
            lower.startsWith('cliente(') ||
            trimmed.includes('@lid') ||
            /^\+?[\d\s().-]+$/.test(trimmed) ||
            stopWords.includes(lower)
          ) {
            return null;
          }
          return trimmed;
        };

        const resolvedName =
          extractRealName(l.raw_client_name) ||
          extractRealName(l.customer_name) ||
          extractRealName(l.dados_lead?.nome) ||
          extractRealName(l.client_name) ||
          null;

        const formattedPhone = formatPhoneDisplay(realPhone);
        const clientName = resolvedName || formattedPhone || '';

        // Lógica precisa de Mensagens Não Lidas (Bolinha Verde)
        // Não lida se a última mensagem foi enviada pelo cliente (role = 'user') e ainda não foi aberta/respondida
        const isLastFromUser = l.ultima_mensagem_role === 'user';
        const isNewerThanRead = !l.last_read_at || (l.ultima_mensagem_time && new Date(l.ultima_mensagem_time) > new Date(l.last_read_at));
        const has_unread = (isLastFromUser && isNewerThanRead) || (parseInt(l.unread_count, 10) || 0) > 0;
        const unread_count = has_unread ? Math.max(parseInt(l.unread_count, 10) || 0, 1) : 0;

        const refContact = l.last_contact_at || l.last_interaction || l.created_at;
        const contact_age = calculateContactAge(refContact);

        return {
          ...l,
          lead_score: Number(l.lead_score || 0),
          client_name: clientName,
          nome_cliente: resolvedName,
          telefone_real: realPhone,
          telefone: realPhone,
          telefone_formatado: formattedPhone,
          contact_age,
          is_lid,
          is_manual,
          has_unread,
          unread_count,
          ultima_mensagem_role: l.ultima_mensagem_role,
          ultima_mensagem_time: l.ultima_mensagem_time,
          last_read_at: l.last_read_at,
          modo_atendimento: is_manual ? 'manual' : 'automacao'
        };
      });

      const stats = {
        total: leads.length,
        ativos: leads.filter(l => l.etapa_funil !== 'perdido' && l.lifecycle_status !== 'perdido').length,
        criticos_sem_contato: leads.filter(l => l.etapa_funil !== 'perdido' && l.lifecycle_status !== 'perdido' && !['ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido'].includes(l.etapa_funil) && l.contact_age?.isCritical).length,
        nao_lidos: leads.filter(l => l.has_unread).length,
        nao_lidos_mensagens: leads.reduce((sum, l) => sum + (l.unread_count || 0), 0),
        ia_ativa: leads.filter(l => !l.is_manual).length,
        manual: leads.filter(l => l.is_manual).length,
        chamadas: leads.filter(l => (parseInt(l.total_chamadas, 10) || 0) > 0).length,
        audios: leads.filter(l => (parseInt(l.total_audios, 10) || 0) > 0).length,
        agendados: leads.filter(l => l.etapa_funil === 'agendado' || (l.dados_lead && l.dados_lead.servico && (l.dados_lead.data_agendada || l.dados_lead.horario))).length,
        ganhos: leads.filter(l => l.lifecycle_status === 'ganho' || ['ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido'].includes(l.etapa_funil)).length,
        perdidos: leads.filter(l => l.etapa_funil === 'perdido' || l.lifecycle_status === 'perdido').length,
        perdidos_retornaram: leads.filter(l => l.lost_returned_contact).length,
        concluidos: leads.filter(l => l.etapa_funil === 'concluido').length,
        qualificados: leads.filter(l => l.dados_lead && l.dados_lead.servico).length
      };

      return sendJson(200, {
        success: true,
        tenant_modo_atendimento,
        leads,
        stats
      });
    }

    // Criar Atendimento / Lead Manual (com normalização única BR, anti-duplicidade e validações estritas)
    if (pathname === '/api/v2/tenant/leads/manual' && method === 'POST') {
      const {
        phone, name, initialMessage, servico, bairro_cidade, urgencia, etapa_funil,
        email, empresa, cpf_cnpj, segmento, origem, valor_estimado, responsavel_id,
        tags, observacoes_tecnicas, next_followup_at, allow_update
      } = body;
      if (!phone || !String(phone).trim()) {
        return sendJson(400, { success: false, error: 'O número de telefone/WhatsApp é obrigatório.' });
      }

      const effectivePhone = normalizePhoneDigits(phone);
      if (!effectivePhone || effectivePhone.length < 10 || effectivePhone.length > 15) {
        return sendJson(400, { success: false, error: 'Informe um telefone válido com DDD (ex: 31999998888).' });
      }

      const cpfCnpjCheck = validateCpfCnpj(cpf_cnpj);
      if (!cpfCnpjCheck.valid) {
        return sendJson(400, { success: false, error: cpfCnpjCheck.error });
      }

      if (valor_estimado !== undefined && valor_estimado !== null && valor_estimado !== '') {
        const numVal = Number(valor_estimado);
        if (!Number.isFinite(numVal) || numVal < 0) {
          return sendJson(400, { success: false, error: 'Valor estimado deve ser um número >= 0.' });
        }
      }

      const phoneVariants = buildBrPhoneVariants(effectivePhone);
      const jidCandidates = buildBrJidCandidates(effectivePhone);

      const dupCheck = await query(
        `SELECT id, client_name, remote_jid, etapa_funil
         FROM chat_sessions
         WHERE tenant_id = $1 AND (telefone_normalizado = ANY($2::text[]) OR remote_jid = ANY($3::text[]))
         LIMIT 1`,
        [tenantId, phoneVariants, jidCandidates]
      );

      if (dupCheck.rowCount > 0 && !allow_update) {
        const existingLead = dupCheck.rows[0];
        return sendJson(409, {
          success: false,
          error: `Já existe um lead cadastrado com este telefone (${existingLead.client_name || existingLead.remote_jid} — etapa "${existingLead.etapa_funil}").`,
          duplicateSessionId: existingLead.id
        });
      }

      const remoteJid = dupCheck.rowCount > 0 ? dupCheck.rows[0].remote_jid : `${effectivePhone}@s.whatsapp.net`;
      const clientName = (name || '').trim() || 'Lead Manual';
      const targetStage = etapa_funil && VALID_FUNNEL_STAGES.has(etapa_funil) && etapa_funil !== 'perdido'
        ? etapa_funil
        : 'novo';
      const isManualStage = targetStage === 'manual';
      const statusAtend = isManualStage ? 'pausa_humana' : 'ia_ativa';
      const pausedUntil = isManualStage ? new Date(Date.now() + 60 * 60 * 1000) : null;
      const resolvedOrigem = LEAD_ORIGINS.includes(origem) ? origem : (origem ? String(origem).trim().slice(0, 60) : 'Manual');
      const parsedVal = valor_estimado !== undefined && valor_estimado !== null && valor_estimado !== '' ? Number(valor_estimado) : null;
      const cleanTags = Array.isArray(tags) ? tags.map(t => String(t).trim()).filter(Boolean) : [];

      const leadData = {
        nome: clientName,
        servico: servico || null,
        bairro_cidade: bairro_cidade || null,
        urgencia: urgencia || 'media',
        origem: resolvedOrigem
      };

      const client = await getClient();
      let sessionId;
      try {
        await client.query('BEGIN');

        await client.query(
          `INSERT INTO customer_profiles (tenant_id, remote_jid, nome, telefone, telefone_normalizado, email, empresa, cpf_cnpj, segmento, endereco_completo)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (tenant_id, remote_jid)
           DO UPDATE SET
             nome = COALESCE(NULLIF(EXCLUDED.nome, ''), customer_profiles.nome),
             telefone = EXCLUDED.telefone,
             telefone_normalizado = EXCLUDED.telefone_normalizado,
             email = COALESCE(EXCLUDED.email, customer_profiles.email),
             empresa = COALESCE(EXCLUDED.empresa, customer_profiles.empresa),
             cpf_cnpj = COALESCE(EXCLUDED.cpf_cnpj, customer_profiles.cpf_cnpj),
             segmento = COALESCE(EXCLUDED.segmento, customer_profiles.segmento),
             endereco_completo = COALESCE(EXCLUDED.endereco_completo, customer_profiles.endereco_completo),
             updated_at = now()`,
          [
            tenantId,
            remoteJid,
            clientName,
            effectivePhone,
            effectivePhone,
            email ? String(email).trim() : null,
            empresa ? String(empresa).trim() : null,
            cpfCnpjCheck.formatted,
            segmento ? String(segmento).trim() : null,
            bairro_cidade ? String(bairro_cidade).trim() : null
          ]
        );

        const sessRes = await client.query(
          `INSERT INTO chat_sessions (
             tenant_id, remote_jid, client_name, telefone_normalizado, email, empresa, cpf_cnpj, segmento,
             cidade_bairro, origem, valor_estimado, responsavel_id, tags, observacoes_tecnicas,
             lifecycle_status, status_atendimento, etapa_funil, atendente_id, paused_until, dados_lead,
             last_contact_at, next_followup_at, last_interaction
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'ativo',$15,$16,$17,$18,$19,now(),$20,now())
           ON CONFLICT (tenant_id, remote_jid)
           DO UPDATE SET
             client_name = COALESCE(NULLIF(EXCLUDED.client_name, ''), chat_sessions.client_name),
             telefone_normalizado = EXCLUDED.telefone_normalizado,
             email = COALESCE(EXCLUDED.email, chat_sessions.email),
             empresa = COALESCE(EXCLUDED.empresa, chat_sessions.empresa),
             cpf_cnpj = COALESCE(EXCLUDED.cpf_cnpj, chat_sessions.cpf_cnpj),
             segmento = COALESCE(EXCLUDED.segmento, chat_sessions.segmento),
             cidade_bairro = COALESCE(EXCLUDED.cidade_bairro, chat_sessions.cidade_bairro),
             origem = COALESCE(EXCLUDED.origem, chat_sessions.origem),
             valor_estimado = COALESCE(EXCLUDED.valor_estimado, chat_sessions.valor_estimado),
             responsavel_id = COALESCE(EXCLUDED.responsavel_id, chat_sessions.responsavel_id),
             tags = EXCLUDED.tags,
             observacoes_tecnicas = COALESCE(EXCLUDED.observacoes_tecnicas, chat_sessions.observacoes_tecnicas),
             status_atendimento = EXCLUDED.status_atendimento,
             etapa_funil = EXCLUDED.etapa_funil,
             atendente_id = EXCLUDED.atendente_id,
             paused_until = EXCLUDED.paused_until,
             dados_lead = EXCLUDED.dados_lead,
             last_contact_at = now(),
             next_followup_at = COALESCE(EXCLUDED.next_followup_at, chat_sessions.next_followup_at),
             last_interaction = now()
           RETURNING id`,
          [
            tenantId,
            remoteJid,
            clientName,
            effectivePhone,
            email ? String(email).trim() : null,
            empresa ? String(empresa).trim() : null,
            cpfCnpjCheck.formatted,
            segmento ? String(segmento).trim() : null,
            bairro_cidade ? String(bairro_cidade).trim() : null,
            resolvedOrigem,
            parsedVal,
            responsavel_id || decodedUser.userId || null,
            JSON.stringify(cleanTags),
            observacoes_tecnicas ? String(observacoes_tecnicas).trim() : null,
            statusAtend,
            targetStage,
            decodedUser.userId,
            pausedUntil,
            JSON.stringify(leadData),
            next_followup_at ? new Date(next_followup_at).toISOString() : null
          ]
        );
        sessionId = sessRes.rows[0].id;

        await crmAdvancedService.logActivity(client, {
          tenantId,
          sessionId,
          userId: decodedUser.userId,
          activityType: 'note',
          channel: 'crm',
          title: `Lead cadastrado manualmente (${resolvedOrigem})`,
          description: servico ? `Interesse: ${servico}` : null,
          metadata: { telefone_normalizado: effectivePhone, origem: resolvedOrigem, valor_estimado: parsedVal }
        });

        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      // 3. Se houver mensagem inicial, dispara via Evolution API
      if (initialMessage && initialMessage.trim()) {
        try {
          const instRes = await query(
            `SELECT instance_name FROM tenant_whatsapp_instances WHERE tenant_id = $1 LIMIT 1`,
            [tenantId]
          );
          if (instRes.rowCount > 0 && instRes.rows[0].instance_name) {
            const sent = await evolutionService.sendTextMessage(instRes.rows[0].instance_name, remoteJid, initialMessage.trim());
            await query(
              `INSERT INTO chat_messages (session_id, tenant_id, role, content, message_id)
               VALUES ($1, $2, 'assistant', $3, $4)`,
              [sessionId, tenantId, initialMessage.trim(), sent?.messageId || null]
            );
            await query(
              `UPDATE chat_sessions SET last_outbound_at = now(), last_contact_at = now() WHERE id = $1 AND tenant_id = $2`,
              [sessionId, tenantId]
            );
          }
        } catch (sendErr) {
          console.warn('[Manual Lead] Aviso ao enviar mensagem inicial:', sendErr.message);
        }
      }

      return sendJson(201, {
        success: true,
        sessionId,
        telefone_normalizado: effectivePhone,
        message: 'Lead cadastrado no CRM com sucesso!'
      });
    }

    // Toggle de Atendimento do Contato (Automação vs Manual)
    if (pathname === '/api/v2/tenant/leads/toggle-ai' && method === 'POST') {
      const { sessionId, action } = body; // action: 'manual' (ou 'pause') vs 'automacao' (ou 'resume')
      if (!sessionId) {
        return sendJson(400, { success: false, error: 'sessionId é obrigatório.' });
      }

      if (action === 'resume' || action === 'automacao') {
        const canBots = await entitlementsService.canUseFeature(tenantId, 'automation_bots');
        if (!canBots) {
          return sendJson(403, {
            success: false,
            error: 'FEATURE_NOT_AVAILABLE_IN_PLAN',
            required_plan: 'PRO',
            message: 'Automações e bots inteligentes são exclusivos do Plano Pro. Faça o upgrade para ter acesso.'
          });
        }

        // Reativa a automação (IA) imediatamente: zera paused_until, seta ia_ativa e sai da coluna manual
        await query(
          `UPDATE chat_sessions 
           SET status_atendimento = 'ia_ativa', 
               paused_until = NULL, 
               etapa_funil = (CASE WHEN etapa_funil = 'manual' THEN 'qualificacao' ELSE etapa_funil END),
               last_interaction = now()
           WHERE id = $1 AND tenant_id = $2`,
          [sessionId, tenantId]
        );
        return sendJson(200, {
          success: true,
          status: 'ia_ativa',
          modo: 'automacao',
          message: 'Automação (IA) ativada para este contato! O assistente voltará a responder automaticamente.'
        });
      } else {
        // Coloca o contato em Atendimento Manual (silencia a IA e cancela retomada automática fora do expediente)
        const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // Fixo em manual até operador reativar
        await query(
          `UPDATE chat_sessions 
           SET status_atendimento = 'manual', 
               paused_until = $1, 
               etapa_funil = 'manual', 
               atendente_id = $2, 
               pending_after_hours_followup = false,
               after_hours_last_user_msg = NULL,
               last_interaction = now()
           WHERE id = $3 AND tenant_id = $4`,
          [farFuture, decodedUser.userId, sessionId, tenantId]
        );
        return sendJson(200, {
          success: true,
          status: 'manual',
          modo: 'manual',
          pausedUntil: farFuture,
          message: 'Atendimento manual ativado para este contato! A automação foi silenciada.'
        });
      }
    }

    // Reativação em Massa de Todos os Contatos para Automação
    if (pathname === '/api/v2/tenant/leads/bulk-activate' && method === 'POST') {
      const canBots = await entitlementsService.canUseFeature(tenantId, 'automation_bots');
      if (!canBots) {
        return sendJson(403, {
          success: false,
          error: 'FEATURE_NOT_AVAILABLE_IN_PLAN',
          required_plan: 'PRO',
          message: 'Automações e bots inteligentes são exclusivos do Plano Pro. Faça o upgrade para ter acesso.'
        });
      }

      // Também garante que o tenant está com modo_atendimento = 'automacao'
      await query(
        `UPDATE tenant_ai_configs SET modo_atendimento = 'automacao', updated_at = now() WHERE tenant_id = $1`,
        [tenantId]
      );

      const resUpdate = await query(
        `UPDATE chat_sessions 
         SET status_atendimento = 'ia_ativa', 
             paused_until = NULL, 
             etapa_funil = (CASE WHEN etapa_funil = 'manual' THEN 'qualificacao' ELSE etapa_funil END),
             last_interaction = now()
         WHERE tenant_id = $1`,
        [tenantId]
      );

      return sendJson(200, {
        success: true,
        updatedCount: resUpdate.rowCount,
        message: `${resUpdate.rowCount} contatos foram reativados para atendimento automático pela IA!`
      });
    }

    // Atualizar Etapa do Funil de Atendimento (Kanban / Fluxo — bloqueia Perda sem motivo)
    const stageMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/stage$/);
    if (stageMatch && method === 'PUT') {
      const sessionId = stageMatch[1];
      const { etapa_funil, atendente_id, motivo_perda, loss_reason, loss_details, competitor_name, reactivate_at } = body;
      if (!etapa_funil || !VALID_FUNNEL_STAGES.has(etapa_funil)) {
        return sendJson(400, { success: false, error: 'etapa_funil inválida ou ausente.' });
      }

      if (etapa_funil === 'perdido') {
        const reason = loss_reason || motivo_perda;
        const details = loss_details;
        if (!reason || !String(reason).trim() || !details || !String(details).trim()) {
          return sendJson(400, {
            success: false,
            requires_loss_modal: true,
            error: 'Não é permitido mover um lead para Perdido sem selecionar o motivo e informar os detalhes da perda.'
          });
        }
        const lossResult = await crmAdvancedService.markLeadLost({
          tenantId,
          sessionId,
          userId: decodedUser.userId,
          loss_reason: reason,
          loss_details: details,
          competitor_name,
          reactivate_at
        });
        if (!lossResult.ok) {
          return sendJson(lossResult.status || 400, { success: false, error: lossResult.error });
        }
        return sendJson(200, {
          success: true,
          loss: lossResult.loss,
          message: 'Lead movido para Perdido com motivo registrado no histórico.'
        });
      }

      const prevRes = await query(`SELECT etapa_funil, lifecycle_status FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [sessionId, tenantId]);
      if (prevRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Lead não encontrado neste tenant.' });
      }
      const prevRow = prevRes.rows[0];
      const prevStage = prevRow.etapa_funil || 'novo';

      const isManualStage = (etapa_funil === 'manual');
      const isAutoStage = (etapa_funil === 'novo' || etapa_funil === 'qualificacao');
      const isClosing = (etapa_funil === 'concluido');
      const isWonStage = ['ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido'].includes(etapa_funil);
      const nextLifecycle = isWonStage
        ? 'ganho'
        : (prevRow.lifecycle_status === 'perdido' || prevStage === 'perdido' ? 'reativado' : 'ativo');
      const shouldCancelFollowup = isManualStage || isClosing;
      const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

      await query(
        `UPDATE chat_sessions
         SET etapa_funil = $1, 
             lifecycle_status = $2,
             lost_returned_contact = false,
             status_atendimento = (CASE 
               WHEN $3::boolean THEN 'manual'
               WHEN $4::boolean THEN 'ia_ativa'
               ELSE status_atendimento
             END),
             paused_until = (CASE
               WHEN $3::boolean THEN $5::timestamptz
               WHEN $4::boolean THEN NULL
               ELSE paused_until
             END),
             pending_after_hours_followup = (CASE WHEN $6::boolean THEN false ELSE pending_after_hours_followup END),
             after_hours_last_user_msg = (CASE WHEN $6::boolean THEN NULL ELSE after_hours_last_user_msg END),
             atendente_id = COALESCE($7::uuid, atendente_id), 
             closed_at = (CASE WHEN $8::boolean THEN now() ELSE NULL END),
             locked_by = (CASE WHEN $8::boolean THEN NULL ELSE locked_by END),
             locked_at = (CASE WHEN $8::boolean THEN NULL ELSE locked_at END),
             motivo_perda = COALESCE($9, motivo_perda),
             last_contact_at = GREATEST(COALESCE(last_contact_at, last_interaction, created_at), now()),
             last_interaction = now()
         WHERE id = $10 AND tenant_id = $11`,
        [etapa_funil, nextLifecycle, isManualStage, isAutoStage, farFuture, shouldCancelFollowup, atendente_id || null, isClosing, motivo_perda || null, sessionId, tenantId]
      );

      if (prevStage === 'perdido') {
        await query(
          `UPDATE lead_losses SET reactivated_at = now() WHERE session_id = $1 AND tenant_id = $2 AND reactivated_at IS NULL`,
          [sessionId, tenantId]
        ).catch(() => {});
      }

      await crmAdvancedService.logActivity(query, {
        tenantId,
        sessionId,
        userId: decodedUser.userId,
        activityType: prevStage === 'perdido' ? 'reactivation' : 'stage_change',
        channel: 'crm',
        title: `Etapa alterada: ${prevStage} → ${etapa_funil}`,
        metadata: { previous_stage: prevStage, new_stage: etapa_funil }
      }).catch(() => {});

      // Registra trilha de auditoria
      await query(
        `INSERT INTO ticket_audit_events (session_id, tenant_id, user_id, tipo_evento, descricao, metadados)
         VALUES ($1, $2, $3, 'status_alterado', $4, $5)`,
        [sessionId, tenantId, decodedUser.userId, `Etapa alterada para "${etapa_funil}"`, JSON.stringify({ etapa_funil, atendente_id, motivo_perda })]
      );

      return sendJson(200, {
        success: true,
        message: `Etapa atualizada para "${etapa_funil}" com sucesso!`
      });
    }

    // Histórico de mensagens de uma conversa específica (marca automaticamente como lida)
    const messagesMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/messages$/);
    if (messagesMatch && method === 'GET') {
      const sessionId = messagesMatch[1];

      // Marca a conversa e mensagens como lidas
      await query(
        `UPDATE chat_sessions 
         SET last_read_at = now(), unread_count = 0 
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      ).catch(() => {});

      await query(
        `UPDATE chat_messages 
         SET is_read = true 
         WHERE session_id = $1 AND tenant_id = $2 AND (is_read = false OR is_read IS NULL)`,
        [sessionId, tenantId]
      ).catch(() => {});

      const msgsRes = await query(
        `SELECT id, role, content, media_type, media_url, message_id, created_at, COALESCE(is_read, true) as is_read 
         FROM chat_messages 
         WHERE session_id = $1 AND tenant_id = $2 
         ORDER BY created_at ASC`,
        [sessionId, tenantId]
      );

      return sendJson(200, {
        success: true,
        sessionId,
        messages: msgsRes.rows
      });
    }

    // Marcar conversa explicitamente como lida
    const readMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/read$/);
    if (readMatch && method === 'POST') {
      const sessionId = readMatch[1];
      await query(
        `UPDATE chat_sessions 
         SET last_read_at = now(), unread_count = 0 
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      ).catch(() => {});

      await query(
        `UPDATE chat_messages 
         SET is_read = true 
         WHERE session_id = $1 AND tenant_id = $2 AND (is_read = false OR is_read IS NULL)`,
        [sessionId, tenantId]
      ).catch(() => {});

      return sendJson(200, {
        success: true,
        message: 'Conversa marcada como lida.',
        sessionId,
        has_unread: false
      });
    }

    // Marcar conversa explicitamente como não lida (para responder mais tarde)
    const unreadMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/unread$/);
    if (unreadMatch && method === 'POST') {
      const sessionId = unreadMatch[1];
      await query(
        `UPDATE chat_sessions 
         SET last_read_at = NULL, unread_count = GREATEST(COALESCE(unread_count, 0), 1) 
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      ).catch(() => {});

      await query(
        `UPDATE chat_messages 
         SET is_read = false 
         WHERE session_id = $1 AND tenant_id = $2 AND role = 'user'`,
        [sessionId, tenantId]
      ).catch(() => {});

      return sendJson(200, {
        success: true,
        message: 'Conversa marcada como não lida.',
        sessionId,
        has_unread: true
      });
    }

    // Enviar Mensagem Manual do Atendente pelo Painel para o WhatsApp (Texto ou Áudio)
    if (messagesMatch && method === 'POST') {
      const sessionId = messagesMatch[1];
      const { message, audio, mediaType } = body;

      const isAudio = mediaType === 'audio' || !!audio;
      if (!isAudio && (!message || !message.trim())) {
        return sendJson(400, { success: false, error: 'O conteúdo da mensagem ou áudio é obrigatório.' });
      }

      // 1. Busca a sessão e o JID do cliente com trava de concorrência
      const sessRes = await query(
        `SELECT s.id, s.remote_jid, s.client_name, s.locked_by, s.locked_at, i.instance_name 
         FROM chat_sessions s
         LEFT JOIN tenant_whatsapp_instances i ON i.tenant_id = s.tenant_id
         WHERE s.id = $1 AND s.tenant_id = $2 LIMIT 1`,
        [sessionId, tenantId]
      );

      if (sessRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Sessão de atendimento não encontrada.' });
      }

      const session = sessRes.rows[0];

      // Trava de Concorrência: se outro atendente estiver com o ticket bloqueado
      if (session.locked_by && session.locked_by !== decodedUser.userId && decodedUser.role === 'atendente') {
        const lockAgeMs = session.locked_at ? (Date.now() - new Date(session.locked_at).getTime()) : 0;
        if (lockAgeMs < 15 * 60 * 1000) {
          const lockedUserRes = await query(`SELECT nome FROM users WHERE id = $1`, [session.locked_by]);
          const lockedByName = lockedUserRes.rows[0]?.nome || 'outro operador';
          return sendJson(423, {
            success: false,
            error: 'concurrency_lock',
            locked_by: session.locked_by,
            locked_by_name: lockedByName,
            message: `Este atendimento está sob responsabilidade exclusiva de "${lockedByName}". Peça a transferência ou aguarde a liberação.`
          });
        }
      }

      let messageId = null;

      // 2. Dispara a mensagem via Evolution API se a instância estiver configurada
      if (session.instance_name) {
        try {
          if (isAudio && audio) {
            const sent = await evolutionService.sendWhatsAppAudio(session.instance_name, session.remote_jid, audio);
            messageId = sent?.messageId || null;
          } else {
            const sent = await evolutionService.sendTextMessage(session.instance_name, session.remote_jid, message.trim());
            messageId = sent?.messageId || null;
          }
          if (messageId) {
            await messageCache.setBotSent(messageId, 60);
          }
        } catch (evErr) {
          console.warn('[SendMsg] Falha ao enviar para o WhatsApp:', evErr.message);
        }
      }

      const finalContent = isAudio ? (message && message.trim() ? message.trim() : '[Áudio enviado pelo atendente]') : message.trim();
      const finalMediaType = isAudio ? 'audio' : 'text';

      // 3. Salva no banco de dados com role assistant
      const msgRes = await query(
        `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, media_url, message_id)
         VALUES ($1, $2, 'assistant', $3, $4, $5, $6)
         RETURNING id, role, content, media_type, media_url, message_id, created_at`,
        [sessionId, tenantId, finalContent, finalMediaType, isAudio ? audio : null, messageId]
      );

      // 4. Ativa atendimento manual para o operador continuar conversando sem a IA interferir
      const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await query(
        `UPDATE chat_sessions 
         SET status_atendimento = 'manual', paused_until = $1, etapa_funil = CASE WHEN etapa_funil IN ('ganho','instalacao','validacao','pos_venda','concluido') THEN etapa_funil ELSE 'manual' END, atendente_id = $2,
             pending_after_hours_followup = false, after_hours_last_user_msg = NULL,
             locked_by = $2, locked_at = now(),
             first_human_reply_at = (CASE WHEN first_human_reply_at IS NULL OR (queued_at IS NOT NULL AND first_human_reply_at < queued_at) THEN now() ELSE first_human_reply_at END),
             last_outbound_at = now(), last_contact_at = now(), last_interaction = now()
         WHERE id = $3 AND tenant_id = $4`,
        [farFuture, decodedUser.userId, sessionId, tenantId]
      );

      await crmAdvancedService.logActivity(query, {
        tenantId,
        sessionId,
        userId: decodedUser.userId,
        activityType: 'whatsapp_outbound',
        channel: 'whatsapp',
        title: isAudio ? 'Áudio enviado pelo atendente' : 'Mensagem WhatsApp enviada pelo atendente',
        description: finalContent.slice(0, 300)
      }).catch(() => {});

      return sendJson(200, {
        success: true,
        message: msgRes.rows[0]
      });
    }

    // --------------------------------------------------------------------------
    // 5.1 GESTÃO DE CONCORRÊNCIA: ASSUMIR / LIBERAR TICKET (CLAIM / RELEASE)
    // --------------------------------------------------------------------------
    const claimMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/claim$/);
    if (claimMatch && method === 'POST') {
      const sessionId = claimMatch[1];
      const sessRes = await query(
        `SELECT s.id, s.locked_by, s.locked_at, u.nome as locked_nome 
         FROM chat_sessions s
         LEFT JOIN users u ON u.id = s.locked_by
         WHERE s.id = $1 AND s.tenant_id = $2`,
        [sessionId, tenantId]
      );
      if (sessRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Atendimento não encontrado.' });
      }
      const s = sessRes.rows[0];
      const isLockedByOther = s.locked_by && s.locked_by !== decodedUser.userId && s.locked_at && (Date.now() - new Date(s.locked_at).getTime() < 15 * 60 * 1000);
      
      if (isLockedByOther && decodedUser.role === 'atendente') {
        return sendJson(423, {
          success: false,
          error: 'concurrency_lock',
          locked_by: s.locked_by,
          locked_by_name: s.locked_nome,
          message: `Este atendimento já está sob responsabilidade exclusiva de "${s.locked_nome}".`
        });
      }

      const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await query(
        `UPDATE chat_sessions
         SET locked_by = $1, locked_at = now(), atendente_id = $1, status_atendimento = 'manual', paused_until = $2,
             pending_after_hours_followup = false, after_hours_last_user_msg = NULL, last_interaction = now()
         WHERE id = $3 AND tenant_id = $4`,
        [decodedUser.userId, farFuture, sessionId, tenantId]
      );

      await query(
        `INSERT INTO ticket_audit_events (session_id, tenant_id, user_id, tipo_evento, descricao, metadados)
         VALUES ($1, $2, $3, 'assumido', $4, $5)`,
        [sessionId, tenantId, decodedUser.userId, `Atendimento assumido por ${decodedUser.nome || 'Operador'}`, JSON.stringify({ userId: decodedUser.userId })]
      );

      return sendJson(200, {
        success: true,
        message: 'Você assumiu a responsabilidade por este atendimento.',
        locked_by: decodedUser.userId,
        locked_by_name: decodedUser.nome
      });
    }

    const releaseMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/release$/);
    if (releaseMatch && method === 'POST') {
      const sessionId = releaseMatch[1];
      await query(
        `UPDATE chat_sessions
         SET locked_by = NULL, locked_at = NULL, last_interaction = now()
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );
      await query(
        `INSERT INTO ticket_audit_events (session_id, tenant_id, user_id, tipo_evento, descricao, metadados)
         VALUES ($1, $2, $3, 'liberado', $4, '{}')`,
        [sessionId, tenantId, decodedUser.userId, `Atendimento liberado para a fila geral por ${decodedUser.nome || 'Operador'}`]
      );
      return sendJson(200, {
        success: true,
        message: 'Atendimento liberado de volta para a fila geral.'
      });
    }

    // --------------------------------------------------------------------------
    // 5.2 TRANSFERÊNCIA DE ATENDIMENTO ENTRE OPERADORES OU SETORES
    // --------------------------------------------------------------------------
    const transferMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/transfer$/);
    if (transferMatch && method === 'POST') {
      const sessionId = transferMatch[1];
      const targetUserId = body.target_user_id || body.targetUserId || null;
      const targetDepartmentId = body.department_id || body.targetDepartmentId || null;
      const motivo = (body.reason || body.motivo || '').trim();

      const sessRes = await query(
        `SELECT id, remote_jid, client_name FROM chat_sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );
      if (sessRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Atendimento não encontrado.' });
      }

      let targetDesc = '';
      if (targetUserId) {
        const uRes = await query(`SELECT nome FROM users WHERE id = $1 AND tenant_id = $2`, [targetUserId, tenantId]);
        targetDesc = uRes.rows[0]?.nome ? `Operador ${uRes.rows[0].nome}` : 'Novo Operador';
      }
      if (targetDepartmentId) {
        const dRes = await query(`SELECT nome FROM departments WHERE id = $1 AND tenant_id = $2`, [targetDepartmentId, tenantId]);
        const depName = dRes.rows[0]?.nome || 'Departamento';
        targetDesc = targetDesc ? `${targetDesc} (${depName})` : `Setor ${depName}`;
      }
      if (!targetDesc) targetDesc = 'Fila Geral';

      const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await query(
        `UPDATE chat_sessions
         SET atendente_id = $1::uuid, department_id = $2::uuid, locked_by = $1::uuid, locked_at = CASE WHEN $1::uuid IS NOT NULL THEN now() ELSE NULL END,
             status_atendimento = 'manual', paused_until = $3, pending_after_hours_followup = false, after_hours_last_user_msg = NULL, last_interaction = now()
         WHERE id = $4 AND tenant_id = $5`,
        [targetUserId || null, targetDepartmentId || null, farFuture, sessionId, tenantId]
      );

      const sysContent = `[Transferência de Atendimento] Transferido por ${decodedUser.nome || 'Operador'} para ${targetDesc}.${motivo ? ' Motivo: "' + motivo + '"' : ''}`;
      
      // Salva mensagem de sistema na conversa
      await query(
        `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type)
         VALUES ($1, $2, 'system', $3, 'system')`,
        [sessionId, tenantId, sysContent]
      );

      // Log de auditoria
      await query(
        `INSERT INTO ticket_audit_events (session_id, tenant_id, user_id, tipo_evento, descricao, metadados)
         VALUES ($1, $2, $3, 'transferido', $4, $5)`,
        [sessionId, tenantId, decodedUser.userId, sysContent, JSON.stringify({ targetUserId, targetDepartmentId, motivo })]
      );

      return sendJson(200, {
        success: true,
        message: `Atendimento transferido para ${targetDesc} com sucesso!`
      });
    }

    // --------------------------------------------------------------------------
    // 5.3 DEPARTAMENTOS / SETORES OMNICHANNEL
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/departments' && method === 'GET') {
      const deptsRes = await query(
        `SELECT id, nome, descricao, cor, ativo, created_at 
         FROM departments 
         WHERE tenant_id = $1 
         ORDER BY nome ASC`,
        [tenantId]
      );
      return sendJson(200, { success: true, departments: deptsRes.rows });
    }

    if (pathname === '/api/v2/tenant/departments' && method === 'POST') {
      if (decodedUser.role === 'atendente') {
        return sendJson(403, { success: false, error: 'Apenas Administradores e Supervisores podem criar departamentos.' });
      }
      const { nome, descricao, cor } = body;
      if (!nome || !nome.trim()) {
        return sendJson(400, { success: false, error: 'O nome do departamento é obrigatório.' });
      }
      const insDept = await query(
        `INSERT INTO departments (tenant_id, nome, descricao, cor)
         VALUES ($1, $2, $3, $4)
         RETURNING id, nome, descricao, cor, ativo, created_at`,
        [tenantId, nome.trim(), descricao ? descricao.trim() : null, cor || '#3b82f6']
      );
      return sendJson(201, {
        success: true,
        message: `Departamento "${insDept.rows[0].nome}" criado com sucesso!`,
        department: insDept.rows[0]
      });
    }

    const matchDeptMod = pathname.match(/^\/api\/v2\/tenant\/departments\/([^/]+)$/);
    if (matchDeptMod && method === 'PUT') {
      if (decodedUser.role === 'atendente') {
        return sendJson(403, { success: false, error: 'Apenas Administradores e Supervisores podem editar departamentos.' });
      }
      const deptId = matchDeptMod[1];
      const { nome, descricao, cor, ativo } = body;
      const updDept = await query(
        `UPDATE departments
         SET nome = COALESCE($1, nome), descricao = COALESCE($2, descricao), cor = COALESCE($3, cor),
             ativo = COALESCE($4, ativo), updated_at = now()
         WHERE id = $5 AND tenant_id = $6
         RETURNING id, nome, descricao, cor, ativo, updated_at`,
        [nome ? nome.trim() : null, descricao !== undefined ? descricao : null, cor || null, typeof ativo === 'boolean' ? ativo : null, deptId, tenantId]
      );
      if (updDept.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Departamento não encontrado.' });
      }
      return sendJson(200, { success: true, department: updDept.rows[0] });
    }

    if (matchDeptMod && method === 'DELETE') {
      if (decodedUser.role === 'atendente') {
        return sendJson(403, { success: false, error: 'Apenas Administradores podem excluir departamentos.' });
      }
      const deptId = matchDeptMod[1];
      const delRes = await query(`DELETE FROM departments WHERE id = $1 AND tenant_id = $2 RETURNING id`, [deptId, tenantId]);
      if (delRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Departamento não encontrado.' });
      }
      return sendJson(200, { success: true, message: 'Departamento removido com sucesso.' });
    }

    // --------------------------------------------------------------------------
    // 5.4 RESPOSTAS RÁPIDAS (CANNED RESPONSES)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/canned-responses' && method === 'GET') {
      const q = (new URL(req.url, 'http://127.0.0.1')).searchParams.get('q');
      let cannedRes;
      if (q && q.trim()) {
        const cleanQ = `%${q.trim().toLowerCase()}%`;
        cannedRes = await query(
          `SELECT id, atalho, titulo, conteudo, categoria, created_at 
           FROM canned_responses 
           WHERE tenant_id = $1 AND (LOWER(atalho) LIKE $2 OR LOWER(titulo) LIKE $2 OR LOWER(conteudo) LIKE $2)
           ORDER BY atalho ASC`,
          [tenantId, cleanQ]
        );
      } else {
        cannedRes = await query(
          `SELECT id, atalho, titulo, conteudo, categoria, created_at 
           FROM canned_responses 
           WHERE tenant_id = $1 
           ORDER BY atalho ASC`,
          [tenantId]
        );
      }
      return sendJson(200, { success: true, responses: cannedRes.rows, canned_responses: cannedRes.rows });
    }

    if (pathname === '/api/v2/tenant/canned-responses' && method === 'POST') {
      const { atalho, titulo, conteudo, categoria } = body;
      if (!atalho || !titulo || !conteudo) {
        return sendJson(400, { success: false, error: 'Atalho (ex: /pix), título e conteúdo são obrigatórios.' });
      }
      const cleanAtalho = atalho.startsWith('/') ? atalho.trim().toLowerCase() : `/${atalho.trim().toLowerCase()}`;
      try {
        const insCanned = await query(
          `INSERT INTO canned_responses (tenant_id, atalho, titulo, conteudo, categoria, criado_por)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, atalho, titulo, conteudo, categoria, created_at`,
          [tenantId, cleanAtalho, titulo.trim(), conteudo.trim(), categoria ? categoria.trim() : 'Geral', decodedUser.userId]
        );
        return sendJson(201, {
          success: true,
          message: `Resposta rápida "${cleanAtalho}" cadastrada com sucesso!`,
          response: insCanned.rows[0],
          canned_response: insCanned.rows[0]
        });
      } catch (cErr) {
        if (cErr.message && cErr.message.includes('unique')) {
          return sendJson(400, { success: false, error: `O atalho "${cleanAtalho}" já está em uso nesta empresa.` });
        }
        return sendJson(400, { success: false, error: cErr.message });
      }
    }

    const matchCannedMod = pathname.match(/^\/api\/v2\/tenant\/canned-responses\/([^/]+)$/);
    if (matchCannedMod && method === 'PUT') {
      const cannedId = matchCannedMod[1];
      const { atalho, titulo, conteudo, categoria } = body;
      const cleanAtalho = atalho ? (atalho.startsWith('/') ? atalho.trim().toLowerCase() : `/${atalho.trim().toLowerCase()}`) : null;
      const updCanned = await query(
        `UPDATE canned_responses
         SET atalho = COALESCE($1, atalho), titulo = COALESCE($2, titulo), conteudo = COALESCE($3, conteudo),
             categoria = COALESCE($4, categoria), updated_at = now()
         WHERE id = $5 AND tenant_id = $6
         RETURNING id, atalho, titulo, conteudo, categoria, updated_at`,
        [cleanAtalho, titulo ? titulo.trim() : null, conteudo ? conteudo.trim() : null, categoria ? categoria.trim() : null, cannedId, tenantId]
      );
      if (updCanned.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Resposta rápida não encontrada.' });
      }
      return sendJson(200, { success: true, response: updCanned.rows[0], canned_response: updCanned.rows[0] });
    }

    if (matchCannedMod && method === 'DELETE') {
      const cannedId = matchCannedMod[1];
      const delRes = await query(`DELETE FROM canned_responses WHERE id = $1 AND tenant_id = $2 RETURNING id`, [cannedId, tenantId]);
      if (delRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Resposta rápida não encontrada.' });
      }
      return sendJson(200, { success: true, message: 'Resposta rápida removida com sucesso.' });
    }

    // --------------------------------------------------------------------------
    // 5.5 NOTAS INTERNAS PRIVADAS DA EQUIPE (CONFIDENCIAL)
    // --------------------------------------------------------------------------
    const matchInternalNotes = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/internal-notes$/);
    if (matchInternalNotes && method === 'GET') {
      const sessionId = matchInternalNotes[1];
      const notesRes = await query(
        `SELECT id, session_id, user_id, author_name, content, created_at 
         FROM chat_internal_notes 
         WHERE session_id = $1 AND tenant_id = $2 
         ORDER BY created_at ASC`,
        [sessionId, tenantId]
      );
      const mappedNotes = notesRes.rows.map(n => ({
        ...n,
        note: n.content,
        author_nome: n.author_name
      }));
      return sendJson(200, { success: true, notes: mappedNotes });
    }

    if (matchInternalNotes && method === 'POST') {
      const sessionId = matchInternalNotes[1];
      const noteContent = (body.content || body.note || '').trim();
      if (!noteContent) {
        return sendJson(400, { success: false, error: 'O conteúdo da nota interna é obrigatório.' });
      }
      const insNote = await query(
        `INSERT INTO chat_internal_notes (session_id, tenant_id, user_id, author_name, content)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, session_id, user_id, author_name, content, created_at`,
        [sessionId, tenantId, decodedUser.userId, decodedUser.nome || 'Operador', noteContent]
      );

      // Log de auditoria
      await query(
        `INSERT INTO ticket_audit_events (session_id, tenant_id, user_id, tipo_evento, descricao, metadados)
         VALUES ($1, $2, $3, 'nota_criada', $4, $5)`,
        [sessionId, tenantId, decodedUser.userId, `Nota interna adicionada por ${decodedUser.nome || 'Operador'}`, JSON.stringify({ noteId: insNote.rows[0].id })]
      );

      const returnedNote = {
        ...insNote.rows[0],
        note: insNote.rows[0].content,
        author_nome: insNote.rows[0].author_name
      };

      return sendJson(201, {
        success: true,
        message: 'Nota interna registrada com sucesso.',
        note: returnedNote
      });
    }

    // --------------------------------------------------------------------------
    // 5.6 ENVIO DE RICH MEDIA / ANEXOS PELO ATENDENTE (PDF, IMAGEM, DOCUMENTOS)
    // --------------------------------------------------------------------------
    const matchSendMedia = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/media$/);
    if (matchSendMedia && method === 'POST') {
      const sessionId = matchSendMedia[1];
      const { mediaBase64, mediaType, filename, caption, mimetype } = body;

      if (!mediaBase64) {
        return sendJson(400, { success: false, error: 'O arquivo/mídia em Base64 é obrigatório.' });
      }

      const sessRes = await query(
        `SELECT s.id, s.remote_jid, s.client_name, s.locked_by, s.locked_at, i.instance_name 
         FROM chat_sessions s
         LEFT JOIN tenant_whatsapp_instances i ON i.tenant_id = s.tenant_id
         WHERE s.id = $1 AND s.tenant_id = $2 LIMIT 1`,
        [sessionId, tenantId]
      );

      if (sessRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Sessão de atendimento não encontrada.' });
      }

      const session = sessRes.rows[0];

      // Trava de concorrência
      if (session.locked_by && session.locked_by !== decodedUser.userId && decodedUser.role === 'atendente') {
        const lockAgeMs = session.locked_at ? (Date.now() - new Date(session.locked_at).getTime()) : 0;
        if (lockAgeMs < 15 * 60 * 1000) {
          const lockedUserRes = await query(`SELECT nome FROM users WHERE id = $1`, [session.locked_by]);
          const lockedByName = lockedUserRes.rows[0]?.nome || 'outro operador';
          return sendJson(423, {
            success: false,
            error: 'concurrency_lock',
            message: `Atendimento em exclusivo com ${lockedByName}.`
          });
        }
      }

      let messageId = null;
      if (session.instance_name) {
        try {
          const sent = await evolutionService.sendMediaMessage(session.instance_name, session.remote_jid, mediaBase64, {
            mediatype: mediaType || 'document',
            mimetype: mimetype || (mediaType === 'image' ? 'image/jpeg' : 'application/pdf'),
            fileName: filename || (mediaType === 'image' ? 'imagem.jpg' : 'documento.pdf'),
            caption: caption || ''
          });
          messageId = sent?.messageId || null;
          if (messageId) {
            await messageCache.setBotSent(messageId, 60);
          }
        } catch (evErr) {
          console.warn('[SendMedia] Falha ao enviar mídia para WhatsApp:', evErr.message);
        }
      }

      const contentText = caption && caption.trim() 
        ? `[Arquivo: ${filename || 'anexo'}] ${caption.trim()}`
        : `[Arquivo anexado: ${filename || 'anexo'}]`;

      const msgRes = await query(
        `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, media_url, message_id)
         VALUES ($1, $2, 'assistant', $3, $4, $5, $6)
         RETURNING id, role, content, media_type, media_url, message_id, created_at`,
        [sessionId, tenantId, contentText, mediaType || 'document', mediaBase64, messageId]
      );

      const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await query(
        `UPDATE chat_sessions 
         SET status_atendimento = 'manual', paused_until = $1, etapa_funil = CASE WHEN etapa_funil IN ('ganho','instalacao','validacao','pos_venda','concluido') THEN etapa_funil ELSE 'manual' END, atendente_id = $2,
             pending_after_hours_followup = false, after_hours_last_user_msg = NULL,
             locked_by = $2, locked_at = now(),
             first_human_reply_at = (CASE WHEN first_human_reply_at IS NULL OR (queued_at IS NOT NULL AND first_human_reply_at < queued_at) THEN now() ELSE first_human_reply_at END),
             last_outbound_at = now(), last_contact_at = now(), last_interaction = now()
         WHERE id = $3 AND tenant_id = $4`,
        [farFuture, decodedUser.userId, sessionId, tenantId]
      );

      await crmAdvancedService.logActivity(query, {
        tenantId,
        sessionId,
        userId: decodedUser.userId,
        activityType: 'whatsapp_outbound',
        channel: 'whatsapp',
        title: `Arquivo enviado pelo atendente: ${filename || 'anexo'}`,
        description: caption || null
      }).catch(() => {});

      return sendJson(200, {
        success: true,
        message: msgRes.rows[0]
      });
    }

    // --------------------------------------------------------------------------
    // 5.7 MÉTRICAS HELPDESK (TMA / TME / SLA) & TRILHA DE AUDITORIA
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/analytics/helpdesk/reset' && method === 'POST') {
      await query(
        `UPDATE tenant_ai_configs
         SET analytics_reset_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1`,
        [tenantId]
      );

      // Limpa fila aberta anterior ao reset para reiniciar a contagem em tempo real
      await query(
        `UPDATE chat_sessions
         SET queued_at = NULL, first_human_reply_at = NULL
         WHERE tenant_id = $1 AND closed_at IS NULL`,
        [tenantId]
      );

      return sendJson(200, {
        success: true,
        resetAt: new Date().toISOString(),
        message: 'Contadores de TMA e TME zerados com sucesso! A contagem em tempo real recomeça agora.'
      });
    }

    if (pathname === '/api/v2/tenant/analytics/helpdesk' && method === 'GET') {
      const resetRes = await query(
        `SELECT COALESCE(analytics_reset_at, to_timestamp(0)) as reset_at
         FROM tenant_ai_configs
         WHERE tenant_id = $1`,
        [tenantId]
      );
      const resetAt = resetRes.rows[0]?.reset_at || new Date(0);

      // 1. TMA Real (Tempo Médio de Atendimento em minutos para chamados fechados após o marco de reset)
      const tmaRes = await query(
        `SELECT ROUND(AVG(
                  EXTRACT(EPOCH FROM (
                    closed_at - GREATEST(COALESCE(first_human_reply_at, queued_at, closed_at), $2::timestamptz)
                  )) / 60
                )::numeric, 1) as tma_minutos
         FROM chat_sessions 
         WHERE tenant_id = $1
           AND closed_at IS NOT NULL
           AND closed_at >= $2::timestamptz
           AND COALESCE(first_human_reply_at, queued_at, created_at) >= $2::timestamptz
           AND closed_at >= COALESCE(first_human_reply_at, queued_at, closed_at)`,
        [tenantId, resetAt]
      );
      const tmaRaw = parseFloat(tmaRes.rows[0]?.tma_minutos);
      const tma = Number.isFinite(tmaRaw) && tmaRaw >= 0 ? tmaRaw : 0;

      // 2. TME Fila Real (Tempo Médio de Espera na fila em minutos após o marco de reset, incluindo fila aberta aguardando resposta humana)
      const tmeRes = await query(
        `SELECT ROUND(AVG(
                  EXTRACT(EPOCH FROM (COALESCE(first_human_reply_at, NOW()) - queued_at)) / 60
                )::numeric, 1) as tme_minutos
         FROM chat_sessions 
         WHERE tenant_id = $1
           AND queued_at IS NOT NULL
           AND queued_at >= $2::timestamptz
           AND (
             (first_human_reply_at IS NOT NULL AND first_human_reply_at >= queued_at)
             OR (first_human_reply_at IS NULL AND closed_at IS NULL AND COALESCE(unread_count, 0) > 0)
           )`,
        [tenantId, resetAt]
      );
      const tmeRaw = parseFloat(tmeRes.rows[0]?.tme_minutos);
      const tme = Number.isFinite(tmeRaw) && tmeRaw >= 0 ? tmeRaw : 0;

      // 3. Volume por Atendente
      const byOperatorRes = await query(
        `SELECT u.id, u.nome, COUNT(s.id)::int as total_atendimentos,
                COUNT(CASE WHEN s.etapa_funil = 'concluido' THEN 1 END)::int as concluidos
         FROM users u
         LEFT JOIN chat_sessions s ON s.atendente_id = u.id AND s.tenant_id = u.tenant_id
         WHERE u.tenant_id = $1
         GROUP BY u.id, u.nome
         ORDER BY total_atendimentos DESC`,
        [tenantId]
      );

      // 4. Volume por Departamento
      const byDeptRes = await query(
        `SELECT d.id, d.nome, d.cor, COUNT(s.id)::int as total_tickets
         FROM departments d
         LEFT JOIN chat_sessions s ON s.department_id = d.id AND s.tenant_id = d.tenant_id
         WHERE d.tenant_id = $1
         GROUP BY d.id, d.nome, d.cor
         ORDER BY total_tickets DESC`,
        [tenantId]
      );

      // 5. Distribuição Horária de Mensagens
      const hourlyRes = await query(
        `SELECT EXTRACT(HOUR FROM created_at)::int as hora, COUNT(*)::int as volume
         FROM chat_messages
         WHERE tenant_id = $1 AND created_at > now() - INTERVAL '30 days'
         GROUP BY hora
         ORDER BY hora ASC`,
        [tenantId]
      );

      const dataObj = {
        tma_minutos: tma,
        tme_minutos: tme,
        reset_at: resetAt,
        by_operator: byOperatorRes.rows,
        by_department: byDeptRes.rows,
        hourly_distribution: hourlyRes.rows,
        por_operador: byOperatorRes.rows,
        por_departamento: byDeptRes.rows,
        por_hora: hourlyRes.rows
      };
      return sendJson(200, {
        success: true,
        metrics: dataObj,
        analytics: dataObj
      });
    }

    const matchAuditTrail = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)\/audit-trail$/);
    if (matchAuditTrail && method === 'GET') {
      const sessionId = matchAuditTrail[1];
      const auditRes = await query(
        `SELECT a.id, a.tipo_evento, a.descricao, a.metadados, a.created_at, u.nome as autor_nome
         FROM ticket_audit_events a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.session_id = $1 AND a.tenant_id = $2
         ORDER BY a.created_at DESC`,
        [sessionId, tenantId]
      );
      return sendJson(200, { success: true, events: auditRes.rows, audit_events: auditRes.rows });
    }

    // --------------------------------------------------------------------------
    // 6. GESTÃO DA EQUIPE E USUÁRIOS (RBAC MULTI-TENANT)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/users' && method === 'GET') {
      if (decodedUser.role === 'atendente') {
        return sendJson(403, { success: false, error: 'Apenas Administradores e Supervisores podem visualizar a equipe.' });
      }
      const users = await authService.listUsers(tenantId);
      return sendJson(200, { success: true, users });
    }

    if (pathname === '/api/v2/tenant/users' && method === 'POST') {
      if (decodedUser.role !== 'admin') {
        return sendJson(403, { success: false, error: 'Apenas Administradores podem cadastrar novos membros na equipe.' });
      }

      const { nome, email, password, role, department_id, departmentId } = body;
      if (!nome || !email || !password) {
        return sendJson(400, { success: false, error: 'Nome, e-mail e senha são obrigatórios.' });
      }

      const validRoles = ['admin', 'supervisor', 'atendente'];
      const userRole = validRoles.includes(role) ? role : 'atendente';

      try {
        const newUser = await authService.createUser(tenantId, {
          nome,
          email,
          password,
          role: userRole,
          departmentId: department_id || departmentId || null
        });
        return sendJson(201, {
          success: true,
          message: `Usuário "${newUser.nome}" (${userRole}) cadastrado com sucesso!`,
          user: newUser
        });
      } catch (uErr) {
        return sendJson(400, { success: false, error: uErr.message });
      }
    }

    const userModMatch = pathname.match(/^\/api\/v2\/tenant\/users\/([^/]+)$/);
    if (userModMatch && method === 'PUT') {
      if (decodedUser.role !== 'admin') {
        return sendJson(403, { success: false, error: 'Apenas Administradores podem editar membros da equipe.' });
      }
      const targetUserId = userModMatch[1];
      const updated = await authService.updateUser(tenantId, targetUserId, body);
      if (!updated) {
        return sendJson(404, { success: false, error: 'Usuário não encontrado.' });
      }
      return sendJson(200, {
        success: true,
        message: 'Membro da equipe atualizado com sucesso!',
        user: updated
      });
    }

    if (userModMatch && method === 'DELETE') {
      if (decodedUser.role !== 'admin') {
        return sendJson(403, { success: false, error: 'Apenas Administradores podem excluir membros da equipe.' });
      }
      const targetUserId = userModMatch[1];
      if (targetUserId === decodedUser.userId) {
        return sendJson(400, { success: false, error: 'Você não pode excluir sua própria conta de administrador.' });
      }
      await authService.deleteUser(tenantId, targetUserId);
      return sendJson(200, {
        success: true,
        message: 'Membro removido da equipe com sucesso.'
      });
    }

    // --------------------------------------------------------------------------
    // 7. AGENDAMENTOS E VISITAS TÉCNICAS
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/appointments' && method === 'GET') {
      const apptRes = await query(
        `SELECT 
           a.id, 
           a.remote_jid, 
           a.servico, 
           a.data_agendada, 
           TO_CHAR(a.data_agendada AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') as data_iso,
           TO_CHAR(a.data_agendada AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY às HH24:MI') as data_formatada_br,
           TO_CHAR(a.data_agendada AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY') as data_dia_br,
           TO_CHAR(a.data_agendada AT TIME ZONE 'America/Sao_Paulo', 'HH24:MI') as horario_br,
           a.status, 
           a.tipo_agendamento,
           a.valor_estimado, 
           COALESCE(a.endereco, c.endereco_completo, 'A confirmar') as endereco_completo,
           a.observacoes, 
           a.google_event_id,
           a.google_event_link,
           a.created_at,
           COALESCE(NULLIF(TRIM(c.nome), ''), NULLIF(TRIM(s.client_name), ''), NULLIF(TRIM(s.dados_lead->>'nome'), '')) as client_name,
           COALESCE(NULLIF(TRIM(c.telefone), ''), CASE WHEN a.remote_jid NOT LIKE '%@lid%' THEN REPLACE(REPLACE(a.remote_jid, '@s.whatsapp.net', ''), '@c.us', '') ELSE NULL END) as telefone
         FROM appointments a
         LEFT JOIN customer_profiles c ON c.tenant_id = a.tenant_id AND c.remote_jid = a.remote_jid
         LEFT JOIN chat_sessions s ON s.tenant_id = a.tenant_id AND s.remote_jid = a.remote_jid
         WHERE a.tenant_id = $1
         ORDER BY a.data_agendada DESC`,
        [tenantId]
      );

      const locksRes = await query(
        `SELECT id,
                TO_CHAR(data, 'YYYY-MM-DD') as data,
                TO_CHAR(data, 'DD/MM/YYYY') as data_br,
                TO_CHAR(data_fim, 'YYYY-MM-DD') as data_fim,
                TO_CHAR(data_fim, 'DD/MM/YYYY') as data_fim_br,
                horario,
                COALESCE(tipo_recorrencia, 'unica') as tipo_recorrencia,
                dia_semana,
                dias_semana,
                COALESCE(tipo_acao, 'bloquear') as tipo_acao,
                motivo,
                created_at
         FROM agenda_bloqueios
         WHERE tenant_id = $1
         ORDER BY 
           CASE WHEN tipo_recorrencia = 'semanal' THEN 0 WHEN tipo_recorrencia = 'intervalo' THEN 1 ELSE 2 END,
           data ASC NULLS FIRST,
           horario ASC NULLS FIRST`,
        [tenantId]
      );

      const cfgRes = await query(
        `SELECT regras_agendamento, automacao_dias_semana, automacao_horario_inicio, automacao_horario_fim
         FROM tenant_ai_configs WHERE tenant_id = $1 LIMIT 1`,
        [tenantId]
      );

      return sendJson(200, {
        success: true,
        appointments: apptRes.rows,
        locks: locksRes.rows,
        scheduleRules: cfgRes.rows[0]?.regras_agendamento || null,
        automationSchedule: {
          dias_semana: cfgRes.rows[0]?.automacao_dias_semana || null,
          horario_inicio: cfgRes.rows[0]?.automacao_horario_inicio || '08:00',
          horario_fim: cfgRes.rows[0]?.automacao_horario_fim || '20:00'
        }
      });
    }

    // --------------------------------------------------------------------------
    // 5.1. BLOQUEIOS E REGRAS DE DISPONIBILIDADE DA AGENDA (COM RECORRÊNCIA)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/schedule-locks' && method === 'GET') {
      const locksRes = await query(
        `SELECT id,
                TO_CHAR(data, 'YYYY-MM-DD') as data,
                TO_CHAR(data, 'DD/MM/YYYY') as data_br,
                TO_CHAR(data_fim, 'YYYY-MM-DD') as data_fim,
                TO_CHAR(data_fim, 'DD/MM/YYYY') as data_fim_br,
                horario,
                COALESCE(tipo_recorrencia, 'unica') as tipo_recorrencia,
                dia_semana,
                dias_semana,
                COALESCE(tipo_acao, 'bloquear') as tipo_acao,
                motivo,
                created_at
         FROM agenda_bloqueios
         WHERE tenant_id = $1
         ORDER BY 
           CASE WHEN tipo_recorrencia = 'semanal' THEN 0 WHEN tipo_recorrencia = 'intervalo' THEN 1 ELSE 2 END,
           data ASC NULLS FIRST,
           horario ASC NULLS FIRST`,
        [tenantId]
      );

      return sendJson(200, {
        success: true,
        locks: locksRes.rows
      });
    }

    // TOGGLE RÁPIDO DE 1 CLIQUE (Travar ou Liberar Horário / Dia Inteiro)
    if (pathname === '/api/v2/tenant/schedule-locks/toggle' && method === 'POST') {
      const { date, time, motivo } = body;
      if (!date || !String(date).match(/^\d{4}-\d{2}-\d{2}$/)) {
        return sendJson(400, { error: 'Data inválida. Use o formato YYYY-MM-DD.' });
      }

      const aiEngine = require('../../services/ai-engine.service');
      const cleanTime = time && String(time).trim() ? String(time).trim().substring(0, 5) : null;
      const cleanMotivo = motivo && String(motivo).trim() ? String(motivo).trim() : 'Alterado no clique rápido do painel';
      const dateInfo = aiEngine.getDayOfWeekInfo(date);
      const daySlug = aiEngine.DIAS_SEMANA_SLUGS[dateInfo.dayIndex] || 'sabado';

      const [activeLocks, rules] = await Promise.all([
        aiEngine.getActiveScheduleLocks(tenantId, date),
        aiEngine.getTenantScheduleRules(tenantId)
      ]);
      const exactUnica = activeLocks.find(l =>
        (!l.tipo_recorrencia || l.tipo_recorrencia === 'unica') &&
        l.data === date &&
        (cleanTime ? l.horario === cleanTime : !l.horario)
      );
      const currentEffective = aiEngine.resolveLockFromList(activeLocks, date, daySlug, cleanTime);
      const isOffWeekday = !rules.allowedIndices.includes(dateInfo.dayIndex);
      const wasBlocked = (currentEffective && currentEffective.tipo_acao !== 'liberar') || (!currentEffective && isOffWeekday);

      if (exactUnica) {
        await query(`DELETE FROM agenda_bloqueios WHERE id = $1 AND tenant_id = $2`, [exactUnica.id, tenantId]);
        const remainingLocks = activeLocks.filter(l => l.id !== exactUnica.id);
        const afterEffective = aiEngine.resolveLockFromList(remainingLocks, date, daySlug, cleanTime);
        const stillBlocked = (afterEffective && afterEffective.tipo_acao !== 'liberar') || (!afterEffective && isOffWeekday);

        if (wasBlocked && stillBlocked) {
          // Estava bloqueado (ex.: regra semanal/intervalo ou dia sem expediente); cria exceção pontual de liberação
          const insRel = await query(
            `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, tipo_acao, motivo)
             VALUES ($1, $2, $3, 'unica', 'liberar', $4)
             RETURNING id, TO_CHAR(data, 'YYYY-MM-DD') as data, horario, tipo_acao, motivo`,
            [tenantId, date, cleanTime, cleanMotivo]
          );
          return sendJson(200, {
            success: true,
            locked: false,
            message: cleanTime
              ? `Horário das ${cleanTime} liberado com sucesso para a data ${date}!`
              : `Dia inteiro ${date} liberado com sucesso!`,
            lock: insRel.rows[0]
          });
        }

        if (!wasBlocked && !stillBlocked) {
          // Estava explicitamente liberado e sem regra de bloqueio subjacente -> trava pontualmente
          const insBlk = await query(
            `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, tipo_acao, motivo)
             VALUES ($1, $2, $3, 'unica', 'bloquear', $4)
             RETURNING id, TO_CHAR(data, 'YYYY-MM-DD') as data, horario, tipo_acao, motivo`,
            [tenantId, date, cleanTime, cleanMotivo]
          );
          return sendJson(201, {
            success: true,
            locked: true,
            message: cleanTime
              ? `Horário das ${cleanTime} travado com sucesso para a data ${date}!`
              : `Dia inteiro ${date} travado com sucesso na agenda!`,
            lock: insBlk.rows[0]
          });
        }

        return sendJson(200, {
          success: true,
          locked: stillBlocked,
          message: stillBlocked
            ? (cleanTime ? `Horário das ${cleanTime} travado com sucesso para a data ${date}!` : `Dia inteiro ${date} travado com sucesso na agenda!`)
            : (cleanTime ? `Horário das ${cleanTime} liberado com sucesso para a data ${date}!` : `Dia inteiro ${date} liberado com sucesso!`)
        });
      }

      const nextAction = wasBlocked ? 'liberar' : 'bloquear';
      const insRes = await query(
        `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, tipo_acao, motivo)
         VALUES ($1, $2, $3, 'unica', $4, $5)
         RETURNING id, TO_CHAR(data, 'YYYY-MM-DD') as data, horario, tipo_acao, motivo`,
        [tenantId, date, cleanTime, nextAction, cleanMotivo]
      );
      const isNowLocked = nextAction === 'bloquear';
      return sendJson(isNowLocked ? 201 : 200, {
        success: true,
        locked: isNowLocked,
        message: isNowLocked
          ? (cleanTime ? `Horário das ${cleanTime} travado com sucesso para a data ${date}!` : `Dia inteiro ${date} travado com sucesso na agenda!`)
          : (cleanTime ? `Horário das ${cleanTime} liberado com sucesso para a data ${date}!` : `Dia inteiro ${date} liberado com sucesso!`),
        lock: insRes.rows[0]
      });
    }

    if (pathname === '/api/v2/tenant/schedule-locks' && method === 'POST') {
      const {
        data,
        data_fim,
        horario,
        tipo_recorrencia = 'unica',
        dia_semana,
        dias_semana,
        tipo_acao = 'bloquear',
        motivo
      } = body;

      const cleanTipoRecorrencia = ['unica', 'semanal', 'intervalo'].includes(tipo_recorrencia)
        ? tipo_recorrencia
        : 'unica';

      const cleanTipoAcao = ['bloquear', 'liberar'].includes(tipo_acao) ? tipo_acao : 'bloquear';

      let cleanHorario = null;
      if (horario && String(horario).trim()) {
        cleanHorario = String(horario).trim().substring(0, 5);
      }

      const cleanMotivo = motivo && String(motivo).trim()
        ? String(motivo).trim()
        : (cleanTipoAcao === 'liberar' ? 'Liberado manualmente no painel' : 'Bloqueado manualmente no painel');

      let cleanData = data && String(data).match(/^\d{4}-\d{2}-\d{2}$/) ? data : null;
      let cleanDataFim = data_fim && String(data_fim).match(/^\d{4}-\d{2}-\d{2}$/) ? data_fim : null;
      let cleanDiaSemana = dia_semana ? String(dia_semana).toLowerCase().trim() : null;
      let cleanDiasSemana = Array.isArray(dias_semana) ? dias_semana.map(d => String(d).toLowerCase().trim()) : [];

      if (cleanTipoRecorrencia === 'semanal') {
        if (!cleanDiaSemana && cleanDiasSemana.length === 0) {
          return sendJson(400, { error: 'Para bloqueio recorrente semanal, selecione ao menos um dia da semana.' });
        }
        if (!cleanDiaSemana && cleanDiasSemana.length > 0) {
          cleanDiaSemana = cleanDiasSemana[0];
        }
        if (cleanDiasSemana.length === 0 && cleanDiaSemana) {
          cleanDiasSemana = [cleanDiaSemana];
        }
        cleanData = null; // recorrente não se prende a uma única data
        cleanDataFim = null;
      } else if (cleanTipoRecorrencia === 'intervalo') {
        if (!cleanData || !cleanDataFim) {
          return sendJson(400, { error: 'Para intervalo de datas, informe a data inicial e final.' });
        }
        if (cleanData > cleanDataFim) {
          const temp = cleanData;
          cleanData = cleanDataFim;
          cleanDataFim = temp;
        }
      } else {
        // 'unica'
        if (!cleanData) {
          return sendJson(400, { error: 'Data inválida. Use o formato YYYY-MM-DD.' });
        }
      }

      const insRes = await query(
        `INSERT INTO agenda_bloqueios (
           tenant_id, data, data_fim, horario, tipo_recorrencia, dia_semana, dias_semana, tipo_acao, motivo
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
         RETURNING id,
                   TO_CHAR(data, 'YYYY-MM-DD') as data,
                   TO_CHAR(data, 'DD/MM/YYYY') as data_br,
                   TO_CHAR(data_fim, 'YYYY-MM-DD') as data_fim,
                   TO_CHAR(data_fim, 'DD/MM/YYYY') as data_fim_br,
                   horario,
                   tipo_recorrencia,
                   dia_semana,
                   dias_semana,
                   tipo_acao,
                   motivo,
                   created_at`,
        [
          tenantId,
          cleanData,
          cleanDataFim,
          cleanHorario,
          cleanTipoRecorrencia,
          cleanDiaSemana,
          JSON.stringify(cleanDiasSemana),
          cleanTipoAcao,
          cleanMotivo
        ]
      );

      let msg = '';
      if (cleanTipoRecorrencia === 'semanal') {
        const diasStr = cleanDiasSemana.join(', ');
        msg = cleanHorario
          ? `Regra recorrente semanal criada: ${diasStr} às ${cleanHorario} (${cleanTipoAcao === 'liberar' ? 'liberado' : 'bloqueado'})!`
          : `Regra recorrente semanal criada: ${diasStr} dia inteiro (${cleanTipoAcao === 'liberar' ? 'liberado' : 'bloqueado'})!`;
      } else if (cleanTipoRecorrencia === 'intervalo') {
        msg = `Intervalo de ${cleanData} até ${cleanDataFim} (${cleanTipoAcao === 'liberar' ? 'liberado' : 'bloqueado'}) registrado com sucesso!`;
      } else {
        msg = cleanHorario
          ? `Horário das ${cleanHorario} do dia ${cleanData} ${cleanTipoAcao === 'liberar' ? 'liberado' : 'bloqueado'} com sucesso!`
          : `Dia inteiro ${cleanData} ${cleanTipoAcao === 'liberar' ? 'liberado' : 'bloqueado'} com sucesso!`;
      }

      return sendJson(201, {
        success: true,
        message: msg,
        lock: insRes.rows[0]
      });
    }

    const matchLockDel = pathname.match(/^\/api\/v2\/tenant\/schedule-locks\/([a-zA-Z0-9_-]+)$/);
    if (matchLockDel && method === 'DELETE') {
      const lockId = matchLockDel[1];
      const delRes = await query(
        `DELETE FROM agenda_bloqueios WHERE id = $1 AND tenant_id = $2 RETURNING id`,
        [lockId, tenantId]
      );

      if (delRes.rowCount === 0) {
        return sendJson(404, { error: 'Bloqueio não encontrado.' });
      }

      return sendJson(200, {
        success: true,
        message: 'Regra/Bloqueio removido com sucesso. Data/horário liberado!'
      });
    }

    // Atualizar status de agendamento (concluido, cancelado, agendado)
    const matchApptStatus = pathname.match(/^\/api\/v2\/tenant\/appointments\/([a-zA-Z0-9_-]+)\/status$/);
    if (matchApptStatus && method === 'PUT') {
      const apptId = matchApptStatus[1];
      const { status } = body;
      const validStatuses = ['agendado', 'concluido', 'cancelado'];
      if (!validStatuses.includes(status)) {
        return sendJson(400, { error: 'Status inválido. Use agendado, concluido ou cancelado.' });
      }

      const updRes = await query(
        `UPDATE appointments 
         SET status = $1 
         WHERE id = $2 AND tenant_id = $3
         RETURNING id, status, data_agendada, servico`,
        [status, apptId, tenantId]
      );

      if (updRes.rowCount === 0) {
        return sendJson(404, { error: 'Agendamento não encontrado.' });
      }

      return sendJson(200, {
        success: true,
        appointment: updRes.rows[0]
      });
    }

    // --------------------------------------------------------------------------
    // 6. DOSSIÊ DE CLIENTES (MEMÓRIA CUMULATIVA DE LONGO PRAZO)
    // --------------------------------------------------------------------------
    if (pathname === '/api/v2/tenant/customers' && method === 'GET') {
      const custRes = await query(
        `SELECT c.id, c.tenant_id, c.remote_jid, c.nome, c.telefone, c.endereco_completo, c.perfil_resumo, c.metadados, c.created_at, c.updated_at,
           (SELECT json_agg(a.* ORDER BY a.data_agendada DESC) FROM appointments a WHERE a.customer_id = c.id AND a.tenant_id = c.tenant_id) as agendamentos
         FROM customer_profiles c
         WHERE c.tenant_id = $1
         ORDER BY c.updated_at DESC`,
        [tenantId]
      );

      return sendJson(200, {
        success: true,
        customers: custRes.rows
      });
    }

    // ==========================================================================
    // 14. FATURAMENTO DO TENANT (BILLING, CHECKOUT TRANSPARENTE, PIX & CARTÃO)
    // ==========================================================================
    if (pathname === '/api/v2/tenant/billing/status' && method === 'GET') {
      const lifecycle = await entitlementsService.getTenantLifecycle(tenantId);
      const subRes = await query(
        `SELECT * FROM subscriptions WHERE tenant_id = $1 AND status = 'active' ORDER BY current_period_end DESC LIMIT 1`,
        [tenantId]
      );
      const invRes = await query(
        `SELECT * FROM invoices WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 5`,
        [tenantId]
      );

      return sendJson(200, {
        success: true,
        billing: {
          ...lifecycle,
          subscription: subRes.rows[0] || null,
          recentInvoices: invRes.rows
        }
      });
    }

    if (pathname === '/api/v2/tenant/billing/checkout/card' && method === 'POST') {
      if (decodedUser.role !== 'admin' && !decodedUser.isSuperAdmin) {
        return sendJson(403, { success: false, error: 'Apenas Administradores podem contratar ou alterar planos de assinatura.' });
      }

      const { plan_id, card_token, customer } = body;
      if (!plan_id || !card_token) {
        return sendJson(400, { success: false, error: 'plan_id e card_token são obrigatórios.' });
      }

      try {
        const result = await pagarmeService.createCardSubscription({
          tenantId,
          planId: plan_id,
          cardToken: card_token,
          customer
        });
        return sendJson(200, result);
      } catch (err) {
        return sendJson(400, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/v2/tenant/billing/checkout/pix' && method === 'POST') {
      if (decodedUser.role !== 'admin' && !decodedUser.isSuperAdmin) {
        return sendJson(403, { success: false, error: 'Apenas Administradores podem contratar ou alterar planos de assinatura.' });
      }

      const { plan_id, customer } = body;
      if (!plan_id) {
        return sendJson(400, { success: false, error: 'plan_id é obrigatório.' });
      }

      try {
        const result = await pagarmeService.createPixCharge({
          tenantId,
          planId: plan_id,
          customer
        });
        return sendJson(200, result);
      } catch (err) {
        return sendJson(400, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/v2/tenant/billing/invoices' && method === 'GET') {
      const invRes = await query(`SELECT * FROM invoices WHERE tenant_id = $1 ORDER BY created_at DESC`, [tenantId]);
      return sendJson(200, { success: true, invoices: invRes.rows });
    }

    // ==========================================================================
    // 14B. BASE DE CONHECIMENTO RAG MULTI-TENANT (PDF / HTML)
    // ==========================================================================
    if (pathname === '/api/v2/tenant/knowledge/upload' && method === 'POST') {
      try {
        let filename = '';
        let mimeType = '';
        let buffer = null;
        const titulo = body.titulo || '';
        const versao = body.versao || 'v1';

        if (body._file && body._file.buffer) {
          filename = body._file.fileName || body.fileName || '';
          mimeType = body._file.mimeType || body.mimeType || '';
          buffer = body._file.buffer;
        } else if (body.fileBase64) {
          filename = body.fileName || body.filename || '';
          mimeType = body.mimeType || '';
          const cleanB64 = String(body.fileBase64).replace(/^data:[^;]+;base64,/, '');
          buffer = Buffer.from(cleanB64, 'base64');
        } else if (typeof body.content === 'string' && (body.fileName || body.filename)) {
          filename = body.fileName || body.filename;
          mimeType = body.mimeType || 'text/html';
          buffer = Buffer.from(body.content, 'utf8');
        }

        if (!filename || !buffer) {
          return sendJson(400, { success: false, error: 'Arquivo não enviado ou nome de arquivo ausente.' });
        }

        const result = await knowledgeBaseService.indexDocument({
          tenantId,
          titulo: titulo || filename,
          filename,
          buffer,
          mimeType,
          versao
        });

        return sendJson(201, {
          success: true,
          ...result,
          message: `Documento "${result.titulo}" indexado com ${result.totalChunks} blocos.`
        });
      } catch (kbErr) {
        return sendJson(400, { success: false, error: kbErr.message });
      }
    }

    if (pathname === '/api/v2/tenant/knowledge/documents' && method === 'GET') {
      const documents = await knowledgeBaseService.listDocuments(tenantId);
      return sendJson(200, { success: true, documents });
    }

    const kbToggleMatch = pathname.match(/^\/api\/v2\/tenant\/knowledge\/documents\/([^/]+)\/toggle$/);
    if (kbToggleMatch && method === 'PUT') {
      const docId = kbToggleMatch[1];
      const { ativo } = body;
      const updated = await knowledgeBaseService.toggleDocument(tenantId, docId, ativo);
      if (!updated) {
        return sendJson(404, { success: false, error: 'Documento não encontrado neste tenant.' });
      }
      return sendJson(200, { success: true, document: updated });
    }

    const kbDeleteMatch = pathname.match(/^\/api\/v2\/tenant\/knowledge\/documents\/([^/]+)$/);
    if (kbDeleteMatch && method === 'DELETE') {
      const docId = kbDeleteMatch[1];
      const deleted = await knowledgeBaseService.deleteDocument(tenantId, docId);
      if (!deleted) {
        return sendJson(404, { success: false, error: 'Documento não encontrado neste tenant.' });
      }
      return sendJson(200, { success: true, deleted });
    }

    // ==========================================================================
    // 14C. CRM PROPOSTAS COMERCIAIS & FOLLOW-UPS AUTOMÁTICOS (MULTI-TENANT)
    // ==========================================================================
    if (pathname === '/api/v2/tenant/crm/proposals' && method === 'GET') {
      const propRes = await query(
        `SELECT p.*, s.remote_jid, COALESCE(s.client_name, c.nome) as client_name
         FROM crm_proposals p
         LEFT JOIN chat_sessions s ON s.id = p.session_id AND s.tenant_id = p.tenant_id
         LEFT JOIN customer_profiles c ON c.id = p.customer_id AND c.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1
         ORDER BY p.created_at DESC
         LIMIT 100`,
        [tenantId]
      );
      return sendJson(200, { success: true, proposals: propRes.rows });
    }

    if (pathname === '/api/v2/tenant/crm/proposals' && method === 'POST') {
      const { session_id, customer_id, tier, titulo, descricao, valor_total, condicoes_pagamento, status, itens } = body;
      if (!titulo && !tier) {
        return sendJson(400, { success: false, error: 'Informe ao menos tier ou título da proposta.' });
      }

      const insRes = await query(
        `INSERT INTO crm_proposals (tenant_id, session_id, customer_id, tier, titulo, descricao, valor_total, condicoes_pagamento, status, itens)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          tenantId,
          session_id || null,
          customer_id || null,
          tier || 'Plus ⭐',
          titulo || `Proposta Técnica - Linha ${tier || 'Plus ⭐'}`,
          descricao || null,
          valor_total !== undefined && valor_total !== null && valor_total !== '' ? Number(valor_total) : null,
          condicoes_pagamento || 'Até 6x sem juros ou 7x a 12x com taxa de 1,5% a.m.',
          status || 'enviada',
          JSON.stringify(Array.isArray(itens) ? itens : [])
        ]
      );

      const proposal = insRes.rows[0];
      if (session_id) {
        await query(
          `UPDATE chat_sessions SET proposta_ativa_id = $1, etapa_funil = 'proposta', last_interaction = now()
           WHERE id = $2 AND tenant_id = $3`,
          [proposal.id, session_id, tenantId]
        );
      }

      return sendJson(201, { success: true, proposal });
    }

    const propUpdateMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/proposals\/([^/]+)$/);
    if (propUpdateMatch && method === 'PUT') {
      const propId = propUpdateMatch[1];
      const { status, motivo_perda } = body;
      if (!status) {
        return sendJson(400, { success: false, error: 'status é obrigatório.' });
      }
      const updProp = await query(
        `UPDATE crm_proposals SET status = $1, updated_at = now() WHERE id = $2 AND tenant_id = $3 RETURNING *`,
        [status, propId, tenantId]
      );
      if (updProp.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Proposta não encontrada neste tenant.' });
      }
      const proposal = updProp.rows[0];
      if (proposal.session_id) {
        if (status === 'aceita') {
          await query(
            `UPDATE chat_sessions SET etapa_funil = 'ganho', last_interaction = now() WHERE id = $1 AND tenant_id = $2`,
            [proposal.session_id, tenantId]
          );
        } else if (status === 'recusada') {
          await query(
            `UPDATE chat_sessions SET etapa_funil = 'perdido', motivo_perda = COALESCE($1, motivo_perda), last_interaction = now() WHERE id = $2 AND tenant_id = $3`,
            [motivo_perda || 'Proposta recusada', proposal.session_id, tenantId]
          );
        }
      }
      return sendJson(200, { success: true, proposal });
    }

    if (pathname === '/api/v2/tenant/crm/followups' && method === 'GET') {
      const parsedQuery = url.parse(req.url, true).query;
      const statusFilter = parsedQuery.status || null;
      const folRes = await query(
        `SELECT f.*, s.remote_jid, s.client_name
         FROM crm_followups f
         LEFT JOIN chat_sessions s ON s.id = f.session_id AND s.tenant_id = f.tenant_id
         WHERE f.tenant_id = $1
           AND ($2::text IS NULL OR f.status = $2)
         ORDER BY f.data_prevista ASC
         LIMIT 200`,
        [tenantId, statusFilter]
      );
      return sendJson(200, { success: true, followups: folRes.rows });
    }

    if (pathname === '/api/v2/tenant/crm/followups' && method === 'POST') {
      const { session_id, tipo, data_prevista, dias_apos, mensagem_planejada } = body;
      if (!session_id || !mensagem_planejada) {
        return sendJson(400, { success: false, error: 'session_id e mensagem_planejada são obrigatórios.' });
      }
      const sessCheck = await query(`SELECT id FROM chat_sessions WHERE id = $1 AND tenant_id = $2`, [session_id, tenantId]);
      if (sessCheck.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Sessão não encontrada neste tenant.' });
      }
      const days = parseInt(dias_apos || 7, 10);
      const targetDate = data_prevista ? new Date(data_prevista) : new Date(Date.now() + days * 24 * 60 * 60 * 1000);

      const folRes = await query(
        `INSERT INTO crm_followups (tenant_id, session_id, tipo, data_prevista, mensagem_planejada, status)
         VALUES ($1, $2, $3, $4, $5, 'pendente')
         RETURNING *`,
        [tenantId, session_id, tipo || 'pos_venda_d7', targetDate, mensagem_planejada]
      );
      return sendJson(201, { success: true, followup: folRes.rows[0] });
    }

    const folCancelMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/followups\/([^/]+)\/cancel$/);
    if (folCancelMatch && method === 'PUT') {
      const folId = folCancelMatch[1];
      const updRes = await query(
        `UPDATE crm_followups
         SET status = 'cancelado_manual'
         WHERE id = $1 AND tenant_id = $2
         RETURNING *`,
        [folId, tenantId]
      );
      if (updRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Follow-up não encontrado neste tenant.' });
      }
      return sendJson(200, { success: true, followup: updRes.rows[0] });
    }

    if (pathname === '/api/v2/tenant/crm/followups/process' && method === 'POST') {
      const { processPendingFollowups } = require('../../scripts/process_followups');
      const result = await processPendingFollowups({ tenantId });
      return sendJson(200, { success: true, ...result });
    }

    // ==========================================================================
    // 14D. CRM AVANÇADO: DASHBOARD, FICHA 360°, PERDAS, REATIVAÇÃO E INSTALAÇÕES
    // ==========================================================================
    if (pathname === '/api/v2/tenant/crm/dashboard' && method === 'GET') {
      const overview = await crmAdvancedService.getDashboardOverview(tenantId);
      return sendJson(200, {
        success: true,
        ...overview,
        enums: {
          loss_reasons: LOSS_REASONS,
          lead_origins: LEAD_ORIGINS,
          installation_service_types: INSTALLATION_SERVICE_TYPES,
          equipment_billing_modes: EQUIPMENT_BILLING_MODES
        }
      });
    }

    const crmDossierMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/leads\/([^/]+)\/dossier$/);
    if (crmDossierMatch && method === 'GET') {
      const sessionId = crmDossierMatch[1];
      const dossier = await crmAdvancedService.getLead360(tenantId, sessionId);
      if (!dossier) {
        return sendJson(404, { success: false, error: 'Lead não encontrado neste tenant.' });
      }
      return sendJson(200, { success: true, ...dossier });
    }

    const crmLeadUpdateMatch = pathname.match(/^\/api\/v2\/tenant\/leads\/([^/]+)$/);
    if (crmLeadUpdateMatch && (method === 'PUT' || method === 'PATCH')) {
      const sessionId = crmLeadUpdateMatch[1];
      const {
        client_name, email, empresa, cpf_cnpj, segmento, cidade_bairro, origem,
        valor_estimado, responsavel_id, tags, observacoes_tecnicas, next_followup_at,
        servico, urgencia
      } = body;

      const cpfCnpjCheck = validateCpfCnpj(cpf_cnpj);
      if (!cpfCnpjCheck.valid) {
        return sendJson(400, { success: false, error: cpfCnpjCheck.error });
      }

      if (valor_estimado !== undefined && valor_estimado !== null && valor_estimado !== '') {
        const numVal = Number(valor_estimado);
        if (!Number.isFinite(numVal) || numVal < 0) {
          return sendJson(400, { success: false, error: 'Valor estimado deve ser maior ou igual a zero.' });
        }
      }

      const existingRes = await query(
        `SELECT * FROM chat_sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, tenantId]
      );
      if (existingRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Lead não encontrado neste tenant.' });
      }
      const cur = existingRes.rows[0];
      const curDados = (cur.dados_lead && typeof cur.dados_lead === 'object') ? { ...cur.dados_lead } : {};
      if (client_name !== undefined && client_name) curDados.nome = String(client_name).trim();
      if (servico !== undefined) curDados.servico = servico ? String(servico).trim() : null;
      if (urgencia !== undefined) curDados.urgencia = urgencia ? String(urgencia).trim() : curDados.urgencia;
      if (cidade_bairro !== undefined) curDados.bairro_cidade = cidade_bairro ? String(cidade_bairro).trim() : null;

      const nextName = client_name !== undefined ? String(client_name).trim() : cur.client_name;
      const nextEmail = email !== undefined ? (email ? String(email).trim() : null) : cur.email;
      const nextEmpresa = empresa !== undefined ? (empresa ? String(empresa).trim() : null) : cur.empresa;
      const nextDoc = cpf_cnpj !== undefined ? cpfCnpjCheck.formatted : cur.cpf_cnpj;
      const nextSeg = segmento !== undefined ? (segmento ? String(segmento).trim() : null) : cur.segmento;
      const nextCid = cidade_bairro !== undefined ? (cidade_bairro ? String(cidade_bairro).trim() : null) : cur.cidade_bairro;
      const nextOrigem = origem !== undefined ? (origem ? String(origem).trim() : 'Manual') : (cur.origem || 'WhatsApp Automático');
      const nextVal = valor_estimado !== undefined
        ? (valor_estimado === '' || valor_estimado === null ? null : Number(valor_estimado))
        : cur.valor_estimado;
      const nextResp = responsavel_id !== undefined ? (responsavel_id || null) : cur.responsavel_id;
      const nextTags = tags !== undefined
        ? (Array.isArray(tags) ? tags.map(t => String(t).trim()).filter(Boolean) : [])
        : (Array.isArray(cur.tags) ? cur.tags : []);
      const nextObs = observacoes_tecnicas !== undefined ? (observacoes_tecnicas ? String(observacoes_tecnicas).trim() : null) : cur.observacoes_tecnicas;
      const nextFol = next_followup_at !== undefined
        ? (next_followup_at ? new Date(next_followup_at).toISOString() : null)
        : cur.next_followup_at;

      const client = await getClient();
      let updatedLead;
      try {
        await client.query('BEGIN');
        const upd = await client.query(
          `UPDATE chat_sessions
           SET client_name = $1, email = $2, empresa = $3, cpf_cnpj = $4, segmento = $5,
               cidade_bairro = $6, origem = $7, valor_estimado = $8, responsavel_id = $9,
               tags = $10, observacoes_tecnicas = $11, next_followup_at = $12, dados_lead = $13,
               last_interaction = now()
           WHERE id = $14 AND tenant_id = $15
           RETURNING *`,
          [
            nextName, nextEmail, nextEmpresa, nextDoc, nextSeg,
            nextCid, nextOrigem, nextVal, nextResp,
            JSON.stringify(nextTags), nextObs, nextFol, JSON.stringify(curDados),
            sessionId, tenantId
          ]
        );
        updatedLead = upd.rows[0];

        await client.query(
          `INSERT INTO customer_profiles (tenant_id, remote_jid, nome, email, empresa, cpf_cnpj, segmento, endereco_completo)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant_id, remote_jid)
           DO UPDATE SET
             nome = COALESCE(NULLIF(EXCLUDED.nome, ''), customer_profiles.nome),
             email = EXCLUDED.email,
             empresa = EXCLUDED.empresa,
             cpf_cnpj = EXCLUDED.cpf_cnpj,
             segmento = EXCLUDED.segmento,
             endereco_completo = COALESCE(EXCLUDED.endereco_completo, customer_profiles.endereco_completo),
             updated_at = now()`,
          [tenantId, cur.remote_jid, nextName, nextEmail, nextEmpresa, nextDoc, nextSeg, nextCid]
        );

        await crmAdvancedService.logActivity(client, {
          tenantId,
          sessionId,
          userId: decodedUser.userId,
          activityType: 'note',
          channel: 'crm',
          title: 'Ficha cadastral do lead atualizada',
          metadata: { empresa: nextEmpresa, valor_estimado: nextVal, segmento: nextSeg }
        });

        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      return sendJson(200, { success: true, lead: updatedLead });
    }

    const crmActivitiesMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/leads\/([^/]+)\/activities$/);
    if (crmActivitiesMatch && method === 'POST') {
      const sessionId = crmActivitiesMatch[1];
      const { activity_type, channel, title, description, update_contact_timestamp, next_followup_at } = body;
      const result = await crmAdvancedService.registerManualActivity({
        tenantId,
        sessionId,
        userId: decodedUser.userId,
        activity_type: activity_type || 'call',
        channel: channel || 'crm',
        title: title || 'Contato registrado no CRM',
        description,
        update_contact_timestamp: update_contact_timestamp !== false,
        next_followup_at
      });
      if (!result.ok) {
        return sendJson(result.status || 400, { success: false, error: result.error });
      }
      return sendJson(201, { success: true, message: 'Contato registrado e cronômetro atualizado!' });
    }

    const crmLossMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/leads\/([^/]+)\/loss$/);
    if (crmLossMatch && method === 'POST') {
      const sessionId = crmLossMatch[1];
      const { loss_reason, loss_details, competitor_name, reactivate_at } = body;
      const result = await crmAdvancedService.markLeadLost({
        tenantId,
        sessionId,
        userId: decodedUser.userId,
        loss_reason,
        loss_details,
        competitor_name,
        reactivate_at
      });
      if (!result.ok) {
        return sendJson(result.status || 400, { success: false, error: result.error });
      }
      return sendJson(201, { success: true, loss: result.loss, message: 'Perda registrada no histórico do CRM.' });
    }

    const crmReactivateMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/leads\/([^/]+)\/reactivate$/);
    if (crmReactivateMatch && method === 'POST') {
      const sessionId = crmReactivateMatch[1];
      const { target_stage, notes } = body;
      const result = await crmAdvancedService.reactivateLead({
        tenantId,
        sessionId,
        userId: decodedUser.userId,
        target_stage: target_stage || 'qualificacao',
        notes
      });
      if (!result.ok) {
        return sendJson(result.status || 400, { success: false, error: result.error });
      }
      return sendJson(200, { success: true, ...result, message: 'Lead reativado preservando histórico de perdas!' });
    }

    if (pathname === '/api/v2/tenant/crm/losses' && method === 'GET') {
      const parsedQuery = url.parse(req.url, true).query;
      const losses = await crmAdvancedService.listLosses(tenantId, {
        reason: parsedQuery.reason,
        only_active_lost: parsedQuery.only_active === 'true',
        search: parsedQuery.search
      });
      return sendJson(200, { success: true, losses, loss_reasons: LOSS_REASONS });
    }

    if (pathname === '/api/v2/tenant/crm/installations' && method === 'GET') {
      const parsedQuery = url.parse(req.url, true).query;
      const installations = await crmAdvancedService.listInstallations(tenantId, {
        status: parsedQuery.status,
        sla: parsedQuery.sla,
        min_days: parsedQuery.min_days,
        search: parsedQuery.search
      });
      return sendJson(200, {
        success: true,
        installations,
        service_types: INSTALLATION_SERVICE_TYPES,
        billing_modes: EQUIPMENT_BILLING_MODES
      });
    }

    if (pathname === '/api/v2/tenant/crm/installations' && method === 'POST') {
      const result = await crmAdvancedService.createInstallation({
        tenantId,
        userId: decodedUser.userId,
        payload: body
      });
      if (!result.ok) {
        return sendJson(result.status || 400, { success: false, error: result.error });
      }
      return sendJson(201, { success: true, installation: result.installation, message: 'Instalação registrada com sucesso!' });
    }

    const instModMatch = pathname.match(/^\/api\/v2\/tenant\/crm\/installations\/([^/]+)$/);
    if (instModMatch && (method === 'PUT' || method === 'PATCH')) {
      const result = await crmAdvancedService.updateInstallation({
        tenantId,
        id: instModMatch[1],
        payload: body
      });
      if (!result.ok) {
        return sendJson(result.status || 400, { success: false, error: result.error });
      }
      return sendJson(200, { success: true, installation: result.installation });
    }

    if (instModMatch && method === 'DELETE') {
      const instId = instModMatch[1];
      const upd = await query(
        `UPDATE installations SET status = 'cancelada', updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id, status`,
        [instId, tenantId]
      );
      if (upd.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Instalação não encontrada neste tenant.' });
      }
      return sendJson(200, { success: true, softDeleted: true, installation: upd.rows[0] });
    }

    // ==========================================================================
    // 14E. FORNECEDORES, TIPOS DE MATERIAIS, COMPARADOR E RANKING DE PREÇOS
    // ==========================================================================
    if (pathname === '/api/v2/tenant/material-categories' && method === 'GET') {
      const categories = await crmAdvancedService.ensureDefaultMaterialCategories(tenantId);
      return sendJson(200, { success: true, categories });
    }

    if (pathname === '/api/v2/tenant/material-categories' && method === 'POST') {
      const name = String(body.name || '').trim();
      if (!name) {
        return sendJson(400, { success: false, error: 'Nome da categoria de material é obrigatório.' });
      }
      const slug = slugifyCategory(name);
      const ins = await query(
        `INSERT INTO material_categories (tenant_id, name, slug, sort_order, is_default)
         VALUES ($1, $2, $3, 50, false)
         ON CONFLICT (tenant_id, slug) DO UPDATE SET name = EXCLUDED.name
         RETURNING *`,
        [tenantId, name, slug]
      );
      return sendJson(201, { success: true, category: ins.rows[0] });
    }

    if (pathname === '/api/v2/tenant/materials' && method === 'GET') {
      await crmAdvancedService.ensureDefaultMaterialCategories(tenantId);
      const parsedQuery = url.parse(req.url, true).query;
      const mats = await query(
        `SELECT m.*, mc.name as category_name
         FROM materials m
         LEFT JOIN material_categories mc ON mc.id = m.category_id AND mc.tenant_id = m.tenant_id
         WHERE m.tenant_id = $1 AND COALESCE(m.ativo, true) = true
         ORDER BY m.name ASC`,
        [tenantId]
      );
      let rows = mats.rows;
      if (parsedQuery.category_id && parsedQuery.category_id !== 'all') {
        rows = rows.filter(r => r.category_id === parsedQuery.category_id);
      }
      if (parsedQuery.search) {
        const q = String(parsedQuery.search).toLowerCase().trim();
        rows = rows.filter(r => (r.name || '').toLowerCase().includes(q) || (r.brand || '').toLowerCase().includes(q) || (r.model_sku || '').toLowerCase().includes(q));
      }
      return sendJson(200, { success: true, materials: rows });
    }

    if (pathname === '/api/v2/tenant/materials' && method === 'POST') {
      const name = String(body.name || '').trim();
      if (!name) {
        return sendJson(400, { success: false, error: 'Nome do material/item é obrigatório.' });
      }
      const ins = await query(
        `INSERT INTO materials (tenant_id, category_id, name, brand, model_sku, unit, specification, ativo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true)
         RETURNING *`,
        [
          tenantId,
          body.category_id || null,
          name,
          body.brand ? String(body.brand).trim() : null,
          body.model_sku ? String(body.model_sku).trim() : null,
          body.unit ? String(body.unit).trim() : 'un',
          body.specification ? String(body.specification).trim() : null
        ]
      );
      return sendJson(201, { success: true, material: ins.rows[0] });
    }

    const matMatch = pathname.match(/^\/api\/v2\/tenant\/materials\/([^/]+)$/);
    if (matMatch && (method === 'PUT' || method === 'PATCH')) {
      const matId = matMatch[1];
      const existing = await query(`SELECT * FROM materials WHERE id = $1 AND tenant_id = $2`, [matId, tenantId]);
      if (existing.rowCount === 0) return sendJson(404, { success: false, error: 'Material não encontrado.' });
      const cur = existing.rows[0];
      const upd = await query(
        `UPDATE materials
         SET category_id = $1, name = $2, brand = $3, model_sku = $4, unit = $5, specification = $6, ativo = $7, updated_at = now()
         WHERE id = $8 AND tenant_id = $9
         RETURNING *`,
        [
          body.category_id !== undefined ? (body.category_id || null) : cur.category_id,
          body.name !== undefined ? String(body.name).trim() : cur.name,
          body.brand !== undefined ? (body.brand ? String(body.brand).trim() : null) : cur.brand,
          body.model_sku !== undefined ? (body.model_sku ? String(body.model_sku).trim() : null) : cur.model_sku,
          body.unit !== undefined ? (body.unit ? String(body.unit).trim() : 'un') : cur.unit,
          body.specification !== undefined ? (body.specification ? String(body.specification).trim() : null) : cur.specification,
          body.ativo !== undefined ? Boolean(body.ativo) : cur.ativo,
          matId,
          tenantId
        ]
      );
      return sendJson(200, { success: true, material: upd.rows[0] });
    }

    if (matMatch && method === 'DELETE') {
      const matId = matMatch[1];
      const refCheck = await query(
        `SELECT count(*)::int as c FROM supplier_material_prices WHERE tenant_id = $1 AND material_id = $2`,
        [tenantId, matId]
      );
      if (Number(refCheck.rows[0]?.c || 0) > 0) {
        await query(`UPDATE materials SET ativo = false, updated_at = now() WHERE id = $1 AND tenant_id = $2`, [matId, tenantId]);
        return sendJson(200, { success: true, softDeleted: true, message: 'Material arquivado preservando cotações históricas.' });
      }
      const del = await query(`DELETE FROM materials WHERE id = $1 AND tenant_id = $2 RETURNING id`, [matId, tenantId]);
      if (del.rowCount === 0) return sendJson(404, { success: false, error: 'Material não encontrado.' });
      return sendJson(200, { success: true, deleted: del.rows[0] });
    }

    // Rotas específicas de preços/ranking ANTES de supMatch (/suppliers/:id)
    if (pathname === '/api/v2/tenant/suppliers/prices/compare' && method === 'GET') {
      const parsedQuery = url.parse(req.url, true).query;
      const items = await crmAdvancedService.compareMaterialPrices(tenantId, {
        materialId: parsedQuery.material_id || null,
        categoryId: parsedQuery.category_id || null,
        search: parsedQuery.search || null
      });
      return sendJson(200, { success: true, materials: items });
    }

    if (pathname === '/api/v2/tenant/suppliers/prices' && method === 'POST') {
      const { supplier_id, material_id, unit_price, min_qty, in_stock, notes } = body;
      if (!supplier_id || !material_id || unit_price === undefined || unit_price === null || unit_price === '') {
        return sendJson(400, { success: false, error: 'Fornecedor, material e preço unitário são obrigatórios.' });
      }
      const result = await crmAdvancedService.upsertSupplierPrice({
        tenantId,
        userId: decodedUser.userId,
        supplier_id,
        material_id,
        unit_price,
        min_qty: min_qty || 1,
        in_stock: in_stock !== false,
        notes
      });
      if (!result.ok) {
        return sendJson(result.status || 400, { success: false, error: result.error });
      }
      return sendJson(200, { success: true, price: result.price, previousPrice: result.previousPrice, message: 'Cotação atualizada com registro no histórico!' });
    }

    if (pathname === '/api/v2/tenant/suppliers/ranking' && method === 'GET') {
      const parsedQuery = url.parse(req.url, true).query;
      const ranking = await crmAdvancedService.computeSuppliersRanking(tenantId, {
        categoryId: parsedQuery.category_id || null
      });
      return sendJson(200, { success: true, ranking });
    }

    if (pathname === '/api/v2/tenant/suppliers' && method === 'GET') {
      const parsedQuery = url.parse(req.url, true).query;
      let suppliers = await crmAdvancedService.computeSuppliersRanking(tenantId, {
        categoryId: parsedQuery.category_id || null
      });
      if (parsedQuery.issues_nfe === 'true') {
        suppliers = suppliers.filter(s => s.issues_nfe !== false);
      }
      if (parsedQuery.direct_billing === 'true') {
        suppliers = suppliers.filter(s => Boolean(s.allows_direct_billing));
      }
      if (parsedQuery.search) {
        const q = String(parsedQuery.search).toLowerCase().trim();
        suppliers = suppliers.filter(s =>
          (s.nome || '').toLowerCase().includes(q) ||
          (s.empresa || '').toLowerCase().includes(q) ||
          (s.nome_fantasia || '').toLowerCase().includes(q) ||
          (s.razao_social || '').toLowerCase().includes(q) ||
          (s.cnpj || '').toLowerCase().includes(q) ||
          (s.cidade || '').toLowerCase().includes(q) ||
          (s.telefone || '').includes(q)
        );
      }
      return sendJson(200, { success: true, suppliers });
    }

    if (pathname === '/api/v2/tenant/suppliers' && method === 'POST') {
      const {
        nome, telefone, empresa, categoria, observacoes,
        razao_social, nome_fantasia, cnpj, inscricao_estadual, cidade, uf, endereco,
        vendedor_nome, email, site, issues_nfe, allows_direct_billing, pickup_available,
        avg_delivery_days, payment_terms, min_order_value, quality_rating, reliability_rating,
        material_category_ids
      } = body;

      if (!nome || !telefone) {
        return sendJson(400, { success: false, error: 'Nome e telefone WhatsApp do fornecedor são obrigatórios.' });
      }
      const normalized = normalizePhoneDigits(telefone);
      if (!normalized || normalized.length < 10) {
        return sendJson(400, { success: false, error: 'Informe um telefone válido com DDD (ex: 31999998888).' });
      }

      const cnpjCheck = cnpj && String(cnpj).trim() ? validateCpfCnpj(cnpj) : { valid: true, formatted: null };
      if (!cnpjCheck.valid || (cnpj && String(cnpj).replace(/\D/g, '').length !== 14)) {
        return sendJson(400, { success: false, error: 'CNPJ inválido. Informe os 14 dígitos válidos do CNPJ.' });
      }

      const minOrder = min_order_value !== undefined && min_order_value !== null && min_order_value !== '' ? Number(min_order_value) : 0;
      const avgDays = avg_delivery_days !== undefined && avg_delivery_days !== null && avg_delivery_days !== '' ? parseInt(avg_delivery_days, 10) : 2;
      if (!Number.isFinite(minOrder) || minOrder < 0) {
        return sendJson(400, { success: false, error: 'Pedido mínimo deve ser >= 0.' });
      }
      if (!Number.isFinite(avgDays) || avgDays < 0) {
        return sendJson(400, { success: false, error: 'Prazo médio de entrega deve ser >= 0 dias.' });
      }
      const qRate = quality_rating !== undefined && quality_rating !== '' ? Math.max(1, Math.min(5, Number(quality_rating) || 4)) : 4.0;
      const rRate = reliability_rating !== undefined && reliability_rating !== '' ? Math.max(1, Math.min(5, Number(reliability_rating) || 4)) : 4.0;

      const client = await getClient();
      let savedSup;
      try {
        await client.query('BEGIN');
        const insRes = await client.query(
          `INSERT INTO tenant_suppliers (
             tenant_id, nome, telefone, telefone_normalizado, empresa, categoria, observacoes,
             razao_social, nome_fantasia, cnpj, inscricao_estadual, cidade, uf, endereco,
             vendedor_nome, email, site, issues_nfe, allows_direct_billing, pickup_available,
             avg_delivery_days, payment_terms, min_order_value, quality_rating, reliability_rating, ativo
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,true)
           ON CONFLICT (tenant_id, telefone_normalizado)
           DO UPDATE SET nome = EXCLUDED.nome,
                         telefone = EXCLUDED.telefone,
                         empresa = COALESCE(EXCLUDED.empresa, tenant_suppliers.empresa),
                         categoria = COALESCE(EXCLUDED.categoria, tenant_suppliers.categoria),
                         observacoes = COALESCE(EXCLUDED.observacoes, tenant_suppliers.observacoes),
                         razao_social = COALESCE(EXCLUDED.razao_social, tenant_suppliers.razao_social),
                         nome_fantasia = COALESCE(EXCLUDED.nome_fantasia, tenant_suppliers.nome_fantasia),
                         cnpj = COALESCE(EXCLUDED.cnpj, tenant_suppliers.cnpj),
                         inscricao_estadual = COALESCE(EXCLUDED.inscricao_estadual, tenant_suppliers.inscricao_estadual),
                         cidade = COALESCE(EXCLUDED.cidade, tenant_suppliers.cidade),
                         uf = COALESCE(EXCLUDED.uf, tenant_suppliers.uf),
                         endereco = COALESCE(EXCLUDED.endereco, tenant_suppliers.endereco),
                         vendedor_nome = COALESCE(EXCLUDED.vendedor_nome, tenant_suppliers.vendedor_nome),
                         email = COALESCE(EXCLUDED.email, tenant_suppliers.email),
                         site = COALESCE(EXCLUDED.site, tenant_suppliers.site),
                         issues_nfe = EXCLUDED.issues_nfe,
                         allows_direct_billing = EXCLUDED.allows_direct_billing,
                         pickup_available = EXCLUDED.pickup_available,
                         avg_delivery_days = EXCLUDED.avg_delivery_days,
                         payment_terms = COALESCE(EXCLUDED.payment_terms, tenant_suppliers.payment_terms),
                         min_order_value = EXCLUDED.min_order_value,
                         quality_rating = EXCLUDED.quality_rating,
                         reliability_rating = EXCLUDED.reliability_rating,
                         ativo = true,
                         updated_at = now()
           RETURNING *`,
          [
            tenantId,
            String(nome).trim(),
            String(telefone).trim(),
            normalized,
            empresa ? String(empresa).trim() : (nome_fantasia ? String(nome_fantasia).trim() : null),
            categoria ? String(categoria).trim() : null,
            observacoes ? String(observacoes).trim() : null,
            razao_social ? String(razao_social).trim() : null,
            nome_fantasia ? String(nome_fantasia).trim() : null,
            cnpjCheck.formatted,
            inscricao_estadual ? String(inscricao_estadual).trim() : null,
            cidade ? String(cidade).trim() : null,
            uf ? String(uf).trim().toUpperCase().slice(0, 5) : null,
            endereco ? String(endereco).trim() : null,
            vendedor_nome ? String(vendedor_nome).trim() : null,
            email ? String(email).trim() : null,
            site ? String(site).trim() : null,
            issues_nfe !== false,
            Boolean(allows_direct_billing),
            pickup_available !== false,
            avgDays,
            payment_terms ? String(payment_terms).trim() : null,
            minOrder,
            qRate,
            rRate
          ]
        );
        savedSup = insRes.rows[0];

        if (Array.isArray(material_category_ids)) {
          await client.query(`DELETE FROM supplier_material_categories WHERE supplier_id = $1 AND tenant_id = $2`, [savedSup.id, tenantId]);
          for (const catId of material_category_ids) {
            if (!catId) continue;
            await client.query(
              `INSERT INTO supplier_material_categories (supplier_id, category_id, tenant_id)
               SELECT $1, id, $2 FROM material_categories WHERE id = $3 AND tenant_id = $2
               ON CONFLICT DO NOTHING`,
              [savedSup.id, tenantId, catId]
            );
          }
        }
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      await supplierService.muteMatchingSessions(tenantId, normalized);

      return sendJson(201, {
        success: true,
        supplier: savedSup,
        message: `Fornecedor "${savedSup.nome}" cadastrado e bloqueado para a automação IA.`
      });
    }

    const supMatch = pathname.match(/^\/api\/v2\/tenant\/suppliers\/([^/]+)$/);
    if (supMatch && (method === 'PUT' || method === 'PATCH')) {
      const supId = supMatch[1];
      const existing = await query(`SELECT * FROM tenant_suppliers WHERE id = $1 AND tenant_id = $2`, [supId, tenantId]);
      if (existing.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Fornecedor não encontrado neste tenant.' });
      }
      const cur = existing.rows[0];

      if (body.cnpj && String(body.cnpj).trim()) {
        const cnpjCheck = validateCpfCnpj(body.cnpj);
        if (!cnpjCheck.valid || String(body.cnpj).replace(/\D/g, '').length !== 14) {
          return sendJson(400, { success: false, error: 'CNPJ inválido. Informe os 14 dígitos válidos.' });
        }
        body._formattedCnpj = cnpjCheck.formatted;
      }

      const nextPhone = body.telefone ? String(body.telefone).trim() : cur.telefone;
      const nextNorm = body.telefone ? normalizePhoneDigits(body.telefone) : cur.telefone_normalizado;
      const nextAtivo = body.ativo !== undefined ? Boolean(body.ativo) : cur.ativo;

      const client = await getClient();
      let updSup;
      try {
        await client.query('BEGIN');
        const updRes = await client.query(
          `UPDATE tenant_suppliers
           SET nome = $1, telefone = $2, telefone_normalizado = $3, empresa = $4, categoria = $5,
               observacoes = $6, razao_social = $7, nome_fantasia = $8, cnpj = $9,
               inscricao_estadual = $10, cidade = $11, uf = $12, endereco = $13,
               vendedor_nome = $14, email = $15, site = $16,
               issues_nfe = $17, allows_direct_billing = $18, pickup_available = $19,
               avg_delivery_days = $20, payment_terms = $21, min_order_value = $22,
               quality_rating = $23, reliability_rating = $24, ativo = $25, updated_at = now()
           WHERE id = $26 AND tenant_id = $27
           RETURNING *`,
          [
            body.nome !== undefined ? String(body.nome).trim() : cur.nome,
            nextPhone,
            nextNorm,
            body.empresa !== undefined ? (body.empresa ? String(body.empresa).trim() : null) : cur.empresa,
            body.categoria !== undefined ? (body.categoria ? String(body.categoria).trim() : null) : cur.categoria,
            body.observacoes !== undefined ? (body.observacoes ? String(body.observacoes).trim() : null) : cur.observacoes,
            body.razao_social !== undefined ? (body.razao_social ? String(body.razao_social).trim() : null) : cur.razao_social,
            body.nome_fantasia !== undefined ? (body.nome_fantasia ? String(body.nome_fantasia).trim() : null) : cur.nome_fantasia,
            body._formattedCnpj !== undefined ? body._formattedCnpj : (body.cnpj === '' ? null : cur.cnpj),
            body.inscricao_estadual !== undefined ? (body.inscricao_estadual ? String(body.inscricao_estadual).trim() : null) : cur.inscricao_estadual,
            body.cidade !== undefined ? (body.cidade ? String(body.cidade).trim() : null) : cur.cidade,
            body.uf !== undefined ? (body.uf ? String(body.uf).trim().toUpperCase().slice(0, 5) : null) : cur.uf,
            body.endereco !== undefined ? (body.endereco ? String(body.endereco).trim() : null) : cur.endereco,
            body.vendedor_nome !== undefined ? (body.vendedor_nome ? String(body.vendedor_nome).trim() : null) : cur.vendedor_nome,
            body.email !== undefined ? (body.email ? String(body.email).trim() : null) : cur.email,
            body.site !== undefined ? (body.site ? String(body.site).trim() : null) : cur.site,
            body.issues_nfe !== undefined ? Boolean(body.issues_nfe) : Boolean(cur.issues_nfe !== false),
            body.allows_direct_billing !== undefined ? Boolean(body.allows_direct_billing) : Boolean(cur.allows_direct_billing),
            body.pickup_available !== undefined ? Boolean(body.pickup_available) : Boolean(cur.pickup_available !== false),
            body.avg_delivery_days !== undefined ? Math.max(0, parseInt(body.avg_delivery_days, 10) || 0) : (cur.avg_delivery_days ?? 2),
            body.payment_terms !== undefined ? (body.payment_terms ? String(body.payment_terms).trim() : null) : cur.payment_terms,
            body.min_order_value !== undefined ? Math.max(0, Number(body.min_order_value) || 0) : Number(cur.min_order_value || 0),
            body.quality_rating !== undefined ? Math.max(1, Math.min(5, Number(body.quality_rating) || 4)) : Number(cur.quality_rating || 4),
            body.reliability_rating !== undefined ? Math.max(1, Math.min(5, Number(body.reliability_rating) || 4)) : Number(cur.reliability_rating || 4),
            nextAtivo,
            supId,
            tenantId
          ]
        );
        updSup = updRes.rows[0];

        if (Array.isArray(body.material_category_ids)) {
          await client.query(`DELETE FROM supplier_material_categories WHERE supplier_id = $1 AND tenant_id = $2`, [supId, tenantId]);
          for (const catId of body.material_category_ids) {
            if (!catId) continue;
            await client.query(
              `INSERT INTO supplier_material_categories (supplier_id, category_id, tenant_id)
               SELECT $1, id, $2 FROM material_categories WHERE id = $3 AND tenant_id = $2
               ON CONFLICT DO NOTHING`,
              [supId, tenantId, catId]
            );
          }
        }
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      if (nextAtivo) {
        await supplierService.muteMatchingSessions(tenantId, nextNorm);
      }

      return sendJson(200, { success: true, supplier: updSup });
    }

    if (supMatch && method === 'DELETE') {
      const supId = supMatch[1];
      const refCheck = await query(
        `SELECT (SELECT count(*)::int FROM supplier_material_prices WHERE tenant_id = $1 AND supplier_id = $2) as p_count,
                (SELECT count(*)::int FROM supplier_price_history WHERE tenant_id = $1 AND supplier_id = $2) as h_count`,
        [tenantId, supId]
      );
      const hasLinkedPrices = Number(refCheck.rows[0]?.p_count || 0) > 0 || Number(refCheck.rows[0]?.h_count || 0) > 0;
      if (hasLinkedPrices) {
        const upd = await query(
          `UPDATE tenant_suppliers SET ativo = false, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id, nome, ativo`,
          [supId, tenantId]
        );
        if (upd.rowCount === 0) {
          return sendJson(404, { success: false, error: 'Fornecedor não encontrado neste tenant.' });
        }
        return sendJson(200, {
          success: true,
          softDeleted: true,
          supplier: upd.rows[0],
          message: `Fornecedor "${upd.rows[0].nome}" inativado preservando histórico de cotações.`
        });
      }

      const delRes = await query(
        `DELETE FROM tenant_suppliers WHERE id = $1 AND tenant_id = $2 RETURNING id, nome`,
        [supId, tenantId]
      );
      if (delRes.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Fornecedor não encontrado neste tenant.' });
      }
      return sendJson(200, { success: true, deleted: delRes.rows[0] });
    }

    // ==========================================================================
    // 14F. CATÁLOGO UNIFICADO DE EQUIPAMENTOS E ITENS DE INSTALAÇÃO
    // ==========================================================================
    if (pathname === '/api/v2/tenant/catalog' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      const items = await quoteCalculatorService.listCatalogItems(tenantId, {
        item_type: q.item_type,
        category_id: q.category_id,
        search: q.search,
        include_inactive: q.include_inactive === 'true'
      });
      return sendJson(200, { success: true, items });
    }

    if (pathname === '/api/v2/tenant/catalog' && method === 'POST') {
      const result = await quoteCalculatorService.upsertCatalogItem(tenantId, body);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, item: result.item });
    }

    const catalogIdMatch = pathname.match(/^\/api\/v2\/tenant\/catalog\/([^/]+)$/);
    if (catalogIdMatch && (method === 'PUT' || method === 'PATCH')) {
      const result = await quoteCalculatorService.upsertCatalogItem(tenantId, body, catalogIdMatch[1]);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, item: result.item });
    }

    if (catalogIdMatch && method === 'DELETE') {
      const upd = await query(
        `UPDATE materials SET ativo = false, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id, name, ativo`,
        [catalogIdMatch[1], tenantId]
      );
      if (upd.rowCount === 0) return sendJson(404, { success: false, error: 'Item não encontrado neste tenant.' });
      return sendJson(200, { success: true, softDeleted: true, item: upd.rows[0] });
    }

    // ==========================================================================
    // 14G. IMPORTADOR INTELIGENTE DE ORÇAMENTOS DE FORNECEDORES
    // ==========================================================================
    if (pathname === '/api/v2/tenant/supplier-quotes' && method === 'GET') {
      const sqRes = await query(
        `SELECT sq.id, sq.supplier_id, sq.quote_id, sq.file_name, sq.mime_type, sq.file_size_bytes,
                sq.source_type, sq.parser_status, sq.parser_warnings, sq.freight_cents, sq.valid_until,
                sq.total_cents, sq.prices_updated_to_supplier, sq.created_at,
                s.nome as supplier_name
         FROM supplier_quotes sq
         LEFT JOIN tenant_suppliers s ON s.id = sq.supplier_id
         WHERE sq.tenant_id = $1
         ORDER BY sq.created_at DESC LIMIT 50`,
        [tenantId]
      );
      return sendJson(200, { success: true, supplier_quotes: sqRes.rows });
    }

    if (pathname === '/api/v2/tenant/supplier-quotes/import' && method === 'POST') {
      let fileObj = body._file || null;
      if (!fileObj && body.file_base64) {
        const cleanB64 = String(body.file_base64).replace(/^data:[^;]+;base64,/, '');
        fileObj = {
          fileName: body.file_name || 'orcamento.pdf',
          mimeType: body.mime_type || 'application/octet-stream',
          buffer: Buffer.from(cleanB64, 'base64')
        };
      }
      const result = await supplierQuoteImporterService.importAndParse({
        tenantId,
        userId: decodedUser.userId,
        supplier_id: body.supplier_id || null,
        quote_id: body.quote_id || null,
        file: fileObj,
        rawText: body.raw_text || null
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, ...result });
    }

    const sqAttachMatch = pathname.match(/^\/api\/v2\/tenant\/supplier-quotes\/([^/]+)\/attachment$/);
    if (sqAttachMatch && method === 'GET') {
      const sqRes = await query(
        `SELECT file_name, mime_type, file_base64 FROM supplier_quotes WHERE id = $1 AND tenant_id = $2`,
        [sqAttachMatch[1], tenantId]
      );
      if (sqRes.rowCount === 0 || !sqRes.rows[0].file_base64) {
        return sendJson(404, { success: false, error: 'Anexo não encontrado neste tenant.' });
      }
      const row = sqRes.rows[0];
      const buf = Buffer.from(row.file_base64, 'base64');
      res.writeHead(200, {
        'Content-Type': row.mime_type || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${row.file_name || 'anexo'}"`
      });
      res.end(buf);
      return true;
    }

    const sqConfirmMatch = pathname.match(/^\/api\/v2\/tenant\/supplier-quotes\/([^/]+)\/confirm$/);
    if (sqConfirmMatch && method === 'POST') {
      const result = await supplierQuoteImporterService.confirmImport({
        tenantId,
        userId: decodedUser.userId,
        supplierQuoteId: sqConfirmMatch[1],
        payload: body
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result });
    }

    // ==========================================================================
    // 14H. CALCULADORA DE INSTALAÇÕES & ORÇAMENTOS
    // ==========================================================================
    if (pathname === '/api/v2/tenant/quotes/preview' && method === 'POST') {
      try {
        const calculated = quoteCalculatorService.calculateQuoteTotals(body);
        return sendJson(200, { success: true, calculated });
      } catch (err) {
        return sendJson(err.statusCode || 400, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/v2/tenant/quotes' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      const quotes = await quoteCalculatorService.listQuotes(tenantId, {
        status: q.status,
        session_id: q.session_id,
        search: q.search
      });
      return sendJson(200, { success: true, quotes });
    }

    if (pathname === '/api/v2/tenant/quotes' && method === 'POST') {
      const result = await quoteCalculatorService.saveQuote({
        tenantId,
        userId: decodedUser.userId,
        payload: body
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, quote: result.quote, calculated: result.calculated });
    }

    const quoteDupMatch = pathname.match(/^\/api\/v2\/tenant\/quotes\/([^/]+)\/duplicate$/);
    if (quoteDupMatch && method === 'POST') {
      const result = await quoteCalculatorService.duplicateRevision({
        tenantId,
        quoteId: quoteDupMatch[1],
        userId: decodedUser.userId
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, quote: result.quote });
    }

    const quoteApproveMatch = pathname.match(/^\/api\/v2\/tenant\/quotes\/([^/]+)\/approve$/);
    if (quoteApproveMatch && method === 'POST') {
      const result = await financialService.approveQuoteWithIntegrations({
        tenantId,
        quoteId: quoteApproveMatch[1],
        userId: decodedUser.userId,
        options: body
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result, message: 'Orçamento aprovado com integração CRM/Financeira concluída!' });
    }

    const quoteRefuseMatch = pathname.match(/^\/api\/v2\/tenant\/quotes\/([^/]+)\/refuse$/);
    if (quoteRefuseMatch && method === 'POST') {
      const quoteId = quoteRefuseMatch[1];
      const qCheck = await query(`SELECT id, session_id, code FROM quotes WHERE id = $1 AND tenant_id = $2`, [quoteId, tenantId]);
      if (qCheck.rowCount === 0) return sendJson(404, { success: false, error: 'Orçamento não encontrado neste tenant.' });
      const qRow = qCheck.rows[0];
      if (!body.loss_reason || !body.loss_details) {
        return sendJson(400, { success: false, requires_loss_modal: true, error: 'Motivo e detalhes da perda são obrigatórios ao recusar orçamento.' });
      }
      await query(`UPDATE quotes SET status = 'recusado', updated_at = now() WHERE id = $1 AND tenant_id = $2`, [quoteId, tenantId]);
      if (qRow.session_id) {
        await crmAdvancedService.markLeadLost({
          tenantId,
          sessionId: qRow.session_id,
          userId: decodedUser.userId,
          loss_reason: body.loss_reason,
          loss_details: `[${qRow.code}] ${body.loss_details}`,
          competitor_name: body.competitor_name,
          reactivate_at: body.reactivate_at
        });
      }
      return sendJson(200, { success: true, message: 'Orçamento recusado e perda registrada no CRM.' });
    }

    const quoteDetailMatch = pathname.match(/^\/api\/v2\/tenant\/quotes\/([^/]+)$/);
    if (quoteDetailMatch && method === 'GET') {
      const detail = await quoteCalculatorService.getQuoteDetail(tenantId, quoteDetailMatch[1]);
      if (!detail) return sendJson(404, { success: false, error: 'Orçamento não encontrado neste tenant.' });
      return sendJson(200, { success: true, ...detail });
    }

    if (quoteDetailMatch && (method === 'PUT' || method === 'PATCH')) {
      const result = await quoteCalculatorService.saveQuote({
        tenantId,
        userId: decodedUser.userId,
        payload: body,
        quoteId: quoteDetailMatch[1]
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, quote: result.quote, calculated: result.calculated });
    }

    // ==========================================================================
    // 14I. MODELOS WORD (.DOCX) & GERADOR DE PROPOSTAS DOCX / PDF
    // ==========================================================================
    if (pathname === '/api/v2/tenant/proposal-templates/sample-docx' && method === 'GET') {
      const sampleBuf = proposalDocService.generateSampleTemplateBuffer();
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': 'attachment; filename="Modelo_Proposta_WarNat_Exemplo.docx"'
      });
      res.end(sampleBuf);
      return true;
    }

    if (pathname === '/api/v2/tenant/proposal-templates' && method === 'GET') {
      const templates = await proposalDocService.listTemplates(tenantId);
      return sendJson(200, {
        success: true,
        templates,
        supported_placeholders: proposalDocService.SUPPORTED_PLACEHOLDERS
      });
    }

    if (pathname === '/api/v2/tenant/proposal-templates' && method === 'POST') {
      let buf = body._file?.buffer || null;
      let fileName = body._file?.fileName || body.file_name || 'modelo.docx';
      if (!buf && body.file_base64) {
        buf = Buffer.from(String(body.file_base64).replace(/^data:[^;]+;base64,/, ''), 'base64');
      }
      const result = await proposalDocService.uploadTemplate({
        tenantId,
        userId: decodedUser.userId,
        name: body.name || fileName,
        category_tag: body.category_tag || null,
        fileName,
        buffer: buf,
        is_default: body.is_default === true || body.is_default === 'true'
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, template: result.template });
    }

    const tplMatch = pathname.match(/^\/api\/v2\/tenant\/proposal-templates\/([^/]+)$/);
    if (tplMatch && method === 'DELETE') {
      const upd = await query(
        `UPDATE proposal_templates SET ativo = false, is_default = false, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id`,
        [tplMatch[1], tenantId]
      );
      if (upd.rowCount === 0) return sendJson(404, { success: false, error: 'Modelo não encontrado neste tenant.' });
      return sendJson(200, { success: true });
    }

    if (pathname === '/api/v2/tenant/proposals/generate' && method === 'POST') {
      const { quote_id, template_id } = body;
      if (!quote_id) return sendJson(400, { success: false, error: 'quote_id é obrigatório.' });
      const result = await proposalDocService.generateProposalFromQuote({
        tenantId,
        quoteId: quote_id,
        templateId: template_id || null,
        userId: decodedUser.userId
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, proposal: result.proposal });
    }

    const propDlMatch = pathname.match(/^\/api\/v2\/tenant\/proposals\/([^/]+)\/download$/);
    if (propDlMatch && method === 'GET') {
      const format = url.parse(req.url, true).query.format === 'docx' ? 'docx' : 'pdf';
      const pRes = await query(
        `SELECT docx_filename, pdf_filename, docx_base64, pdf_base64 FROM generated_proposals WHERE id = $1 AND tenant_id = $2`,
        [propDlMatch[1], tenantId]
      );
      if (pRes.rowCount === 0) return sendJson(404, { success: false, error: 'Proposta gerada não encontrada.' });
      const row = pRes.rows[0];
      const b64 = format === 'docx' ? row.docx_base64 : row.pdf_base64;
      const fname = format === 'docx' ? row.docx_filename : row.pdf_filename;
      const mime = format === 'docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : 'application/pdf';
      if (!b64) return sendJson(404, { success: false, error: 'Arquivo não disponível neste formato.' });
      const buf = Buffer.from(b64, 'base64');
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Disposition': `attachment; filename="${fname || `proposta.${format}`}"`
      });
      res.end(buf);
      return true;
    }

    const propWaMatch = pathname.match(/^\/api\/v2\/tenant\/proposals\/([^/]+)\/send-whatsapp$/);
    if (propWaMatch && method === 'POST') {
      const result = await proposalDocService.sendProposalViaWhatsApp({
        tenantId,
        userId: decodedUser.userId,
        proposalId: propWaMatch[1],
        format: body.format === 'docx' ? 'docx' : 'pdf',
        overridePhone: body.phone || null,
        testOnlyWhitelist: Boolean(body.test_only_whitelist)
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result });
    }

    // ==========================================================================
    // 14J. FLUXO DE CAIXA COMPLETO & VISÃO ESTRATÉGICA FINANCEIRA (DRE / MEI)
    // ==========================================================================
    if (pathname === '/api/v2/tenant/financial/bootstrap' && method === 'GET') {
      const [accounts, categories, recurrences, cfgRes] = await Promise.all([
        financialService.listAccountsWithBalances(tenantId),
        financialService.ensureDefaultCategories(tenantId),
        query(
          `SELECT r.*, a.name as account_name, c.name as category_name
           FROM financial_recurrences r
           LEFT JOIN financial_accounts a ON a.id = r.account_id
           LEFT JOIN financial_categories c ON c.id = r.category_id
           WHERE r.tenant_id = $1 ORDER BY r.ativo DESC, r.due_day ASC`,
          [tenantId]
        ),
        query(
          `SELECT mei_annual_limit_cents, empresa_telefone, empresa_email, empresa_endereco, empresa_site
           FROM tenant_ai_configs WHERE tenant_id = $1`,
          [tenantId]
        )
      ]);
      return sendJson(200, {
        success: true,
        accounts,
        categories,
        recurrences: recurrences.rows,
        payment_methods: financialService.PAYMENT_METHODS,
        settings: cfgRes.rows[0] || { mei_annual_limit_cents: 8100000 }
      });
    }

    if (pathname === '/api/v2/tenant/financial/settings' && (method === 'PUT' || method === 'PATCH')) {
      const meiLimit = Math.max(0, Number(body.mei_annual_limit_cents || 8100000));
      await query(
        `UPDATE tenant_ai_configs
         SET mei_annual_limit_cents = $1,
             empresa_telefone = COALESCE($2, empresa_telefone),
             empresa_email = COALESCE($3, empresa_email),
             empresa_endereco = COALESCE($4, empresa_endereco),
             empresa_site = COALESCE($5, empresa_site),
             updated_at = now()
         WHERE tenant_id = $6`,
        [
          Math.round(meiLimit),
          body.empresa_telefone !== undefined ? (body.empresa_telefone || null) : null,
          body.empresa_email !== undefined ? (body.empresa_email || null) : null,
          body.empresa_endereco !== undefined ? (body.empresa_endereco || null) : null,
          body.empresa_site !== undefined ? (body.empresa_site || null) : null,
          tenantId
        ]
      );
      return sendJson(200, { success: true });
    }

    if (pathname === '/api/v2/tenant/financial/accounts' && method === 'GET') {
      const accounts = await financialService.listAccountsWithBalances(tenantId);
      return sendJson(200, { success: true, accounts });
    }

    if (pathname === '/api/v2/tenant/financial/accounts' && method === 'POST') {
      const result = await financialService.upsertAccount(tenantId, body);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, account: result.account });
    }

    const finAccMatch = pathname.match(/^\/api\/v2\/tenant\/financial\/accounts\/([^/]+)$/);
    if (finAccMatch && (method === 'PUT' || method === 'PATCH')) {
      const result = await financialService.upsertAccount(tenantId, body, finAccMatch[1]);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, account: result.account });
    }

    if (pathname === '/api/v2/tenant/financial/categories' && method === 'GET') {
      const categories = await financialService.ensureDefaultCategories(tenantId);
      return sendJson(200, { success: true, categories });
    }

    if (pathname === '/api/v2/tenant/financial/categories' && method === 'POST') {
      const name = String(body.name || '').trim();
      if (!name) return sendJson(400, { success: false, error: 'Nome da categoria financeira é obrigatório.' });
      const type = body.type === 'income' ? 'income' : 'expense';
      const dreGroup = ['revenue', 'non_operational_in', 'tax_fee', 'variable_cost', 'fixed_expense', 'owner_draw'].includes(body.dre_group)
        ? body.dre_group
        : (type === 'income' ? 'revenue' : 'fixed_expense');
      const slug = slugifyCategory(name);
      const ins = await query(
        `INSERT INTO financial_categories (tenant_id, name, slug, type, dre_group, counts_for_mei_default, sort_order, is_default, ativo)
         VALUES ($1,$2,$3,$4,$5,$6,50,false,true)
         ON CONFLICT (tenant_id, slug) DO UPDATE SET name = EXCLUDED.name, dre_group = EXCLUDED.dre_group
         RETURNING *`,
        [tenantId, name, slug, type, dreGroup, Boolean(body.counts_for_mei_default ?? (dreGroup === 'revenue'))]
      );
      return sendJson(201, { success: true, category: ins.rows[0] });
    }

    if (pathname === '/api/v2/tenant/financial/transfers' && method === 'POST') {
      const result = await financialService.createTransfer({
        tenantId,
        userId: decodedUser.userId,
        from_account_id: body.from_account_id,
        to_account_id: body.to_account_id,
        amount_cents: body.amount_cents,
        date: body.date,
        description: body.description
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, ...result });
    }

    if (pathname === '/api/v2/tenant/financial/transactions' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      const transactions = await financialService.listTransactions(tenantId, q);
      return sendJson(200, { success: true, transactions });
    }

    if (pathname === '/api/v2/tenant/financial/transactions' && method === 'POST') {
      const result = await financialService.createTransactions({
        tenantId,
        userId: decodedUser.userId,
        payload: body
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, transactions: result.transactions });
    }

    const finTxSettleMatch = pathname.match(/^\/api\/v2\/tenant\/financial\/transactions\/([^/]+)\/settle$/);
    if (finTxSettleMatch && method === 'POST') {
      const result = await financialService.settleTransaction({
        tenantId,
        id: finTxSettleMatch[1],
        payload: body
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, transaction: result.transaction });
    }

    const finTxDelMatch = pathname.match(/^\/api\/v2\/tenant\/financial\/transactions\/([^/]+)$/);
    if (finTxDelMatch && method === 'DELETE') {
      const result = await financialService.cancelTransaction(tenantId, finTxDelMatch[1]);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true });
    }

    if (pathname === '/api/v2/tenant/financial/recurrences' && method === 'GET') {
      const recRes = await query(
        `SELECT r.*, a.name as account_name, c.name as category_name
         FROM financial_recurrences r
         LEFT JOIN financial_accounts a ON a.id = r.account_id
         LEFT JOIN financial_categories c ON c.id = r.category_id
         WHERE r.tenant_id = $1 ORDER BY r.ativo DESC, r.due_day ASC`,
        [tenantId]
      );
      return sendJson(200, { success: true, recurrences: recRes.rows });
    }

    if (pathname === '/api/v2/tenant/financial/recurrences' && method === 'POST') {
      const defAcc = await financialService.ensureDefaultAccount(tenantId);
      const desc = String(body.description || '').trim();
      const amtCents = Math.max(0, quoteCalculatorService.toCents(body.amount_cents, -1));
      const dueDay = Math.max(1, Math.min(31, parseInt(body.due_day || 10, 10) || 10));
      if (!desc || amtCents <= 0) return sendJson(400, { success: false, error: 'Descrição e valor > 0 são obrigatórios.' });
      const type = body.type === 'expense' ? 'expense' : 'income';
      const ins = await query(
        `INSERT INTO financial_recurrences (
           tenant_id, account_id, category_id, type, description, amount_cents, due_day,
           payment_method, counts_for_mei_limit, start_date, end_date, session_id, installation_id, supplier_id, ativo, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,true,$15)
         RETURNING *`,
        [
          tenantId, body.account_id || defAcc.id, body.category_id || null, type, desc, amtCents, dueDay,
          body.payment_method || 'Pix', Boolean(body.counts_for_mei_limit ?? (type === 'income')),
          financialService.normalizeCivilDateYmd(body.start_date, financialService.todaySaoPauloYmd()),
          body.end_date ? financialService.normalizeCivilDateYmd(body.end_date) : null,
          body.session_id || null, body.installation_id || null, body.supplier_id || null,
          decodedUser.userId
        ]
      );
      return sendJson(201, { success: true, recurrence: ins.rows[0] });
    }

    if (pathname === '/api/v2/tenant/financial/recurrences/generate' && method === 'POST') {
      const result = await financialService.generateRecurrencesForMonth({
        tenantId,
        yearMonth: body.year_month || null,
        userId: decodedUser.userId
      });
      return sendJson(200, { success: true, ...result });
    }

    const finRecMatch = pathname.match(/^\/api\/v2\/tenant\/financial\/recurrences\/([^/]+)$/);
    if (finRecMatch && (method === 'PUT' || method === 'PATCH')) {
      const upd = await query(
        `UPDATE financial_recurrences SET ativo = $1, updated_at = now() WHERE id = $2 AND tenant_id = $3 RETURNING *`,
        [Boolean(body.ativo), finRecMatch[1], tenantId]
      );
      if (upd.rowCount === 0) return sendJson(404, { success: false, error: 'Recorrência não encontrada.' });
      return sendJson(200, { success: true, recurrence: upd.rows[0] });
    }

    if (pathname === '/api/v2/tenant/financial/analytics' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      const analytics = await financialService.getStrategicAnalytics(tenantId, {
        startDate: q.start_date || null,
        endDate: q.end_date || null,
        regime: q.regime === 'competencia' ? 'competencia' : 'caixa',
        year: q.year || null
      });
      return sendJson(200, { success: true, ...analytics });
    }

    if (pathname === '/api/v2/tenant/financial/export' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      let csv;
      let filename;
      if (q.type === 'dre') {
        const analytics = await financialService.getStrategicAnalytics(tenantId, {
          startDate: q.start_date || null,
          endDate: q.end_date || null,
          regime: q.regime === 'competencia' ? 'competencia' : 'caixa',
          year: q.year || null
        });
        csv = financialService.generateDreCsv(analytics);
        filename = `DRE_Gerencial_${analytics.period.start}_${analytics.period.end}.csv`;
      } else {
        const txs = await financialService.listTransactions(tenantId, q);
        csv = financialService.generateCashflowCsv(txs);
        filename = `Fluxo_de_Caixa_${financialService.todaySaoPauloYmd()}.csv`;
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`
      });
      res.end(csv);
      return true;
    }

    // ==========================================================================
    // 14K. MÓDULO NATIVO DE NOTAS FISCAIS (MEI + REFORMA TRIBUTÁRIA LC 214/2025)
    // ==========================================================================
    if ((pathname === '/api/fiscal/health-check' || pathname === '/api/v2/tenant/fiscal/health-check') && method === 'GET') {
      const health = await fiscalService.checkFiscalHealth(tenantId);
      return sendJson(200, { success: true, ...health });
    }

    if (pathname === '/api/v2/tenant/fiscal/validate-realtime' && method === 'POST') {
      const validation = await fiscalService.validateDraftRealtime(tenantId, body || {});
      return sendJson(200, { success: true, ...validation });
    }

    if (pathname === '/api/v2/tenant/fiscal/lab/run' && method === 'POST') {
      const result = await fiscalService.runFiscalLabScenario(tenantId, decodedUser.userId, body || {});
      if (!result.ok && result.status) return sendJson(result.status, { success: false, ...result });
      return sendJson(result.ok ? 200 : 422, { success: result.ok, ...result });
    }

    if (pathname === '/api/v2/tenant/fiscal/test-history' && method === 'DELETE') {
      const result = await fiscalService.clearFiscalTestHistory(tenantId, decodedUser.userId);
      return sendJson(200, { success: true, ...result });
    }

    if (pathname === '/api/v2/tenant/fiscal/dashboard' && method === 'GET') {
      const dash = await fiscalService.getFiscalDashboard(tenantId);
      return sendJson(200, { success: true, ...dash });
    }

    if (pathname === '/api/v2/tenant/fiscal/config' && method === 'GET') {
      const config = await fiscalService.getFiscalConfig(tenantId);
      return sendJson(200, { success: true, config });
    }

    if (pathname === '/api/v2/tenant/fiscal/config' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
      const result = await fiscalService.saveFiscalConfig(tenantId, decodedUser.userId, body);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, config: result.config });
    }

    const fiscalCepMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/cep\/([^/]+)$/);
    if (fiscalCepMatch && method === 'GET') {
      const result = await fiscalService.lookupCep(fiscalCepMatch[1]);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, address: result.address });
    }

    const fiscalCliMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/clientes\/([^/]+)$/);
    if (fiscalCliMatch && (method === 'PUT' || method === 'PATCH')) {
      const result = await fiscalService.updateCustomerFiscalProfile(tenantId, fiscalCliMatch[1], decodedUser.userId, body);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, client: result.client });
    }

    if (pathname === '/api/v2/tenant/fiscal/from-origin' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      const result = await fiscalService.buildDraftFromOrigin(
        tenantId,
        q.origin_type,
        q.origin_id,
        q.tipo_nota || 'NFSE'
      );
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result });
    }

    if (pathname === '/api/v2/tenant/fiscal/split-billing' && method === 'POST') {
      const result = await fiscalService.gerarFaturamentoDividido(tenantId, decodedUser.userId, body);
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, ...result });
    }

    if (pathname === '/api/v2/tenant/fiscal/ai-description' && method === 'POST') {
      const result = await fiscalService.melhorarDescricaoServicoComIA(tenantId, body);
      return sendJson(200, { success: true, ...result });
    }

    if (pathname === '/api/v2/tenant/fiscal/audit-logs' && method === 'GET') {
      const logsRes = await query(
        `SELECT a.*, u.nome as user_nome
         FROM fiscal_audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.tenant_id = $1 ORDER BY a.created_at DESC LIMIT 80`,
        [tenantId]
      );
      return sendJson(200, { success: true, logs: logsRes.rows });
    }

    if (pathname === '/api/v2/tenant/fiscal/notas' && method === 'GET') {
      const q = url.parse(req.url, true).query;
      const notas = await fiscalService.listNotasFiscais(tenantId, q);
      return sendJson(200, { success: true, notas });
    }

    if (pathname === '/api/v2/tenant/fiscal/notas' && method === 'POST') {
      const result = await fiscalService.saveNotaDraft({ tenantId, userId: decodedUser.userId, payload: body });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, nota: result.nota, items: result.items });
    }

    if (pathname === '/api/v2/tenant/fiscal/notas/emitir' && method === 'POST') {
      const result = await fiscalService.emitirNotaFiscal({
        tenantId,
        userId: decodedUser.userId,
        payload: body,
        notaId: body.id || body.nota_id || null,
        testOnlyWhitelist: Boolean(body.test_only_whitelist)
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, ...result });
      return sendJson(200, { success: true, ...result });
    }

    const fiscalNotaEmitMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)\/emitir$/);
    if (fiscalNotaEmitMatch && method === 'POST') {
      const result = await fiscalService.emitirNotaFiscal({
        tenantId,
        userId: decodedUser.userId,
        payload: body && Object.keys(body).length > 0 ? body : null,
        notaId: fiscalNotaEmitMatch[1],
        testOnlyWhitelist: Boolean(body?.test_only_whitelist)
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, ...result });
      return sendJson(200, { success: true, ...result });
    }

    const fiscalNotaCancelMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)\/cancelar$/);
    if (fiscalNotaCancelMatch && method === 'POST') {
      const result = await fiscalService.cancelarNotaFiscal({
        tenantId,
        userId: decodedUser.userId,
        notaId: fiscalNotaCancelMatch[1],
        justificativa: body.justificativa || body.motivo || ''
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result });
    }

    const fiscalNotaCceMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)\/cce$/);
    if (fiscalNotaCceMatch && method === 'POST') {
      const result = await fiscalService.emitirCartaCorrecao({
        tenantId,
        userId: decodedUser.userId,
        notaId: fiscalNotaCceMatch[1],
        correcao: body.correcao || ''
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result });
    }

    const fiscalNotaDupMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)\/duplicar$/);
    if (fiscalNotaDupMatch && method === 'POST') {
      const result = await fiscalService.duplicarNotaFiscal({
        tenantId,
        userId: decodedUser.userId,
        notaId: fiscalNotaDupMatch[1]
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(201, { success: true, nota: result.nota });
    }

    const fiscalNotaWaMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)\/send-whatsapp$/);
    if (fiscalNotaWaMatch && method === 'POST') {
      const result = await fiscalService.sendNotaViaWhatsApp({
        tenantId,
        userId: decodedUser.userId,
        notaId: fiscalNotaWaMatch[1],
        overridePhone: body.phone || null,
        customMessage: body.message || null,
        testOnlyWhitelist: Boolean(body.test_only_whitelist)
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, ...result });
    }

    const fiscalNotaDlMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)\/download$/);
    if (fiscalNotaDlMatch && method === 'GET') {
      const fmt = url.parse(req.url, true).query.format === 'xml' ? 'xml' : 'pdf';
      const nRes = await query(
        `SELECT tipo_nota, numero, chave_acesso, xml_base64, pdf_base64 FROM notas_fiscais WHERE id = $1 AND tenant_id = $2`,
        [fiscalNotaDlMatch[1], tenantId]
      );
      if (nRes.rowCount === 0) return sendJson(404, { success: false, error: 'Nota fiscal não encontrada.' });
      const row = nRes.rows[0];
      const b64 = fmt === 'xml' ? row.xml_base64 : row.pdf_base64;
      if (!b64) return sendJson(404, { success: false, error: `Arquivo ${fmt.toUpperCase()} não disponível para esta nota.` });
      const buf = Buffer.from(b64, 'base64');
      res.writeHead(200, {
        'Content-Type': fmt === 'xml' ? 'application/xml; charset=utf-8' : 'application/pdf',
        'Content-Disposition': `attachment; filename="${row.tipo_nota}_${row.numero || 'rascunho'}.${fmt}"`
      });
      res.end(buf);
      return true;
    }

    const fiscalNotaDetailMatch = pathname.match(/^\/api\/v2\/tenant\/fiscal\/notas\/([^/]+)$/);
    if (fiscalNotaDetailMatch && method === 'GET') {
      const detail = await fiscalService.getNotaFiscalDetail(tenantId, fiscalNotaDetailMatch[1]);
      if (!detail) return sendJson(404, { success: false, error: 'Nota fiscal não encontrada.' });
      return sendJson(200, { success: true, ...detail });
    }

    if (fiscalNotaDetailMatch && (method === 'PUT' || method === 'PATCH')) {
      const result = await fiscalService.saveNotaDraft({
        tenantId,
        userId: decodedUser.userId,
        payload: body,
        notaId: fiscalNotaDetailMatch[1]
      });
      if (!result.ok) return sendJson(result.status || 400, { success: false, error: result.error });
      return sendJson(200, { success: true, nota: result.nota, items: result.items });
    }

    // ==========================================================================
    // 15. PAINEL DO DONO DO SAAS (SUPERADMIN BACKOFFICE)
    // ==========================================================================
    if (pathname === '/api/v2/superadmin/kpis' && method === 'GET') {
      const tenantsRes = await query(`
        SELECT 
          COUNT(*)::int as total,
          COUNT(*) FILTER (WHERE status = 'ACTIVE')::int as active,
          COUNT(*) FILTER (WHERE status = 'TRIALING')::int as trialing,
          COUNT(*) FILTER (WHERE status = 'TRIAL_EXPIRED')::int as trial_expired,
          COUNT(*) FILTER (WHERE status = 'PAST_DUE')::int as past_due,
          COUNT(*) FILTER (WHERE status = 'SUSPENDED_BY_ADMIN' OR is_manually_blocked = true)::int as suspended,
          COUNT(*) FILTER (WHERE status = 'CANCELED')::int as canceled
        FROM tenants
        WHERE nome_empresa NOT LIKE '%Gestão Master%'
      `);

      const subsRes = await query(`
        SELECT plan_id, COUNT(*)::int as count
        FROM subscriptions
        WHERE status = 'active'
        GROUP BY plan_id
      `);

      let mrrCents = 0;
      let activeSubscriptionsCount = 0;
      subsRes.rows.forEach(r => {
        const p = (r.plan_id || '').toUpperCase();
        const price = p === 'PRO' ? 24700 : 12700;
        mrrCents += (price * r.count);
        activeSubscriptionsCount += r.count;
      });

      if (mrrCents === 0 && (tenantsRes.rows[0]?.active || 0) > 0) {
        const activeTenants = await query(`SELECT plano FROM tenants WHERE status = 'ACTIVE'`);
        activeTenants.rows.forEach(t => {
          const p = (t.plano || '').toUpperCase();
          mrrCents += (p === 'PRO' ? 24700 : 12700);
        });
      }

      return sendJson(200, {
        success: true,
        kpis: {
          totalTenants: tenantsRes.rows[0]?.total || 0,
          activeTenants: tenantsRes.rows[0]?.active || 0,
          trialingTenants: tenantsRes.rows[0]?.trialing || 0,
          trialExpiredTenants: tenantsRes.rows[0]?.trial_expired || 0,
          pastDueTenants: tenantsRes.rows[0]?.past_due || 0,
          suspendedTenants: tenantsRes.rows[0]?.suspended || 0,
          canceledTenants: tenantsRes.rows[0]?.canceled || 0,
          activeSubscriptions: activeSubscriptionsCount,
          mrrCents,
          mrrReais: (mrrCents / 100).toFixed(2),
          plans: subsRes.rows
        }
      });
    }

    if (pathname === '/api/v2/superadmin/tenants' && method === 'GET') {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const search = (urlObj.searchParams.get('search') || '').trim().toLowerCase();
      const statusFilter = (urlObj.searchParams.get('status') || '').trim();

      let sql = `
        SELECT t.id, t.nome_empresa, t.documento, t.plano, t.status, t.trial_ends_at,
               t.is_manually_blocked, t.admin_notes, t.courtesy_plan, t.past_due_since, t.created_at,
               (SELECT u.email FROM users u WHERE u.tenant_id = t.id ORDER BY u.created_at ASC LIMIT 1) as admin_email,
               (SELECT u.nome FROM users u WHERE u.tenant_id = t.id ORDER BY u.created_at ASC LIMIT 1) as admin_nome,
               (SELECT COUNT(*)::int FROM users u WHERE u.tenant_id = t.id) as users_count,
               (SELECT COUNT(*)::int FROM chat_sessions cs WHERE cs.tenant_id = t.id) as sessions_count,
               (SELECT s.plan_id FROM subscriptions s WHERE s.tenant_id = t.id AND s.status = 'active' ORDER BY s.created_at DESC LIMIT 1) as active_sub_plan,
               (SELECT i.amount_cents FROM invoices i WHERE i.tenant_id = t.id AND i.status = 'PAID' ORDER BY i.created_at DESC LIMIT 1) as last_paid_amount
        FROM tenants t
        WHERE t.nome_empresa NOT LIKE '%Gestão Master%'
      `;
      const params = [];

      if (search) {
        params.push(`%${search}%`);
        sql += ` AND (LOWER(t.nome_empresa) LIKE $${params.length} OR t.documento LIKE $${params.length})`;
      }
      if (statusFilter) {
        params.push(statusFilter);
        sql += ` AND t.status = $${params.length}`;
      }

      sql += ` ORDER BY t.created_at DESC`;

      const tRes = await query(sql, params);
      return sendJson(200, {
        success: true,
        count: tRes.rowCount,
        tenants: tRes.rows
      });
    }

    const matchExtendTrial = pathname.match(/^\/api\/v2\/superadmin\/tenants\/([a-f0-9\-]+)\/extend-trial$/);
    if (matchExtendTrial && method === 'POST') {
      const targetTenantId = matchExtendTrial[1];
      const { new_trial_ends_at, additional_days, reason = 'Extensão concedida pelo SuperAdmin' } = body;

      const tOld = await query(`SELECT * FROM tenants WHERE id = $1`, [targetTenantId]);
      if (tOld.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Tenant não encontrado.' });
      }
      const old = tOld.rows[0];

      let targetDate;
      if (additional_days && !isNaN(Number(additional_days))) {
        targetDate = new Date(Date.now() + Number(additional_days) * 24 * 60 * 60 * 1000);
      } else if (new_trial_ends_at) {
        targetDate = new Date(new_trial_ends_at);
      } else {
        targetDate = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
      }

      const updatedRes = await query(
        `UPDATE tenants 
         SET trial_ends_at = $1, status = 'TRIALING', updated_at = NOW() 
         WHERE id = $2 
         RETURNING *`,
        [targetDate.toISOString(), targetTenantId]
      );

      await query(
        `INSERT INTO admin_audit_logs (admin_user_id, target_tenant_id, action, details)
         VALUES ($1, $2, 'EXTEND_TRIAL', $3)`,
        [
          decodedUser.userId,
          targetTenantId,
          JSON.stringify({
            previous_trial: old.trial_ends_at,
            previous_status: old.status,
            new_trial: targetDate.toISOString(),
            new_status: 'TRIALING',
            reason
          })
        ]
      );

      return sendJson(200, {
        success: true,
        message: `Período de teste estendido até ${targetDate.toISOString()}`,
        tenant: updatedRes.rows[0]
      });
    }

    const matchBlock = pathname.match(/^\/api\/v2\/superadmin\/tenants\/([a-f0-9\-]+)\/block$/);
    if (matchBlock && method === 'POST') {
      const targetTenantId = matchBlock[1];
      const { blocked = true, reason = 'Bloqueio administrativo' } = body;

      const tOld = await query(`SELECT * FROM tenants WHERE id = $1`, [targetTenantId]);
      if (tOld.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Tenant não encontrado.' });
      }
      const old = tOld.rows[0];

      const newStatus = blocked ? 'SUSPENDED_BY_ADMIN' : 'ACTIVE';
      const updatedRes = await query(
        `UPDATE tenants 
         SET is_manually_blocked = $1, status = $2, updated_at = NOW() 
         WHERE id = $3 
         RETURNING *`,
        [Boolean(blocked), newStatus, targetTenantId]
      );

      await query(
        `INSERT INTO admin_audit_logs (admin_user_id, target_tenant_id, action, details)
         VALUES ($1, $2, $3, $4)`,
        [
          decodedUser.userId,
          targetTenantId,
          blocked ? 'BLOCK_TENANT' : 'UNBLOCK_TENANT',
          JSON.stringify({
            previous_blocked: old.is_manually_blocked,
            previous_status: old.status,
            new_blocked: Boolean(blocked),
            new_status: newStatus,
            reason
          })
        ]
      );

      return sendJson(200, {
        success: true,
        message: blocked ? 'Tenant bloqueado com sucesso.' : 'Tenant desbloqueado com sucesso.',
        tenant: updatedRes.rows[0]
      });
    }

    const matchCourtesy = pathname.match(/^\/api\/v2\/superadmin\/tenants\/([a-f0-9\-]+)\/courtesy-plan$/);
    if (matchCourtesy && method === 'POST') {
      const targetTenantId = matchCourtesy[1];
      const { courtesy_plan, reason = 'Concessão de cortesia' } = body;

      const val = courtesy_plan ? String(courtesy_plan).toLowerCase() : null;
      const updatedRes = await query(
        `UPDATE tenants SET courtesy_plan = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [val, targetTenantId]
      );

      await query(
        `INSERT INTO admin_audit_logs (admin_user_id, target_tenant_id, action, details)
         VALUES ($1, $2, 'FORCE_PLAN_PRO', $3)`,
        [
          decodedUser.userId,
          targetTenantId,
          JSON.stringify({ courtesy_plan: val, reason })
        ]
      );

      return sendJson(200, {
        success: true,
        message: val ? `Cortesia Pro concedida!` : 'Cortesia Pro revogada.',
        courtesy_plan: val,
        tenant: updatedRes.rows[0]
      });
    }

    const matchNotes = pathname.match(/^\/api\/v2\/superadmin\/tenants\/([a-f0-9\-]+)\/notes$/);
    if (matchNotes && method === 'PUT') {
      const targetTenantId = matchNotes[1];
      const { notes } = body;

      await query(
        `UPDATE tenants SET admin_notes = $1, updated_at = NOW() WHERE id = $2`,
        [notes || null, targetTenantId]
      );

      await query(
        `INSERT INTO admin_audit_logs (admin_user_id, target_tenant_id, action, details)
         VALUES ($1, $2, 'UPDATE_NOTES', $3)`,
        [
          decodedUser.userId,
          targetTenantId,
          JSON.stringify({ notes })
        ]
      );

      return sendJson(200, { success: true, message: 'Observações do SuperAdmin atualizadas com sucesso.' });
    }

    const matchTenantInvoices = pathname.match(/^\/api\/v2\/superadmin\/tenants\/([a-f0-9\-]+)\/invoices$/);
    if (matchTenantInvoices && method === 'GET') {
      const targetTenantId = matchTenantInvoices[1];
      const invRes = await query(
        `SELECT * FROM invoices WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [targetTenantId]
      );
      return sendJson(200, { success: true, invoices: invRes.rows });
    }

    // 15.6 EXCLUIR TENANT DEFINITIVAMENTE (PURGE / DELETE TENANT)
    const matchDeleteTenant = pathname.match(/^\/api\/v2\/superadmin\/tenants\/([a-f0-9\-]+)$/);
    if (matchDeleteTenant && method === 'DELETE') {
      const targetTenantId = matchDeleteTenant[1];

      // Protege contra exclusão do próprio tenant do SuperAdmin
      const uTenCheck = await query(`SELECT tenant_id FROM users WHERE id = $1`, [decodedUser.userId]);
      const myTenantId = uTenCheck.rows[0]?.tenant_id || decodedUser.tenantId;

      if (targetTenantId === myTenantId) {
        return sendJson(400, {
          success: false,
          error: 'CANNOT_DELETE_SELF_TENANT',
          message: 'Não é permitido excluir o tenant da sua própria conta de SuperAdmin.'
        });
      }

      const tOld = await query(`SELECT id, nome_empresa, documento FROM tenants WHERE id = $1`, [targetTenantId]);
      if (tOld.rowCount === 0) {
        return sendJson(404, { success: false, error: 'Tenant não encontrado.' });
      }
      const companyName = tOld.rows[0].nome_empresa;

      // Grava no log de auditoria do SuperAdmin antes de remover para garantir integridade referencial
      await query(
        `INSERT INTO admin_audit_logs (admin_user_id, target_tenant_id, action, details)
         VALUES ($1, NULL, 'DELETE_TENANT', $2)`,
        [
          decodedUser.userId,
          JSON.stringify({
            deleted_tenant_id: targetTenantId,
            deleted_company_name: companyName,
            reason: body?.reason || 'Exclusão definitiva solicitada pelo Dono do SaaS'
          })
        ]
      );

      // Deleta o tenant (CASCADE limpa instâncias, usuários, mensagens, sessões e agendamentos)
      await query(`DELETE FROM tenants WHERE id = $1`, [targetTenantId]);

      return sendJson(200, {
        success: true,
        message: `Empresa "${companyName}" e todos os seus dados foram excluídos com sucesso.`
      });
    }

    // 15.7 ALTERNAR TENANT ATIVO (IMPERSONATE / TROCAR EMPRESA NO PAINEL)
    if (pathname === '/api/v2/superadmin/switch-tenant' && method === 'POST') {
      const { target_tenant_id } = body;

      let targetTenant;
      if (target_tenant_id) {
        const tRes = await query(`SELECT * FROM tenants WHERE id = $1`, [target_tenant_id]);
        if (tRes.rowCount === 0) {
          return sendJson(404, { success: false, error: 'Tenant não encontrado.' });
        }
        targetTenant = tRes.rows[0];
      } else {
        const origId = decodedUser.originalTenantId || decodedUser.tenantId;
        const tRes = await query(`SELECT * FROM tenants WHERE id = $1`, [origId]);
        targetTenant = tRes.rows[0];
      }

      const originalTenantId = decodedUser.originalTenantId || decodedUser.tenantId;
      const isImpersonating = targetTenant.id !== originalTenantId;

      const newToken = authService.generateToken({
        id: decodedUser.userId,
        tenant_id: targetTenant.id,
        email: decodedUser.email,
        role: 'admin',
        nome: decodedUser.nome,
        is_super_admin: true,
        impersonated: isImpersonating,
        originalTenantId: originalTenantId
      });

      return sendJson(200, {
        success: true,
        message: isImpersonating ? `Visualizando painel como "${targetTenant.nome_empresa}"` : `Contexto restaurado para "${targetTenant.nome_empresa}"`,
        token: newToken,
        tenant: targetTenant,
        impersonated: isImpersonating
      });
    }

    // 15.8 SINCRONIZAR SEED & TENANTS MASTER (SUPERADMIN BACKOFFICE)
    if (pathname === '/api/v2/superadmin/sync-seed' && method === 'POST') {
      const { seedWarNatTech } = require('../../database/seed_warnat');
      const seedResult = await seedWarNatTech();
      return sendJson(200, { success: true, message: 'Seed e tenants sincronizados com sucesso!', seedResult });
    }

    // 15.9 CADASTRAR NOVO TENANT / EMPRESA PELO SUPERADMIN
    if (pathname === '/api/v2/superadmin/tenants' && method === 'POST') {
      const { nome_empresa, documento, plano, admin_nome, admin_email, admin_password, trial_days, admin_notes } = body;

      if (!nome_empresa || !admin_email || !admin_password) {
        return sendJson(400, { success: false, error: 'Nome da empresa, e-mail e senha do administrador são obrigatórios.' });
      }

      const cleanEmail = admin_email.toLowerCase().trim();
      const existingUser = await query(`SELECT id FROM users WHERE email = $1`, [cleanEmail]);
      if (existingUser.rowCount > 0) {
        return sendJson(400, { success: false, error: 'Já existe um usuário com este e-mail no sistema.' });
      }

      const client = await getClient();
      try {
        await client.query('BEGIN');

        const days = Number(trial_days) > 0 ? Number(trial_days) : 7;
        const trialEnd = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
        const planId = (plano || 'PRO').toLowerCase();

        const newTenantRes = await client.query(
          `INSERT INTO tenants (
             nome_empresa, documento, plano, limite_conversas_mes, ativo, status, trial_ends_at, admin_notes
           ) VALUES ($1, $2, $3, 5000, true, 'TRIALING', $4, $5)
           RETURNING id, nome_empresa, plano, status, trial_ends_at, created_at`,
          [nome_empresa.trim(), documento || null, planId, trialEnd, admin_notes || null]
        );
        const newTenant = newTenantRes.rows[0];

        // Cria usuário administrador do tenant
        const passwordHash = await authService.hashPassword(admin_password);
        const newUserRes = await client.query(
          `INSERT INTO users (tenant_id, email, password_hash, role, nome, ativo, is_super_admin)
           VALUES ($1, $2, $3, 'admin', $4, true, false)
           RETURNING id, email, role, nome`,
          [newTenant.id, cleanEmail, passwordHash, admin_nome ? admin_nome.trim() : 'Administrador']
        );

        // Auto-provisiona instância WhatsApp
        const instanceSlug = `${nome_empresa.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${newTenant.id.substring(0, 6)}`;
        const baseHookHost = (process.env.RENDER_EXTERNAL_URL || process.env.PANEL_URL || 'https://warnat-panel-zro1.onrender.com').replace(/\/$/, '');
        await client.query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, instance_token, status, webhook_url)
           VALUES ($1, $2, $3, 'disconnected', $4)
           ON CONFLICT (instance_name) DO NOTHING`,
          [newTenant.id, instanceSlug, `token-${instanceSlug}`, `${baseHookHost}/api/webhook/whatsapp`]
        );

        // Inicializa configuração de IA
        await client.query(
          `INSERT INTO tenant_ai_configs (tenant_id, modo_atendimento, nome_assistente, responsavel_tecnico, tom_de_voz, sobre_empresa)
           VALUES ($1, 'automacao', 'Assistente Virtual', $2, 'profissional_amigavel', $3)
           ON CONFLICT (tenant_id) DO NOTHING`,
          [newTenant.id, admin_nome ? admin_nome.trim() : 'Responsável', `Empresa ${nome_empresa}`]
        );

        // Log de Auditoria do SuperAdmin
        await client.query(
          `INSERT INTO admin_audit_logs (admin_user_id, target_tenant_id, action, details)
           VALUES ($1, $2, 'CREATE_TENANT', $3)`,
          [decodedUser.userId, newTenant.id, JSON.stringify({
            tenant: newTenant,
            admin_email: cleanEmail
          })]
        );

        await client.query('COMMIT');

        return sendJson(201, {
          success: true,
          message: `Empresa "${newTenant.nome_empresa}" cadastrada com sucesso!`,
          tenant: newTenant,
          user: newUserRes.rows[0]
        });
      } catch (err) {
        await client.query('ROLLBACK');
        return sendJson(500, { success: false, error: 'Falha ao cadastrar tenant: ' + err.message });
      } finally {
        client.release();
      }
    }

    if (pathname === '/api/v2/superadmin/audit-logs' && method === 'GET') {
      const logsRes = await query(`
        SELECT a.id, a.action, a.details, a.created_at,
               u.nome as admin_name, u.email as admin_email,
               t.nome_empresa as target_company_name
        FROM admin_audit_logs a
        LEFT JOIN users u ON u.id = a.admin_user_id
        LEFT JOIN tenants t ON t.id = a.target_tenant_id
        ORDER BY a.created_at DESC
        LIMIT 100
      `);
      return sendJson(200, { success: true, logs: logsRes.rows });
    }

    return false; // Rota v2 não correspondida
  } catch (err) {
    console.error('[API v2] Erro na rota:', pathname, err);
    return sendJson(500, { success: false, error: 'Ocorreu um erro interno no servidor.' });
  }
}

module.exports = { handleV2Routes };
