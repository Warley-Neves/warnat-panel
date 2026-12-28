# AUDITORIA_CRM_NATIVO.md — Fase 1: Diagnóstico Completo do Sistema Atual

**Projeto:** AtendeAI / WarNat Tech SaaS (`d:\Projetos\evolution`)  
**Objetivo:** Mapear com precisão o estado atual da stack, autenticação/multi-tenancy, motor WhatsApp + CRM existente, design system UI/UX e plano aditivo de modelagem e indexação nativa para evolução do módulo CRM completo e gestão de fornecedores com comparador/ranking de preços.

---

## 1. Stack, Arquitetura e Banco de Dados

- **Backend Runtime:** Node.js (CommonJS), HTTP server nativo em `panel/server.js` (sem Express/Fastify; parsing próprio de JSON e `multipart/form-data` com limite de 22 MB e body parsing em `POST`/`PUT`). Rotas SaaS V2 concentradas em `panel/routes/v2.routes.js` (`handleV2Routes(req, res, pathname, method, body)`).
- **Frontend:** SPA em `panel/public/index.html` utilizando **Tailwind CSS (CDN)** com paleta customizada (`dark-900: #0b0f19`, `dark-850: #111827`, `dark-800: #1f2937`, `dark-700: #374151`, `brand-500: #6366f1`, `brand-600: #4f46e5`), **Lucide Icons**, barra lateral fixa esquerda (`#leftSidebar`) e sistema de abas `.tab-content` via `switchTab(tab)`.
- **Banco de Dados Dual-Engine (`database/db.js`):**
  - **Produção:** PostgreSQL externo na nuvem (Neon) com SSL (`pg.Pool`) e `schema.sql` executado via `database/migrator.js` no startup do `panel/server.js`.
  - **Fallback / Testes Locais:** `SqlitePgAdapter` (`database/sqlite-pg-adapter.js`) usando `sql.js` (WASM) com tradução SQL PostgreSQL → SQLite (`translatePgToSqlite`), sets `JSON_COLUMNS` / `BOOL_COLUMNS` e funções SQLite registradas (`gen_random_uuid`, `now`, `to_char`, `pg_date_add`, `pg_epoch_diff`, `greatest`, `least`, `jsonb_contains`).
  - **Regra arquitetural crítica:** Toda migration DDL, coluna, constraint e query nova deve existir simultaneamente em `database/schema.sql` **e** em `database/sqlite-pg-adapter.js` (`SQLITE_SCHEMA_DDL` + `_ensureAdditiveColumns` + `JSON_COLUMNS` / `BOOL_COLUMNS`), evitando operadores exclusivamente PostgreSQL não traduzidos pelo adaptador.
- **Módulos Legados / Paralelos a Observar:**
  - `crm/leads-crm.js` (arquivo legado JSON `data/leads_crm.json` ainda importado no `panel/server.js`, mas o CRM multi-tenant oficial V2 lê integralmente do PostgreSQL/SQLite via `chat_sessions` + `customer_profiles`).

---

## 2. Autenticação, Permissões e Isolamento Multi-Tenant

- **JWT & Sessão:** `authService.authenticateRequest(req)` valida token Bearer em todas as rotas `/api/v2/*` (exceto auth públicas, `/api/v2/privacy-policy` e webhooks), extraindo `{ userId, tenantId, role, email }`.
- **Isolamento por `tenant_id`:** Todas as queries de `v2.routes.js`, `webhook.controller.js`, `ai-engine.service.js`, `supplier.service.js`, `knowledge-base.service.js`, `after-hours-followup.service.js` e `scripts/process_followups.js` filtram explicitamente por `tenant_id = $...` usando `decodedUser.tenantId` (ou `tenant_whatsapp_instances` resolvido no webhook).
- **Guards Ativos em `v2.routes.js`:**
  - **SuperAdmin:** rotas `/api/v2/superadmin/*` verificam `is_super_admin` diretamente no banco.
  - **Entitlements (`entitlementsService.evaluateAccess`):** controla trial, assinatura, bloqueio manual e read-only em expiração.
  - **Consentimento LGPD (`v1.0`):** bloqueia rotas operacionais até `privacy_policy_accepted_at` + `privacy_policy_version = 'v1.0'` na tabela `users`.
- **RBAC:** papéis `'admin'`, `'supervisor'`, `'atendente'`, `'operador'` (ex.: trava de concorrência respeita `atendente` quando `locked_by` está ativo por outro usuário).

---

## 3. Motor de Atendimento WhatsApp e CRM Básico Existente

- **Entrada de Webhooks:** `controllers/webhook.controller.js` (`handleEvolutionWebhook`) recebe `messages.upsert`, `call`, `connection.update` e resolve o `tenant_id` pela instância Evolution (`tenant_whatsapp_instances`), tratando JIDs `@lid` via `remoteJidAlt` e normalizando variações de 8º/9º dígito brasileiro (`buildBrJidCandidates`).
- **Anti-Loop, Pausa Humana & Fornecedores:**
  - Mensagens `fromMe` checam `messageCache.isBotSent(messageId)`; se não forem do bot, ativam `pausa_humana` por `pausa_automatica_minutos` (45 min padrão na WarNat Tech).
  - Contatos presentes em `tenant_suppliers` (`ativo = true`) têm automação permanentemente silenciada via `supplierService.findActiveSupplier(tenantId, effectiveJid, remoteJidAlt)` (normalização de telefone em `services/supplier.service.js` -> `normalizePhoneDigits` + `phonesMatch`).
- **Movimentação Automática e Tabelas Existentes do CRM:**
  - **`chat_sessions`:** entidade central do funil/atendimento (`id`, `tenant_id`, `remote_jid`, `client_name`, `status_atendimento` `'ia_ativa'|'pausa_humana'|'transbordado'|'manual'`, `etapa_funil` `'novo'|'qualificacao'|'manual'|'agendado'|'proposta'|'negociacao'|'ganho'|'instalacao'|'validacao'|'pos_venda'|'concluido'|'perdido'`, `dados_lead` JSONB, `lead_score`, `motivo_perda`, `proposta_ativa_id`, `last_interaction`, `unread_count`, `queued_at`, `first_human_reply_at`, `closed_at`).
  - **`customer_profiles`:** dossiê cumulativo por `(tenant_id, remote_jid)` com `nome`, `telefone`, `endereco_completo`, `perfil_resumo`, `metadados` JSONB.
  - **`appointments`:** agendamentos de visitas/instalações no PostgreSQL (gestão local via `agenda_bloqueios`, sem dependência do Google Calendar).
  - **`crm_proposals` & `crm_followups`:** propostas consultivas e follow-ups automáticos (`scripts/process_followups.js`), com cancelamento automático (`status = 'cancelado_resposta'`) quando o cliente responde no webhook.
  - **`chat_messages`, `chat_internal_notes`, `ticket_audit_events`:** histórico WhatsApp, notas internas e trilha de auditoria.
- **Saída de Mensagens:**
  - `services/ai-engine.service.js` (`processTurn`) compila prompt/RAG/agenda, executa tools (`salvar_lead_qualificado`, `avancar_etapa_funil`, `agendar_visita_tecnica`, `gerar_proposta`, etc.), envia texto/áudio via `evolutionService`, salva em `chat_messages` e atualiza `chat_sessions`.
  - Também enviam mensagens: `panel/routes/v2.routes.js` (envio manual de texto/áudio/mídia pelo atendente), `controllers/webhook.controller.js` (aviso de fora do expediente / fallback de mídia / recusa de chamada), `services/after-hours-followup.service.js` e `scripts/process_followups.js`.

---

## 4. Design System e Padrões de UI/UX (`panel/public/index.html`)

- **Identidade Visual:** Dark theme consistente (`bg-dark-900` fundo, `bg-dark-850` containers/cards/sidebar, `bg-dark-800` inputs/subcards, `border-slate-800` / `border-slate-700`, `text-slate-100`/`300`/`400`, destaque índigo `brand-500`/`brand-600`, semânticos `emerald` para sucesso/IA ativa, `amber` para alerta/manual, `rose` para perdas/bloqueios/erros, `cyan`/`blue`/`purple` para métricas e etapas).
- **Navegação:** Menu lateral esquerdo (`#leftSidebar`) dividido em grupos (`Operação` e `Configurações`), com suporte mobile (`toggleMobileSidebar` / `#mobileSidebarBackdrop`).
- **Componentes Padrão:**
  - Cards KPI com ícone em caixa arredondada `w-11 h-11 rounded-xl`, rótulo `text-[11px] uppercase` e número em destaque.
  - Alternância Kanban / Tabela no CRM (`#crmKanbanContainer` / `#crmTableContainer`).
  - Modais em overlay `fixed inset-0 z-50 bg-dark-900/80 backdrop-blur-sm` com header, corpo com scroll e rodapé de ações.
  - Escaping seguro no DOM: `escapeHtml()`, `escapeJsArg()`, `lucide.createIcons()` após renderizações dinâmicas.
- **Lacuna de UI Atual:**
  - Não há ainda badge de semáforo por tempo de último contato (`last_contact_at`) nem filtro de inatividade (`>24h`, `>3d`, `>7d`).
  - Mover para `perdido` no Kanban/select ainda não exige motivo estruturado nem grava histórico múltiplo (`lead_losses`), nem há tela dedicada "Não Fechados / Análise de Perdas" com gráfico no Dashboard e botão de reativação.
  - Não há Ficha 360° com abas (`Dados & Qualificação`, `Timeline de Interações`, `Instalações & Pós-Venda`, `Histórico de Perdas`), nem tela "Instalações e Carteira de Clientes" com cálculo de tempo instalado, garantias (90d/12m) e SLA.
  - `tenant_suppliers` hoje fica apenas em bloco simples dentro da aba IA sem CNPJ, condições comerciais (NF-e, faturamento direto, retirada, prazo, avaliações), categorias de materiais, catálogo de materiais, histórico de preços, comparador `#1 Melhor Preço` ou ranking geral com Score Composto.

---

## 5. Riscos Identificados e Plano de Integração Nativa & Indexação

### Pontos de Risco Mapeados
1. **Conflito Bot vs. Dados Manuais CRM:** Se o webhook ou `ai-engine.service.js` atualizar `chat_sessions` de um lead marcado como `perdido`, `ganho` ou com campos manuais, pode sobrescrever etapa ou ocultar retorno de lead perdido se não houver proteção explícita.
   - *Mitigação:* Preservar `valor_estimado`, `observacoes_tecnicas`, `motivo_perda`, `installations` e `lead_losses` intactos; se um lead `perdido` (`lifecycle_status = 'perdido'` ou `etapa_funil = 'perdido'`) enviar mensagem no WhatsApp, setar `lost_returned_contact = true`, registrar evento na `lead_activities` e exibir badge **"Lead perdido retornou contato"** sem apagar a perda anterior.
2. **Duplicidade de Leads por Telefone / Formato JID (8 vs 9 dígitos BR):** O endpoint `/api/v2/tenant/leads/manual` fazia apenas `cleanPhone` simples sem checar variante BR de 9º dígito nem verificar duplicidade antes de sobrescrever a sessão existente.
   - *Mitigação:* Centralizar `normalizePhoneDigits`, `extractBrazilCore`, `buildBrPhoneVariants` e `buildBrJidCandidates` em helper compartilhado (`services/supplier.service.js` / `services/phone.util.js`), preencher `telefone_normalizado` único lógico por tenant e bloquear/alertar duplicidade amigavelmente no cadastro manual.
3. **Divergência PostgreSQL (Neon) vs SQLite (`sql.js`):** Queries com funções `INTERVAL`, `::uuid`, `ILIKE`, `jsonb`, `JSON_AGG` ou `PATCH` (atualmente `panel/server.js` só lê body para `POST` e `PUT`) podem falhar se não respeitarem o adaptador.
   - *Mitigação:* Atualizar `schema.sql`, `sqlite-pg-adapter.js` (`SQLITE_SCHEMA_DDL`, `_ensureAdditiveColumns`, `JSON_COLUMNS`, `BOOL_COLUMNS`), e habilitar leitura de body para `PATCH` em `panel/server.js` caso necessário, mantendo rotas principais em `GET`/`POST`/`PUT`/`DELETE`.
4. **Regressão de Fornecedores Existentes:** `tenant_suppliers` já armazena fornecedores reais em produção com silenciamento de IA no webhook.
   - *Mitigação:* Estender `tenant_suppliers` exclusivamente com `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` preservando `id`, `tenant_id`, `nome`, `telefone`, `telefone_normalizado`, `empresa`, `categoria`, `observacoes`, `ativo` e o comportamento exato do bloqueio de IA no webhook.
5. **Segurança de Testes WhatsApp:** Risco de disparar mensagens a contatos reais durante testes.
   - *Mitigação:* Trava explícita (`5531983579692` / `31983579692`) nos scripts e verificações de teste WhatsApp, e limpeza dos dados sintéticos de validação após os testes.

### Plano de Modelagem Aditiva & Índices (Fase 2)
1. **Extensão de `chat_sessions` (entidade principal do pipeline CRM):**
   - Campos adicionais: `telefone_normalizado`, `email`, `empresa`, `cpf_cnpj`, `segmento`, `cidade_bairro`, `origem`, `valor_estimado NUMERIC(12,2)`, `responsavel_id UUID`, `tags JSONB DEFAULT '[]'`, `observacoes_tecnicas TEXT`, `lifecycle_status VARCHAR(30) DEFAULT 'ativo'` (`ativo|ganho|perdido|reativado|arquivado`), `last_inbound_at TIMESTAMPTZ`, `last_outbound_at TIMESTAMPTZ`, `last_contact_at TIMESTAMPTZ`, `next_followup_at TIMESTAMPTZ`, `lost_at TIMESTAMPTZ`, `lost_returned_contact BOOLEAN DEFAULT false`.
   - Backfill idempotente para preencher `last_contact_at`, `telefone_normalizado`, `lifecycle_status` em sessões legadas sem alterar dados existentes.
2. **Novas Tabelas CRM Nativas:**
   - `lead_losses`: histórico imutável de perdas (`session_id`, `tenant_id`, `loss_reason`, `loss_details`, `competitor_name`, `lost_from_stage`, `lost_value`, `lost_at`, `reactivate_at`, `reactivated_at`, `created_by`).
   - `lead_activities`: timeline unificada (`session_id`, `tenant_id`, `user_id`, `activity_type`, `channel`, `title`, `description`, `metadata JSONB`, `created_at`).
   - `installations`: carteira de instalações e pós-venda (`tenant_id`, `session_id`, `customer_id`, `title`, `service_type`, `installed_at`, `status`, `equipment_summary`, `service_value`, `equipment_billing_mode`, `service_warranty_until`, `equipment_warranty_until`, `has_sla_contract`, `sla_monthly_value`, `next_preventive_at`, `technical_notes`).
3. **Extensão de `tenant_suppliers` + Módulo de Materiais e Preços:**
   - Novas colunas em `tenant_suppliers`: `razao_social`, `nome_fantasia`, `cnpj`, `inscricao_estadual`, `cidade`, `uf`, `endereco`, `vendedor_nome`, `email`, `site`, `issues_nfe`, `allows_direct_billing`, `pickup_available`, `avg_delivery_days`, `payment_terms`, `min_order_value`, `quality_rating`, `reliability_rating`.
   - Novas tabelas: `material_categories`, `supplier_material_categories`, `materials`, `supplier_material_prices`, `supplier_price_history`.
4. **Índices de Performance Multi-Tenant:**
   - `chat_sessions`: `(tenant_id, telefone_normalizado)`, `(tenant_id, etapa_funil)`, `(tenant_id, lifecycle_status)`, `(tenant_id, last_contact_at DESC)`.
   - `lead_losses`: `(tenant_id, lost_at DESC)`, `(tenant_id, loss_reason)`, `(tenant_id, session_id)`.
   - `lead_activities`: `(tenant_id, session_id, created_at DESC)`.
   - `installations`: `(tenant_id, installed_at DESC)`, `(tenant_id, status)`, `(tenant_id, session_id)`.
   - Fornecedores/Preços: `(tenant_id, material_id, unit_price ASC)`, `(tenant_id, supplier_id, material_id)` unique, `(tenant_id, supplier_id, changed_at DESC)`.

---

**Conclusão da Fase 1:** Auditoria concluída com evidências diretas do código-fonte. Sistema apto para avançar para a **Fase 2 (Modelagem de Dados e Integração Nativa)**.
