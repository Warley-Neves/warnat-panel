// ==============================================================================
// Executor de Follow-ups Pendentes (D+2 / 48h, D+7, D+30, Reativação)
// Multi-Tenant SaaS - AtendeAI / WarNat Tech
// ==============================================================================

const { query } = require('../database/db');
const evolutionService = require('../services/evolution.service');
const messageCache = require('../services/message-cache.service');
const supplierService = require('../services/supplier.service');
const { formatAutomationStartSignature } = require('../services/ai-engine.service');

/**
 * Processa follow-ups com status 'pendente' e data_prevista <= NOW().
 * Pode filtrar por tenantId (isolamento) ou processar todos os tenants ativos (cron).
 */
async function processPendingFollowups({ tenantId = null, limit = 50, dryRun = false } = {}) {
  const res = await query(
    `SELECT f.id, f.tenant_id, f.session_id, f.tipo, f.data_prevista, f.mensagem_planejada,
            s.remote_jid, s.status_atendimento,
            c.modo_atendimento,
            c.nome_assistente,
            c.incluir_assinatura_inicio,
            c.assinatura_inicio_texto,
            (SELECT twi.instance_name
             FROM tenant_whatsapp_instances twi
             WHERE twi.tenant_id = f.tenant_id
             ORDER BY (CASE WHEN twi.status = 'open' THEN 0 ELSE 1 END), twi.updated_at DESC
             LIMIT 1) as instance_name
     FROM crm_followups f
     JOIN chat_sessions s ON s.id = f.session_id AND s.tenant_id = f.tenant_id
     LEFT JOIN tenant_ai_configs c ON c.tenant_id = f.tenant_id
     WHERE f.status = 'pendente'
       AND f.data_prevista <= NOW()
       AND COALESCE(s.status_atendimento, 'ia_ativa') != 'manual'
       AND COALESCE(c.modo_atendimento, 'automacao') != 'manual'
       AND ($1::uuid IS NULL OR f.tenant_id = $1::uuid)
     ORDER BY f.data_prevista ASC
     LIMIT $2`,
    [tenantId, limit]
  );

  const summary = {
    found: res.rows.length,
    sent: 0,
    failed: 0,
    skipped: 0,
    items: []
  };

  for (const row of res.rows) {
    if (!row.instance_name || !row.remote_jid) {
      summary.skipped++;
      summary.items.push({ id: row.id, status: 'skipped', reason: 'Instância ou remote_jid ausente' });
      continue;
    }

    const activeSupplier = await supplierService.findActiveSupplier(row.tenant_id, row.remote_jid);
    if (activeSupplier) {
      await query(
        `UPDATE crm_followups SET status = 'cancelado_fornecedor' WHERE id = $1 AND tenant_id = $2`,
        [row.id, row.tenant_id]
      ).catch(() => {});
      summary.skipped++;
      summary.items.push({ id: row.id, status: 'skipped', reason: 'Contato é fornecedor' });
      continue;
    }

    if (dryRun) {
      summary.skipped++;
      summary.items.push({ id: row.id, status: 'dry_run', remote_jid: row.remote_jid });
      continue;
    }

    try {
      const finalFollowupMsg = formatAutomationStartSignature(row.mensagem_planejada, row);
      const sendRes = await evolutionService.sendTextMessage(
        row.instance_name,
        row.remote_jid,
        finalFollowupMsg
      );

      if (sendRes && sendRes.success && !sendRes.simulated) {
        if (sendRes.messageId) {
          await messageCache.setBotSent(sendRes.messageId, 60);
        }

        await query(
          `UPDATE crm_followups
           SET status = 'enviado', enviado_em = NOW()
           WHERE id = $1 AND tenant_id = $2`,
          [row.id, row.tenant_id]
        );

        await query(
          `INSERT INTO chat_messages (session_id, tenant_id, role, content, media_type, message_id)
           VALUES ($1, $2, 'assistant', $3, 'text', $4)`,
          [row.session_id, row.tenant_id, finalFollowupMsg, sendRes.messageId || null]
        );

        await query(
          `UPDATE chat_sessions
           SET last_outbound_at = NOW(), last_contact_at = NOW(), last_interaction = NOW()
           WHERE id = $1 AND tenant_id = $2`,
          [row.session_id, row.tenant_id]
        ).catch(() => {});

        summary.sent++;
        summary.items.push({ id: row.id, status: 'enviado' });
      } else {
        summary.failed++;
        summary.items.push({ id: row.id, status: 'blocked_or_failed', reason: 'Envio WhatsApp indisponível' });
      }
    } catch (err) {
      summary.failed++;
      summary.items.push({ id: row.id, status: 'error', reason: 'Falha ao disparar follow-up' });
    }
  }

  return summary;
}

let workerInterval = null;
let workerWarmup = null;
let isWorkerRunning = false;

/**
 * Inicia worker periódico em segundo plano para disparar follow-ups vencidos (48h, D+7, D+30)
 */
function startFollowupsWorker(intervalMs = 5 * 60 * 1000) {
  if (workerInterval || workerWarmup) return;
  console.log(`📆 [FollowUpsWorker] Agendador automático ativado (ciclo a cada ${Math.round(intervalMs / 1000)}s).`);

  const tick = async () => {
    if (isWorkerRunning) return;
    isWorkerRunning = true;
    try {
      const res = await processPendingFollowups();
      if (res.found > 0) {
        console.log('[FollowUpsWorker] Ciclo concluído:', JSON.stringify({ found: res.found, sent: res.sent, failed: res.failed, skipped: res.skipped }));
      }
    } catch (err) {
      console.warn('[FollowUpsWorker] Aviso no ciclo periódico:', err.message);
    } finally {
      isWorkerRunning = false;
    }
  };

  workerWarmup = setTimeout(() => {
    workerWarmup = null;
    tick();
    workerInterval = setInterval(tick, intervalMs);
    if (workerInterval.unref) workerInterval.unref();
  }, 15000);

  if (workerWarmup.unref) workerWarmup.unref();
}

function stopFollowupsWorker() {
  if (workerWarmup) {
    clearTimeout(workerWarmup);
    workerWarmup = null;
  }
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
}

if (require.main === module) {
  processPendingFollowups()
    .then((res) => {
      console.log('[FollowUps] Execução concluída:', JSON.stringify(res));
      process.exit(0);
    })
    .catch((err) => {
      console.error('[FollowUps] Erro na execução:', err.message);
      process.exit(1);
    });
}

module.exports = { processPendingFollowups, startFollowupsWorker, stopFollowupsWorker };
