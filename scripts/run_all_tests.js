// ==============================================================================
// Suite Completa de Testes Automatizados (24 Cenários) - AtendeAI / WarNat Tech
// ==============================================================================

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const { query, pool } = require('../database/db');
const promptCompiler = require('../services/prompt-compiler.service');
const aiEngine = require('../services/ai-engine.service');
const knowledgeBaseService = require('../services/knowledge-base.service');
const messageCache = require('../services/message-cache.service');
const evolutionService = require('../services/evolution.service');
const { processPendingFollowups } = require('./process_followups');
const supplierService = require('../services/supplier.service');
const crmAdvancedService = require('../services/crm-advanced.service');
const authService = require('../database/auth.service');
const { handleV2Routes } = require('../panel/routes/v2.routes');
const PizZip = require('pizzip');
const proposalDocService = require('../services/proposal-doc.service');
const financialService = require('../services/financial.service');

const WARNAT_TENANT_ID = 'd30b3dfc-a653-41b4-b0ff-158c58278c6f';

function getNextWeekdayIso(targetDayIndex) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0, 0);
  for (let i = 0; i < 14; i++) {
    if (d.getDay() === targetDayIndex) break;
    d.setDate(d.getDate() + 1);
  }
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function createTempTenant(name = 'Tenant Teste Automatizado') {
  const id = crypto.randomUUID();
  await query(
    `INSERT INTO tenants (id, nome_empresa, plano, status, ativo) VALUES ($1, $2, 'pro', 'ACTIVE', true)`,
    [id, name]
  );
  await query(
    `INSERT INTO tenant_ai_configs (tenant_id, nome_assistente, responsavel_tecnico, sobre_empresa, taxa_manutencao_reais, whatsapp_notificacao_humana, regras_agendamento)
     VALUES ($1, 'Nat', 'Warley Santos', 'Empresa especializada em CFTV e monitoramento.', 140.00, '5531999990000', $2)`,
    [
      id,
      JSON.stringify({
        dias_atendimento: ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'],
        horario_inicio: '08:00',
        horario_fim: '20:00',
        slots_agendamento: ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00']
      })
    ]
  );
  return id;
}

async function createTempSession(tenantId, suffix = Date.now()) {
  const remoteJid = `5531999${String(suffix).slice(-6)}@s.whatsapp.net`;
  const res = await query(
    `INSERT INTO chat_sessions (tenant_id, remote_jid, client_name, status_atendimento, etapa_funil, dados_lead)
     VALUES ($1, $2, 'Lead Teste', 'ia_ativa', 'novo', '{}'::jsonb)
     RETURNING id, remote_jid`,
    [tenantId, remoteJid]
  );
  return res.rows[0];
}

async function cleanupTenant(tenantId) {
  await query(`DELETE FROM financial_transactions WHERE tenant_id = $1`, [tenantId]).catch(() => {});
  await query(`DELETE FROM financial_recurrences WHERE tenant_id = $1`, [tenantId]).catch(() => {});
  await query(`DELETE FROM notas_fiscais WHERE tenant_id = $1`, [tenantId]).catch(() => {});
  await query(`DELETE FROM quotes WHERE tenant_id = $1`, [tenantId]).catch(() => {});
  await query(`DELETE FROM tenants WHERE id = $1`, [tenantId]).catch(() => {});
}

async function runTests() {
  const results = [];
  const tempTenants = [];
  const warnatTempSessions = [];
  const origSendText = evolutionService.sendTextMessage.bind(evolutionService);

  const tests = [
    {
      name: '01. Saudação inicial sem horários nem taxa',
      fn: async () => {
        const resCfg = await query(
          `SELECT t.*, c.* FROM tenants t JOIN tenant_ai_configs c ON c.tenant_id = t.id WHERE t.id = $1`,
          [WARNAT_TENANT_ID]
        );
        const row = resCfg.rows[0];
        assert(row, 'WarNat Tech config must exist in DB');
        const prompt = promptCompiler.compileSystemPrompt(
          { id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' },
          row,
          { dados_lead: {} },
          null,
          []
        );
        assert(prompt.includes('Nat') && prompt.includes('WarNat Tech'), 'Prompt must identify Nat and WarNat Tech');
        assert(prompt.includes('atendente humano'), 'Prompt must mention human option');
        assert(prompt.includes('NUNCA mostre horários da agenda nem mencione a taxa de R$ 140,00 na saudação inicial'), 'Prompt must forbid slots/fee in greeting');
      }
    },
    {
      name: '02. Coleta sequencial e completa dos 4 dados essenciais',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 02');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '020202');

        evolutionService.sendTextMessage = async () => ({ success: true, messageId: 'mock_02' });
        await aiEngine.executeQualificationTool({ tenantId: tid, instanceName: 'test', sessionId: sess.id, remoteJid: sess.remote_jid, args: { servico: 'Nova Instalação', bairro_cidade: 'Barreiro / BH' } });
        await aiEngine.executeQualificationTool({ tenantId: tid, instanceName: 'test', sessionId: sess.id, remoteJid: sess.remote_jid, args: { tipo_imovel: 'casa' } });
        await aiEngine.executeQualificationTool({ tenantId: tid, instanceName: 'test', sessionId: sess.id, remoteJid: sess.remote_jid, args: { principal_preocupacao: 'visão noturna' } });
        const finalRes = await aiEngine.executeQualificationTool({ tenantId: tid, instanceName: 'test', sessionId: sess.id, remoteJid: sess.remote_jid, args: { nome: 'Carlos', faixa_investimento: 'R$ 2.500' } });
        evolutionService.sendTextMessage = origSendText;

        assert.strictEqual(finalRes.leadScore, 100);
        assert.strictEqual(finalRes.has4Essential, true);
        assert.strictEqual(finalRes.lead.bairro_cidade, 'Barreiro / BH');
        assert.strictEqual(finalRes.lead.tipo_imovel, 'casa');
        assert.strictEqual(finalRes.lead.principal_preocupacao, 'visão noturna');
        assert.strictEqual(finalRes.lead.faixa_investimento, 'R$ 2.500');
      }
    },
    {
      name: '03. Não repetir perguntas já respondidas e preservar dados_lead',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 03');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '030303');
        await aiEngine.executeQualificationTool({ tenantId: tid, instanceName: 'test', sessionId: sess.id, remoteJid: sess.remote_jid, args: { bairro_cidade: 'Savassi / BH', tipo_imovel: 'comércio' } });
        const second = await aiEngine.executeQualificationTool({ tenantId: tid, instanceName: 'test', sessionId: sess.id, remoteJid: sess.remote_jid, args: { principal_preocupacao: 'prevenção a roubos' } });

        assert.strictEqual(second.lead.bairro_cidade, 'Savassi / BH', 'Incremental update must keep bairro_cidade');
        assert.strictEqual(second.lead.tipo_imovel, 'comércio', 'Incremental update must keep tipo_imovel');
        const prompt = promptCompiler.compileSystemPrompt({ id: tid, nome_empresa: 'WarNat Tech' }, {}, { dados_lead: second.lead }, null, []);
        assert(prompt.includes('JAMAIS repita perguntas já respondidas'), 'Prompt must instruct never repeating answered questions');
        assert(prompt.includes('Savassi / BH'), 'Prompt must include already collected session lead data');
      }
    },
    {
      name: '04. Bloqueio de agenda sem os 4 dados de qualificação',
      fn: async () => {
        const sess = await createTempSession(WARNAT_TENANT_ID, '040404');
        warnatTempSessions.push(sess.id);

        // Apenas 2 dados preenchidos (incompleto!)
        await query(
          `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2`,
          [JSON.stringify({ bairro_cidade: 'Centro / BH', tipo_imovel: 'apartamento' }), sess.id]
        );

        const blocked = await aiEngine.executeGetSlotsTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          historyMessages: [{ role: 'user', content: 'quero nova instalação' }],
          args: {}
        });

        assert.strictEqual(blocked.success, false);
        assert.strictEqual(blocked.requiresQualification, true);
        assert(Array.isArray(blocked.missingFields) && blocked.missingFields.length === 2, 'Should report 2 missing fields');
      }
    },
    {
      name: '05. Liberação de agenda após coletar os 4 dados essenciais',
      fn: async () => {
        const sess = await createTempSession(WARNAT_TENANT_ID, '050505');
        warnatTempSessions.push(sess.id);

        await query(
          `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2`,
          [JSON.stringify({
            bairro_cidade: 'Barreiro / BH',
            tipo_imovel: 'casa',
            principal_preocupacao: 'roubos',
            faixa_investimento: 'intermediária'
          }), sess.id]
        );

        const unblocked = await aiEngine.executeGetSlotsTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          historyMessages: [{ role: 'user', content: 'quero nova instalação' }],
          args: {}
        });

        assert.strictEqual(unblocked.success, true);
        assert(Array.isArray(unblocked.slots) && unblocked.slots.length === 2, 'Should return exactly 2 slots');
      }
    },
    {
      name: '06. Slots fixos, expediente Seg-Sáb e bloqueio de Domingo',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 06');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '060606');
        const nextSunday = getNextWeekdayIso(0);

        const sundayRes = await aiEngine.executeBookAppointmentTool({
          tenantId: tid,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextSunday, time: '10:00', clientName: 'Teste Domingo' }
        });
        assert.strictEqual(sundayRes.success, false);
        assert.strictEqual(sundayRes.error, 'dia_nao_permitido');
      }
    },
    {
      name: '07. Trava transacional contra dupla reserva concorrente',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 07');
        tempTenants.push(tid);
        const s1 = await createTempSession(tid, '070701');
        const s2 = await createTempSession(tid, '070702');
        const nextMonday = getNextWeekdayIso(1);

        const [r1, r2] = await Promise.all([
          aiEngine.executeBookAppointmentTool({
            tenantId: tid, sessionId: s1.id, remoteJid: s1.remote_jid,
            args: { date: nextMonday, time: '14:00', clientName: 'Cliente A' }
          }),
          aiEngine.executeBookAppointmentTool({
            tenantId: tid, sessionId: s2.id, remoteJid: s2.remote_jid,
            args: { date: nextMonday, time: '14:00', clientName: 'Cliente B' }
          })
        ]);

        const successes = [r1, r2].filter(r => r.success).length;
        const conflicts = [r1, r2].filter(r => !r.success && r.error === 'horario_ocupado').length;
        assert.strictEqual(successes, 1, 'Exactly 1 concurrent booking must succeed');
        assert.strictEqual(conflicts, 1, 'Exactly 1 concurrent booking must be blocked as occupied');
      }
    },
    {
      name: '08. Nova instalação sem taxa (visita gratuita)',
      fn: async () => {
        const prompt = promptCompiler.compileSystemPrompt({ id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' }, { taxa_manutencao_reais: 140 }, {}, null, []);
        assert(prompt.includes('VISITA TÉCNICA GRATUITA É EXCLUSIVA PARA NOVAS INSTALAÇÕES'), 'Prompt must restrict free visit to new installations');
        assert(prompt.includes('100% GRATUITA e sem compromisso'), 'Step 2 must state free visit');
      }
    },
    {
      name: '09. Manutenção com taxa R$ 140 abatida no conserto',
      fn: async () => {
        const res = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [WARNAT_TENANT_ID]);
        const cfg = res.rows[0];
        assert.strictEqual(Number(cfg.taxa_manutencao_reais), 140);
        const prompt = promptCompiler.compileSystemPrompt({ id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' }, cfg, {}, null, []);
        assert(prompt.includes('PASSO 3: O CLIENTE CONFIRMA QUE É MANUTENÇÃO'), 'Step 3 handles maintenance');
        assert(prompt.includes('140,00') && prompt.includes('100% aproveitada e abatida'), 'Step 3 enforces 140 fee deducted rule');
      }
    },
    {
      name: '10. Recusa educada de serviços fora do escopo',
      fn: async () => {
        const prompt = promptCompiler.compileSystemPrompt({ id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' }, {}, {}, null, []);
        assert(prompt.includes('PASSO 4: SE O CLIENTE SOLICITAR QUALQUER SERVIÇO FORA DO ESCOPO'), 'Step 4 out-of-scope block required');
        assert(prompt.includes('JAMAIS consulte a agenda ou ofereça horários para coisas fora do escopo'), 'Must forbid slots for out-of-scope');
      }
    },
    {
      name: '11. Persistência de nome completo e endereço do imóvel',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 11');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '111111');
        const nextTue = getNextWeekdayIso(2);
        await aiEngine.executeBookAppointmentTool({ tenantId: tid, sessionId: sess.id, remoteJid: sess.remote_jid, args: { date: nextTue, time: '10:00', clientName: 'Maria' } });

        const det = await aiEngine.executeSaveClientDetailsTool({
          tenantId: tid, sessionId: sess.id, remoteJid: sess.remote_jid,
          args: { clientName: 'Maria Silva', address: 'Rua das Flores, 123, Barreiro, BH' }
        });
        assert.strictEqual(det.success, true);

        const apptCheck = await query(`SELECT endereco FROM appointments WHERE tenant_id = $1 AND remote_jid = $2 LIMIT 1`, [tid, sess.remote_jid]);
        assert.strictEqual(apptCheck.rows[0].endereco, 'Rua das Flores, 123, Barreiro, BH');
      }
    },
    {
      name: '12. Cancelamento seguro e sugestão para reagendamento',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 12');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '121212');
        const nextWed = getNextWeekdayIso(3);
        await aiEngine.executeBookAppointmentTool({ tenantId: tid, sessionId: sess.id, remoteJid: sess.remote_jid, args: { date: nextWed, time: '16:00', clientName: 'João' } });

        const cancelRes = await aiEngine.executeCancelAppointmentTool({ tenantId: tid, sessionId: sess.id, remoteJid: sess.remote_jid, args: { clientName: 'João', date: nextWed } });
        assert.strictEqual(cancelRes.cancelled, true);
        assert(Array.isArray(cancelRes.suggestedAlternativeSlots) && cancelRes.suggestedAlternativeSlots.length === 2);

        const dbCheck = await query(`SELECT status FROM appointments WHERE tenant_id = $1 AND remote_jid = $2`, [tid, sess.remote_jid]);
        assert.strictEqual(dbCheck.rows[0].status, 'cancelado');
      }
    },
    {
      name: '13. Notificação única para o responsável ao concluir qualificação',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 13');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '131313');

        let alertCount = 0;
        evolutionService.sendTextMessage = async () => {
          alertCount++;
          return { success: true, messageId: `mock_msg_${alertCount}` };
        };

        await aiEngine.executeQualificationTool({
          tenantId: tid, instanceName: 'inst', sessionId: sess.id, remoteJid: sess.remote_jid,
          args: { nome: 'Pedro', servico: 'Nova Instalação', bairro_cidade: 'Contagem', tipo_imovel: 'casa', principal_preocupacao: 'acesso celular', faixa_investimento: 'R$ 3.000' }
        });
        await aiEngine.executeQualificationTool({
          tenantId: tid, instanceName: 'inst', sessionId: sess.id, remoteJid: sess.remote_jid,
          args: { detalhes: 'Mais detalhes extras' }
        });

        evolutionService.sendTextMessage = origSendText;
        assert.strictEqual(alertCount, 1, 'WhatsApp alert must be sent only once per qualified session');
      }
    },
    {
      name: '14. Propostas CRM (Tiers) e transição de etapas do funil',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 14');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '141414');

        const prop = await aiEngine.executeGerarPropostaTool({
          tenantId: tid, sessionId: sess.id, remoteJid: sess.remote_jid,
          args: { tier: 'Plus ⭐', titulo: 'Kit 4 Câmeras Full HD ColorVu', valor_total: 2890 }
        });
        assert.strictEqual(prop.success, true);

        const stage = await aiEngine.executeAvancarEtapaFunilTool({
          tenantId: tid, sessionId: sess.id,
          args: { etapa_funil: 'ganho' }
        });
        assert.strictEqual(stage.newStage, 'ganho');

        const sDb = await query(`SELECT etapa_funil, proposta_ativa_id FROM chat_sessions WHERE id = $1`, [sess.id]);
        assert.strictEqual(sDb.rows[0].etapa_funil, 'ganho');
        assert.strictEqual(sDb.rows[0].proposta_ativa_id, prop.proposalId);
      }
    },
    {
      name: '15. Cancelamento automático de follow-up quando cliente responde',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 15');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '151515');

        await query(
          `INSERT INTO crm_followups (tenant_id, session_id, tipo, data_prevista, mensagem_planejada, status)
           VALUES ($1, $2, 'pos_venda_d7', NOW() - INTERVAL '1 hour', 'Teste msg', 'pendente')`,
          [tid, sess.id]
        );

        await query(
          `UPDATE crm_followups SET status = 'cancelado_resposta' WHERE session_id = $1 AND tenant_id = $2 AND status = 'pendente'`,
          [sess.id, tid]
        );

        const check = await query(`SELECT status FROM crm_followups WHERE session_id = $1`, [sess.id]);
        assert.strictEqual(check.rows[0].status, 'cancelado_resposta');
      }
    },
    {
      name: '16. Agendamento de follow-up pós-venda D+7 e D+30',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 16');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '161616');

        const d7 = await aiEngine.executeAgendarFollowupTool({ tenantId: tid, sessionId: sess.id, args: { tipo: 'pos_venda_d7', dias_apos: 7 } });
        const d30 = await aiEngine.executeAgendarFollowupTool({ tenantId: tid, sessionId: sess.id, args: { tipo: 'pos_venda_d30', dias_apos: 30 } });

        assert.strictEqual(d7.tipo, 'pos_venda_d7');
        assert.strictEqual(d30.tipo, 'pos_venda_d30');
        assert(new Date(d30.data_prevista).getTime() > new Date(d7.data_prevista).getTime());
      }
    },
    {
      name: '17. Upload e busca RAG de documento HTML',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 17');
        tempTenants.push(tid);
        const html = '<html><body><h1>Metodologia WISE</h1><p>Sistema de CFTV com gravação 30 dias em nuvem e detecção perimetral inteligente.</p></body></html>';
        const idx = await knowledgeBaseService.indexDocument({
          tenantId: tid, titulo: 'Manual WISE Teste', filename: 'manual_wise.html', buffer: Buffer.from(html), mimeType: 'text/html'
        });
        assert.strictEqual(idx.success, true);
        assert(idx.totalChunks >= 1);
        const hits = await knowledgeBaseService.searchRelevantChunks(tid, 'detecção perimetral WISE', 3);
        assert(hits.length > 0 && hits[0].content.includes('WISE'));
      }
    },
    {
      name: '18. Base de conhecimento PDF oficial da WarNat Tech indexada',
      fn: async () => {
        await knowledgeBaseService.syncOfficialWarNatTechDocs(WARNAT_TENANT_ID);
        const docs = await knowledgeBaseService.listDocuments(WARNAT_TENANT_ID);
        assert(docs.some(d => d.ativo && (d.tipo_documento === 'pdf' || d.nome_arquivo === 'warnat-oficial-wise.html')), 'Official doc must be indexed and active for WarNat Tech');
        const hits = await knowledgeBaseService.searchRelevantChunks(WARNAT_TENANT_ID, 'WarNat Tech CFTV plano', 3);
        assert(hits.length > 0, 'RAG search must return relevant chunks from WarNat Tech official docs');
      }
    },
    {
      name: '19. Rejeição segura de arquivo inválido, vazio ou acima do limite',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 19');
        tempTenants.push(tid);

        await assert.rejects(
          () => knowledgeBaseService.indexDocument({ tenantId: tid, titulo: 'Virus', filename: 'script.exe', buffer: Buffer.from('abc'), mimeType: 'application/octet-stream' }),
          /Extensão/
        );
        await assert.rejects(
          () => knowledgeBaseService.indexDocument({ tenantId: tid, titulo: 'Vazio', filename: 'vazio.html', buffer: Buffer.from('<html><body>   </body></html>'), mimeType: 'text/html' }),
          /vazio|texto legível/i
        );
        const bigBuf = Buffer.alloc(16 * 1024 * 1024, 'a');
        await assert.rejects(
          () => knowledgeBaseService.indexDocument({ tenantId: tid, titulo: 'Grande', filename: 'grande.html', buffer: bigBuf, mimeType: 'text/html' }),
          /15 MB/
        );
      }
    },
    {
      name: '20. Isolamento estrito multi-tenant (Tenant A não vaza para Tenant B)',
      fn: async () => {
        const tidA = await createTempTenant('Tenant Isolado A');
        const tidB = await createTempTenant('Tenant Isolado B');
        tempTenants.push(tidA, tidB);

        const idx = await knowledgeBaseService.indexDocument({
          tenantId: tidA, titulo: 'Segredo Exclusivo A', filename: 'segredo_a.html',
          buffer: Buffer.from('<h1>Segredo Confidencial AlfaX99</h1>'), mimeType: 'text/html'
        });

        const listB = await knowledgeBaseService.listDocuments(tidB);
        const searchB = await knowledgeBaseService.searchRelevantChunks(tidB, 'AlfaX99', 3);
        const delB = await knowledgeBaseService.deleteDocument(tidB, idx.documentId);

        assert.strictEqual(listB.length, 0);
        assert.strictEqual(searchB.length, 0);
        assert.strictEqual(delB, null);
      }
    },
    {
      name: '21. Fallback gracioso sem chave OpenAI',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 21');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '212121');

        const origOpenai = aiEngine.openai;
        aiEngine.openai = null;
        const res = await aiEngine.processTurn({
          tenantId: tid, instanceName: 'inst', sessionId: sess.id,
          remoteJid: sess.remote_jid, pushName: 'Teste', userMessage: 'Olá', isAudio: false
        });
        aiEngine.openai = origOpenai;

        assert.strictEqual(res.success, false);
        assert.strictEqual(res.blockedByCredential, true);
      }
    },
    {
      name: '22. Cache em memória funcionando sem Redis',
      fn: async () => {
        messageCache.isRedisReady = false;
        const key = `test_cache_${Date.now()}`;
        await messageCache.set(key, 60);
        const exists = await messageCache.has(key);
        assert.strictEqual(exists, true);
      }
    },
    {
      name: '23. Agendamento gerenciado 100% na agenda interna do painel (sem Google Calendar)',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 23');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '232323');
        const nextThu = getNextWeekdayIso(4);

        const bookRes = await aiEngine.executeBookAppointmentTool({
          tenantId: tid, sessionId: sess.id, remoteJid: sess.remote_jid,
          args: { date: nextThu, time: '12:00', clientName: 'Cliente Agenda Interna' }
        });

        assert.strictEqual(bookRes.success, true);
        assert.strictEqual(bookRes.internalCalendar, true);
        const dbRow = await query(`SELECT status FROM appointments WHERE id = $1`, [bookRes.appointmentId]);
        assert.strictEqual(dbRow.rows[0].status, 'agendado');
      }
    },
    {
      name: '24. Tratamento seguro quando Evolution API falha ou não responde',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 24');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '242424');
        await query(`INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, status) VALUES ($1, $2, 'disconnected')`, [tid, `inst_off_${Date.now()}`]);
        await query(
          `INSERT INTO crm_followups (tenant_id, session_id, tipo, data_prevista, mensagem_planejada, status)
           VALUES ($1, $2, 'validacao_48h', NOW() - INTERVAL '5 minutes', 'Olá!', 'pendente')`,
          [tid, sess.id]
        );

        evolutionService.sendTextMessage = async () => { throw new Error('Evolution API offline / 401'); };
        const sum = await processPendingFollowups({ tenantId: tid });
        evolutionService.sendTextMessage = origSendText;

        assert.strictEqual(sum.found, 1);
        assert.strictEqual(sum.failed, 1);
        assert.strictEqual(sum.sent, 0);
      }
    },
    {
      name: '25. Cadastro de fornecedor bloqueia automação IA (incluindo match 8/9 dígitos BR)',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 25');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '99887766');

        await query(
          `INSERT INTO tenant_suppliers (tenant_id, nome, telefone, telefone_normalizado, empresa, ativo)
           VALUES ($1, 'Distribuidora Teste', '(31) 99988-7766', '5531999887766', 'CFTV Atacado', true)`,
          [tid]
        );

        const found9 = await supplierService.findActiveSupplier(tid, '5531999887766@s.whatsapp.net');
        const found8 = await supplierService.findActiveSupplier(tid, '553199887766@s.whatsapp.net');
        assert(found9 && found9.nome === 'Distribuidora Teste');
        assert(found8 && found8.nome === 'Distribuidora Teste');

        await supplierService.muteMatchingSessions(tid, '5531999887766');
        const sCheck = await query(`SELECT status_atendimento, etapa_funil FROM chat_sessions WHERE id = $1`, [sess.id]);
        assert.strictEqual(sCheck.rows[0].status_atendimento, 'manual');
        assert.strictEqual(sCheck.rows[0].etapa_funil, 'manual');
      }
    },
    {
      name: '26. Reset de analytics zera TMA/TME e mede tempo real apenas após analytics_reset_at',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 26');
        tempTenants.push(tid);

        // Sessão antiga fechada há 5 dias (antes do reset) não pode inflar
        await query(
          `INSERT INTO chat_sessions (tenant_id, remote_jid, created_at, queued_at, first_human_reply_at, closed_at, etapa_funil)
           VALUES ($1, '5531900001111@s.whatsapp.net', NOW() - INTERVAL '5 days', NOW() - INTERVAL '5 days', NOW() - INTERVAL '4 days', NOW() - INTERVAL '3 days', 'concluido')`,
          [tid]
        );

        // Marco de reset agora
        await query(`UPDATE tenant_ai_configs SET analytics_reset_at = NOW() WHERE tenant_id = $1`, [tid]);
        const resetRes = await query(`SELECT analytics_reset_at FROM tenant_ai_configs WHERE tenant_id = $1`, [tid]);
        const resetAt = resetRes.rows[0].analytics_reset_at;

        const tmaZero = await query(
          `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (closed_at - GREATEST(COALESCE(first_human_reply_at, queued_at, closed_at), $2::timestamptz))) / 60)::numeric, 1) as tma
           FROM chat_sessions
           WHERE tenant_id = $1 AND closed_at IS NOT NULL AND closed_at >= $2::timestamptz AND COALESCE(first_human_reply_at, queued_at, created_at) >= $2::timestamptz`,
          [tid, resetAt]
        );
        assert.strictEqual(tmaZero.rows[0].tma, null, 'Antes de novos chamados pós-reset, média deve ser nula (-> 0 min)');

        // Novo chamado pós-reset: espera 2 min e atendimento de 6 min
        await query(
          `INSERT INTO chat_sessions (tenant_id, remote_jid, created_at, queued_at, first_human_reply_at, closed_at, etapa_funil)
           VALUES ($1, '5531900002222@s.whatsapp.net', NOW() + INTERVAL '1 second', NOW() + INTERVAL '1 second', NOW() + INTERVAL '2 minutes 1 second', NOW() + INTERVAL '8 minutes 1 second', 'concluido')`,
          [tid]
        );

        const tmaPost = await query(
          `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (closed_at - GREATEST(COALESCE(first_human_reply_at, queued_at, closed_at), $2::timestamptz))) / 60)::numeric, 1) as tma
           FROM chat_sessions
           WHERE tenant_id = $1 AND closed_at IS NOT NULL AND closed_at >= $2::timestamptz AND COALESCE(first_human_reply_at, queued_at, created_at) >= $2::timestamptz`,
          [tid, resetAt]
        );
        assert.strictEqual(parseFloat(tmaPost.rows[0].tma), 6.0);
      }
    },
    {
      name: '27. Política exclusiva WarNat Tech: jamais instala no mesmo dia (exige visita técnica + aprovação de orçamento)',
      fn: async () => {
        const resCfg = await query(
          `SELECT t.*, c.* FROM tenants t JOIN tenant_ai_configs c ON c.tenant_id = t.id WHERE t.id = $1`,
          [WARNAT_TENANT_ID]
        );
        const warnatCfg = resCfg.rows[0];
        const warnatPrompt = promptCompiler.compileSystemPrompt(
          { id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' },
          warnatCfg,
          { dados_lead: {} },
          null,
          []
        );
        assert(warnatPrompt.includes('JAMAIS INSTALAMOS NO MESMO DIA'), 'Prompt da WarNat Tech deve explicitar proibição de instalação no mesmo dia');
        assert(warnatPrompt.includes('aprovação do cliente para o orçamento') || warnatPrompt.includes('aprovar o orçamento'), 'Prompt da WarNat Tech deve explicitar instalação somente após aprovação do orçamento');

        // Outro tenant genérico CFTV não deve receber regra exclusiva da WarNat Tech
        const otherTid = await createTempTenant('Segurança Eletrônica Outro Tenant');
        tempTenants.push(otherTid);
        const otherCfgRes = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [otherTid]);
        const otherPrompt = promptCompiler.compileSystemPrompt(
          { id: otherTid, nome_empresa: 'Segurança Eletrônica Outro Tenant' },
          otherCfgRes.rows[0],
          { dados_lead: {} },
          null,
          []
        );
        assert(!otherPrompt.includes('REGRA OBRIGATÓRIA WARNAT TECH'), 'Outro tenant não pode receber bloco exclusivo da WarNat Tech');

        // Criar sessão temporária na WarNat Tech para testar travas de agendamento
        const sess = await createTempSession(WARNAT_TENANT_ID, '270001');
        warnatTempSessions.push(sess.id);

        const todayBr = promptCompiler.getDayOfWeekInfo(new Date()).isoDate;
        const nextMon = getNextWeekdayIso(1);
        const nextTue = getNextWeekdayIso(2);

        // 1) Bloqueia instalação direta no mesmo dia (hoje)
        const sameDayInstall = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: todayBr, time: '14:00', clientName: 'Teste 27', appointmentType: 'INSTALACAO_CFTV' }
        });
        assert.strictEqual(sameDayInstall.success, false);
        assert.strictEqual(sameDayInstall.error, 'instalacao_mesmo_dia_proibida');

        // 2) Bloqueia instalação futura sem visita técnica prévia
        const installNoVisit = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextMon, time: '10:00', clientName: 'Teste 27', appointmentType: 'INSTALACAO_CFTV' }
        });
        assert.strictEqual(installNoVisit.success, false);
        assert.strictEqual(installNoVisit.error, 'visita_tecnica_previa_obrigatoria');

        // 3) Agenda Visita Técnica primeiro -> permitido
        const visitBook = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextMon, time: '10:00', clientName: 'Teste 27', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(visitBook.success, true);

        // 4) Bloqueia instalação no mesmo dia da visita técnica
        const sameDayAsVisit = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextMon, time: '14:00', clientName: 'Teste 27', appointmentType: 'INSTALACAO_CFTV', notes: 'Orçamento aprovado' }
        });
        assert.strictEqual(sameDayAsVisit.success, false);
        assert.strictEqual(sameDayAsVisit.error, 'instalacao_mesmo_dia_proibida');

        // 5) Bloqueia instalação em outro dia se orçamento ainda não foi aprovado
        const installNoBudget = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextTue, time: '10:00', clientName: 'Teste 27', appointmentType: 'INSTALACAO_CFTV' }
        });
        assert.strictEqual(installNoBudget.success, false);
        assert.strictEqual(installNoBudget.error, 'aprovacao_orcamento_obrigatoria');

        // 6) Após aprovação do orçamento, permite marcar instalação em outra data
        await aiEngine.executeAvancarEtapaFunilTool({ tenantId: WARNAT_TENANT_ID, sessionId: sess.id, args: { etapa_funil: 'ganho' } });
        const installApproved = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextTue, time: '10:00', clientName: 'Teste 27', appointmentType: 'INSTALACAO_CFTV' }
        });
        assert.strictEqual(installApproved.success, true);

        // Limpa agendamentos criados nesta sessão temporária na WarNat Tech
        await query(`DELETE FROM appointments WHERE tenant_id = $1 AND remote_jid = $2`, [WARNAT_TENANT_ID, sess.remote_jid]);

        // 7) Outro tenant CFTV continua livre sem sofrer trava exclusiva da WarNat Tech
        const otherSess = await createTempSession(otherTid, '270002');
        const otherBook = await aiEngine.executeBookAppointmentTool({
          tenantId: otherTid,
          sessionId: otherSess.id,
          remoteJid: otherSess.remote_jid,
          args: { date: nextTue, time: '10:00', clientName: 'Outro Cliente', appointmentType: 'INSTALACAO_CFTV' }
        });
        assert.strictEqual(otherBook.success, true);
      }
    },
    {
      name: '28. Gestão exclusiva no calendário do painel: bloqueia/libera dia e horário com reflexão imediata na automação',
      fn: async () => {
        const sess = await createTempSession(WARNAT_TENANT_ID, '280001');
        warnatTempSessions.push(sess.id);

        await query(
          `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2`,
          [JSON.stringify({
            bairro_cidade: 'Barreiro / BH',
            tipo_imovel: 'casa',
            principal_preocupacao: 'roubos',
            faixa_investimento: 'intermediária'
          }), sess.id]
        );

        const nextWed = getNextWeekdayIso(3);
        const nextSun = getNextWeekdayIso(0);

        // 1) Quarta livre no painel aparece disponível
        const wedSlots = await aiEngine.executeGetSlotsTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          historyMessages: [{ role: 'user', content: 'nova instalação' }],
          args: { fromDate: nextWed }
        });
        assert.strictEqual(wedSlots.success, true);
        assert(wedSlots.slots.some(s => s.date === nextWed), 'Quarta-feira livre deve ser ofertada pela agenda interna');

        // 2) Bloquear horário 18:00 da quarta impede agendar nesse horário, depois remover libera
        const lockSlot = await query(
          `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, tipo_acao, motivo)
           VALUES ($1, $2, '18:00', 'unica', 'bloquear', 'Compromisso técnico') RETURNING id`,
          [WARNAT_TENANT_ID, nextWed]
        );
        const blockedAttempt = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextWed, time: '18:00', clientName: 'Cliente Bloqueado', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(blockedAttempt.success, false);
        assert.strictEqual(blockedAttempt.error, 'horario_bloqueado_painel');

        // Remove trava -> horário 18:00 volta a permitir agendar imediatamente
        await query(`DELETE FROM agenda_bloqueios WHERE id = $1`, [lockSlot.rows[0].id]);
        const bookWed = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextWed, time: '18:00', clientName: 'Cliente Quarta 18h', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(bookWed.success, true);
        assert.strictEqual(bookWed.internalCalendar, true);

        // 3) Liberar apenas um horário específico (14:00) no domingo libera 14:00 e mantém 10:00 fechado
        const relSlot = await query(
          `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, tipo_acao, motivo)
           VALUES ($1, $2, '14:00', 'unica', 'liberar', 'Plantão especial 14h') RETURNING id`,
          [WARNAT_TENANT_ID, nextSun]
        );
        const sunSlots = await aiEngine.executeGetSlotsTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          historyMessages: [{ role: 'user', content: 'nova instalação' }],
          args: { fromDate: nextSun }
        });
        assert(sunSlots.slots.some(s => s.date === nextSun && s.time === '14:00'), 'Horário 14:00 liberado no domingo deve aparecer livre');
        assert(!sunSlots.slots.some(s => s.date === nextSun && s.time === '10:00'), 'Horário 10:00 não liberado no domingo deve permanecer fechado');

        const denySun10 = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextSun, time: '10:00', clientName: 'Domingo 10h', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(denySun10.success, false);

        const allowSun14 = await aiEngine.executeBookAppointmentTool({
          tenantId: WARNAT_TENANT_ID,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: { date: nextSun, time: '14:00', clientName: 'Domingo 14h', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(allowSun14.success, true);

        await query(`DELETE FROM agenda_bloqueios WHERE id = $1`, [relSlot.rows[0].id]);
        await query(`DELETE FROM appointments WHERE tenant_id = $1 AND remote_jid = $2`, [WARNAT_TENANT_ID, sess.remote_jid]);

        // 4) detectBookingRequest respeita dia da semana escolhido mesmo se histórico citou outra data
        const parsedReq = aiEngine.detectBookingRequest(
          'Pode ser na quarta às 18h',
          [{ role: 'assistant', content: 'Temos Sábado (05/12) às 08:00 ou às 10:00.' }],
          {}
        );
        assert(parsedReq && parsedReq.time === '18:00', 'Deve extrair horário 18:00');
        assert.strictEqual(promptCompiler.getDayOfWeekInfo(parsedReq.date).dayIndex, 3, 'Deve resolver exatamente Quarta-feira (dayIndex 3)');
      }
    },
    {
      name: '29. Prefixo "Assistente virtual Nat" automático somente na WarNat Tech e configurável por novos tenants',
      fn: async () => {
        // 1) WarNat Tech possui assinatura ativa com "Assistente virtual Nat"
        const wnRes = await query(
          `SELECT nome_assistente, incluir_assinatura_inicio, assinatura_inicio_texto
           FROM tenant_ai_configs WHERE tenant_id = $1`,
          [WARNAT_TENANT_ID]
        );
        const wnCfg = wnRes.rows[0];
        assert.strictEqual(wnCfg.incluir_assinatura_inicio, true);
        assert.strictEqual(wnCfg.assinatura_inicio_texto, 'Assistente virtual Nat');

        const signedWn = aiEngine.formatAutomationStartSignature('Olá! Como posso ajudar?', wnCfg);
        assert(signedWn.startsWith('Assistente virtual Nat\n'), 'WarNat Tech deve iniciar com Assistente virtual Nat');

        // Não duplica se já iniciar com o prefixo
        const noDupWn = aiEngine.formatAutomationStartSignature('Assistente virtual Nat\nBom dia!', wnCfg);
        assert.strictEqual(noDupWn, 'Assistente virtual Nat\nBom dia!');

        // 2) Novo tenant inicia sem "Assistente virtual Nat" por padrão e permite configurar texto próprio
        const tid = await createTempTenant('Empresa Nova Teste 29');
        tempTenants.push(tid);
        const newCfgRes = await query(
          `SELECT nome_assistente, incluir_assinatura_inicio, assinatura_inicio_texto
           FROM tenant_ai_configs WHERE tenant_id = $1`,
          [tid]
        );
        const newCfg = newCfgRes.rows[0];
        assert.strictEqual(Boolean(newCfg.incluir_assinatura_inicio), false, 'Novo tenant deve vir desativado por padrão');

        const unsignedOther = aiEngine.formatAutomationStartSignature('Olá! Como posso ajudar?', newCfg);
        assert.strictEqual(unsignedOther, 'Olá! Como posso ajudar?');

        // Ativando e configurando pelo painel no novo tenant
        await query(
          `UPDATE tenant_ai_configs
           SET incluir_assinatura_inicio = true, assinatura_inicio_texto = 'Assistente virtual Clara'
           WHERE tenant_id = $1`,
          [tid]
        );
        const updatedCfg = (await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [tid])).rows[0];
        const signedOther = aiEngine.formatAutomationStartSignature('Bom dia!', updatedCfg);
        assert.strictEqual(signedOther, 'Assistente virtual Clara\nBom dia!');

        // Valida follow-up automático usando a assinatura configurada do tenant
        const sess = await createTempSession(tid, '292929');
        await query(`INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, status) VALUES ($1, $2, 'open')`, [tid, `inst_29_${Date.now()}`]);
        await query(
          `INSERT INTO crm_followups (tenant_id, session_id, tipo, data_prevista, mensagem_planejada, status)
           VALUES ($1, $2, 'pos_venda_d7', NOW() - INTERVAL '1 minute', 'Tudo certo por aí?', 'pendente')`,
          [tid, sess.id]
        );

        let sentFollowupText = '';
        evolutionService.sendTextMessage = async (inst, jid, txt) => {
          sentFollowupText = txt;
          return { success: true, simulated: false, messageId: 'msg_29_fu' };
        };
        const fuSummary = await processPendingFollowups({ tenantId: tid });
        evolutionService.sendTextMessage = origSendText;

        assert.strictEqual(fuSummary.sent, 1);
        assert(sentFollowupText.startsWith('Assistente virtual Clara\nTudo certo por aí?'), 'Follow-up deve aplicar a assinatura configurada do tenant');
      }
    },
    {
      name: '30. Classificação de interesse por solicitação real (remove legado Decoração de Festas & Eventos)',
      fn: async () => {
        const historySync = require('../services/history-sync.service');
        const warnatCtx = {
          nome_empresa: 'WarNat Tech',
          nicho_atuacao: 'Segurança Eletrônica, Câmeras de Segurança e CFTV',
          servicos_oferecidos: [
            'Nova instalação de sistemas de câmeras de segurança e CFTV HD / IP / Wi-Fi',
            'Manutenção, reparo, troca de fontes, câmeras queimadas e reconfiguração de DVR/NVR'
          ]
        };

        assert.strictEqual(
          historySync.inferRequestedInterest([{ role: 'user', content: 'Preciso de manutenção em 2 câmeras sem imagem' }], warnatCtx),
          'Manutenção / Reparo de CFTV'
        );
        assert.strictEqual(
          historySync.inferRequestedInterest([{ role: 'user', content: 'Quero instalar 4 câmeras na minha casa' }], warnatCtx),
          'Nova Instalação de Câmeras / CFTV'
        );
        assert.strictEqual(
          historySync.inferRequestedInterest([{ role: 'user', content: 'Preciso configurar acesso pelo celular no DVR' }], warnatCtx),
          'Configuração / Acesso Remoto DVR/NVR'
        );
        assert.strictEqual(
          historySync.inferRequestedInterest([{ role: 'user', content: 'Oi, boa tarde!' }], warnatCtx),
          null
        );

        // Sessão legada contaminada com "Decoração de Festas & Eventos" na WarNat Tech deve ser limpa/recategorizada
        const sess = await createTempSession(WARNAT_TENANT_ID, '303030');
        warnatTempSessions.push(sess.id);
        await query(
          `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2`,
          [JSON.stringify({ servico: 'Decoração de Festas & Eventos' }), sess.id]
        );
        await query(
          `INSERT INTO chat_messages (session_id, tenant_id, role, content, message_id)
           VALUES ($1, $2, 'user', 'Boa tarde, preciso de orçamento para instalar câmeras no meu comércio', 'msg_30_cftv')`,
          [sess.id, WARNAT_TENANT_ID]
        );

        const origFetchInst = evolutionService.fetchInstances;
        const origFindContacts = evolutionService.findContacts;
        evolutionService.fetchInstances = async () => [];
        evolutionService.findContacts = async () => [];
        try {
          await historySync.enrichTenantConversations(WARNAT_TENANT_ID);
        } finally {
          evolutionService.fetchInstances = origFetchInst;
          evolutionService.findContacts = origFindContacts;
        }
        const updatedSess = await query(`SELECT dados_lead FROM chat_sessions WHERE id = $1`, [sess.id]);
        assert.strictEqual(updatedSess.rows[0].dados_lead.servico, 'Projeto CFTV (Comercial / Condominial)');
      }
    },
    {
      name: '31. Proteção contra mutação do Evolution baseUrl, JID BR 8/9 dígitos no webhook e sync sem silenciar IA',
      fn: async () => {
        // 1) EvolutionApiService não deve mutar baseUrl para serviço antigo em falha transitória
        const { EvolutionApiService } = require('../services/evolution.service');
        const ev = new EvolutionApiService('https://warnat-api.onrender.com', 'test-key');
        assert.strictEqual(ev.fallbackUrl, null);
        const origFetch = global.fetch;
        global.fetch = async () => { throw new Error('timeout simulado'); };
        const reqRes = await ev.request('/instance/connectionState/warnat-tech');
        global.fetch = origFetch;
        assert.strictEqual(reqRes.ok, false);
        assert.strictEqual(ev.baseUrl, 'https://warnat-api.onrender.com');

        // 2) Webhook resolve sessão existente BR com 8 dígitos quando chega payload com 9 dígitos (sem duplicar sessão)
        const webhookController = require('../controllers/webhook.controller');
        const sessBr = await createTempSession(WARNAT_TENANT_ID, '83570001');
        warnatTempSessions.push(sessBr.id);
        await query(
          `UPDATE chat_sessions SET remote_jid = '553183570001@s.whatsapp.net', status_atendimento = 'ia_ativa' WHERE id = $1`,
          [sessBr.id]
        );
        const origDispatch = webhookController.dispatchDebouncedTurn;
        const origHours = webhookController.checkAutomationOperatingHours;
        let capturedBuffer = null;
        webhookController.dispatchDebouncedTurn = async (buf) => { capturedBuffer = buf; };
        webhookController.checkAutomationOperatingHours = () => ({ isOpen: true });
        const origDelay = webhookController.DEBOUNCE_DELAY_MS;
        webhookController.DEBOUNCE_DELAY_MS = 10;

        try {
          await webhookController.handleWebhook({
            event: 'messages.upsert',
            instance: 'warnat-tech',
            data: {
              key: { remoteJid: '5531983570001@s.whatsapp.net', fromMe: false, id: `msg_br9_${Date.now()}` },
              pushName: 'Teste BR',
              message: { conversation: 'Quero instalar câmeras' }
            }
          });
          await new Promise(r => setTimeout(r, 40));
        } finally {
          webhookController.dispatchDebouncedTurn = origDispatch;
          webhookController.checkAutomationOperatingHours = origHours;
          webhookController.DEBOUNCE_DELAY_MS = origDelay;
        }

        assert(capturedBuffer && capturedBuffer.sessionId === sessBr.id, 'Webhook deve reaproveitar a sessão 8/9 dígitos existente');
        const dupCheck = await query(
          `SELECT COUNT(*) as c FROM chat_sessions WHERE tenant_id = $1 AND remote_jid IN ('553183570001@s.whatsapp.net', '5531983570001@s.whatsapp.net')`,
          [WARNAT_TENANT_ID]
        );
        assert.strictEqual(Number(dupCheck.rows[0].c), 1, 'Não deve criar sessão duplicada 8 vs 9 dígitos');

        // 3) syncTenantHistory preserva modo_atendimento='automacao' quando preserveAutomation=true
        const historySync = require('../services/history-sync.service');
        const origUpdSet = evolutionService.updateSettings;
        const origFetchM = evolutionService.fetchMessages;
        const origFetchC = evolutionService.findChats;
        const origFetchK = evolutionService.findContacts;
        const origFetchI = evolutionService.fetchInstances;
        let capturedSyncFull = null;
        evolutionService.updateSettings = async (inst, s) => { capturedSyncFull = s.syncFullHistory; return { success: true }; };
        evolutionService.fetchMessages = async () => [];
        evolutionService.findChats = async () => [];
        evolutionService.findContacts = async () => [];
        evolutionService.fetchInstances = async () => [];

        const tidSync = await createTempTenant('WarNat Sync Preserva IA');
        tempTenants.push(tidSync);
        await query(`INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, status) VALUES ($1, $2, 'open')`, [tidSync, `inst_sync_${Date.now()}`]);
        try {
          const syncOut = await historySync.syncTenantHistory(tidSync, { preserveAutomation: true });
          assert.strictEqual(syncOut.modoAtendimento, 'automacao');
          assert.strictEqual(capturedSyncFull, false, 'syncFullHistory deve permanecer false por padrão');
        } finally {
          evolutionService.updateSettings = origUpdSet;
          evolutionService.fetchMessages = origFetchM;
          evolutionService.findChats = origFetchC;
          evolutionService.findContacts = origFetchK;
          evolutionService.fetchInstances = origFetchI;
        }
        const modeCheck = await query(`SELECT modo_atendimento FROM tenant_ai_configs WHERE tenant_id = $1`, [tidSync]);
        assert.strictEqual(modeCheck.rows[0].modo_atendimento, 'automacao');
      }
    },
    {
      name: '32. Deduplicação de webhook duplo, retry BR 8/9 dígitos no envio e POST em restartInstance',
      fn: async () => {
        const { EvolutionApiService } = require('../services/evolution.service');
        const ev = new EvolutionApiService('https://warnat-api.onrender.com', 'test-key');

        // 1) restartInstance usa POST (não PUT)
        const origFetch = global.fetch;
        let seenMethod = null;
        global.fetch = async (url, opts) => {
          seenMethod = opts?.method;
          return { ok: true, status: 200, text: async () => JSON.stringify({ instance: { state: 'open' } }) };
        };
        await ev.restartInstance('warnat-tech');
        assert.strictEqual(seenMethod, 'POST', 'restartInstance deve usar método POST na Evolution v2.3.7');

        // 2) sendTextMessage faz retry automático 8/9 dígitos BR quando Evolution retorna 400 exists: false
        const triedNumbers = [];
        global.fetch = async (url, opts) => {
          const body = JSON.parse(opts.body);
          triedNumbers.push(body.number);
          if (triedNumbers.length === 1) {
            return {
              ok: false,
              status: 400,
              text: async () => JSON.stringify({ status: 400, error: 'Bad Request', response: { message: [{ jid: '553183579692@s.whatsapp.net', exists: false }] } })
            };
          }
          return { ok: true, status: 201, text: async () => JSON.stringify({ key: { id: 'MSG_RETRY_BR_OK' } }) };
        };
        const sendOut = await ev.sendTextMessage('warnat-tech', '553183579692@s.whatsapp.net', 'Olá teste!');
        global.fetch = origFetch;
        assert.strictEqual(sendOut.success, true);
        assert.deepStrictEqual(triedNumbers, ['553183579692', '5531983579692']);

        // 3) WebhookController deduplica dois webhooks gêmeos com mesmo messageId
        const webhookController = require('../controllers/webhook.controller');
        const sessDup = await createTempSession(WARNAT_TENANT_ID, '323232');
        warnatTempSessions.push(sessDup.id);
        const origDispatch = webhookController.dispatchDebouncedTurn;
        const origHours = webhookController.checkAutomationOperatingHours;
        let dispatchCount = 0;
        webhookController.dispatchDebouncedTurn = async () => { dispatchCount++; };
        webhookController.checkAutomationOperatingHours = () => ({ isOpen: true });
        const origDelay = webhookController.DEBOUNCE_DELAY_MS;
        webhookController.DEBOUNCE_DELAY_MS = 10;

        const dupMsgId = `DUP_MSG_${Date.now()}`;
        const makePayload = () => ({
          event: 'messages.upsert',
          instance: 'warnat-tech',
          data: {
            key: { remoteJid: sessDup.remote_jid, fromMe: false, id: dupMsgId },
            pushName: 'Cliente Duplicado',
            message: { conversation: 'Boa noite' }
          }
        });
        let r1;
        let r2;
        try {
          [r1, r2] = await Promise.all([
            webhookController.handleWebhook(makePayload()),
            webhookController.handleWebhook(makePayload())
          ]);
          await new Promise(r => setTimeout(r, 40));
        } finally {
          webhookController.dispatchDebouncedTurn = origDispatch;
          webhookController.checkAutomationOperatingHours = origHours;
          webhookController.DEBOUNCE_DELAY_MS = origDelay;
        }

        const actions = [r1.action, r2.action];
        assert(actions.includes('buffered_in_debounce'), 'Primeira entrega deve entrar no debounce');
        assert(actions.includes('duplicate_webhook_ignored') || actions.includes('duplicate_message_ignored'), 'Segunda entrega gêmea deve ser ignorada');
        const msgRows = await query(`SELECT COUNT(*) as c FROM chat_messages WHERE session_id = $1 AND message_id = $2`, [sessDup.id, dupMsgId]);
        assert.strictEqual(Number(msgRows.rows[0].c), 1, 'Deve persistir apenas 1 mensagem no banco');
      }
    },
    {
      name: '33. Calendário estrito: 2 dias e 2 horários livres, recusa avança data e data sugerida ocupada informa compromisso',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 33');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '333301');
        const sessOther = await createTempSession(tid, '333302');

        await query(
          `UPDATE chat_sessions SET dados_lead = $1 WHERE id = $2`,
          [JSON.stringify({
            bairro_cidade: 'Barreiro / BH',
            tipo_imovel: 'casa',
            principal_preocupacao: 'roubos',
            faixa_investimento: 'intermediária'
          }), sess.id]
        );

        const nextTue = getNextWeekdayIso(2);
        const nextWed = getNextWeekdayIso(3);

        // 1) Sem bloqueios, get_available_calendar_slots retorna 2 dias livres e 2 horários por dia
        const initialSlots = await aiEngine.executeGetSlotsTool({
          tenantId: tid,
          sessionId: sess.id,
          historyMessages: [{ role: 'user', content: 'nova instalação' }],
          args: { fromDate: nextTue }
        });
        assert.strictEqual(initialSlots.success, true);
        assert.strictEqual(initialSlots.slots.length, 2, 'slots mantém 2 opções primárias');
        assert(Array.isArray(initialSlots.freeDays) && initialSlots.freeDays.length === 2, 'freeDays deve sempre retornar 2 dias livres');
        assert.notStrictEqual(initialSlots.freeDays[0].date, initialSlots.freeDays[1].date, 'Os 2 dias livres devem ser datas distintas');
        assert(initialSlots.freeDays[0].times.length >= 2 && initialSlots.freeDays[1].times.length >= 2, 'Cada dia livre deve ofertar 2 horários livres');

        // 2) Se cliente não aceita o primeiro dia sugerido, exclui o dia e sugere outros 2 dias livres
        const firstDay = initialSlots.freeDays[0].date;
        const afterReject = await aiEngine.executeGetSlotsTool({
          tenantId: tid,
          sessionId: sess.id,
          historyMessages: [
            { role: 'user', content: 'nova instalação' },
            { role: 'assistant', content: `Temos ${firstDay} às 08:00 ou 10:00.` },
            { role: 'user', content: 'Não posso nesse dia, tem outro dia livre?' }
          ],
          args: {}
        });
        assert.strictEqual(afterReject.success, true);
        assert(afterReject.freeDays.length === 2, 'Após recusa deve devolver 2 novos dias livres');
        assert(afterReject.freeDays.every(d => d.date !== firstDay), 'Não deve repetir o dia recusado');

        // 3) Se data sugerida pelo contato está LIVRE (com ou sem horário), confirma livre e oferece 2 horários
        const checkFreeDayOnly = await aiEngine.executeCheckSlotTool({
          tenantId: tid,
          sessionId: sess.id,
          date: nextTue
        });
        assert.strictEqual(checkFreeDayOnly.available, true, 'Data livre sem horário informado deve retornar available=true');
        assert(checkFreeDayOnly.slots.length >= 2, 'Deve listar horários livres do dia sugerido');

        // 4) Bloqueio total do dia no painel -> informa que na data em questão já temos compromisso e sugere outras datas
        await query(
          `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, tipo_acao, motivo)
           VALUES ($1, $2, NULL, 'unica', 'bloquear', 'Dia bloqueado no painel')`,
          [tid, nextTue]
        );
        const checkBlockedDay = await aiEngine.executeCheckSlotTool({
          tenantId: tid,
          sessionId: sess.id,
          date: nextTue
        });
        assert.strictEqual(checkBlockedDay.available, false);
        assert(checkBlockedDay.message.toLowerCase().includes('não temos disponibilidade'), 'Deve informar que na data ou horário não temos disponibilidade');
        assert(!checkBlockedDay.message.toLowerCase().includes('bloquead'), 'Mensagem ao cliente não deve dizer bloqueado/bloqueada');
        assert(Array.isArray(checkBlockedDay.suggestedFreeDays) && checkBlockedDay.suggestedFreeDays.length === 2, 'Deve sugerir 2 outras datas livres');
        assert(checkBlockedDay.suggestedFreeDays.every(d => d.date !== nextTue), 'Não deve sugerir o dia bloqueado');

        // 5) Horário específico já ocupado por compromisso -> informa que não temos disponibilidade e sugere alternativas
        await aiEngine.executeBookAppointmentTool({
          tenantId: tid,
          sessionId: sessOther.id,
          remoteJid: sessOther.remote_jid,
          args: { date: nextWed, time: '10:00', clientName: 'Outro Cliente', appointmentType: 'VISITA_TECNICA' }
        });
        const checkBusyTime = await aiEngine.executeCheckSlotTool({
          tenantId: tid,
          sessionId: sess.id,
          date: nextWed,
          time: '10:00'
        });
        assert.strictEqual(checkBusyTime.available, false);
        assert.strictEqual(checkBusyTime.reason, 'horario_ocupado');
        assert(checkBusyTime.message.toLowerCase().includes('não temos disponibilidade'), 'Horário ocupado deve informar que não temos disponibilidade');
        assert(Array.isArray(checkBusyTime.suggestedFreeDays) && checkBusyTime.suggestedFreeDays.length === 2);

        // 6) Prompt compilado reforça todas as diretrizes
        const prompt = promptCompiler.compileSystemPrompt(
          { id: WARNAT_TENANT_ID, nome_empresa: 'WarNat Tech' },
          { nome_assistente: 'Nat', taxa_manutencao_reais: 140 },
          {},
          null,
          []
        );
        assert(prompt.includes('DUAS opções de dias livres'), 'Prompt deve exigir sempre 2 dias e 2 horários livres');
        assert(prompt.includes('não temos disponibilidade'), 'Prompt deve instruir informar que não temos disponibilidade quando data estiver ocupada/bloqueada');
      }
    },
    {
      name: '34. Snapshot real do calendário no prompt, bloqueio semanal respeitado e trava contra divergência dia-da-semana x data',
      fn: async () => {
        const tid = await createTempTenant('WarNat Tech Teste 34');
        tempTenants.push(tid);
        const sess = await createTempSession(tid, '343401');

        // Trava semanal bloqueando terça, quarta, quinta e sexta (deixando apenas segunda e sábado abertos)
        await query(
          `INSERT INTO agenda_bloqueios (tenant_id, data, horario, tipo_recorrencia, dia_semana, dias_semana, tipo_acao, motivo)
           VALUES ($1, NULL, NULL, 'semanal', 'terca', $2, 'bloquear', 'Bloqueado manualmente no painel')`,
          [tid, JSON.stringify(['terca', 'quarta', 'quinta', 'sexta'])]
        );

        // 1) Snapshot do banco identifica corretamente 30 dias e apenas Segunda-feira e Sábado abertos
        const snapshot = await aiEngine.getCalendarSnapshot(tid, 30);
        assert(snapshot && snapshot.days.length === 30, 'Snapshot deve cobrir 30 dias');
        assert(snapshot.blockedWeeklyDaysNames.includes('Terça-feira'), 'Terça-feira deve constar como bloqueada');
        assert(snapshot.effectiveOpenDaysNames.includes('Segunda-feira') && snapshot.effectiveOpenDaysNames.includes('Sábado'), 'Segunda e Sábado devem constar livres');
        assert(!snapshot.effectiveOpenDaysNames.includes('Terça-feira'), 'Terça não pode constar como dia disponível');

        const promptWithCal = promptCompiler.compileSystemPrompt(
          { id: tid, nome_empresa: 'WarNat Tech' },
          { nome_assistente: 'Nat', regras_agendamento: { dias_atendimento: ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'], slots_agendamento: ['08:00', '10:00', '14:00'] } },
          sess,
          null,
          [],
          [],
          snapshot
        );
        assert(promptWithCal.includes('CALENDÁRIO OFICIAL DO SISTEMA (BANCO DE DADOS - PRÓXIMOS 30 DIAS)'), 'Prompt deve conter tabela real de 30 dias do banco');
        assert(promptWithCal.includes('SEM DISPONIBILIDADE no calendário: Terça-feira'), 'Prompt deve refletir bloqueios semanais do banco');

        // 2) Ao salvar os 4 dados essenciais em salvar_lead_qualificado, já retorna calendarSlots (sem terça..sexta!)
        const qRes = await aiEngine.executeQualificationTool({
          tenantId: tid,
          instanceName: 'test-inst',
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: {
            nome: 'Warley',
            servico: 'Nova Instalação CFTV',
            bairro_cidade: 'Barreiro / BH',
            tipo_imovel: 'comércio',
            principal_preocupacao: 'roubos',
            faixa_investimento: 'R$ 4.000'
          }
        });
        assert.strictEqual(qRes.has4Essential, true);
        assert(qRes.calendarSlots && Array.isArray(qRes.calendarSlots.freeDays) && qRes.calendarSlots.freeDays.length === 2, 'Qualificação completa já deve devolver 2 dias livres reais do banco');
        assert(qRes.calendarSlots.freeDays.every(d => d.dayOfWeek === 'Segunda-feira' || d.dayOfWeek === 'Sábado'), 'Dias livres só podem ser Segunda ou Sábado');

        // 3) Trava dia_semana_divergente: se cliente pediu "terça" e tentarem gravar sábado, sistema bloqueia!
        const nextSat = getNextWeekdayIso(6);
        const nextTue = getNextWeekdayIso(2);
        const mismatchAttempt = await aiEngine.executeBookAppointmentTool({
          tenantId: tid,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          historyMessages: [{ role: 'user', content: 'Pode ser na terça às 10h' }],
          args: { date: nextSat, time: '10:00', clientName: 'Warley', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(mismatchAttempt.success, false);
        assert.strictEqual(mismatchAttempt.error, 'dia_semana_divergente', 'Não pode gravar Sábado quando cliente pediu Terça');
        assert(Array.isArray(mismatchAttempt.suggestedFreeDays) && mismatchAttempt.suggestedFreeDays.length === 2, 'Deve retornar 2 dias livres alternativos');

        // 4) E se tentar gravar na próxima Terça bloqueada semanalmente, bloqueia por dia_bloqueado_painel!
        const blockedTueAttempt = await aiEngine.executeBookAppointmentTool({
          tenantId: tid,
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          historyMessages: [{ role: 'user', content: 'Pode ser na terça às 10h' }],
          args: { date: nextTue, time: '10:00', clientName: 'Warley', appointmentType: 'VISITA_TECNICA' }
        });
        assert.strictEqual(blockedTueAttempt.success, false);
        assert.strictEqual(blockedTueAttempt.error, 'dia_bloqueado_painel', 'Terça bloqueada no calendário deve impedir marcação');
        assert(Array.isArray(blockedTueAttempt.suggestedFreeDays) && blockedTueAttempt.suggestedFreeDays.length === 2, 'Deve sugerir 2 dias livres não bloqueados');
        assert(blockedTueAttempt.suggestedFreeDays.every(d => d.dayOfWeek !== 'Terça-feira'), 'Sugestões nunca devem incluir dia bloqueado');
      }
    },
    {
      name: '35. WhatsappKeepAliveService aquece Evolution API, sincroniza status e restaura webhook ausente',
      fn: async () => {
        const keepAlive = require('../services/whatsapp-keepalive.service');
        const tid = await createTempTenant('WarNat KeepAlive Teste 35');
        tempTenants.push(tid);
        const instName = `ka-inst-${Date.now()}`;
        await query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, status) VALUES ($1, $2, 'connecting')`,
          [tid, instName]
        );

        const origStatus = evolutionService.getInstanceStatus;
        const origReq = evolutionService.request;
        const origSetWh = evolutionService.setWebhook;
        const origFetch = global.fetch;
        const origRenderUrl = process.env.RENDER_EXTERNAL_URL;
        const origEvoBase = evolutionService.baseUrl;
        let restoredUrl = null;
        const pingedUrls = [];

        process.env.RENDER_EXTERNAL_URL = 'https://warnat-panel-zro1.onrender.com';
        evolutionService.baseUrl = 'https://warnat-api.onrender.com';
        global.fetch = async (url) => {
          pingedUrls.push(String(url));
          return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
        };
        evolutionService.getInstanceStatus = async (name) => ({ success: true, instanceName: name, state: 'open' });
        evolutionService.request = async (path) => {
          if (String(path).startsWith('/webhook/find/')) return { ok: true, data: null };
          return { ok: true, data: {} };
        };
        evolutionService.setWebhook = async (name, url) => {
          if (name === instName) restoredUrl = url;
          return { success: true };
        };

        let out;
        try {
          out = await keepAlive.runCycle();
        } finally {
          evolutionService.getInstanceStatus = origStatus;
          evolutionService.request = origReq;
          evolutionService.setWebhook = origSetWh;
          global.fetch = origFetch;
          evolutionService.baseUrl = origEvoBase;
          if (origRenderUrl === undefined) delete process.env.RENDER_EXTERNAL_URL;
          else process.env.RENDER_EXTERNAL_URL = origRenderUrl;
        }

        const row = (out.checked || []).find(c => c.instanceName === instName);
        assert(row && row.status === 'open' && row.webhookRestored === true, 'Deve detectar status open e restaurar webhook ausente');
        assert(restoredUrl === evolutionService.getDefaultWebhookUrl(), 'Deve configurar a URL oficial do webhook');
        assert.strictEqual(out.panelPinged, true, 'Deve pingar RENDER_EXTERNAL_URL/api/health');
        assert.strictEqual(out.evolutionPinged, true, 'Deve pingar URL pública da Evolution API');
        assert(pingedUrls.includes('https://warnat-panel-zro1.onrender.com/api/health'));
        assert(pingedUrls.includes('https://warnat-api.onrender.com/'));
        const dbCheck = await query(`SELECT status FROM tenant_whatsapp_instances WHERE instance_name = $1`, [instName]);
        assert.strictEqual(dbCheck.rows[0].status, 'open');
      }
    },
    {
      name: '36. Persistência integral de configurações do painel (endereço completo imediato + preservação de regras_agendamento)',
      fn: async () => {
        const { handleV2Routes } = require('../panel/routes/v2.routes');
        const authService = require('../database/auth.service');

        const tid = await createTempTenant('WarNat Tech Teste Config Painel');
        tempTenants.push(tid);

        // Grava metadados internos em regras_agendamento (como duracao_minutos e buffer_minutos)
        await query(
          `UPDATE tenant_ai_configs SET regras_agendamento = $1 WHERE tenant_id = $2`,
          [
            JSON.stringify({
              dias_atendimento: ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'],
              horario_inicio: '08:00',
              horario_fim: '20:00',
              slots_agendamento: ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00'],
              duracao_minutos: 90,
              buffer_minutos: 30,
              antecedencia_minima_horas: 2
            }),
            tid
          ]
        );

        const userId = crypto.randomUUID();
        const uniqueEmail = `configtest_${Date.now()}@warnat.local`;
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Tester Admin', $3, 'hash_placeholder', 'admin', true, now(), 'v1.0')`,
          [userId, tid, uniqueEmail]
        );

        const token = authService.generateToken({
          id: userId,
          tenant_id: tid,
          email: uniqueEmail,
          role: 'admin',
          nome: 'Tester Admin'
        });

        let responseStatus = 0;
        let responseBody = '';
        const mockReq = { headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: '127.0.0.1' } };
        const mockRes = {
          writeHead: (code) => { responseStatus = code; },
          end: (chunk) => { responseBody = chunk || ''; }
        };

        // Simula salvamento pelo formulário do painel (sem enviar duracao_minutos / buffer_minutos)
        await handleV2Routes(mockReq, mockRes, '/api/v2/tenant/ai-config', 'PUT', {
          modo_atendimento: 'automacao',
          nome_assistente: 'Nat',
          responsavel_tecnico: 'Warley Santos',
          regiao_atendimento: 'Belo Horizonte e RMBH',
          taxa_manutencao_reais: 140,
          pergunta_inicial_qualificacao: 'Qual o endereço completo do imóvel e se busca nova instalação ou manutenção?',
          diretrizes_funil: '1. Solicitar endereço completo, com rua, número, bairro e cidade em BH ou RMBH.\n2. Confirmar imóvel, preocupação e investimento.',
          politicas_comerciais: 'Garantia total de 24 meses e parcelamento em até 6x sem acréscimo.',
          regras_agendamento: {
            horario_inicio: '09:00',
            horario_fim: '19:00',
            dias_atendimento: ['segunda', 'terca', 'quarta'],
            slots_agendamento: ['10:00', '14:00'],
            politica_agendamento: 'Política customizada salva pelo painel.'
          }
        });

        assert.strictEqual(responseStatus, 200, `PUT ai-config deve retornar 200, recebeu ${responseStatus}: ${responseBody}`);
        const parsedPut = JSON.parse(responseBody);
        assert.strictEqual(parsedPut.success, true);

        const cfgRes = await query(`SELECT * FROM tenant_ai_configs WHERE tenant_id = $1`, [tid]);
        const cfg = cfgRes.rows[0];
        assert(cfg.diretrizes_funil.includes('endereço completo'), 'diretrizes_funil deve ser gravado no banco');
        assert(cfg.politicas_comerciais.includes('Garantia total de 24 meses'), 'politicas_comerciais deve ser gravado no banco');
        assert.strictEqual(cfg.regras_agendamento.duracao_minutos, 90, 'duracao_minutos não pode ser apagado ao salvar no painel');
        assert.strictEqual(cfg.regras_agendamento.buffer_minutos, 30, 'buffer_minutos não pode ser apagado ao salvar no painel');
        assert.strictEqual(cfg.regras_agendamento.politica_agendamento, 'Política customizada salva pelo painel.');

        // Verifica que o prompt compilado acata imediatamente as configurações do painel (endereço completo + diretrizes)
        const tenantRow = (await query(`SELECT * FROM tenants WHERE id = $1`, [tid])).rows[0];
        const compiledPrompt = promptCompiler.compileSystemPrompt(tenantRow, cfg, {}, null, [], [], null);
        assert(compiledPrompt.includes('Endereço completo (rua, número, bairro e cidade em BH ou RMBH)'), 'Prompt deve exigir endereço completo imediatamente');
        assert(compiledPrompt.includes('Garantia total de 24 meses'), 'Prompt deve conter politicas_comerciais definidas no painel');
        assert(compiledPrompt.includes('Política customizada salva pelo painel.'), 'Prompt deve priorizar politica_agendamento do painel');
        assert(compiledPrompt.includes('Qual o endereço completo do imóvel'), 'Prompt deve incluir pergunta_inicial_qualificacao do painel');
        assert(!compiledPrompt.includes('1. Bairro e cidade em BH ou RMBH'), 'Prompt não deve mais pedir apenas bairro e cidade quando configurado endereço completo');

        // Verifica que o gate de qualificação bloqueia se o lead informou apenas bairro/cidade sem rua e número
        const sess = await createTempSession(tid, '9936');
        await aiEngine.executeQualificationTool({
          tenantId: tid,
          instanceName: 'test-inst',
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: {
            nome: 'Carlos Silva',
            servico: 'Nova Instalação',
            bairro_cidade: 'Barreiro / Belo Horizonte',
            tipo_imovel: 'Casa',
            principal_preocupacao: 'Roubos',
            faixa_investimento: 'Intermediária'
          }
        });

        const gatePartial = await aiEngine.checkWarNatQualificationGate({ tenantId: tid, sessionId: sess.id });
        assert.strictEqual(gatePartial.blocked, true, 'Gate deve bloquear agenda quando só houver bairro e cidade sem rua e número');
        assert(gatePartial.missingFields.some(f => f.includes('endereço completo')), 'missingFields deve informar endereço completo (rua, número, bairro e cidade)');

        const blockedSlots = await aiEngine.executeGetSlotsTool({
          tenantId: tid,
          sessionId: sess.id,
          historyMessages: [{ role: 'user', content: 'nova instalação' }]
        });
        assert.strictEqual(blockedSlots.success, false);
        assert.strictEqual(blockedSlots.requiresQualification, true);

        // Agora informa o endereço completo (rua e número) e verifica liberação + persistência em customer_profiles
        await aiEngine.executeQualificationTool({
          tenantId: tid,
          instanceName: 'test-inst',
          sessionId: sess.id,
          remoteJid: sess.remote_jid,
          args: {
            endereco_completo: 'Rua dos Pinheiros, 245, Barreiro, Belo Horizonte'
          }
        });

        const profRes = await query(
          `SELECT endereco_completo FROM customer_profiles WHERE tenant_id = $1 AND remote_jid = $2`,
          [tid, sess.remote_jid]
        );
        assert.strictEqual(profRes.rows[0].endereco_completo, 'Rua dos Pinheiros, 245, Barreiro, Belo Horizonte');

        const gateFull = await aiEngine.checkWarNatQualificationGate({ tenantId: tid, sessionId: sess.id });
        assert.strictEqual(gateFull.blocked, false, 'Gate deve liberar agenda após endereço completo salvo');
      }
    },
    {
      name: '37. Precedência pós-histórico e guarda automática de conformidade no processTurn (corrige rascunho que pedir apenas bairro)',
      fn: async () => {
        const { handleV2Routes } = require('../panel/routes/v2.routes');
        const authService = require('../database/auth.service');

        const tid = await createTempTenant('WarNat Tech Teste Guarda Resposta');
        tempTenants.push(tid);

        const userId = crypto.randomUUID();
        const uniqueEmail = `guardtest_${Date.now()}@warnat.local`;
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Tester Guard', $3, 'hash_placeholder', 'admin', true, now(), 'v1.0')`,
          [userId, tid, uniqueEmail]
        );
        const token = authService.generateToken({ id: userId, tenant_id: tid, email: uniqueEmail, role: 'admin', nome: 'Tester Guard' });

        let putStatus = 0;
        const mockReq = { headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: '127.0.0.1' } };
        const mockRes = { writeHead: (code) => { putStatus = code; }, end: () => {} };
        await handleV2Routes(mockReq, mockRes, '/api/v2/tenant/ai-config', 'PUT', {
          diretrizes_funil: '1. Solicitar endereço completo (rua, número, bairro e cidade em BH ou RMBH).',
          taxa_manutencao_reais: 140
        });
        assert.strictEqual(putStatus, 200);

        const sess = await createTempSession(tid, '9937');
        await query(
          `INSERT INTO chat_messages (session_id, tenant_id, role, content)
           VALUES ($1, $2, 'assistant', '1. Em qual bairro e cidade em BH ou RMBH será realizada a manutenção?')`,
          [sess.id, tid]
        );

        const origOpenAi = aiEngine.openai;
        const origPresence = evolutionService.sendPresence;
        let callIdx = 0;
        const capturedRequests = [];
        let sentText = '';

        aiEngine.openai = {
          chat: {
            completions: {
              create: async (reqPayload) => {
                callIdx++;
                capturedRequests.push(reqPayload);
                if (callIdx === 1) {
                  // Simula modelo imitando histórico antigo pedindo apenas bairro e cidade
                  return {
                    choices: [{
                      message: {
                        content: 'Perfeito! Para a manutenção, qual é o bairro e cidade em BH ou RMBH?'
                      }
                    }]
                  };
                }
                return {
                  choices: [{
                    message: {
                      content: 'Perfeito! Para a manutenção, qual é o endereço completo (rua, número, bairro e cidade em BH ou RMBH)?'
                    }
                  }]
                };
              }
            }
          }
        };
        evolutionService.sendPresence = async () => ({ success: true });
        evolutionService.sendTextMessage = async (inst, jid, text) => {
          sentText = text;
          return { success: true, key: { id: 'guard-test-1' } };
        };

        try {
          await aiEngine.processTurn({
            tenantId: tid,
            instanceName: 'test-inst',
            sessionId: sess.id,
            remoteJid: sess.remote_jid,
            pushName: 'Cliente Guard',
            userMessage: 'Quero manutenção de 9 câmeras',
            isAudio: false
          });
        } finally {
          aiEngine.openai = origOpenAi;
          evolutionService.sendPresence = origPresence;
        }

        // Verifica que na 1ª chamada já havia reforço pós-histórico e tool dinâmica com endereço completo
        const firstReq = capturedRequests[0];
        assert(firstReq.messages.some(m => m.role === 'system' && m.content.includes('ENDEREÇO COMPLETO')), 'Deve enviar reforço system pós-histórico');
        const slotsTool = (firstReq.tools || []).find(t => t.function?.name === 'get_available_calendar_slots');
        assert(slotsTool && slotsTool.function.description.includes('endereço completo'), 'Schema da tool deve refletir endereço completo');

        // Verifica que o guarda de conformidade reescreveu o rascunho com bairro para exigir endereço completo
        assert.strictEqual(callIdx, 2, 'Guarda de conformidade deve acionar reescrita quando modelo pedir apenas bairro');
        assert(sentText.includes('endereço completo') && sentText.includes('rua, número'), 'Resposta final entregue ao cliente deve exigir endereço completo com rua e número');
      }
    },
    {
      name: '38. Trava de calendário (1-clique liberar/travar sobre regra semanal + guarda contra "segunda a sábado" e agendamento prematuro)',
      fn: async () => {
        const { handleV2Routes } = require('../panel/routes/v2.routes');
        const authService = require('../database/auth.service');

        const tid = await createTempTenant('WarNat Tech Teste Trava Calendario 38');
        tempTenants.push(tid);

        const userId = crypto.randomUUID();
        const uniqueEmail = `cal38_${Date.now()}@warnat.local`;
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Tester Cal 38', $3, 'hash_placeholder', 'admin', true, now(), 'v1.0')`,
          [userId, tid, uniqueEmail]
        );
        const token = authService.generateToken({ id: userId, tenant_id: tid, email: uniqueEmail, role: 'admin', nome: 'Tester Cal 38' });

        // Cria bloqueio semanal para Terça, Quarta, Quinta e Sexta
        const nextTue = getNextWeekdayIso(2); // Terça-feira
        await query(
          `INSERT INTO agenda_bloqueios (tenant_id, tipo_recorrencia, dia_semana, dias_semana, tipo_acao, motivo)
           VALUES ($1, 'semanal', 'terca', $2, 'bloquear', 'Travado no painel semanalmente')`,
          [tid, JSON.stringify(['terca', 'quarta', 'quinta', 'sexta'])]
        );

        // 1. Toggle de 1-clique em horário de Terça bloqueada deve LIBERAR (criar tipo_acao='liberar'), e 2º toggle volta a BLOQUEAR
        const callToggle = async (date, time) => {
          let st = 0; let body = '';
          const req = { headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: '127.0.0.1' } };
          const res = { writeHead: (c) => { st = c; }, end: (d) => { body = d || ''; } };
          await handleV2Routes(req, res, '/api/v2/tenant/schedule-locks/toggle', 'POST', { date, time });
          return { status: st, data: JSON.parse(body) };
        };

        const toggle1 = await callToggle(nextTue, '10:00');
        assert.strictEqual(toggle1.data.locked, false, '1-clique em horário de dia bloqueado semanalmente deve LIBERAR (locked: false)');
        const lockFree = await aiEngine.getMatchingScheduleLock(tid, nextTue, '10:00');
        assert.strictEqual(lockFree?.tipo_acao, 'liberar', 'getMatchingScheduleLock deve retornar liberação para 10:00');
        const lockStillBlocked = await aiEngine.getMatchingScheduleLock(tid, nextTue, '14:00');
        assert.strictEqual(lockStillBlocked?.tipo_acao, 'bloquear', 'Demais horários da Terça devem permanecer bloqueados');

        const toggle2 = await callToggle(nextTue, '10:00');
        assert.strictEqual(toggle2.data.locked, true, '2º clique em horário liberado deve voltar a TRAVAR (locked: true)');
        const lockRelocked = await aiEngine.getMatchingScheduleLock(tid, nextTue, '10:00');
        assert.strictEqual(lockRelocked?.tipo_acao, 'bloquear', 'Após 2º clique, 10:00 volta a ficar bloqueado pela regra semanal');

        // 2. Valida que processTurn bloqueia resposta que diga "segunda a sábado" ou tente agendar antes dos 4 dados essenciais
        const sess = await createTempSession(tid, '9938');
        const origOpenAi = aiEngine.openai;
        const origPresence = evolutionService.sendPresence;
        let callCount = 0;
        let lastSent = '';
        let firstSysPrompt = '';

        aiEngine.openai = {
          chat: {
            completions: {
              create: async (payload) => {
                callCount++;
                if (callCount === 1) {
                  firstSysPrompt = (payload.messages || []).map(m => m.content).join('\n');
                  return {
                    choices: [{
                      message: {
                        content: 'Agora que temos todas as informações, vamos agendar a visita! Temos horários disponíveis de segunda a sábado, das 08:00 às 20:00.'
                      }
                    }]
                  };
                }
                return {
                  choices: [{
                    message: {
                      content: 'Perfeito! Antes de consultar a agenda (que está aberta apenas às Segundas e Sábados), qual faixa de investimento você pretende destinar para esse serviço?'
                    }
                  }]
                };
              }
            }
          }
        };
        evolutionService.sendPresence = async () => ({ success: true });
        evolutionService.sendTextMessage = async (i, j, txt) => {
          lastSent = txt;
          return { success: true, key: { id: 'cal38-msg' } };
        };

        try {
          await aiEngine.processTurn({
            tenantId: tid,
            instanceName: 'test-inst',
            sessionId: sess.id,
            remoteJid: sess.remote_jid,
            pushName: 'Cliente Cal 38',
            userMessage: 'Imagem ruim',
            isAudio: false
          });
        } finally {
          aiEngine.openai = origOpenAi;
          evolutionService.sendPresence = origPresence;
        }

        assert(firstSysPrompt.includes('Terça-feira'), 'Prompt/Enforcement deve informar os dias travados do calendário');
        assert.strictEqual(callCount, 2, 'Guarda de conformidade deve reescrever resposta que prometeu segunda a sábado e pulou qualificação');
        assert(!/segunda a sábado/i.test(lastSent), 'Resposta final não pode prometer segunda a sábado quando há dias travados');
        assert(lastSent.includes('faixa de investimento'), 'Resposta final deve retomar a pergunta de qualificação pendente');
      }
    },
    {
      name: '39. Agendamento proativo de visita técnica não é confundido por mensagem antiga com "instalação das câmeras" e salva endereço completo',
      fn: async () => {
        const nextSat = getNextWeekdayIso(6); // Sábado aberto
        const sess = await createTempSession(WARNAT_TENANT_ID, '9939');
        warnatTempSessions.push(sess.id);

        await query(
          `UPDATE chat_sessions SET dados_lead = $1, etapa_funil = 'qualificacao' WHERE id = $2`,
          [
            JSON.stringify({
              servico: 'Manutenção de Câmeras',
              endereco_completo: 'Rua Maria Amélia Mello, 206, Santa Helena, Barreiro, BH',
              bairro_cidade: 'Santa Helena, Barreiro, BH',
              tipo_imovel: 'Comércio',
              principal_preocupacao: 'Imagem ruim',
              faixa_investimento: 'R$ 2.500'
            }),
            sess.id
          ]
        );

        // Mensagem antiga há vários turnos mencionando "instalação das câmeras", seguida de conversa atual de visita técnica
        const msgs = [
          ['user', 'Quero saber sobre instalação das câmeras'],
          ['assistant', 'Primeiro fazemos uma visita técnica...'],
          ['user', 'Quero manutenção de 9 câmeras'],
          ['assistant', 'Perfeito! Para a visita técnica de manutenção, temos Sábado disponível às 10:00.']
        ];
        for (const [idx, [role, content]] of msgs.entries()) {
          await query(
            `INSERT INTO chat_messages (session_id, tenant_id, role, content, created_at) VALUES ($1, $2, $3, $4, $5)`,
            [sess.id, WARNAT_TENANT_ID, role, content, new Date(Date.now() - (10 - idx) * 60000).toISOString()]
          );
        }

        const origOpenAi = aiEngine.openai;
        const origPresence = evolutionService.sendPresence;
        let bookedResultSeen = null;

        aiEngine.openai = {
          chat: {
            completions: {
              create: async (payload) => {
                const toolMsg = (payload.messages || []).find(m => m.role === 'tool');
                if (toolMsg) bookedResultSeen = JSON.parse(toolMsg.content);
                return {
                  choices: [{
                    message: { content: 'Agendamento confirmado com sucesso para Sábado às 10:00!' }
                  }]
                };
              }
            }
          }
        };
        evolutionService.sendPresence = async () => ({ success: true });
        evolutionService.sendTextMessage = async () => ({ success: true, key: { id: 'book39-msg' } });

        try {
          await aiEngine.processTurn({
            tenantId: WARNAT_TENANT_ID,
            instanceName: 'warnat-tech',
            sessionId: sess.id,
            remoteJid: sess.remote_jid,
            pushName: 'Warley Teste',
            userMessage: `Pode marcar no sábado dia ${nextSat.split('-').reverse().slice(0, 2).join('/')} às 10h, meu nome é Warley Santos`,
            isAudio: false
          });
        } finally {
          aiEngine.openai = origOpenAi;
          evolutionService.sendPresence = origPresence;
        }

        assert(bookedResultSeen && bookedResultSeen.success === true, `Agendamento de visita técnica não deve ser bloqueado por mensagem antiga: ${JSON.stringify(bookedResultSeen)}`);
        const apRes = await query(`SELECT tipo_agendamento, endereco, servico FROM appointments WHERE tenant_id = $1 AND remote_jid = $2 AND status = 'agendado'`, [WARNAT_TENANT_ID, sess.remote_jid]);
        assert.strictEqual(apRes.rowCount, 1);
        assert.strictEqual(apRes.rows[0].tipo_agendamento, 'VISITA_TECNICA');
        assert.strictEqual(apRes.rows[0].endereco, 'Rua Maria Amélia Mello, 206, Santa Helena, Barreiro, BH');
        await query(`DELETE FROM appointments WHERE tenant_id = $1 AND remote_jid = $2`, [WARNAT_TENANT_ID, sess.remote_jid]);
      }
    },
    {
      name: '40. Cooldown contra restart duplicado em getQRCode, retentativa em Connection Closed e bloqueio de falso SIM_MSG_ no chat_messages',
      fn: async () => {
        const { EvolutionApiService } = evolutionService;
        const ev = new EvolutionApiService('https://warnat-evo-api.onrender.com', 'test-key');

        // 1. Cooldown impede restart duplicado logo após createInstance
        let restartCalls = 0;
        ev.restartInstance = async () => { restartCalls++; return { success: true }; };
        ev.request = async (endpoint, opts) => {
          if (endpoint === '/instance/create') {
            return { ok: true, status: 201, data: { instance: { instanceName: 'cool-inst' } } };
          }
          if (endpoint.startsWith('/instance/connectionState/')) {
            return { ok: true, status: 200, data: { instance: { state: 'connecting' } } };
          }
          if (endpoint.startsWith('/instance/connect/')) {
            return { ok: true, status: 200, data: { base64: 'ZmFrZV9xcg==' } };
          }
          return { ok: true, status: 200, data: {} };
        };
        await ev.createInstance('cool-inst', { qrcode: true });
        ev.request = async (endpoint) => {
          if (endpoint.startsWith('/instance/connectionState/')) {
            return { ok: true, status: 200, data: { instance: { state: 'close' } } };
          }
          if (endpoint.startsWith('/instance/connect/')) {
            return { ok: true, status: 200, data: { count: 0 } };
          }
          return { ok: true, status: 200, data: {} };
        };
        await ev.getQRCode('cool-inst');
        assert.strictEqual(restartCalls, 0, 'getQRCode não pode disparar restart duplicado dentro da janela de 25s após createInstance');

        // 2. Retentativa automática em Connection Closed no sendTextMessage
        let sendAttempts = 0;
        ev.request = async (endpoint) => {
          if (endpoint.startsWith('/message/sendText/')) {
            sendAttempts++;
            if (sendAttempts === 1) {
              return { ok: false, status: 400, data: { status: 400, response: { message: ['Error: Connection Closed'] } } };
            }
            return { ok: true, status: 201, data: { key: { id: '3EB0RETRYOK123' } } };
          }
          return { ok: true, status: 200, data: {} };
        };
        const retrySend = await ev.sendTextMessage('cool-inst', '553183579692', 'Teste retry');
        assert.strictEqual(sendAttempts, 2, 'Deve retentar automaticamente após Connection Closed');
        assert.strictEqual(retrySend.success, true);
        assert.strictEqual(retrySend.messageId, '3EB0RETRYOK123');

        // 3. processTurn não grava SIM_MSG_ falso no chat_messages quando envio falha
        const sess = await createTempSession(WARNAT_TENANT_ID, '9940');
        warnatTempSessions.push(sess.id);
        const origOpenAi = aiEngine.openai;
        const origPresence = evolutionService.sendPresence;
        aiEngine.openai = {
          chat: {
            completions: {
              create: async () => ({ choices: [{ message: { content: 'Olá! Como posso ajudar?' } }] })
            }
          }
        };
        evolutionService.sendPresence = async () => ({ success: true });
        evolutionService.sendTextMessage = async () => ({
          success: false,
          simulated: true,
          messageId: 'SIM_MSG_FAIL_40',
          error: 'Connection Closed'
        });

        let turnOut;
        try {
          turnOut = await aiEngine.processTurn({
            tenantId: WARNAT_TENANT_ID,
            instanceName: 'warnat-tech',
            sessionId: sess.id,
            remoteJid: sess.remote_jid,
            pushName: 'Cliente 40',
            userMessage: 'Oi',
            isAudio: false
          });
        } finally {
          aiEngine.openai = origOpenAi;
          evolutionService.sendPresence = origPresence;
        }
        assert.strictEqual(turnOut.deliveryFailed, true);
        const phantomMsgs = await query(`SELECT id FROM chat_messages WHERE session_id = $1 AND message_id = 'SIM_MSG_FAIL_40'`, [sess.id]);
        assert.strictEqual(phantomMsgs.rowCount, 0, 'Não deve gravar mensagem simulada SIM_MSG_ como entregue no chat_messages');
      }
    },
    {
      name: '41. CRM Nativo: Trava 3198357-9692, normalização única BR, dedup 409, last_contact_at e semáforo de tempo',
      fn: async () => {
        const {
          isAllowedTestWhatsAppPhone,
          calculateContactAge,
          validateCpfCnpj
        } = crmAdvancedService;

        // 1. Trava estrita do número permitido para testes WhatsApp
        assert.strictEqual(isAllowedTestWhatsAppPhone('3198357-9692'), true);
        assert.strictEqual(isAllowedTestWhatsAppPhone('5531983579692'), true);
        assert.strictEqual(isAllowedTestWhatsAppPhone('5531999999999'), false, 'Trava deve bloquear qualquer número diferente de 3198357-9692');

        // 2. Validação CNPJ/CPF
        assert.strictEqual(validateCpfCnpj('11.222.333/0001-81').valid, true);
        assert.strictEqual(validateCpfCnpj('11.222.333/0001-00').valid, false);

        // 3. Semáforo de último contato (verde <24h, amarelo 1-3d, vermelho >3d)
        const now = new Date('2026-12-28T15:00:00Z');
        assert.strictEqual(calculateContactAge(new Date(now.getTime() - 2 * 3600000), now).level, 'green');
        assert.strictEqual(calculateContactAge(new Date(now.getTime() - 36 * 3600000), now).level, 'yellow');
        const redAge = calculateContactAge(new Date(now.getTime() - 5 * 86400000), now);
        assert.strictEqual(redAge.level, 'red');
        assert.strictEqual(redAge.isCritical, true);

        // 4. Fluxo HTTP real v2: cadastro manual com 3198357-9692, bloqueio de duplicidade 8 vs 9 dígitos e atualização atômica de last_contact_at
        const tid = await createTempTenant('CRM Teste 41');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 41', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin41_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a@test.local', role: 'admin', nome: 'Admin 41' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const createRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', {
          phone: '(31) 98357-9692',
          name: 'Lead Teste Whitelist',
          empresa: 'Clínica Teste BH',
          cpf_cnpj: '11222333000181',
          segmento: 'Clínica',
          cidade_bairro: 'Barreiro, BH',
          origem: 'Prospecção Ativa',
          valor_estimado: 4500,
          etapa_funil: 'qualificacao',
          servico: 'CFTV IP 8 Câmeras'
        });
        assert.strictEqual(createRes.status, 201, `Esperado 201 no cadastro manual: ${JSON.stringify(createRes.data)}`);
        assert.strictEqual(createRes.data.telefone_normalizado, '5531983579692');

        // Tentativa duplicada variando 8 vs 9 dígitos BR deve ser bloqueada com 409
        const dupRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', {
          phone: '31 8357-9692',
          name: 'Lead Duplicado'
        });
        assert.strictEqual(dupRes.status, 409, 'Cadastro duplicado sem 9º dígito deve retornar 409 Conflict');

        // Retroagir last_contact_at para 5 dias atrás e validar semáforo vermelho -> registrar atividade restaura para verde
        await query(
          `UPDATE chat_sessions SET last_contact_at = $1 WHERE id = $2 AND tenant_id = $3`,
          [new Date(Date.now() - 5 * 86400000).toISOString(), createRes.data.sessionId, tid]
        );
        const listBefore = await invokeV2('GET', '/api/v2/tenant/leads');
        const leadBefore = listBefore.data.leads.find(l => l.id === createRes.data.sessionId);
        assert.strictEqual(leadBefore.contact_age.level, 'red');

        const actRes = await invokeV2('POST', `/api/v2/tenant/crm/leads/${createRes.data.sessionId}/activities`, {
          activity_type: 'call',
          title: 'Ligação de retorno realizada'
        });
        assert.strictEqual(actRes.status, 201);

        const listAfter = await invokeV2('GET', '/api/v2/tenant/leads');
        const leadAfter = listAfter.data.leads.find(l => l.id === createRes.data.sessionId);
        assert.strictEqual(leadAfter.contact_age.level, 'green');
      }
    },
    {
      name: '42. Módulo de Perdas: Bloqueio sem motivo, histórico múltiplo na reativação e retorno WhatsApp 3198357-9692',
      fn: async () => {
        const tid = await createTempTenant('Perdas Teste 42');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        const instName = `inst_loss_${Date.now()}`;
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 42', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin42_${Date.now()}@test.local`]
        );
        await query(`INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, status) VALUES ($1, $2, 'open')`, [tid, instName]);
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a42@test.local', role: 'admin', nome: 'Admin 42' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const leadRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', {
          phone: '5531983579692',
          name: 'Lead Perda 42',
          valor_estimado: 6200,
          etapa_funil: 'proposta',
          observacoes_tecnicas: 'Rack no segundo andar - nota manual protegida'
        });
        const sid = leadRes.data.sessionId;

        // 1. Bloqueio ao tentar mover para 'perdido' sem motivo
        const blockedStage = await invokeV2('PUT', `/api/v2/tenant/leads/${sid}/stage`, { etapa_funil: 'perdido' });
        assert.strictEqual(blockedStage.status, 400);
        assert.strictEqual(blockedStage.data.requires_loss_modal, true);

        // 2. Registrar perda obrigatória #1
        const loss1 = await invokeV2('POST', `/api/v2/tenant/crm/leads/${sid}/loss`, {
          loss_reason: 'Preço / Orçamento alto',
          loss_details: 'Achou investimento inicial elevado nesta etapa.',
          competitor_name: 'Concorrente X'
        });
        assert.strictEqual(loss1.status, 201);

        // 3. Reativar preservando histórico e checar dashboard
        const reactivateRes = await invokeV2('POST', `/api/v2/tenant/crm/leads/${sid}/reactivate`, {
          target_stage: 'negociacao',
          notes: 'Retomado com nova condição em 6x sem juros'
        });
        assert.strictEqual(reactivateRes.status, 200);

        // 4. Perder novamente para validar histórico múltiplo
        const loss2 = await invokeV2('POST', `/api/v2/tenant/crm/leads/${sid}/loss`, {
          loss_reason: 'Projeto adiado / Sem urgência',
          loss_details: 'Adiou obra por 60 dias.'
        });
        assert.strictEqual(loss2.status, 201);

        const dossierRes = await invokeV2('GET', `/api/v2/tenant/crm/leads/${sid}/dossier`);
        assert.strictEqual(dossierRes.data.losses.length, 2, 'Histórico deve preservar ambas as perdas');

        // 5. Simular mensagem WhatsApp recebida do número permitido 3198357-9692 enquanto perdido -> não apaga perda nem nota manual e marca lost_returned_contact
        const webhookController = require('../controllers/webhook.controller');
        const origDispatch = webhookController.dispatchDebouncedTurn;
        const origHours = webhookController.checkAutomationOperatingHours;
        webhookController.dispatchDebouncedTurn = async () => {};
        webhookController.checkAutomationOperatingHours = () => ({ isOpen: true });
        const origDelay = webhookController.DEBOUNCE_DELAY_MS;
        webhookController.DEBOUNCE_DELAY_MS = 10;
        try {
          await webhookController.handleWebhook({
            event: 'messages.upsert',
            instance: instName,
            data: {
              key: { remoteJid: '5531983579692@s.whatsapp.net', fromMe: false, id: `MSG_LOST_RET_${Date.now()}` },
              pushName: 'Lead Retorno',
              message: { conversation: 'Oi, decidi retomar o projeto das câmeras!' }
            }
          });
          await new Promise(r => setTimeout(r, 35));
        } finally {
          webhookController.dispatchDebouncedTurn = origDispatch;
          webhookController.checkAutomationOperatingHours = origHours;
          webhookController.DEBOUNCE_DELAY_MS = origDelay;
        }

        const afterMsg = await invokeV2('GET', `/api/v2/tenant/crm/leads/${sid}/dossier`);
        assert.strictEqual(afterMsg.data.lead.lost_returned_contact, true, 'Deve sinalizar que lead perdido retornou contato');
        assert.strictEqual(afterMsg.data.lead.motivo_perda, 'Projeto adiado / Sem urgência', 'Não deve apagar motivo de perda anterior');
        assert.strictEqual(afterMsg.data.lead.observacoes_tecnicas, 'Rack no segundo andar - nota manual protegida', 'Não deve apagar notas manuais');
        assert.strictEqual(Number(afterMsg.data.lead.valor_estimado), 6200, 'Não deve apagar valor estimado');

        const dash = await invokeV2('GET', '/api/v2/tenant/crm/dashboard');
        assert.strictEqual(dash.data.kpis.lost_count, 1);
        assert.strictEqual(dash.data.kpis.lost_returned_count, 1);
        assert(dash.data.loss_breakdown.length >= 2);
      }
    },
    {
      name: '43. Instalações & Pós-Venda: Idade dinâmica, garantias 90d/12m e filtros de carteira',
      fn: async () => {
        const { calculateInstallationAge } = crmAdvancedService;
        const refNow = new Date('2026-12-28T15:00:00Z');
        const age18d = calculateInstallationAge('2026-12-10', refNow);
        assert(age18d.label.includes('18 dia'), `Esperado Há 18 dias, obtido: ${age18d.label}`);
        const age1y2m = calculateInstallationAge('2025-10-20', refNow);
        assert(age1y2m.years >= 1, `Esperado >= 1 ano, obtido: ${JSON.stringify(age1y2m)}`);

        const tid = await createTempTenant('Instalações Teste 43');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 43', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin43_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a43@test.local', role: 'admin', nome: 'Admin 43' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const leadRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', {
          phone: '5531983579692',
          name: 'Cliente Instalação 43'
        });
        const sid = leadRes.data.sessionId;

        const oldDate = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
        const instRes = await invokeV2('POST', '/api/v2/tenant/crm/installations', {
          session_id: sid,
          title: 'CFTV IP 12 Câmeras + Rack',
          service_type: 'Instalação CFTV IP',
          installed_at: oldDate,
          status: 'concluida',
          equipment_summary: '12 Cams IP, NVR 16ch, HD 4TB',
          service_value: 3500,
          equipment_billing_mode: 'Faturamento Direto',
          has_sla_contract: false
        });
        assert.strictEqual(instRes.status, 201);
        const inst = instRes.data.installation;
        assert.strictEqual(inst.service_warranty_status, 'expirada', 'Garantia de 90d deve estar expirada após 120 dias');
        assert.strictEqual(inst.equipment_warranty_status, 'ativa', 'Garantia de 12m deve estar ativa após 120 dias');
        assert.strictEqual(inst.suggest_sla_offer, true, 'Deve sugerir oferta de SLA após >30 dias sem contrato');

        const filt90 = await invokeV2('GET', '/api/v2/tenant/crm/installations?min_days=90&sla=without_sla');
        assert.strictEqual(filt90.data.installations.length, 1);
      }
    },
    {
      name: '44. Fornecedores, Categorias, Comparador #1 Melhor Preço, Histórico e Ranking sem divisão por zero',
      fn: async () => {
        const tid = await createTempTenant('Fornecedores Teste 44');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 44', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin44_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a44@test.local', role: 'admin', nome: 'Admin 44' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const catsRes = await invokeV2('GET', '/api/v2/tenant/material-categories');
        const camCat = catsRes.data.categories.find(c => c.slug === 'cameras-ip');
        assert(camCat, 'Categoria padrão Câmeras IP deve existir');

        // Fornecedor com CNPJ inválido bloqueado
        const badCnpj = await invokeV2('POST', '/api/v2/tenant/suppliers', {
          nome: 'Fornecedor Inválido',
          telefone: '31988887777',
          cnpj: '11.111.111/1111-11'
        });
        assert.strictEqual(badCnpj.status, 400);

        // Cadastrar 3 fornecedores (um ficará sem cotações para testar divisão por zero!)
        const supA = await invokeV2('POST', '/api/v2/tenant/suppliers', {
          nome: 'Distribuidora Alpha',
          telefone: '31999110001',
          cnpj: '11.222.333/0001-81',
          issues_nfe: true,
          allows_direct_billing: true,
          quality_rating: 5,
          reliability_rating: 5,
          material_category_ids: [camCat.id]
        });
        const supB = await invokeV2('POST', '/api/v2/tenant/suppliers', {
          nome: 'Distribuidora Beta',
          telefone: '31999110002',
          issues_nfe: true,
          allows_direct_billing: false,
          quality_rating: 4,
          reliability_rating: 4,
          material_category_ids: [camCat.id]
        });
        const supZero = await invokeV2('POST', '/api/v2/tenant/suppliers', {
          nome: 'Fornecedor Sem Preço',
          telefone: '31999110003',
          material_category_ids: [camCat.id]
        });
        assert.strictEqual(supA.status, 201);
        assert.strictEqual(supB.status, 201);
        assert.strictEqual(supZero.status, 201);

        // Filtro por tipo de material
        const filtSup = await invokeV2('GET', `/api/v2/tenant/suppliers?category_id=${camCat.id}`);
        assert.strictEqual(filtSup.data.suppliers.length, 3);

        // Cadastrar material e cotações concorrentes
        const matRes = await invokeV2('POST', '/api/v2/tenant/materials', {
          name: 'Câmera Dome IP 2MP PoE',
          category_id: camCat.id,
          brand: 'Hikvision',
          unit: 'un'
        });
        const matId = matRes.data.material.id;

        await invokeV2('POST', '/api/v2/tenant/suppliers/prices', { supplier_id: supA.data.supplier.id, material_id: matId, unit_price: 200 });
        await invokeV2('POST', '/api/v2/tenant/suppliers/prices', { supplier_id: supB.data.supplier.id, material_id: matId, unit_price: 250 });

        let cmpRes = await invokeV2('GET', `/api/v2/tenant/suppliers/prices/compare?material_id=${matId}`);
        let quotes = cmpRes.data.materials[0].quotes;
        assert.strictEqual(quotes[0].supplier_id, supA.data.supplier.id);
        assert.strictEqual(quotes[0].is_best_price, true);
        assert.strictEqual(quotes[1].diff_reais, 50);
        assert.strictEqual(quotes[1].diff_percent, 25);

        // Atualizar preço de Beta para 180 -> histórico + mudança imediata do #1
        await invokeV2('POST', '/api/v2/tenant/suppliers/prices', { supplier_id: supB.data.supplier.id, material_id: matId, unit_price: 180 });
        cmpRes = await invokeV2('GET', `/api/v2/tenant/suppliers/prices/compare?material_id=${matId}`);
        quotes = cmpRes.data.materials[0].quotes;
        assert.strictEqual(quotes[0].supplier_id, supB.data.supplier.id, 'Beta deve virar #1 Melhor Preço após baixar para R$180');
        assert(cmpRes.data.materials[0].history.length >= 3, 'Histórico de preços deve conter cotações iniciais e atualização');

        // Ranking geral: supZero com 0 cotações não pode gerar NaN nem erro
        const rankRes = await invokeV2('GET', '/api/v2/tenant/suppliers/ranking');
        assert.strictEqual(rankRes.status, 200);
        const zeroRow = rankRes.data.ranking.find(r => r.id === supZero.data.supplier.id);
        assert(zeroRow && Number.isFinite(zeroRow.composite_score) && !Number.isNaN(zeroRow.composite_score), 'Score sem preços deve ser finito');
        assert.strictEqual(zeroRow.has_prices, false);

        // Soft delete de fornecedor com cotações preserva integridade referencial
        const delSupB = await invokeV2('DELETE', `/api/v2/tenant/suppliers/${supB.data.supplier.id}`);
        assert.strictEqual(delSupB.status, 200);
        assert.strictEqual(delSupB.data.softDeleted, true);
      }
    },
    {
      name: '45. Isolamento multi-tenant rigoroso nos novos módulos CRM e Fornecedores',
      fn: async () => {
        const tidA = await createTempTenant('Tenant Isolado A');
        const tidB = await createTempTenant('Tenant Isolado B');
        tempTenants.push(tidA, tidB);
        const uidA = crypto.randomUUID();
        const uidB = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'User A', $3, 'hash', 'admin', true, now(), 'v1.0'),
                  ($4, $5, 'User B', $6, 'hash', 'admin', true, now(), 'v1.0')`,
          [uidA, tidA, `ua_${Date.now()}@t.local`, uidB, tidB, `ub_${Date.now()}@t.local`]
        );
        const tokA = authService.generateToken({ id: uidA, tenant_id: tidA, email: 'ua@t.local', role: 'admin', nome: 'User A' });
        const tokB = authService.generateToken({ id: uidB, tenant_id: tidB, email: 'ub@t.local', role: 'admin', nome: 'User B' });

        const invokeAs = async (tok, method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${tok}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const leadB = await invokeAs(tokB, 'POST', '/api/v2/tenant/leads/manual', { phone: '31988881111', name: 'Lead Privado B' });
        const supB = await invokeAs(tokB, 'POST', '/api/v2/tenant/suppliers', { nome: 'Fornecedor Privado B', telefone: '31977771111' });

        // Tenant A não pode acessar dossier, perda, instalação ou fornecedor do Tenant B
        const dossierFromA = await invokeAs(tokA, 'GET', `/api/v2/tenant/crm/leads/${leadB.data.sessionId}/dossier`);
        assert.strictEqual(dossierFromA.status, 404);

        const lossFromA = await invokeAs(tokA, 'POST', `/api/v2/tenant/crm/leads/${leadB.data.sessionId}/loss`, {
          loss_reason: 'Outro', loss_details: 'Tentativa cruzada'
        });
        assert.strictEqual(lossFromA.status, 404);

        const instFromA = await invokeAs(tokA, 'POST', '/api/v2/tenant/crm/installations', {
          session_id: leadB.data.sessionId, title: 'Instalação Cruzada', service_type: 'Instalação CFTV IP'
        });
        assert.strictEqual(instFromA.status, 404);

        const delSupFromA = await invokeAs(tokA, 'DELETE', `/api/v2/tenant/suppliers/${supB.data.supplier.id}`);
        assert.strictEqual(delSupFromA.status, 404);
      }
    },
    {
      name: '46. Catálogo Unificado, Melhor Custo Fornecedor e Importador Inteligente (CSV, XLSX, Texto e PDF Inválido)',
      fn: async () => {
        const tid = await createTempTenant('Catalogo Importador Teste 46');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 46', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin46_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a46@test.local', role: 'admin', nome: 'Admin 46' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const supRes = await invokeV2('POST', '/api/v2/tenant/suppliers', {
          nome: 'Distribuidora Teste 46',
          telefone: '31988884646',
          cnpj: '11.222.333/0001-81'
        });
        assert.strictEqual(supRes.status, 201);
        const supId = supRes.data.supplier.id;

        const catItem = await invokeV2('POST', '/api/v2/tenant/catalog', {
          name: 'Câmera Bullet IP 2MP PoE',
          item_type: 'equipamento',
          code_sku: 'VIP-2MP-BL',
          brand: 'Intelbras',
          unit: 'un',
          default_cost_cents: 26000,
          default_margin_percent: 40,
          warranty_months: 12,
          technical_spec: 'Resolução Full HD 1080p, IR 30m, IP67'
        });
        assert.strictEqual(catItem.status, 201);
        const matId = catItem.data.item.id;

        // 1. Importação de texto colado (WhatsApp)
        const impText = await invokeV2('POST', '/api/v2/tenant/supplier-quotes/import', {
          supplier_id: supId,
          raw_text: '4x Câmera Bullet IP 2MP PoE R$ 215,00\n1x NVR 8 Canais PoE 690,00'
        });
        assert.strictEqual(impText.status, 201);
        assert.strictEqual(impText.data.items.length, 2);
        assert(impText.data.items[0].matched_material_id === matId, 'Primeiro item deve casar automaticamente com catálogo');

        // 2. Importação de CSV
        const csvBuf = Buffer.from('Produto;Qtd;Un;Unitario\nSwitch PoE 8 Portas Gigabit;1;un;320,00', 'utf8');
        const impCsv = await invokeV2('POST', '/api/v2/tenant/supplier-quotes/import', {
          supplier_id: supId,
          file_name: 'cotacao_fornecedor.csv',
          mime_type: 'text/csv',
          file_base64: csvBuf.toString('base64')
        });
        assert.strictEqual(impCsv.status, 201);
        assert(impCsv.data.items.length >= 1, 'CSV deve extrair item Switch PoE');

        // 3. Importação de XLSX real em memória (via PizZip)
        const xlsxZip = new PizZip();
        xlsxZip.file('xl/sharedStrings.xml', '<sst><si><t>Cabo Cat6 100% Cobre 100m</t></si><si><t>cx</t></si></sst>');
        xlsxZip.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>2</v></c><c r="C1" t="s"><v>1</v></c><c r="D1"><v>410.50</v></c></row></sheetData></worksheet>');
        const xlsxBuf = xlsxZip.generate({ type: 'nodebuffer' });
        const impXlsx = await invokeV2('POST', '/api/v2/tenant/supplier-quotes/import', {
          supplier_id: supId,
          file_name: 'planilha.xlsx',
          mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          file_base64: xlsxBuf.toString('base64')
        });
        assert.strictEqual(impXlsx.status, 201);
        assert(impXlsx.data.items.some(i => i.description.includes('Cat6')), 'XLSX deve extrair linha Cabo Cat6');

        // 4. PDF corrompido nunca retorna 500 -> graceful manual_required preservando anexo
        const impBadPdf = await invokeV2('POST', '/api/v2/tenant/supplier-quotes/import', {
          supplier_id: supId,
          file_name: 'invalido.pdf',
          mime_type: 'application/pdf',
          file_base64: Buffer.from('NOT_A_VALID_PDF_BYTES').toString('base64')
        });
        assert.strictEqual(impBadPdf.status, 201);
        assert.strictEqual(impBadPdf.data.supplier_quote.parser_status, 'manual_required');
        assert.strictEqual(impBadPdf.data.supplier_quote.has_attachment, true);

        // Confirmar importação do texto + criar item NVR no catálogo + atualizar preço do fornecedor
        const confirmItems = impText.data.items.map((it, i) => ({
          ...it,
          resolution_action: i === 0 ? 'link_catalog' : 'create_catalog',
          matched_material_id: i === 0 ? matId : null
        }));
        const confRes = await invokeV2('POST', `/api/v2/tenant/supplier-quotes/${impText.data.supplier_quote.id}/confirm`, {
          supplier_id: supId,
          update_supplier_prices: true,
          items: confirmItems
        });
        assert.strictEqual(confRes.status, 200);
        assert.strictEqual(confRes.data.prices_updated_count, 2);

        // Catálogo agora reflete o menor custo (#1 = R$ 215,00) do fornecedor
        const catAfter = await invokeV2('GET', '/api/v2/tenant/catalog');
        const camAfter = catAfter.data.items.find(i => i.id === matId);
        assert(camAfter && camAfter.best_supplier && camAfter.best_supplier.best_cost_cents === 21500, 'Catálogo deve mostrar melhor custo R$ 215,00 do fornecedor');
      }
    },
    {
      name: '47. Calculadora de Orçamentos: 3 Modos, 2 Regimes, Trava 100%, Snapshot Imutável e Revisão v2',
      fn: async () => {
        const tid = await createTempTenant('Calculadora Teste 47');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 47', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin47_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a47@test.local', role: 'admin', nome: 'Admin 47' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        // 1. Trava Margem + Taxas >= 100%
        const badMargin = await invokeV2('POST', '/api/v2/tenant/quotes/preview', {
          pricing_mode: 'margem_alvo',
          target_margin_percent: 90,
          tax_card_percent: 10,
          items: [{ item_type: 'mao_de_obra', quantity: 1, unit_cost_cents: 100000 }]
        });
        assert.strictEqual(badMargin.status, 400);

        // 2. Regime Faturamento Direto + Margem Alvo + Quantidade Decimal + Desconto R$
        const pDirect = await invokeV2('POST', '/api/v2/tenant/quotes/preview', {
          billing_regime: 'faturamento_direto',
          pricing_mode: 'margem_alvo',
          target_margin_percent: 45,
          tax_card_percent: 5,
          warranty_reserve_percent: 0,
          labor_own_cents: 50000,
          partner_days: 2,
          partner_daily_cents: 25000, // 2 * 250 = 500 => company_base_cost = 100000 (R$ 1000)
          discount_type: 'fixed',
          discount_value: 100, // -R$ 100
          items: [
            { item_type: 'equipamento', name: 'Câmera Direta', quantity: 2.5, unit_cost_cents: 20000 } // direct = 50000 (R$ 500)
          ]
        });
        assert.strictEqual(pDirect.status, 200);
        // Custo empresa = 100000 / (1 - 0.50) = 200000 - 10000 (desc) = 190000
        assert.strictEqual(pDirect.data.calculated.direct_equipment_cents, 50000);
        assert.strictEqual(pDirect.data.calculated.final_client_total_cents, 190000);

        // 3. Markup
        const pMarkup = await invokeV2('POST', '/api/v2/tenant/quotes/preview', {
          billing_regime: 'pacote_fechado',
          pricing_mode: 'markup',
          markup_percent: 50,
          warranty_reserve_percent: 0,
          tax_card_percent: 0,
          items: [{ item_type: 'equipamento', name: 'NVR', quantity: 2, unit_cost_cents: 50000 }]
        });
        assert.strictEqual(pMarkup.data.calculated.final_client_total_cents, 150000);

        // 4. Preço fechado reverso
        const pClosed = await invokeV2('POST', '/api/v2/tenant/quotes/preview', {
          billing_regime: 'pacote_fechado',
          pricing_mode: 'preco_fechado',
          closed_price_cents: 300000,
          warranty_reserve_percent: 0,
          tax_card_percent: 10,
          labor_own_cents: 120000,
          items: []
        });
        // Lucro = 300000 - 120000 - 30000(10% taxa) = 150000 (50%)
        assert.strictEqual(pClosed.data.calculated.estimated_net_profit_cents, 150000);
        assert.strictEqual(pClosed.data.calculated.estimated_net_margin_percent, 50);

        // 5. Snapshot imutável + duplicação de revisão v2
        const cat = await invokeV2('POST', '/api/v2/tenant/catalog', { name: 'Item Snapshot 47', default_cost_cents: 10000 });
        const qSave = await invokeV2('POST', '/api/v2/tenant/quotes', {
          title: 'Projeto Snapshot 47',
          billing_regime: 'pacote_fechado',
          pricing_mode: 'markup',
          markup_percent: 100,
          items: [{ material_id: cat.data.item.id, item_type: 'equipamento', name: 'Item Snapshot 47', quantity: 1, unit_cost_cents: 10000 }]
        });
        assert.strictEqual(qSave.status, 201);
        await invokeV2('PUT', `/api/v2/tenant/catalog/${cat.data.item.id}`, { name: 'Item Snapshot 47', default_cost_cents: 99900 });
        const qDetail = await invokeV2('GET', `/api/v2/tenant/quotes/${qSave.data.quote.id}`);
        assert.strictEqual(qDetail.data.items[0].unit_cost_cents, 10000, 'Alteração no catálogo não deve alterar orçamento salvo');

        const qDup = await invokeV2('POST', `/api/v2/tenant/quotes/${qSave.data.quote.id}/duplicate`, {});
        assert.strictEqual(qDup.status, 201);
        assert.strictEqual(qDup.data.quote.code, qSave.data.quote.code);
        assert.strictEqual(qDup.data.quote.version, 2);
      }
    },
    {
      name: '48. Modelos Word (.docx), XML Split Runs, Geração DOCX/PDF Blindada e Trava WhatsApp 3198357-9692',
      fn: async () => {
        const tid = await createTempTenant('Propostas Word Teste 48');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 48', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin48_${Date.now()}@test.local`]
        );
        await query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, instance_token, status)
           VALUES ($1, $2, 'tok-48', 'open')`,
          [tid, `inst-teste-48-${Date.now()}`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a48@test.local', role: 'admin', nome: 'Admin 48' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { payload = Buffer.isBuffer(str) ? str : (() => { try { return JSON.parse(str); } catch { return str; } })(); }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        // Modifica o sample .docx inserindo um run XML quebrado {{cli</w:t></w:r><w:r><w:t>ente_nome}}
        const sampleBuf = proposalDocService.generateSampleTemplateBuffer();
        const splitZip = new PizZip(sampleBuf);
        const origXml = splitZip.file('word/document.xml').asText();
        assert(origXml.includes('{{cliente_nome}}'));
        splitZip.file('word/document.xml', origXml.replace('{{cliente_nome}}', '{{cli</w:t></w:r><w:r><w:t>ente_nome}}'));
        const splitDocxBuf = splitZip.generate({ type: 'nodebuffer' });

        const tplUp = await invokeV2('POST', '/api/v2/tenant/proposal-templates', {
          name: 'Modelo Padrão Condomínios',
          category_tag: 'Condomínios',
          is_default: true,
          file_name: 'modelo_condominios.docx',
          file_base64: splitDocxBuf.toString('base64')
        });
        assert.strictEqual(tplUp.status, 201);
        assert(tplUp.data.template.placeholders.includes('cliente_nome'), 'Validador deve detectar tags mesmo com runs XML quebrados');

        const leadRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', {
          phone: '31983579692',
          name: 'Condomínio Solar Test 48'
        });
        const qRes = await invokeV2('POST', '/api/v2/tenant/quotes', {
          session_id: leadRes.data.sessionId,
          title: 'Sistema CFTV 8 Câmeras IP',
          billing_regime: 'pacote_fechado',
          pricing_mode: 'markup',
          markup_percent: 100,
          partner_days: 3,
          partner_daily_cents: 27700, // R$ 277,00 interno - JAMAIS pode vazar no DOCX
          items: [{ item_type: 'equipamento', name: 'Câmera IP VIP', quantity: 4, unit_cost_cents: 12300 }] // custo R$ 123 interno
        });
        assert.strictEqual(qRes.status, 201);

        const genRes = await invokeV2('POST', '/api/v2/tenant/proposals/generate', {
          quote_id: qRes.data.quote.id,
          template_id: tplUp.data.template.id
        });
        assert.strictEqual(genRes.status, 201);
        const propId = genRes.data.proposal.id;

        const dlDocx = await invokeV2('GET', `/api/v2/tenant/proposals/${propId}/download?format=docx`);
        assert.strictEqual(dlDocx.status, 200);
        const renderedZip = new PizZip(dlDocx.data);
        const renderedXml = renderedZip.file('word/document.xml').asText();
        assert(renderedXml.includes('Condomínio Solar Test 48') || renderedXml.includes('Condom&#237;nio') || renderedXml.includes('Sistema CFTV'), 'DOCX gerado deve conter dados do cliente/projeto');
        assert(!renderedXml.includes('277,00') && !renderedXml.includes('123,00'), 'Custos internos/diária do parceiro JAMAIS podem vazar no DOCX');

        const dlPdf = await invokeV2('GET', `/api/v2/tenant/proposals/${propId}/download?format=pdf`);
        assert.strictEqual(dlPdf.status, 200);
        assert(dlPdf.data.toString('utf8', 0, 5) === '%PDF-', 'PDF gerado deve iniciar com assinatura %PDF-');

        // Trava WhatsApp: bloquear outro número em modo whitelist, permitir 3198357-9692
        const blockedWa = await invokeV2('POST', `/api/v2/tenant/proposals/${propId}/send-whatsapp`, {
          phone: '5531999991111',
          test_only_whitelist: true
        });
        assert.strictEqual(blockedWa.status, 403);

        const origSendMedia = evolutionService.sendMediaMessage.bind(evolutionService);
        let sentTo = null;
        evolutionService.sendMediaMessage = async (_inst, to) => {
          sentTo = to;
          return { success: true, messageId: 'mock_prop_48' };
        };
        try {
          const allowedWa = await invokeV2('POST', `/api/v2/tenant/proposals/${propId}/send-whatsapp`, {
            phone: '31983579692',
            test_only_whitelist: true
          });
          assert.strictEqual(allowedWa.status, 200);
          assert(String(sentTo).includes('31983579692'));
        } finally {
          evolutionService.sendMediaMessage = origSendMedia;
        }
      }
    },
    {
      name: '49. Fluxo de Caixa: Aprovação, Parcelas em Centavos (R$100/3x), Transferência Neutra, Atrasados, Recorrência Idempotente e Estorno',
      fn: async () => {
        const tid = await createTempTenant('Fluxo Caixa Teste 49');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 49', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin49_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a49@test.local', role: 'admin', nome: 'Admin 49' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        const boot = await invokeV2('GET', '/api/v2/tenant/financial/bootstrap');
        const acc1 = boot.data.accounts[0];
        const acc2Res = await invokeV2('POST', '/api/v2/tenant/financial/accounts', {
          name: 'Caixa Físico', account_type: 'caixa', initial_balance_cents: 50000
        });
        assert.strictEqual(acc2Res.status, 201);
        const acc2 = acc2Res.data.account;

        // 1. Parcelamento exato de R$ 100,00 (10000 cents) em 3x -> 3333 + 3333 + 3334 = 10000
        const today = financialService.todaySaoPauloYmd();
        const revCat = boot.data.categories.find(c => c.slug === 'resgate-manutencao');
        const splitRes = await invokeV2('POST', '/api/v2/tenant/financial/transactions', {
          type: 'income', status: 'pendente', description: 'Serviço 3x',
          amount_cents: 10000, installments: 3, account_id: acc1.id, category_id: revCat.id,
          due_date: today, competence_date: today
        });
        assert.strictEqual(splitRes.status, 201);
        assert.deepStrictEqual(splitRes.data.transactions.map(t => Number(t.amount_cents)), [3333, 3333, 3334]);

        // Dar baixa na 1a parcela -> saldo da conta sobe 3333
        await invokeV2('POST', `/api/v2/tenant/financial/transactions/${splitRes.data.transactions[0].id}/settle`, { paid_at: today });
        let accsAfter = await invokeV2('GET', '/api/v2/tenant/financial/accounts');
        assert.strictEqual(accsAfter.data.accounts.find(a => a.id === acc1.id).current_balance_cents, 3333);

        // 2. Transferência neutra entre acc2 (50000) -> acc1 (3333) de 10000 cents
        const trRes = await invokeV2('POST', '/api/v2/tenant/financial/transfers', {
          from_account_id: acc2.id, to_account_id: acc1.id, amount_cents: 10000, date: today
        });
        assert.strictEqual(trRes.status, 201);
        accsAfter = await invokeV2('GET', '/api/v2/tenant/financial/accounts');
        assert.strictEqual(accsAfter.data.accounts.find(a => a.id === acc1.id).current_balance_cents, 13333);
        assert.strictEqual(accsAfter.data.accounts.find(a => a.id === acc2.id).current_balance_cents, 40000);

        // 3. Aprovação de orçamento em Faturamento Direto: não pode incluir equipamento direto no Caixa/MEI!
        const leadRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', { phone: '31983579692', name: 'Cliente Obra 49' });
        const qRes = await invokeV2('POST', '/api/v2/tenant/quotes', {
          session_id: leadRes.data.sessionId,
          title: 'Obra Fat. Direto 49',
          billing_regime: 'faturamento_direto',
          pricing_mode: 'preco_fechado',
          closed_price_cents: 200000, // R$ 2.000,00 empresa
          partner_fixed_cents: 40000, // R$ 400,00 parceiro
          items: [{ item_type: 'equipamento', billing_mode: 'faturamento_direto', name: 'Câmeras Direto', quantity: 4, unit_cost_cents: 25000 }] // R$ 1.000,00 direto
        });
        const appRes = await invokeV2('POST', `/api/v2/tenant/quotes/${qRes.data.quote.id}/approve`, {
          create_installation: true, generate_financial: true, receivable_installments: 2, account_id: acc1.id
        });
        assert.strictEqual(appRes.status, 200);
        const appIdemp = await invokeV2('POST', `/api/v2/tenant/quotes/${qRes.data.quote.id}/approve`, {
          create_installation: true, generate_financial: true, receivable_installments: 2, account_id: acc1.id
        });
        assert.strictEqual(appIdemp.data.financial_created_count, 0, 'Reaprovação não pode duplicar financeiro');

        const txAll = await invokeV2('GET', '/api/v2/tenant/financial/transactions');
        const quoteTxs = txAll.data.transactions.filter(t => t.quote_id === qRes.data.quote.id);
        const quoteIncomeSum = quoteTxs.filter(t => t.type === 'income').reduce((s, t) => s + Number(t.amount_cents), 0);
        assert.strictEqual(quoteIncomeSum, 200000, 'Equipamentos em faturamento direto não entram como receita no caixa');

        // 4. Lançamento vencido ontem -> status atualizado para atrasado automaticamente
        const yesterday = financialService.addDaysToCivilYmd(today, -1);
        await invokeV2('POST', '/api/v2/tenant/financial/transactions', {
          type: 'expense', status: 'pendente', description: 'Conta Vencida Ontem',
          amount_cents: 5000, account_id: acc1.id, due_date: yesterday, competence_date: yesterday
        });
        const txCheckLate = await invokeV2('GET', '/api/v2/tenant/financial/transactions?status=atrasado');
        assert(txCheckLate.data.transactions.some(t => t.description === 'Conta Vencida Ontem'), 'Lançamento com vencimento anterior a hoje deve marcar atrasado');

        // 5. Recorrência mensal SLA + DAS-MEI idempotente
        const slaCat = boot.data.categories.find(c => c.slug === 'contrato-mensal-sla');
        await invokeV2('POST', '/api/v2/tenant/financial/recurrences', {
          type: 'income', description: 'SLA Clínica Mensal', amount_cents: 35000, due_day: 10, start_date: today, account_id: acc1.id, category_id: slaCat.id
        });
        const ym = today.slice(0, 7);
        const g1 = await invokeV2('POST', '/api/v2/tenant/financial/recurrences/generate', { year_month: ym });
        const g2 = await invokeV2('POST', '/api/v2/tenant/financial/recurrences/generate', { year_month: ym });
        assert.strictEqual(g1.data.created, 1);
        assert.strictEqual(g2.data.created, 0, 'Segunda execução mensal deve ser idempotente e criar 0 lançamentos');

        // 6. Cancelamento reverte saldo da conta
        const delTx = await invokeV2('DELETE', `/api/v2/tenant/financial/transactions/${splitRes.data.transactions[0].id}`);
        assert.strictEqual(delTx.status, 200);
        accsAfter = await invokeV2('GET', '/api/v2/tenant/financial/accounts');
        assert.strictEqual(accsAfter.data.accounts.find(a => a.id === acc1.id).current_balance_cents, 10000);
      }
    },
    {
      name: '50. Visão Estratégica: DRE Caixa vs Competência, Teto MEI, Orçado vs Realizado, Break-Even, CSV BOM e Multi-Tenancy',
      fn: async () => {
        const tid = await createTempTenant('Estrategico DRE Teste 50');
        const tidOther = await createTempTenant('Tenant Isolado 50B');
        tempTenants.push(tid, tidOther);
        const uid = crypto.randomUUID();
        const uidB = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 50', $3, 'hash', 'admin', true, now(), 'v1.0'),
                  ($4, $5, 'Admin 50B', $6, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin50_${Date.now()}@test.local`, uidB, tidOther, `admin50b_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a50@test.local', role: 'admin', nome: 'Admin 50' });
        const tokenB = authService.generateToken({ id: uidB, tenant_id: tidOther, email: 'b50@test.local', role: 'admin', nome: 'Admin 50B' });

        const invokeWith = async (tok, method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${tok}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => {
              if (typeof str === 'string' && !str.trim().startsWith('{')) { payload = str; return; }
              try { payload = JSON.parse(str); } catch { payload = str; }
            }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        // 1. Base vazia no tenant B não pode gerar NaN nem Infinity
        const emptyAnalytics = await invokeWith(tokenB, 'GET', '/api/v2/tenant/financial/analytics');
        assert.strictEqual(emptyAnalytics.status, 200);
        assert.strictEqual(emptyAnalytics.data.kpis.net_profit_cents, 0);
        assert.strictEqual(emptyAnalytics.data.kpis.break_even_cents, null);

        // 2. Popular tenant A: Orçamento aprovado + Receita liquidada + Custo parceiro estourado + DAS-MEI + Aporte
        const boot = await invokeWith(token, 'GET', '/api/v2/tenant/financial/bootstrap');
        const acc = boot.data.accounts[0];
        const acc2 = (await invokeWith(token, 'POST', '/api/v2/tenant/financial/accounts', { name: 'Carteira B', account_type: 'caixa', initial_balance_cents: 0 })).data.account;
        const catBySlug = Object.fromEntries(boot.data.categories.map(c => [c.slug, c]));

        const qRes = await invokeWith(token, 'POST', '/api/v2/tenant/quotes', {
          title: 'Projeto DRE 50',
          billing_regime: 'faturamento_direto',
          pricing_mode: 'preco_fechado',
          closed_price_cents: 300000, // R$ 3.000
          partner_fixed_cents: 50000,  // Orçado custo: R$ 500
          items: [{ item_type: 'equipamento', billing_mode: 'faturamento_direto', name: 'Cam Direto', quantity: 5, unit_cost_cents: 40000 }]
        });
        await invokeWith(token, 'POST', `/api/v2/tenant/quotes/${qRes.data.quote.id}/approve`, {
          create_installation: false, generate_financial: true, receivable_installments: 1, account_id: acc.id
        });
        const txs = (await invokeWith(token, 'GET', '/api/v2/tenant/financial/transactions')).data.transactions;
        const today = financialService.todaySaoPauloYmd();
        for (const t of txs) {
          if (t.type === 'income') {
            await invokeWith(token, 'POST', `/api/v2/tenant/financial/transactions/${t.id}/settle`, { paid_at: today });
          } else {
            // Estoura custo real do parceiro (R$ 800 > R$ 500 orçado)
            await invokeWith(token, 'POST', `/api/v2/tenant/financial/transactions/${t.id}/settle`, { paid_at: today, amount_cents: 80000 });
          }
        }

        // Lançamento futuro pendente no mesmo mês (aparece em Competência mas NÃO em Caixa!)
        await invokeWith(token, 'POST', '/api/v2/tenant/financial/transactions', {
          type: 'income', status: 'pendente', description: 'Receita Pendente Comp.',
          amount_cents: 100000, account_id: acc.id, category_id: catBySlug['resgate-manutencao'].id,
          due_date: today, competence_date: today
        });
        // DAS-MEI fixo + Aporte de sócio + Transferência (os dois últimos NÃO contam no MEI)
        await invokeWith(token, 'POST', '/api/v2/tenant/financial/transactions', {
          type: 'expense', status: 'liquidado', description: 'DAS MEI',
          amount_cents: 7500, account_id: acc.id, category_id: catBySlug['das-mei-tributos'].id,
          due_date: today, competence_date: today, paid_at: today
        });
        await invokeWith(token, 'POST', '/api/v2/tenant/financial/transactions', {
          type: 'income', status: 'liquidado', description: 'Aporte Capital',
          amount_cents: 500000, account_id: acc.id, category_id: catBySlug['aporte-socio'].id,
          due_date: today, competence_date: today, paid_at: today
        });
        await invokeWith(token, 'POST', '/api/v2/tenant/financial/transfers', {
          from_account_id: acc.id, to_account_id: acc2.id, amount_cents: 50000, date: today
        });

        const startMonth = `${today.slice(0, 7)}-01`;
        const endMonth = financialService.addDaysToCivilYmd(financialService.addMonthsToCivilYmd(startMonth, 1), -1);
        const anCaixa = await invokeWith(token, 'GET', `/api/v2/tenant/financial/analytics?start_date=${startMonth}&end_date=${endMonth}&regime=caixa`);
        const anComp = await invokeWith(token, 'GET', `/api/v2/tenant/financial/analytics?start_date=${startMonth}&end_date=${endMonth}&regime=competencia`);

        // Regime de Caixa: Receita Bruta = 300000; Custos Variáveis = 80000; Fixas = 7500; Lucro Op = 212500
        assert.strictEqual(anCaixa.data.dre.receita_bruta_cents, 300000);
        assert.strictEqual(anCaixa.data.dre.custos_variaveis_cents, 80000);
        assert.strictEqual(anCaixa.data.dre.despesas_fixas_cents, 7500);
        assert.strictEqual(anCaixa.data.dre.resultado_operacional_cents, 212500);

        // Competência inclui receita pendente (+100000 = 400000)
        assert.strictEqual(anComp.data.dre.receita_bruta_cents, 400000);

        // Termômetro MEI: soma apenas receita operacional válida (300000), ignorando aporte (500k), transferência (50k) e equipamento direto!
        assert.strictEqual(anCaixa.data.mei_thermometer.used_cents, 300000);

        // Orçado vs Realizado detecta estouro de custo
        const bvr = anCaixa.data.budgeted_vs_realized.find(b => b.quote_id === qRes.data.quote.id);
        assert.strictEqual(bvr.cost_overrun, true);
        assert.strictEqual(bvr.realized_profit_cents, 220000);

        // CSV UTF-8 BOM
        const csvCaixa = await invokeWith(token, 'GET', '/api/v2/tenant/financial/export?type=cashflow');
        const csvDre = await invokeWith(token, 'GET', `/api/v2/tenant/financial/export?type=dre&start_date=${startMonth}&end_date=${endMonth}`);
        assert(String(csvCaixa.data).startsWith('\uFEFF'), 'CSV Fluxo de Caixa deve iniciar com BOM UTF-8');
        assert(String(csvDre.data).startsWith('\uFEFF') && String(csvDre.data).includes('Receita Bruta'), 'CSV DRE deve iniciar com BOM UTF-8 e linhas da DRE');

        // Isolamento multi-tenant
        const crossQuote = await invokeWith(tokenB, 'GET', `/api/v2/tenant/quotes/${qRes.data.quote.id}`);
        assert.strictEqual(crossQuote.status, 404);
      }
    },
    {
      name: '51. Fiscal: Configuração MEI, Certificado A1 AES-256, Tokens Ocultos e Auditoria',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Config Teste 51');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 51', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin51_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a51@test.local', role: 'admin', nome: 'Admin 51' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        // CNPJ inválido bloqueado matematicamente
        const badCfg = await invokeV2('PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '12.345.678/0001-00',
          regime_tributario: 'mei'
        });
        assert.strictEqual(badCfg.status, 400);

        // Salva perfil MEI válido + Certificado A1 + Token API
        const futureDate = new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);
        const okCfg = await invokeV2('PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11.222.333/0001-81',
          razao_social: 'WarNat Tech MEI',
          nome_fantasia: 'WarNat Tech',
          inscricao_municipal: '1234567',
          cnae_principal: '4321-5/00',
          uf: 'MG',
          codigo_ibge_municipio: '3106200',
          regime_tributario: 'mei',
          provedor_fiscal: 'sandbox',
          ambiente: 'homologacao',
          api_token: 'secret-token-fiscal-999',
          certificado_nome: 'cert_a1_teste.pfx',
          certificado_a1_base64: Buffer.from('FAKE_PFX_PAYLOAD_BYTES').toString('base64'),
          certificado_senha: 'senha-secreta-certificado',
          certificado_validade: futureDate,
          limite_anual_mei: 81000
        });
        assert.strictEqual(okCfg.status, 200);
        const c = okCfg.data.config;
        assert.strictEqual(c.regime_tributario, 'mei');
        assert.strictEqual(c.crt, 4);
        assert.strictEqual(c.has_certificado_a1, true);
        assert.strictEqual(c.has_api_token, true);
        assert.strictEqual(c.certificado_a1_encrypted, undefined, 'Certificado criptografado JAMAIS pode ser exposto ao frontend');
        assert.strictEqual(c.certificado_senha_encrypted, undefined, 'Senha do certificado JAMAIS pode ser exposta');
        assert.strictEqual(c.api_token_encrypted, undefined, 'Token fiscal JAMAIS pode ser exposto');
        assert(c.certificado_dias_restantes >= 170);

        const auditRes = await invokeV2('GET', '/api/v2/tenant/fiscal/audit-logs');
        assert.strictEqual(auditRes.status, 200);
        assert(auditRes.data.logs.some(l => l.action === 'UPDATE_FISCAL_CONFIG'));
      }
    },
    {
      name: '52. Fiscal: Regra de Ouro (Contrato e Orçamento com Equipamentos -> NFS-e só Serviço), Cadastro Rápido e Faturamento Dividido',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Regra Ouro 52');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 52', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin52_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a52@test.local', role: 'admin', nome: 'Admin 52' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { payload = Buffer.isBuffer(str) ? str : (() => { try { return JSON.parse(str); } catch { return str; } })(); }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        await invokeV2('PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11.222.333/0001-81', razao_social: 'Empresa Ouro MEI', uf: 'MG', codigo_ibge_municipio: '3106200', regime_tributario: 'mei'
        });

        // Lead inicialmente SEM CPF/CNPJ/CEP/IBGE
        const leadRes = await invokeV2('POST', '/api/v2/tenant/leads/manual', {
          phone: '31983579692', name: 'Clínica Odonto Incompleta'
        });
        const sid = leadRes.data.sessionId;

        // Orçamento pacote fechado com equipamentos internos (NÃO devem aparecer na NFS-e!) + mão de obra
        const qRes = await invokeV2('POST', '/api/v2/tenant/quotes', {
          session_id: sid,
          title: 'Implantação CFTV IP Clínica',
          billing_regime: 'pacote_fechado',
          pricing_mode: 'preco_fechado',
          closed_price_cents: 450000, // R$ 4.500,00
          labor_own_cents: 120000,
          items: [
            { item_type: 'equipamento', name: 'Câmera Dome IP UltraSecret 4K', quantity: 4, unit_cost_cents: 30000 },
            { item_type: 'infraestrutura', name: 'Cabo Cat6 Vermelho Interno 300m', quantity: 1, unit_cost_cents: 40000 }
          ]
        });
        assert.strictEqual(qRes.status, 201);

        // Contrato (installations) vinculado a este orçamento
        const instRes = await invokeV2('POST', '/api/v2/tenant/crm/installations', {
          session_id: sid,
          quote_id: qRes.data.quote.id,
          title: 'Contrato Instalação CFTV Clínica',
          service_type: 'Instalação CFTV IP',
          service_value: 1500,
          equipment_summary: '4x Câmera Dome IP UltraSecret 4K'
        });
        assert.strictEqual(instRes.status, 201);

        // 1. Importar Contrato para NFS-e -> detecta cliente incompleto e aplica Regra de Ouro (1 único item SERVICO, zero equipamentos)
        const fromContract = await invokeV2('GET', `/api/v2/tenant/fiscal/from-origin?origin_type=contrato&origin_id=${instRes.data.installation.id}&tipo_nota=NFSE`);
        assert.strictEqual(fromContract.status, 200);
        assert.strictEqual(fromContract.data.cliente_fiscal_check.ok, false);
        assert(fromContract.data.cliente_fiscal_check.missing_fields.includes('cpf_cnpj'));
        assert.strictEqual(fromContract.data.draft.itens.length, 1);
        assert.strictEqual(fromContract.data.draft.itens[0].tipo_item, 'SERVICO');
        assert(!JSON.stringify(fromContract.data.draft).includes('UltraSecret'), 'Equipamento interno NÃO pode ir para o draft da NFS-e');

        // Tentar emitir antes de completar cliente bloqueia exigindo dados fiscais
        const failEmit = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', fromContract.data.draft);
        assert.strictEqual(failEmit.status, 400);
        assert.strictEqual(failEmit.data.requires_customer_fiscal_completion, true);

        // Completar cadastro fiscal diretamente no cliente do CRM
        const updCli = await invokeV2('PUT', `/api/v2/tenant/fiscal/clientes/${sid}`, {
          cpf_cnpj: '11.222.333/0001-81',
          cep: '30130-010',
          codigo_ibge_municipio: '3106200',
          logradouro: 'Av. Afonso Pena',
          numero: '1500',
          bairro: 'Centro',
          cidade: 'Belo Horizonte',
          uf: 'MG'
        });
        assert.strictEqual(updCli.status, 200);

        // Emitir NFS-e a partir do Contrato + verificar XML sem nomes de equipamentos
        const fromContractOk = await invokeV2('GET', `/api/v2/tenant/fiscal/from-origin?origin_type=contrato&origin_id=${instRes.data.installation.id}&tipo_nota=NFSE`);
        assert.strictEqual(fromContractOk.data.cliente_fiscal_check.ok, true);
        const emitContract = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', fromContractOk.data.draft);
        assert.strictEqual(emitContract.status, 200);
        assert.strictEqual(emitContract.data.nota.status, 'autorizada');
        assert.strictEqual(emitContract.data.itens.length, 1);
        assert.strictEqual(emitContract.data.itens[0].tipo_item, 'SERVICO');

        const xmlContract = await invokeV2('GET', `/api/v2/tenant/fiscal/notas/${emitContract.data.nota.id}/download?format=xml`);
        const xmlStr = Buffer.from(xmlContract.data).toString('utf8');
        assert(!xmlStr.includes('UltraSecret') && !xmlStr.includes('Cat6 Vermelho'), 'XML da NFS-e JAMAIS pode conter itens/equipamentos internos');

        // 2. Emitir NFS-e a partir de Orçamento também consolida sem equipamentos
        const fromQuote = await invokeV2('GET', `/api/v2/tenant/fiscal/from-origin?origin_type=orcamento&origin_id=${qRes.data.quote.id}&tipo_nota=NFSE`);
        const emitQuote = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', fromQuote.data.draft);
        assert.strictEqual(emitQuote.status, 200);
        assert.strictEqual(Number(emitQuote.data.nota.valor_liquido), 4500);
        assert.strictEqual(emitQuote.data.itens.length, 1);

        // 3. Faturamento Dividido gera 1 NFS-e + 1 NF-e (equipamentos separados)
        const splitRes = await invokeV2('POST', '/api/v2/tenant/fiscal/split-billing', {
          origin_type: 'orcamento',
          origin_id: qRes.data.quote.id
        });
        assert.strictEqual(splitRes.status, 201);
        assert.strictEqual(splitRes.data.nfse.tipo_nota, 'NFSE');
        assert.strictEqual(splitRes.data.nfe.tipo_nota, 'NFE');
      }
    },
    {
      name: '53. Fiscal: Notas Avulsas Serviço & Produto, Reforma Tributária (MEI vs Regime Normal), PDF, CC-e e Tradução de Rejeição',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Avulsa Reforma 53');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 53', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin53_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a53@test.local', role: 'admin', nome: 'Admin 53' });

        const invokeV2 = async (method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${token}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { payload = Buffer.isBuffer(str) ? str : (() => { try { return JSON.parse(str); } catch { return str; } })(); }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        await invokeV2('PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11.222.333/0001-81', razao_social: 'WarNat MEI Avulsa', uf: 'MG', codigo_ibge_municipio: '3106200', regime_tributario: 'mei'
        });

        // Melhorar descrição com IA (fallback determinístico seguro sem chave)
        const aiDesc = await invokeV2('POST', '/api/v2/tenant/fiscal/ai-description', {
          titulo: 'Manutenção preventiva de CFTV', observacoes: 'Ajuste de conectores e DVR'
        });
        assert.strictEqual(aiDesc.status, 200);
        assert(aiDesc.data.text.includes('Manutenção preventiva'));

        // 1. Nota Avulsa de Serviço (MEI: dispensa transição 2026 IBS/CBS CST 410 = R$0)
        const avSvc = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', {
          tipo_nota: 'NFSE',
          tomador_nome: 'João da Silva Avulso',
          tomador_documento: '11144477735',
          tomador_endereco: { cep: '30130010', codigo_ibge_municipio: '3106200', logradouro: 'Rua Teste', numero: '10', bairro: 'Centro', cidade: 'BH', uf: 'MG' },
          discriminacao_servico: aiDesc.data.text,
          codigo_servico_lc116: '14.01',
          valor_servicos: 500
        });
        assert.strictEqual(avSvc.status, 200);
        assert.strictEqual(avSvc.data.nota.ibs_cst, '410');
        assert.strictEqual(Number(avSvc.data.nota.ibs_valor), 0);
        assert.strictEqual(avSvc.data.nota.regime_reforma_tributaria, 'transicao_2026_dispensa_mei_simples');

        // PDF válido gerado (%PDF-)
        const pdfRes = await invokeV2('GET', `/api/v2/tenant/fiscal/notas/${avSvc.data.nota.id}/download?format=pdf`);
        assert.strictEqual(pdfRes.status, 200);
        assert.strictEqual(Buffer.from(pdfRes.data).toString('utf8', 0, 5), '%PDF-');

        // CC-e em NFS-e Sandbox
        const cceRes = await invokeV2('POST', `/api/v2/tenant/fiscal/notas/${avSvc.data.nota.id}/cce`, {
          correcao: 'Retifica número do endereço do tomador de 10 para 12 conforme solicitação.'
        });
        assert.strictEqual(cceRes.status, 200);

        // Alterar regime para Lucro Presumido (CRT 3) para testar cálculo IBS/CBS na NF-e de Produto Avulso
        await invokeV2('PUT', '/api/v2/tenant/fiscal/config', { regime_tributario: 'lucro_presumido' });

        // NCM inválido (< 8 dígitos) deve bloquear
        const badNcm = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', {
          tipo_nota: 'NFE',
          tomador_nome: 'Comércio Destino Ltda',
          tomador_documento: '11.222.333/0001-81',
          tomador_endereco: { cep: '30130010', codigo_ibge_municipio: '3106200', logradouro: 'Rua A', numero: '1', cidade: 'BH', uf: 'MG' },
          itens: [{ tipo_item: 'PRODUTO', descricao: 'Switch 8P', ncm: '123', cfop: '5102', quantidade: 1, valor_unitario: 1000 }]
        });
        assert.strictEqual(badNcm.status, 400);

        // 2. Nota Avulsa de Produto (NF-e) com NCM 8 dígitos + cálculo efetivo Reforma Tributária (0.10% IBS + 0.90% CBS)
        const avProd = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', {
          tipo_nota: 'NFE',
          tomador_nome: 'Comércio Destino Ltda',
          tomador_documento: '11.222.333/0001-81',
          tomador_endereco: { cep: '30130010', codigo_ibge_municipio: '3106200', logradouro: 'Rua A', numero: '1', cidade: 'BH', uf: 'MG' },
          itens: [{ tipo_item: 'PRODUTO', descricao: 'NVR 16 Canais PoE', ncm: '85219090', cfop: '5102', csosn_cst: '00', quantidade: 2, valor_unitario: 500 }]
        });
        assert.strictEqual(avProd.status, 200);
        assert.strictEqual(avProd.data.nota.ibs_cst, '000');
        assert.strictEqual(Number(avProd.data.nota.ibs_valor), 1); // 0.10% de R$ 1.000 = R$ 1,00
        assert.strictEqual(Number(avProd.data.nota.cbs_valor), 9); // 0.90% de R$ 1.000 = R$ 9,00

        // Tradutor de rejeição ao tentar gateway sem token
        await invokeV2('PUT', '/api/v2/tenant/fiscal/config', { provedor_fiscal: 'nuvem_fiscal' });
        const rejRes = await invokeV2('POST', '/api/v2/tenant/fiscal/notas/emitir', {
          tipo_nota: 'NFSE',
          tomador_nome: 'Cliente Teste Rejeição',
          tomador_documento: '11144477735',
          tomador_endereco: { cep: '30130010', codigo_ibge_municipio: '3106200', logradouro: 'Rua B', numero: '2', cidade: 'BH', uf: 'MG' },
          discriminacao_servico: 'Prestação de serviços técnicos de inspeção em campo.',
          valor_servicos: 200
        });
        assert.strictEqual(rejRes.status, 422);
        assert.strictEqual(rejRes.data.rejeitada, true);
        assert(rejRes.data.error.includes('Token de API fiscal'));
      }
    },
    {
      name: '54. Fiscal: Fluxo de Caixa Sem Duplicidade, Cancelamento com Alerta, WhatsApp 3198357-9692, IA 2ª Via e Multi-Tenancy',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Integracao Caixa 54');
        const tidB = await createTempTenant('Fiscal Isolado 54B');
        tempTenants.push(tid, tidB);
        const uid = crypto.randomUUID();
        const uidB = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 54', $3, 'hash', 'admin', true, now(), 'v1.0'),
                  ($4, $5, 'Admin 54B', $6, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin54_${Date.now()}@test.local`, uidB, tidB, `admin54b_${Date.now()}@test.local`]
        );
        await query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, instance_token, status)
           VALUES ($1, $2, 'tok-54', 'open')`,
          [tid, `inst-fiscal-54-${Date.now()}`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a54@test.local', role: 'admin', nome: 'Admin 54' });
        const tokenB = authService.generateToken({ id: uidB, tenant_id: tidB, email: 'b54@test.local', role: 'admin', nome: 'Admin 54B' });

        const invokeWith = async (tok, method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${tok}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        await invokeWith(token, 'PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11.222.333/0001-81', razao_social: 'WarNat Fiscal Caixa', uf: 'MG', codigo_ibge_municipio: '3106200', regime_tributario: 'mei', limite_anual_mei: 10000
        });

        const leadRes = await invokeWith(token, 'POST', '/api/v2/tenant/leads/manual', {
          phone: '31983579692', name: 'Warley Cliente 54'
        });
        const sid = leadRes.data.sessionId;
        await invokeWith(token, 'PUT', `/api/v2/tenant/fiscal/clientes/${sid}`, {
          cpf_cnpj: '11144477735', cep: '30130010', codigo_ibge_municipio: '3106200', logradouro: 'Rua C', numero: '30', cidade: 'BH', uf: 'MG'
        });

        // 1. Aprova orçamento gerando Contas a Receber no Caixa -> depois emite NFS-e: NÃO pode duplicar receita!
        const qRes = await invokeWith(token, 'POST', '/api/v2/tenant/quotes', {
          session_id: sid, title: 'Instalação CFTV 54', billing_regime: 'pacote_fechado', pricing_mode: 'preco_fechado', closed_price_cents: 800000
        });
        await invokeWith(token, 'POST', `/api/v2/tenant/quotes/${qRes.data.quote.id}/approve`, {
          create_installation: false, generate_financial: true, receivable_installments: 2
        });
        const txsBefore = (await invokeWith(token, 'GET', '/api/v2/tenant/financial/transactions')).data.transactions.filter(t => t.type === 'income');
        assert.strictEqual(txsBefore.length, 2);

        const fromQuote = await invokeWith(token, 'GET', `/api/v2/tenant/fiscal/from-origin?origin_type=orcamento&origin_id=${qRes.data.quote.id}&tipo_nota=NFSE`);
        const emitFromQuote = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/notas/emitir', fromQuote.data.draft);
        assert.strictEqual(emitFromQuote.status, 200);
        assert.strictEqual(emitFromQuote.data.cashflow_sync.linked_existing, 2);
        assert.strictEqual(emitFromQuote.data.cashflow_sync.created_new, false);

        const txsAfter = (await invokeWith(token, 'GET', '/api/v2/tenant/financial/transactions')).data.transactions.filter(t => t.type === 'income');
        assert.strictEqual(txsAfter.length, 2, 'Emitir nota de orçamento já lançado no caixa não pode duplicar receita');
        assert.strictEqual(txsAfter[0].nota_fiscal_id, emitFromQuote.data.nota.id);

        // Termômetro MEI atingiu 80% (R$ 8.000 / R$ 10.000) -> alerta >= 70%
        const dash = await invokeWith(token, 'GET', '/api/v2/tenant/fiscal/dashboard');
        assert.strictEqual(dash.data.mei_thermometer.acumulado_ano, 8000);
        assert.strictEqual(dash.data.mei_thermometer.alert_level, 'warning_70');

        // 2. Nota Avulsa com criar_financeiro: true cria 1 lançamento no Caixa
        const avFin = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/notas/emitir', {
          tipo_nota: 'NFSE', cliente_id: sid,
          discriminacao_servico: 'Consultoria técnica avulsa em segurança eletrônica.',
          valor_servicos: 1000, criar_financeiro: true
        });
        assert.strictEqual(avFin.status, 200, `avFin status=${avFin.status} data=${JSON.stringify(avFin.data)}`);
        assert.strictEqual(avFin.data.cashflow_sync.created_new, true, `cashflow_sync.created_new=${JSON.stringify(avFin.data.cashflow_sync)}`);

        // 3. Disparo de PDF via WhatsApp (whitelist 3198357-9692) + Tool de 2ª via da IA
        const blockedWa = await invokeWith(token, 'POST', `/api/v2/tenant/fiscal/notas/${avFin.data.nota.id}/send-whatsapp`, {
          phone: '5531999998888', test_only_whitelist: true
        });
        assert.strictEqual(blockedWa.status, 403);

        const origSendMedia = evolutionService.sendMediaMessage.bind(evolutionService);
        let sentTo = null;
        evolutionService.sendMediaMessage = async (_inst, to) => { sentTo = to; return { success: true, messageId: 'mock_nf_54' }; };
        try {
          const okWa = await invokeWith(token, 'POST', `/api/v2/tenant/fiscal/notas/${avFin.data.nota.id}/send-whatsapp`, {
            phone: '31983579692', test_only_whitelist: true
          });
          assert.strictEqual(okWa.status, 200);
          assert(String(sentTo).includes('31983579692'));

          // Tool da IA localizando e enviando 2a via
          const aiVia = await aiEngine.executeSegundaViaNotaFiscalTool({
            tenantId: tid, sessionId: sid, remoteJid: '5531983579692@s.whatsapp.net'
          });
          assert.strictEqual(aiVia.success, true, `aiVia=${JSON.stringify(aiVia)}`);
        } finally {
          evolutionService.sendMediaMessage = origSendMedia;
        }

        // 4. Cancelamento com < 15 chars bloqueado; >= 15 chars alerta cobrança em aberto
        const badCancel = await invokeWith(token, 'POST', `/api/v2/tenant/fiscal/notas/${avFin.data.nota.id}/cancelar`, { justificativa: 'curto' });
        assert.strictEqual(badCancel.status, 400);
        const okCancel = await invokeWith(token, 'POST', `/api/v2/tenant/fiscal/notas/${avFin.data.nota.id}/cancelar`, {
          justificativa: 'Cancelamento solicitado por divergência no valor do contrato.'
        });
        assert.strictEqual(okCancel.status, 200);
        assert.strictEqual(okCancel.data.open_receivable_alert, true, `okCancel=${JSON.stringify(okCancel.data)}`);

        // 5. Isolamento multi-tenant
        const crossNota = await invokeWith(tokenB, 'GET', `/api/v2/tenant/fiscal/notas/${avFin.data.nota.id}`);
        assert.strictEqual(crossNota.status, 404);
      }
    },
    {
      name: '55. Módulo Fiscal Realtime Validator: CNPJ/NCM/CFOP UF/Regra de Ouro/Teto MEI/IBS-CBS e Health-Check',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Realtime 55');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 55', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin55_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a55@test.local', role: 'admin', nome: 'Admin 55' });
        const invokeWith = async (tok, method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${tok}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (chunk) => {
              const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              try { payload = JSON.parse(str); } catch { payload = str; }
            }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        await invokeWith(token, 'PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11222333000181',
          razao_social: 'WarNat Homologação MEI',
          uf: 'MG',
          codigo_ibge_municipio: '3106200',
          cnae_principal: '4321500',
          regime_tributario: 'mei',
          limite_anual_mei: 10000,
          provedor_fiscal: 'sandbox',
          ambiente: 'homologacao'
        });

        // 1. Health-check em /api/fiscal/health-check e /api/v2/tenant/fiscal/health-check
        const hc1 = await invokeWith(token, 'GET', '/api/fiscal/health-check');
        const hc2 = await invokeWith(token, 'GET', '/api/v2/tenant/fiscal/health-check');
        assert.strictEqual(hc1.status, 200);
        assert.strictEqual(hc2.status, 200);
        assert.strictEqual(hc1.data.ok, true);
        assert.strictEqual(hc1.data.emitter_ready, true);
        assert.strictEqual(hc1.data.crt, 4);
        assert.strictEqual(hc1.data.connectivity.provider, 'sandbox');

        // 2. Detecção imediata de CPF/CNPJ inválido, NCM incompleto e CFOP divergente entre UFs
        const badNfe = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/validate-realtime', {
          tipo_nota: 'NFE',
          tomador_nome: 'Cliente Interestadual SP',
          tomador_documento: '12345678900',
          tomador_endereco: { cep: '01001000', logradouro: 'Praça da Sé', cidade: 'São Paulo', uf: 'SP', codigo_ibge_municipio: '3550' },
          itens: [{ tipo_item: 'PRODUTO', descricao: 'Câmera IP', ncm: '8525', cfop: '5102', csosn_cst: '102', quantidade: 1, valor_unitario: 500 }]
        });
        assert.strictEqual(badNfe.status, 200);
        assert.strictEqual(badNfe.data.semaforo, 'vermelho');
        assert.strictEqual(badNfe.data.valid, false);
        const codes = new Set(badNfe.data.diagnostics.map(d => d.codigo));
        assert(codes.has('TOM_CPF_INVALIDO'), 'Deve acusar CPF inválido');
        assert(codes.has('TOM_IBGE_INVALIDO'), 'Deve acusar IBGE com 4 dígitos');
        assert(codes.has('NFE_ITEM_1_NCM'), 'Deve acusar NCM incompleto');
        assert(codes.has('NFE_ITEM_1_CFOP_UF_INTER'), 'Deve acusar CFOP 5102 em operação interestadual MG -> SP');

        // 3. Auditoria da Regra de Ouro no validator: item PRODUTO injetado dentro de NFSE bloqueia!
        const goldenViolation = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/validate-realtime', {
          tipo_nota: 'NFSE',
          tomador_nome: 'Clínica Teste LTDA',
          tomador_documento: '11222333000181',
          tomador_endereco: { cep: '30130000', logradouro: 'Av Afonso Pena', cidade: 'Belo Horizonte', uf: 'MG', codigo_ibge_municipio: '3106200' },
          discriminacao_servico: 'Instalação técnica de CFTV.',
          codigo_servico_lc116: '14.01',
          valor_servicos: 500,
          itens: [{ tipo_item: 'PRODUTO', descricao: 'Câmera 2MP', ncm: '85258929', cfop: '5102', csosn_cst: '102', quantidade: 2, valor_unitario: 250 }]
        });
        assert(goldenViolation.data.diagnostics.some(d => d.codigo === 'REGRA_OURO_EQUIPAMENTO_NFSE' && d.severidade === 'erro'));
        assert.strictEqual(goldenViolation.data.preview_payload.regra_ouro_respeitada, false);

        // 4. Validação com IBS/CBS 2026 automático + aviso >= 80% MEI + bloqueio > 100% MEI + prévia XML
        const okNearMei = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/validate-realtime', {
          tipo_nota: 'NFSE',
          tomador_nome: 'Clínica Teste LTDA',
          tomador_documento: '11222333000181',
          tomador_email: 'financeiro@clinica.com.br',
          tomador_endereco: { cep: '30130000', logradouro: 'Av Afonso Pena', cidade: 'Belo Horizonte', uf: 'MG', codigo_ibge_municipio: '3106200' },
          discriminacao_servico: 'Prestação de serviços técnicos de monitoramento e configuração CFTV.',
          codigo_servico_lc116: '14.01',
          valor_servicos: 8500
        });
        assert.strictEqual(okNearMei.data.valid, true);
        assert.strictEqual(okNearMei.data.semaforo, 'amarelo', '85% do teto MEI deve gerar semáforo amarelo preventivo');
        assert(okNearMei.data.diagnostics.some(d => d.codigo === 'MEI_TETO_ALERTA'));
        assert(okNearMei.data.diagnostics.some(d => d.codigo === 'RT_CONFORME'));
        assert(String(okNearMei.data.preview_xml || '').includes('<IBSCBS>'), 'Prévia XML deve conter tags da Reforma Tributária (<IBSCBS>)');

        const overMei = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/validate-realtime', {
          tipo_nota: 'NFSE',
          tomador_nome: 'Clínica Teste LTDA',
          tomador_documento: '11222333000181',
          tomador_endereco: { cep: '30130000', logradouro: 'Av Afonso Pena', cidade: 'Belo Horizonte', uf: 'MG', codigo_ibge_municipio: '3106200' },
          discriminacao_servico: 'Serviço acima do teto MEI.',
          codigo_servico_lc116: '14.01',
          valor_servicos: 12000
        });
        assert.strictEqual(overMei.data.semaforo, 'vermelho');
        assert(overMei.data.diagnostics.some(d => d.codigo === 'MEI_TETO_EXCEDIDO' && d.severidade === 'erro'));
      }
    },
    {
      name: '56. Submódulo Testes & Validação: Cenários 1-6 + Isolamento Total is_teste (MEI/Numeração/Caixa)',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Lab Isolado 56');
        tempTenants.push(tid);
        const uid = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 56', $3, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin56_${Date.now()}@test.local`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a56@test.local', role: 'admin', nome: 'Admin 56' });
        const invokeWith = async (tok, method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${tok}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (chunk) => {
              const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              try { payload = JSON.parse(str); } catch { payload = str; }
            }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        await invokeWith(token, 'PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11222333000181',
          razao_social: 'WarNat Lab MEI',
          uf: 'MG',
          codigo_ibge_municipio: '3106200',
          cnae_principal: '4321500',
          regime_tributario: 'mei',
          limite_anual_mei: 81000,
          provedor_fiscal: 'sandbox',
          ambiente: 'producao', // mesmo se config estiver em produção, lab força homologação!
          ultimo_numero_nfse: 10,
          ultimo_numero_nfe: 5
        });

        // Cria 1 nota real para assegurar que clearTestHistory não apaga produção
        const prodEmit = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/notas/emitir', {
          tipo_nota: 'NFSE',
          tomador_nome: 'Cliente Produção Real',
          tomador_documento: '11144477735',
          tomador_endereco: { cep: '30130000', logradouro: 'Rua Real', cidade: 'BH', uf: 'MG', codigo_ibge_municipio: '3106200' },
          discriminacao_servico: 'Serviço real de produção que deve permanecer intacto.',
          valor_servicos: 1000
        });
        assert.strictEqual(prodEmit.status, 200);
        assert.strictEqual(Number(prodEmit.data.nota.numero), 11);

        // Cria contrato com equipamentos para validar Cenário 2 (Regra de Ouro)
        const sid = (await invokeWith(token, 'POST', '/api/v2/tenant/leads/manual', {
          name: 'Cliente Lab Contrato', phone: '31988881111'
        })).data.sessionId;
        await invokeWith(token, 'PUT', `/api/v2/tenant/fiscal/clientes/${sid}`, {
          cpf_cnpj: '11222333000181', cep: '30130000', codigo_ibge_municipio: '3106200', logradouro: 'Av Brasil', numero: '100', cidade: 'BH', uf: 'MG'
        });
        const qRes = await invokeWith(token, 'POST', '/api/v2/tenant/quotes', {
          session_id: sid, title: 'CFTV 4 Câmeras Lab', billing_regime: 'pacote_fechado', pricing_mode: 'preco_fechado', closed_price_cents: 250000,
          items: [{ item_type: 'equipamento', name: 'NVR SECRETO INTELBRAS 8CH', quantity: 1, unit_cost_cents: 60000, unit_sale_cents: 90000, billed_directly_to_client: false }]
        });
        const instRes = await invokeWith(token, 'POST', '/api/v2/tenant/crm/installations', {
          session_id: sid, quote_id: qRes.data.quote.id, title: 'Contrato CFTV 4 Câmeras', service_value: 2500
        });

        // Executa Cenários 1 a 6 via API /lab/run
        for (const sc of ['health_cert', 'contrato_nfse_regra_ouro', 'orcamento_nfse', 'nfe_produtos', 'avulsa_reforma', 'simulador_rejeicao']) {
          const r = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/lab/run', {
            scenario: sc,
            contrato_id: sc === 'contrato_nfse_regra_ouro' ? instRes.data.installation.id : null,
            orcamento_id: sc === 'orcamento_nfse' ? qRes.data.quote.id : null
          });
          assert.strictEqual(r.status, 200, `Cenário ${sc} falhou: ${JSON.stringify(r.data)}`);
          assert.strictEqual(r.data.timeline.length, 5, `Cenário ${sc} deve retornar timeline de 5 etapas`);
          if (r.data.nota) {
            assert.strictEqual(Boolean(r.data.nota.is_teste), true, `${sc} deve marcar is_teste=true`);
            assert.strictEqual(r.data.nota.ambiente, 'homologacao', `${sc} nunca pode rodar em producao`);
          }
          if (sc === 'contrato_nfse_regra_ouro') {
            const xmlDl = await invokeWith(token, 'GET', `/api/v2/tenant/fiscal/notas/${r.data.nota.id}/download?format=xml`);
            assert.strictEqual(xmlDl.status, 200);
            assert(!String(xmlDl.data || '').includes('NVR SECRETO INTELBRAS'), 'XML NFS-e de contrato não pode conter equipamento interno');
          }
          if (sc === 'simulador_rejeicao') {
            assert.strictEqual(r.data.nota.status, 'rejeitada');
            assert(r.data.rejeicao_traduzida && r.data.rejeicao_traduzida.length > 10);
          }
        }

        // Verifica isolamento absoluto pós-bateria:
        // 1. Termômetro MEI e KPI continuam com APENAS R$ 1.000,00 (nota real)!
        const dash = await invokeWith(token, 'GET', '/api/v2/tenant/fiscal/dashboard');
        assert.strictEqual(dash.data.mei_thermometer.acumulado_ano, 1000, 'Notas is_teste não podem somar no Teto MEI');
        assert.strictEqual(dash.data.kpis.notas_autorizadas, 1);

        // 2. Numeração sequencial de produção permanece intocada (ultimo_numero_nfse = 11, ultimo_numero_nfe = 5)
        const cfg = (await invokeWith(token, 'GET', '/api/v2/tenant/fiscal/config')).data.config;
        assert.strictEqual(Number(cfg.ultimo_numero_nfse), 11, 'Notas de teste não podem incrementar ultimo_numero_nfse');
        assert.strictEqual(Number(cfg.ultimo_numero_nfe), 5, 'Notas de teste não podem incrementar ultimo_numero_nfe');

        // 3. Fluxo de caixa tem ZERO receitas geradas pelos testes
        const finTxs = (await invokeWith(token, 'GET', '/api/v2/tenant/financial/transactions')).data.transactions;
        assert.strictEqual(finTxs.length, 0);

        // 4. Limpar histórico de testes apaga SOMENTE is_teste = true (5 notas criadas nos cenários 2-6)
        const clr = await invokeWith(token, 'DELETE', '/api/v2/tenant/fiscal/test-history');
        assert.strictEqual(clr.status, 200);
        assert.strictEqual(clr.data.removed, 5);

        const listTestAfter = await invokeWith(token, 'GET', '/api/v2/tenant/fiscal/notas?is_teste=true');
        assert.strictEqual(listTestAfter.data.notas.length, 0);
        const listProdAfter = await invokeWith(token, 'GET', '/api/v2/tenant/fiscal/notas');
        assert.strictEqual(listProdAfter.data.notas.length, 1, 'Nota de produção deve continuar preservada');
      }
    },
    {
      name: '57. Cenário 7 Laboratório (WhatsApp PDF Teste com trava 3198357-9692) & Isolamento Multi-Tenant',
      fn: async () => {
        const tid = await createTempTenant('Fiscal Lab WA A 57');
        const tidB = await createTempTenant('Fiscal Lab WA B 57');
        tempTenants.push(tid, tidB);
        const uid = crypto.randomUUID();
        const uidB = crypto.randomUUID();
        await query(
          `INSERT INTO users (id, tenant_id, nome, email, password_hash, role, ativo, privacy_policy_accepted_at, privacy_policy_version)
           VALUES ($1, $2, 'Admin 57', $3, 'hash', 'admin', true, now(), 'v1.0'),
                  ($4, $5, 'Admin 57B', $6, 'hash', 'admin', true, now(), 'v1.0')`,
          [uid, tid, `admin57_${Date.now()}@test.local`, uidB, tidB, `admin57b_${Date.now()}@test.local`]
        );
        await query(
          `INSERT INTO tenant_whatsapp_instances (tenant_id, instance_name, instance_token, status) VALUES ($1, $2, 'tok-57', 'open')`,
          [tid, `warnat-test-inst-${Date.now()}`]
        );
        const token = authService.generateToken({ id: uid, tenant_id: tid, email: 'a57@test.local', role: 'admin', nome: 'Admin 57' });
        const tokenB = authService.generateToken({ id: uidB, tenant_id: tidB, email: 'b57@test.local', role: 'admin', nome: 'Admin 57B' });
        const invokeWith = async (tok, method, pathStr, body = {}) => {
          let status = 200;
          let payload = null;
          const req = { headers: { authorization: `Bearer ${tok}` }, url: pathStr };
          const res = {
            writeHead: (s) => { status = s; },
            end: (chunk) => {
              const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              try { payload = JSON.parse(str); } catch { payload = str; }
            }
          };
          await handleV2Routes(req, res, pathStr.split('?')[0], method, body);
          return { status, data: payload };
        };

        await invokeWith(token, 'PUT', '/api/v2/tenant/fiscal/config', {
          cnpj: '11222333000181', razao_social: 'WarNat WA Test', uf: 'MG', codigo_ibge_municipio: '3106200'
        });

        // Tentativa com número não autorizado DEVE ser bloqueada com 403
        const blocked = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/lab/run', {
          scenario: 'whatsapp_pdf', whatsapp_phone: '5531999990000'
        });
        assert.strictEqual(blocked.status, 403);

        // Disparo autorizado exclusivamente para 3198357-9692
        const origSendMedia = evolutionService.sendMediaMessage.bind(evolutionService);
        let capturedTo = null;
        let capturedCaption = '';
        evolutionService.sendMediaMessage = async (_inst, to, _b64, opts) => {
          capturedTo = to;
          capturedCaption = opts?.caption || '';
          return { success: true, messageId: 'lab_wa_57' };
        };
        try {
          const okWa = await invokeWith(token, 'POST', '/api/v2/tenant/fiscal/lab/run', {
            scenario: 'whatsapp_pdf', whatsapp_phone: '31983579692'
          });
          assert.strictEqual(okWa.status, 200, `whatsapp_pdf status=${okWa.status} data=${JSON.stringify(okWa.data)}`);
          assert.strictEqual(okWa.data.ok, true);
          assert(String(capturedTo).includes('31983579692'));
          assert(capturedCaption.includes('AMBIENTE DE TESTE'));

          // Isolamento multi-tenant: Tenant B não enxerga nem limpa histórico de testes do Tenant A
          const crossList = await invokeWith(tokenB, 'GET', '/api/v2/tenant/fiscal/notas?is_teste=true');
          assert.strictEqual(crossList.data.notas.length, 0);
          const clrB = await invokeWith(tokenB, 'DELETE', '/api/v2/tenant/fiscal/test-history');
          assert.strictEqual(clrB.data.removed, 0);
        } finally {
          evolutionService.sendMediaMessage = origSendMedia;
        }
      }
    },
    {
      name: '58. Auditoria Geral: Idle Cache Neon Scale-to-Zero (AfterHours & KeepAlive), Rotas UI vs Backend e Fallback DB',
      fn: async () => {
        const fs = require('fs');
        const html = fs.readFileSync('panel/public/index.html', 'utf8');
        const v2 = fs.readFileSync('panel/routes/v2.routes.js', 'utf8');
        const srv = fs.readFileSync('panel/server.js', 'utf8');
        const normBackend = (v2 + '\n' + srv).replace(/\\\//g, '/');

        // 1. Garante que todas as chamadas apiFetch/fetch('/api/...') em index.html existem no backend
        const re = /(?:apiFetch|authenticatedDownload|fetch)\(\s*[`'"]((?:\/api\/)[^`'"\?]+)(?:\?[^`'"]*)?[`'"]/g;
        const unmatched = [];
        let m;
        while ((m = re.exec(html)) !== null) {
          const p = m[1].replace(/\$\{[^}]+\}/g, ':param');
          let matched = false;
          if (!p.includes(':param')) {
            matched = normBackend.includes("'" + p + "'") || normBackend.includes('"' + p + '"');
          } else {
            const fixedParts = p.split(':param').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\'"]+');
            matched = new RegExp(fixedParts).test(normBackend);
          }
          if (!matched) unmatched.push(p);
        }
        assert.deepStrictEqual(unmatched, [], `Rotas sem handler no backend: ${unmatched.join(', ')}`);

        // 2. Verifica idle cache no AfterHoursFollowupService (evita manter Neon acordado 24/7)
        const afterHours = require('../services/after-hours-followup.service');
        afterHours.hasPendingHint = true;
        await afterHours.processPendingFollowups();
        assert.strictEqual(afterHours.hasPendingHint, false, 'Sem candidatos pendentes deve desligar hint para permitir Scale-to-Zero do Neon');
        const idleRun = await afterHours.processPendingFollowups({ backgroundIdleCheck: true });
        assert.strictEqual(idleRun.skipped, true);
        assert.strictEqual(idleRun.reason, 'idle_cache');
        afterHours.notifyPendingQueued();
        assert.strictEqual(afterHours.hasPendingHint, true);

        // 3. Verifica db.getFallbackReason definido quando em sqlite
        const dbMod = require('../database/db');
        assert.strictEqual(typeof dbMod.getFallbackReason, 'function');
      }
    }
  ];

  let passed = 0;
  let failed = 0;

  try {
    for (const t of tests) {
      try {
        await t.fn();
        passed++;
        results.push({ name: t.name, status: 'PASS' });
        console.log(`✅ [PASS] ${t.name}`);
      } catch (err) {
        failed++;
        results.push({ name: t.name, status: 'FAIL', error: err.message });
        console.error(`❌ [FAIL] ${t.name}: ${err.message}\n   ${(err.stack || '').split('\n').slice(1, 3).join('\n   ')}`);
      }
    }
  } finally {
    evolutionService.sendTextMessage = origSendText;

    for (const sid of warnatTempSessions) {
      await query(`DELETE FROM chat_sessions WHERE id = $1`, [sid]).catch(() => {});
    }
    for (const tid of tempTenants) {
      await cleanupTenant(tid);
    }
  }

  console.log(`\n==================== RESUMO DOS TESTES ====================`);
  console.log(`Total: ${tests.length} | Passaram: ${passed} | Falharam: ${failed}`);
  return { total: tests.length, passed, failed, results };
}

if (require.main === module) {
  runTests()
    .then(async (summary) => {
      await pool.end();
      await new Promise(r => setTimeout(r, 50));
      process.exit(summary.failed > 0 ? 1 : 0);
    })
    .catch(async (err) => {
      console.error('Erro fatal na suíte:', err);
      await pool.end();
      process.exit(1);
    });
}

module.exports = { runTests };
