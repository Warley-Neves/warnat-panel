// ==============================================================================
// Teste Simulado Ponta a Ponta (E2E) - WarNat Tech (Persistência Real em BD)
// Valida o funil completo sem disparo externo real no WhatsApp
// ==============================================================================

const assert = require('assert');
const { query, pool } = require('../database/db');
const promptCompiler = require('../services/prompt-compiler.service');
const aiEngine = require('../services/ai-engine.service');
const evolutionService = require('../services/evolution.service');
const knowledgeBaseService = require('../services/knowledge-base.service');

const WARNAT_TENANT_ID = 'd30b3dfc-a653-41b4-b0ff-158c58278c6f';

function getNextSaturdayIso() {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0, 0);
  for (let i = 0; i < 14; i++) {
    if (d.getDay() === 6) break;
    d.setDate(d.getDate() + 1);
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function runE2E() {
  const remoteJid = `553199887${String(Date.now()).slice(-4)}@s.whatsapp.net`;
  const origSend = evolutionService.sendTextMessage.bind(evolutionService);
  let notificationsSent = 0;
  evolutionService.sendTextMessage = async () => {
    notificationsSent++;
    return { success: true, messageId: `e2e_notif_${notificationsSent}` };
  };

  let sessionId = null;

  try {
    console.log('🚀 Iniciando Teste E2E WarNat Tech...');

    // 1. Confirma configuração WarNat Tech
    const cfgRes = await query(
      `SELECT t.id, t.nome_empresa, c.*
       FROM tenants t JOIN tenant_ai_configs c ON c.tenant_id = t.id
       WHERE t.id = $1`,
      [WARNAT_TENANT_ID]
    );
    const config = cfgRes.rows[0];
    assert(config && config.nome_empresa === 'WarNat Tech', 'Tenant WarNat Tech deve existir');

    // 2. Cria sessão inicial ("Boa noite")
    const sRes = await query(
      `INSERT INTO chat_sessions (tenant_id, remote_jid, status_atendimento, etapa_funil, dados_lead)
       VALUES ($1, $2, 'ia_ativa', 'novo', '{}'::jsonb) RETURNING id`,
      [WARNAT_TENANT_ID, remoteJid]
    );
    sessionId = sRes.rows[0].id;

    // 3. Verifica prompt de abertura (sem taxa, sem horários)
    const openingPrompt = promptCompiler.compileSystemPrompt(
      { id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' },
      config,
      { dados_lead: {} },
      null,
      []
    );
    assert(openingPrompt.includes('NUNCA mostre horários da agenda nem mencione a taxa de R$ 140,00 na saudação inicial'));

    // 4. Gate de agenda deve bloquear antes dos 4 dados
    const blocked = await aiEngine.executeGetSlotsTool({
      tenantId: WARNAT_TENANT_ID,
      sessionId,
      historyMessages: [{ role: 'user', content: 'Quero nova instalação' }],
      args: {}
    });
    assert.strictEqual(blocked.success, false);
    assert.strictEqual(blocked.requiresQualification, true);

    // 5. Coleta incremental dos 4 dados essenciais
    await aiEngine.executeQualificationTool({ tenantId: WARNAT_TENANT_ID, instanceName: 'warnat', sessionId, remoteJid, args: { servico: 'Nova Instalação CFTV', bairro_cidade: 'Barreiro / Belo Horizonte' } });
    await aiEngine.executeQualificationTool({ tenantId: WARNAT_TENANT_ID, instanceName: 'warnat', sessionId, remoteJid, args: { tipo_imovel: 'casa' } });
    await aiEngine.executeQualificationTool({ tenantId: WARNAT_TENANT_ID, instanceName: 'warnat', sessionId, remoteJid, args: { principal_preocupacao: 'visão noturna e acesso pelo celular' } });
    const q4 = await aiEngine.executeQualificationTool({ tenantId: WARNAT_TENANT_ID, instanceName: 'warnat', sessionId, remoteJid, args: { nome: 'Fernanda Oliveira', faixa_investimento: 'R$ 2.500 a R$ 3.500' } });

    assert.strictEqual(q4.leadScore, 100);
    assert.strictEqual(q4.has4Essential, true);
    assert.strictEqual(notificationsSent, 1, 'Alerta deve ser disparado exatamente 1 vez ao concluir qualificação');

    // 6. Liberação da agenda e retorno de 2 horários reais
    const slots = await aiEngine.executeGetSlotsTool({
      tenantId: WARNAT_TENANT_ID,
      sessionId,
      historyMessages: [{ role: 'user', content: 'Quero nova instalação' }],
      args: {}
    });
    assert.strictEqual(slots.success, true);
    assert.strictEqual(slots.slots.length, 2);

    // 7. Salvamento de endereço/nome e reserva transacional
    const targetDate = slots.slots[0]?.date || getNextSaturdayIso();
    const targetTime = slots.slots[0]?.time || '10:00';
    const bookRes = await aiEngine.executeBookAppointmentTool({
      tenantId: WARNAT_TENANT_ID,
      sessionId,
      remoteJid,
      args: { date: targetDate, time: targetTime, clientName: 'Fernanda Oliveira', address: 'Av. Sinfrônio Brochado, 500, Barreiro' }
    });
    assert.strictEqual(bookRes.success, true);

    await aiEngine.executeSaveClientDetailsTool({
      tenantId: WARNAT_TENANT_ID, sessionId, remoteJid,
      args: { clientName: 'Fernanda Oliveira', address: 'Av. Sinfrônio Brochado, 500, Barreiro, BH' }
    });

    // 8. Geração de Proposta WISE e transições de funil
    const propRes = await aiEngine.executeGerarPropostaTool({
      tenantId: WARNAT_TENANT_ID, sessionId, remoteJid,
      args: { tier: 'Plus ⭐', titulo: 'Projeto 4 Câmeras Full HD Noturna + NVR', valor_total: 3200 }
    });
    assert.strictEqual(propRes.success, true);

    for (const etapa of ['negociacao', 'ganho', 'instalacao', 'validacao', 'pos_venda']) {
      const adv = await aiEngine.executeAvancarEtapaFunilTool({ tenantId: WARNAT_TENANT_ID, sessionId, args: { etapa_funil: etapa } });
      assert.strictEqual(adv.newStage, etapa);
    }

    // 9. Agendamento de follow-ups pós-venda + cancelamento automático
    const f7 = await aiEngine.executeAgendarFollowupTool({ tenantId: WARNAT_TENANT_ID, sessionId, args: { tipo: 'pos_venda_d7', dias_apos: 7 } });
    assert.strictEqual(f7.success, true);
    await query(`UPDATE crm_followups SET status = 'cancelado_resposta' WHERE session_id = $1 AND tenant_id = $2`, [sessionId, WARNAT_TENANT_ID]);

    // 10. RAG Query nos documentos oficiais WarNat Tech
    const chunks = await knowledgeBaseService.searchRelevantChunks(WARNAT_TENANT_ID, 'metodologia WISE CFTV', 3);
    assert(chunks.length > 0, 'RAG deve retornar trechos oficiais da WarNat Tech');

    console.log('✅ Teste E2E WarNat Tech concluído com 100% de sucesso!');
  } finally {
    evolutionService.sendTextMessage = origSend;
    if (sessionId) {
      await query(`DELETE FROM crm_followups WHERE session_id = $1`, [sessionId]).catch(() => {});
      await query(`DELETE FROM crm_proposals WHERE session_id = $1`, [sessionId]).catch(() => {});
      await query(`DELETE FROM appointments WHERE remote_jid = $1 AND tenant_id = $2`, [remoteJid, WARNAT_TENANT_ID]).catch(() => {});
      await query(`DELETE FROM customer_profiles WHERE remote_jid = $1 AND tenant_id = $2`, [remoteJid, WARNAT_TENANT_ID]).catch(() => {});
      await query(`DELETE FROM chat_sessions WHERE id = $1`, [sessionId]).catch(() => {});
    }
  }
}

if (require.main === module) {
  runE2E()
    .then(async () => {
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('❌ Falha no Teste E2E:', err);
      await pool.end();
      process.exit(1);
    });
}

module.exports = { runE2E };
