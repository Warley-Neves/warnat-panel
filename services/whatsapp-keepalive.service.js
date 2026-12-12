const { query } = require('../database/db');
const evolutionService = require('./evolution.service');

/**
 * Monitor periódico para manter a Evolution API aquecida, sincronizar status
 * das instâncias WhatsApp no banco e auto-restaurar o webhook se necessário.
 */
class WhatsappKeepAliveService {
  constructor() {
    this.timer = null;
    this.bootTimer = null;
    this.isRunning = false;
  }

  /**
   * Inicia o loop de keep-alive e verificação do webhook
   */
  start(intervalMs = 4 * 60 * 1000) {
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);

    console.log(`📡 [WhatsappKeepAlive] Monitor Evolution/Webhook ativado (ciclo a cada ${Math.round(intervalMs / 1000)}s).`);

    this.bootTimer = setTimeout(() => {
      this.runCycle().catch(err => {
        console.warn('[WhatsappKeepAlive] Aviso no ciclo inicial:', err.message);
      });
    }, 10000);
    if (this.bootTimer.unref) this.bootTimer.unref();

    this.timer = setInterval(() => {
      this.runCycle().catch(err => {
        console.warn('[WhatsappKeepAlive] Aviso no ciclo periódico:', err.message);
      });
    }, intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  /**
   * Executa um ciclo completo de keep-alive e verificação de webhook
   */
  async runCycle() {
    if (this.isRunning) return { skipped: true };
    this.isRunning = true;

    const checked = [];
    try {
      const instRes = await query(
        `SELECT id, tenant_id, instance_name, status
         FROM tenant_whatsapp_instances
         WHERE instance_name IS NOT NULL AND instance_name <> ''`
      );

      const expectedWebhookUrl = evolutionService.getDefaultWebhookUrl();

      for (const inst of instRes.rows || []) {
        try {
          const statusRes = await evolutionService.getInstanceStatus(inst.instance_name);
          const liveStatus = statusRes?.state === 'open'
            ? 'open'
            : (statusRes?.state === 'connecting' ? 'connecting' : 'disconnected');

          if (liveStatus !== inst.status) {
            await query(
              `UPDATE tenant_whatsapp_instances SET status = $1, updated_at = now() WHERE id = $2`,
              [liveStatus, inst.id]
            ).catch(() => {});
          }

          let webhookRestored = false;
          if (liveStatus === 'open' || liveStatus === 'connecting') {
            const whRes = await evolutionService.request(`/webhook/find/${inst.instance_name}`, {
              method: 'GET',
              timeout: 15000
            }).catch(() => ({ ok: false, data: null }));

            const whData = whRes?.data?.webhook || whRes?.data;
            const currentUrl = whData?.url || null;
            const isEnabled = Boolean(whData?.enabled);

            if (!isEnabled || currentUrl !== expectedWebhookUrl) {
              await evolutionService.setWebhook(inst.instance_name, expectedWebhookUrl).catch(() => {});
              webhookRestored = true;
              console.log(`[WhatsappKeepAlive] Webhook restaurado para ${inst.instance_name} -> ${expectedWebhookUrl}`);
            }
          }

          checked.push({
            instanceName: inst.instance_name,
            status: liveStatus,
            webhookRestored
          });
        } catch (instErr) {
          console.warn(`[WhatsappKeepAlive] Falha ao verificar ${inst.instance_name}:`, instErr.message);
        }
      }

      // Ping leve na URL pública do próprio painel (se configurada) para reduzir risco de hibernação em plano gratuito
      const publicHealthBase = (process.env.PANEL_PUBLIC_URL || '').trim().replace(/\/+$/, '');
      if (publicHealthBase && typeof fetch === 'function') {
        await fetch(`${publicHealthBase}/api/health`, { method: 'GET' }).catch(() => {});
      }

      return { skipped: false, checked };
    } finally {
      this.isRunning = false;
    }
  }
}

module.exports = new WhatsappKeepAliveService();
module.exports.WhatsappKeepAliveService = WhatsappKeepAliveService;
