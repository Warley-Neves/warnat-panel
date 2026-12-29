// ==============================================================================
// Adaptador PostgreSQL -> SQLite Leve (sql.js WASM, ~49MB RSS total)
// Mantém 100% da aplicação funcionando quando PostgreSQL externo parar/expirar
// ==============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const JSON_COLUMNS = new Set([
  'servicos_oferecidos',
  'regras_agendamento',
  'automacao_dias_semana',
  'metadados',
  'metadata',
  'dados_lead',
  'dias_semana',
  'itens',
  'payload',
  'details',
  'config',
  'tags',
  'parser_warnings',
  'placeholders',
  'missing_recommended',
  'cnaes_secundarios',
  'endereco_completo',
  'tomador_endereco',
  'payload_enviado',
  'resposta_sefaz'
]);

const BOOL_COLUMNS = new Set([
  'ativo',
  'is_super_admin',
  'is_manually_blocked',
  'used',
  'atender_chamadas',
  'automacao_horario_ativo',
  'automacao_enviar_msg_fora_expediente',
  'is_read',
  'pending_after_hours_followup',
  'is_locked',
  'is_paused',
  'has_unread',
  'incluir_assinatura_inicio',
  'lost_returned_contact',
  'has_sla_contract',
  'issues_nfe',
  'allows_direct_billing',
  'pickup_available',
  'in_stock',
  'is_default',
  'include_sla',
  'financial_generated',
  'low_confidence',
  'prices_updated_to_supplier',
  'sent_via_whatsapp',
  'counts_for_mei_default',
  'is_transfer',
  'counts_for_mei_limit',
  'iss_retido',
  'auto_enviar_whatsapp',
  'enviada_whatsapp',
  'is_teste'
]);

const SQLITE_SCHEMA_DDL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS warnat_panel_tenant_settings (
  tenant_id TEXT PRIMARY KEY,
  config TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (now()),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  nome_empresa TEXT NOT NULL,
  documento TEXT,
  plano TEXT DEFAULT 'start',
  limite_conversas_mes INTEGER DEFAULT 300,
  ativo INTEGER DEFAULT 1,
  status TEXT DEFAULT 'TRIALING',
  trial_ends_at TEXT DEFAULT (pg_date_add(now(), '+7 days')),
  is_manually_blocked INTEGER DEFAULT 0,
  admin_notes TEXT,
  courtesy_plan TEXT DEFAULT NULL,
  past_due_since TEXT DEFAULT NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  descricao TEXT,
  cor TEXT DEFAULT '#3b82f6',
  ativo INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT DEFAULT 'admin',
  ativo INTEGER DEFAULT 1,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  privacy_policy_accepted_at TEXT DEFAULT NULL,
  privacy_policy_version TEXT DEFAULT NULL,
  is_super_admin INTEGER DEFAULT 0,
  telefone TEXT,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS tenant_whatsapp_instances (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  instance_name TEXT UNIQUE NOT NULL,
  instance_token TEXT,
  numero_telefone TEXT,
  status TEXT DEFAULT 'disconnected',
  webhook_url TEXT,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS tenant_ai_configs (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  modo_atendimento TEXT DEFAULT 'automacao',
  nome_assistente TEXT DEFAULT 'Natália',
  responsavel_tecnico TEXT DEFAULT 'Warley Santos',
  regiao_atendimento TEXT DEFAULT 'Belo Horizonte, Barreiro e Grande BH',
  taxa_manutencao_reais REAL DEFAULT 140.00,
  tom_de_voz TEXT DEFAULT 'profissional_amigavel',
  sobre_empresa TEXT NOT NULL DEFAULT '',
  servicos_oferecidos TEXT NOT NULL DEFAULT '[]',
  servicos_recusados TEXT,
  regras_agendamento TEXT DEFAULT '{}',
  instrucoes_personalizadas TEXT,
  whatsapp_notificacao_humana TEXT,
  pausa_automatica_minutos INTEGER DEFAULT 45,
  atender_chamadas INTEGER DEFAULT 1,
  mensagem_chamada TEXT DEFAULT 'Olá! Vi que você tentou me ligar por chamada. Como sou a assistente virtual Nat e nossos técnicos estão em visitas técnicas em campo, nosso atendimento aqui pelo WhatsApp é realizado com total agilidade por mensagens de áudio e texto! Como posso te ajudar agora? Pode me mandar um áudio ou escrever aqui o que precisa!',
  responder_com_audio TEXT DEFAULT 'texto',
  voz_ia TEXT DEFAULT 'nova',
  nicho_atuacao TEXT,
  tipo_negocio TEXT DEFAULT 'servicos',
  objetivo_funil TEXT DEFAULT 'agendamento',
  pergunta_inicial_qualificacao TEXT,
  diretrizes_funil TEXT,
  politicas_comerciais TEXT,
  tempo_resposta_segundos INTEGER DEFAULT 3,
  automacao_horario_ativo INTEGER DEFAULT 1,
  automacao_dias_semana TEXT DEFAULT '["segunda","terca","quarta","quinta","sexta","sabado"]',
  automacao_horario_inicio TEXT DEFAULT '08:00',
  automacao_horario_fim TEXT DEFAULT '18:00',
  automacao_enviar_msg_fora_expediente INTEGER DEFAULT 1,
  automacao_fora_expediente_msg TEXT DEFAULT 'Olá! Nosso horário de atendimento é de segunda a sábado das 08:00 às 18:00. Registramos sua mensagem e responderemos assim que retornarmos!',
  incluir_assinatura_inicio INTEGER DEFAULT 0,
  assinatura_inicio_texto TEXT,
  mei_annual_limit_cents INTEGER DEFAULT 8100000,
  empresa_telefone TEXT,
  empresa_email TEXT,
  empresa_endereco TEXT,
  empresa_site TEXT,
  analytics_reset_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS customer_profiles (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  remote_jid TEXT NOT NULL,
  nome TEXT,
  telefone TEXT,
  telefone_normalizado TEXT,
  email TEXT,
  empresa TEXT,
  cpf_cnpj TEXT,
  segmento TEXT,
  endereco_completo TEXT,
  perfil_resumo TEXT,
  metadados TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, remote_jid)
);

CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customer_profiles(id) ON DELETE SET NULL,
  remote_jid TEXT NOT NULL,
  servico TEXT NOT NULL,
  data_agendada TEXT NOT NULL,
  status TEXT DEFAULT 'agendado',
  tipo_agendamento TEXT DEFAULT 'VISITA_TECNICA',
  endereco TEXT,
  google_event_id TEXT,
  google_event_link TEXT,
  valor_estimado REAL,
  observacoes TEXT,
  client_name TEXT,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS crm_proposals (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT,
  customer_id TEXT REFERENCES customer_profiles(id) ON DELETE SET NULL,
  tier TEXT NOT NULL,
  titulo TEXT,
  descricao TEXT,
  valor_total REAL,
  condicoes_pagamento TEXT,
  status TEXT DEFAULT 'enviada',
  itens TEXT DEFAULT '[]',
  metadados TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  remote_jid TEXT NOT NULL,
  client_name TEXT,
  status_atendimento TEXT DEFAULT 'ia_ativa',
  etapa_funil TEXT DEFAULT 'novo',
  atendente_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  priority INTEGER DEFAULT 3,
  locked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  locked_at TEXT,
  queued_at TEXT,
  first_human_reply_at TEXT,
  closed_at TEXT,
  paused_until TEXT,
  dados_lead TEXT DEFAULT '{}',
  unread_count INTEGER DEFAULT 0,
  last_read_at TEXT,
  pending_after_hours_followup INTEGER DEFAULT 0,
  after_hours_notice_sent_at TEXT,
  after_hours_notice_msg_id TEXT,
  after_hours_last_user_msg TEXT,
  after_hours_followup_sent_at TEXT,
  lead_score INTEGER DEFAULT 0,
  motivo_perda TEXT,
  proposta_ativa_id TEXT REFERENCES crm_proposals(id) ON DELETE SET NULL,
  telefone_normalizado TEXT,
  email TEXT,
  empresa TEXT,
  cpf_cnpj TEXT,
  segmento TEXT,
  cidade_bairro TEXT,
  origem TEXT DEFAULT 'WhatsApp Automático',
  valor_estimado REAL,
  responsavel_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  tags TEXT DEFAULT '[]',
  observacoes_tecnicas TEXT,
  lifecycle_status TEXT DEFAULT 'ativo',
  last_inbound_at TEXT,
  last_outbound_at TEXT,
  last_contact_at TEXT,
  next_followup_at TEXT,
  lost_at TEXT,
  lost_returned_contact INTEGER DEFAULT 0,
  last_interaction TEXT DEFAULT (now()),
  created_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, remote_jid)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  message_id TEXT,
  media_type TEXT DEFAULT 'text',
  media_url TEXT,
  is_read INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS agenda_bloqueios (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  data TEXT,
  horario TEXT,
  tipo_recorrencia TEXT DEFAULT 'unica',
  dia_semana TEXT,
  dias_semana TEXT DEFAULT '[]',
  data_fim TEXT,
  tipo_acao TEXT DEFAULT 'bloquear',
  motivo TEXT DEFAULT 'Bloqueado manualmente no painel',
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS user_consents (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  policy_version TEXT NOT NULL,
  accepted_at TEXT DEFAULT (now()),
  ip_address TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS canned_responses (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  atalho TEXT NOT NULL,
  titulo TEXT NOT NULL,
  conteudo TEXT NOT NULL,
  categoria TEXT DEFAULT 'Geral',
  criado_por TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, atalho)
);

CREATE TABLE IF NOT EXISTS chat_internal_notes (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS ticket_audit_events (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  tipo_evento TEXT NOT NULL,
  descricao TEXT NOT NULL,
  metadados TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL,
  pagarme_subscription_id TEXT,
  pagarme_customer_id TEXT,
  status TEXT DEFAULT 'active',
  payment_method TEXT DEFAULT 'credit_card',
  current_period_start TEXT DEFAULT (now()),
  current_period_end TEXT DEFAULT (pg_date_add(now(), '+30 days')),
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pagarme_invoice_id TEXT,
  amount_cents INTEGER NOT NULL,
  status TEXT DEFAULT 'PENDING',
  pix_qr_code TEXT,
  pix_copy_paste TEXT,
  paid_at TEXT,
  due_at TEXT,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS processed_webhooks (
  event_id TEXT PRIMARY KEY,
  event_type TEXT,
  processed_at TEXT DEFAULT (now()),
  payload TEXT DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  admin_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  target_tenant_id TEXT REFERENCES tenants(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  details TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_value TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  used INTEGER DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS knowledge_documents (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  titulo TEXT NOT NULL,
  nome_arquivo TEXT NOT NULL,
  tipo_documento TEXT NOT NULL,
  mime_type TEXT,
  tamanho_bytes INTEGER NOT NULL DEFAULT 0,
  versao TEXT DEFAULT 'v1',
  ativo INTEGER DEFAULT 1,
  total_chunks INTEGER DEFAULT 0,
  metadados TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  token_count INTEGER DEFAULT 0,
  metadados TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS crm_followups (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  tipo TEXT NOT NULL,
  data_prevista TEXT NOT NULL,
  mensagem_planejada TEXT NOT NULL,
  status TEXT DEFAULT 'pendente',
  enviado_em TEXT,
  cancelado_em TEXT,
  motivo_cancelamento TEXT,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS tenant_suppliers (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL,
  telefone_normalizado TEXT NOT NULL,
  empresa TEXT,
  categoria TEXT,
  observacoes TEXT,
  razao_social TEXT,
  nome_fantasia TEXT,
  cnpj TEXT,
  inscricao_estadual TEXT,
  cidade TEXT,
  uf TEXT,
  endereco TEXT,
  vendedor_nome TEXT,
  email TEXT,
  site TEXT,
  issues_nfe INTEGER NOT NULL DEFAULT 1,
  allows_direct_billing INTEGER NOT NULL DEFAULT 0,
  pickup_available INTEGER NOT NULL DEFAULT 1,
  avg_delivery_days INTEGER DEFAULT 2,
  payment_terms TEXT,
  min_order_value REAL DEFAULT 0,
  quality_rating REAL DEFAULT 4.0,
  reliability_rating REAL DEFAULT 4.0,
  ativo INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS lead_losses (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  loss_reason TEXT NOT NULL,
  loss_details TEXT NOT NULL,
  competitor_name TEXT,
  lost_from_stage TEXT,
  lost_value REAL,
  lost_at TEXT NOT NULL DEFAULT (now()),
  reactivate_at TEXT,
  reactivated_at TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS lead_activities (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  activity_type TEXT NOT NULL,
  channel TEXT DEFAULT 'crm',
  title TEXT NOT NULL,
  description TEXT,
  metadata TEXT DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS installations (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  customer_id TEXT REFERENCES customer_profiles(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  service_type TEXT NOT NULL,
  installed_at TEXT,
  status TEXT NOT NULL DEFAULT 'concluida',
  equipment_summary TEXT,
  service_value REAL,
  equipment_billing_mode TEXT DEFAULT 'Faturamento Direto',
  service_warranty_until TEXT,
  equipment_warranty_until TEXT,
  has_sla_contract INTEGER NOT NULL DEFAULT 0,
  sla_monthly_value REAL,
  next_preventive_at TEXT,
  technical_notes TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS material_categories (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  is_default INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS supplier_material_categories (
  supplier_id TEXT NOT NULL REFERENCES tenant_suppliers(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES material_categories(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  PRIMARY KEY (supplier_id, category_id)
);

CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  category_id TEXT REFERENCES material_categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  brand TEXT,
  model_sku TEXT,
  code_sku TEXT,
  item_type TEXT DEFAULT 'equipamento',
  unit TEXT DEFAULT 'un',
  default_cost_cents INTEGER DEFAULT 0,
  default_margin_percent REAL DEFAULT 40.00,
  default_sale_price_cents INTEGER DEFAULT 0,
  technical_spec TEXT,
  warranty_months INTEGER DEFAULT 12,
  specification TEXT,
  ativo INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS supplier_material_prices (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES tenant_suppliers(id) ON DELETE CASCADE,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  unit_price REAL NOT NULL,
  min_qty REAL DEFAULT 1,
  in_stock INTEGER NOT NULL DEFAULT 1,
  price_updated_at TEXT NOT NULL DEFAULT (now()),
  notes TEXT,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, supplier_id, material_id)
);

CREATE TABLE IF NOT EXISTS supplier_price_history (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES tenant_suppliers(id) ON DELETE CASCADE,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  price_id TEXT REFERENCES supplier_material_prices(id) ON DELETE SET NULL,
  previous_price REAL,
  new_price REAL NOT NULL,
  changed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT,
  changed_at TEXT NOT NULL DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  parent_quote_id TEXT,
  session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  customer_id TEXT REFERENCES customer_profiles(id) ON DELETE SET NULL,
  crm_proposal_id TEXT REFERENCES crm_proposals(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  project_address TEXT,
  execution_deadline TEXT,
  payment_terms TEXT,
  service_warranty_text TEXT DEFAULT '90 dias para serviços e mão de obra',
  equipment_warranty_text TEXT DEFAULT '12 meses de garantia do fabricante',
  valid_until TEXT,
  technical_notes TEXT,
  status TEXT NOT NULL DEFAULT 'rascunho',
  billing_regime TEXT NOT NULL DEFAULT 'pacote_fechado',
  pricing_mode TEXT NOT NULL DEFAULT 'margem_alvo',
  target_margin_percent REAL DEFAULT 45.00,
  markup_percent REAL DEFAULT 80.00,
  closed_price_cents INTEGER,
  labor_own_cents INTEGER DEFAULT 0,
  partner_days REAL DEFAULT 0,
  partner_daily_cents INTEGER DEFAULT 0,
  partner_fixed_cents INTEGER DEFAULT 0,
  extra_consumables_cents INTEGER DEFAULT 0,
  travel_cost_cents INTEGER DEFAULT 0,
  warranty_reserve_percent REAL DEFAULT 3.00,
  tax_card_percent REAL DEFAULT 0.00,
  discount_type TEXT DEFAULT 'fixed',
  discount_value REAL DEFAULT 0,
  include_sla INTEGER DEFAULT 0,
  sla_monthly_cents INTEGER DEFAULT 0,
  sla_description TEXT,
  direct_equipment_cents INTEGER DEFAULT 0,
  company_equipment_cents INTEGER DEFAULT 0,
  operational_cost_cents INTEGER DEFAULT 0,
  total_internal_cost_cents INTEGER DEFAULT 0,
  subtotal_equipment_client_cents INTEGER DEFAULT 0,
  subtotal_services_client_cents INTEGER DEFAULT 0,
  discount_cents INTEGER DEFAULT 0,
  final_client_total_cents INTEGER DEFAULT 0,
  estimated_net_profit_cents INTEGER DEFAULT 0,
  estimated_net_margin_percent REAL DEFAULT 0,
  approved_at TEXT,
  financial_generated INTEGER DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, code, version)
);

CREATE TABLE IF NOT EXISTS quote_items (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
  supplier_id TEXT REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
  line_order INTEGER DEFAULT 0,
  item_type TEXT DEFAULT 'equipamento',
  billing_mode TEXT,
  name TEXT NOT NULL,
  brand TEXT,
  model_sku TEXT,
  technical_spec TEXT,
  quantity REAL NOT NULL DEFAULT 1,
  unit TEXT DEFAULT 'un',
  unit_cost_cents INTEGER NOT NULL DEFAULT 0,
  unit_sale_cents INTEGER NOT NULL DEFAULT 0,
  subtotal_cost_cents INTEGER NOT NULL DEFAULT 0,
  subtotal_sale_cents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS supplier_quotes (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_id TEXT REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
  quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  file_name TEXT,
  mime_type TEXT,
  file_size_bytes INTEGER DEFAULT 0,
  file_base64 TEXT,
  source_type TEXT NOT NULL DEFAULT 'text',
  raw_text TEXT,
  parser_status TEXT DEFAULT 'parsed',
  parser_warnings TEXT DEFAULT '[]',
  freight_cents INTEGER DEFAULT 0,
  valid_until TEXT,
  total_cents INTEGER DEFAULT 0,
  prices_updated_to_supplier INTEGER DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS supplier_quote_items (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_quote_id TEXT NOT NULL REFERENCES supplier_quotes(id) ON DELETE CASCADE,
  line_order INTEGER DEFAULT 0,
  raw_line TEXT,
  description TEXT NOT NULL,
  brand TEXT,
  model_sku TEXT,
  quantity REAL DEFAULT 1,
  unit TEXT DEFAULT 'un',
  unit_cost_cents INTEGER DEFAULT 0,
  subtotal_cents INTEGER DEFAULT 0,
  confidence_score REAL DEFAULT 1.00,
  low_confidence INTEGER DEFAULT 0,
  resolution_action TEXT DEFAULT 'adhoc',
  matched_material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS proposal_templates (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category_tag TEXT,
  file_name TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  file_base64 TEXT NOT NULL,
  placeholders TEXT DEFAULT '[]',
  missing_recommended TEXT DEFAULT '[]',
  is_default INTEGER DEFAULT 0,
  ativo INTEGER DEFAULT 1,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS generated_proposals (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  template_id TEXT REFERENCES proposal_templates(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  version INTEGER DEFAULT 1,
  title TEXT,
  docx_filename TEXT,
  pdf_filename TEXT,
  docx_base64 TEXT,
  pdf_base64 TEXT,
  render_engine TEXT DEFAULT 'pdfkit-docx-renderer',
  sent_via_whatsapp INTEGER DEFAULT 0,
  sent_whatsapp_at TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS financial_accounts (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'corrente',
  bank_name TEXT,
  initial_balance_cents INTEGER NOT NULL DEFAULT 0,
  ativo INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS financial_categories (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  type TEXT NOT NULL,
  dre_group TEXT NOT NULL,
  counts_for_mei_default INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  is_default INTEGER DEFAULT 0,
  ativo INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (now()),
  UNIQUE(tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS financial_recurrences (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
  category_id TEXT REFERENCES financial_categories(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  due_day INTEGER NOT NULL,
  payment_method TEXT DEFAULT 'Pix',
  counts_for_mei_limit INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  end_date TEXT,
  session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  installation_id TEXT REFERENCES installations(id) ON DELETE SET NULL,
  supplier_id TEXT REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
  ativo INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS financial_transactions (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
  category_id TEXT REFERENCES financial_categories(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  competence_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  paid_at TEXT,
  payment_method TEXT DEFAULT 'Pix',
  installment_number INTEGER DEFAULT 1,
  installment_total INTEGER DEFAULT 1,
  installment_group_id TEXT,
  is_transfer INTEGER NOT NULL DEFAULT 0,
  transfer_pair_id TEXT,
  counts_for_mei_limit INTEGER NOT NULL DEFAULT 0,
  session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  installation_id TEXT REFERENCES installations(id) ON DELETE SET NULL,
  supplier_id TEXT REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
  recurrence_id TEXT REFERENCES financial_recurrences(id) ON DELETE SET NULL,
  recurrence_period TEXT,
  invoice_number TEXT,
  attachment_name TEXT,
  attachment_mime TEXT,
  attachment_base64 TEXT,
  notes TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_suppliers_tenant_phone ON tenant_suppliers(tenant_id, telefone_normalizado);
CREATE INDEX IF NOT EXISTS idx_chat_messages_flow ON chat_messages(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_appointments_lookup ON appointments(tenant_id, remote_jid, data_agendada DESC);
CREATE INDEX IF NOT EXISTS idx_agenda_bloqueios_tenant ON agenda_bloqueios(tenant_id, data);
CREATE INDEX IF NOT EXISTS idx_lead_losses_session ON lead_losses(tenant_id, session_id, lost_at DESC);
CREATE INDEX IF NOT EXISTS idx_lead_activities_session ON lead_activities(tenant_id, session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_installations_tenant_installed ON installations(tenant_id, installed_at DESC);
CREATE INDEX IF NOT EXISTS idx_sup_mat_prices_best ON supplier_material_prices(tenant_id, material_id, unit_price ASC);
CREATE INDEX IF NOT EXISTS idx_quotes_tenant_status ON quotes(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quote_items_quote ON quote_items(tenant_id, quote_id, line_order);
CREATE INDEX IF NOT EXISTS idx_supplier_quotes_tenant ON supplier_quotes(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proposal_templates_tenant ON proposal_templates(tenant_id, ativo, is_default);
CREATE INDEX IF NOT EXISTS idx_generated_proposals_quote ON generated_proposals(tenant_id, quote_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fin_accounts_tenant ON financial_accounts(tenant_id, ativo);
CREATE INDEX IF NOT EXISTS idx_fin_categories_tenant ON financial_categories(tenant_id, type, sort_order);
CREATE INDEX IF NOT EXISTS idx_fin_tx_tenant_dates ON financial_transactions(tenant_id, due_date, competence_date, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fin_tx_recurrence_period ON financial_transactions(tenant_id, recurrence_id, recurrence_period);

CREATE TABLE IF NOT EXISTS empresa_config_fiscal (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  cnpj TEXT,
  razao_social TEXT,
  nome_fantasia TEXT,
  inscricao_municipal TEXT,
  inscricao_estadual TEXT,
  cnae_principal TEXT,
  cnaes_secundarios TEXT DEFAULT '[]',
  codigo_ibge_municipio TEXT,
  uf TEXT,
  endereco_completo TEXT DEFAULT '{}',
  regime_tributario TEXT NOT NULL DEFAULT 'mei',
  crt INTEGER NOT NULL DEFAULT 4,
  certificado_a1_encrypted TEXT,
  certificado_senha_encrypted TEXT,
  certificado_nome TEXT,
  certificado_validade TEXT,
  certificado_titular TEXT,
  provedor_fiscal TEXT NOT NULL DEFAULT 'sandbox',
  api_token_encrypted TEXT,
  ambiente TEXT NOT NULL DEFAULT 'homologacao',
  serie_nfse TEXT NOT NULL DEFAULT '1',
  ultimo_numero_nfse INTEGER NOT NULL DEFAULT 0,
  serie_nfe TEXT NOT NULL DEFAULT '1',
  ultimo_numero_nfe INTEGER NOT NULL DEFAULT 0,
  serie_nfce TEXT NOT NULL DEFAULT '1',
  ultimo_numero_nfce INTEGER NOT NULL DEFAULT 0,
  limite_anual_mei REAL NOT NULL DEFAULT 81000.00,
  aliquota_iss_padrao REAL DEFAULT 0,
  codigo_servico_padrao TEXT DEFAULT '14.01',
  codigo_nbs_padrao TEXT DEFAULT '120013900',
  auto_enviar_whatsapp INTEGER NOT NULL DEFAULT 0,
  mensagem_whatsapp_padrao TEXT,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);

CREATE TABLE IF NOT EXISTS notas_fiscais (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  tipo_nota TEXT NOT NULL,
  natureza_operacao TEXT NOT NULL DEFAULT 'Prestação de Serviços',
  ambiente TEXT NOT NULL DEFAULT 'homologacao',
  provedor_utilizado TEXT DEFAULT 'sandbox',
  modelo TEXT,
  serie TEXT NOT NULL DEFAULT '1',
  numero INTEGER,
  chave_acesso TEXT,
  protocolo_autorizacao TEXT,
  codigo_verificacao TEXT,
  data_emissao TEXT DEFAULT (now()),
  data_competencia TEXT NOT NULL,
  cliente_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  contrato_id TEXT REFERENCES installations(id) ON DELETE SET NULL,
  orcamento_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  transacao_financeira_id TEXT REFERENCES financial_transactions(id) ON DELETE SET NULL,
  tomador_documento TEXT,
  tomador_nome TEXT,
  tomador_im TEXT,
  tomador_ie TEXT,
  tomador_endereco TEXT DEFAULT '{}',
  tomador_email TEXT,
  tomador_whatsapp TEXT,
  valor_servicos REAL NOT NULL DEFAULT 0,
  valor_produtos REAL NOT NULL DEFAULT 0,
  valor_desconto REAL NOT NULL DEFAULT 0,
  valor_frete REAL NOT NULL DEFAULT 0,
  valor_outras_despesas REAL NOT NULL DEFAULT 0,
  valor_liquido REAL NOT NULL DEFAULT 0,
  iss_retido INTEGER NOT NULL DEFAULT 0,
  aliquota_iss REAL NOT NULL DEFAULT 0,
  valor_iss REAL NOT NULL DEFAULT 0,
  discriminacao_servico TEXT,
  codigo_servico_lc116 TEXT,
  codigo_nbs TEXT,
  cnae_servico TEXT,
  municipio_prestacao_ibge TEXT,
  ibs_cst TEXT,
  ibs_cclass_trib TEXT,
  ibs_base_calculo REAL DEFAULT 0,
  ibs_aliquota_uf REAL DEFAULT 0,
  ibs_aliquota_mun REAL DEFAULT 0,
  ibs_valor REAL DEFAULT 0,
  cbs_cst TEXT,
  cbs_cclass_trib TEXT,
  cbs_base_calculo REAL DEFAULT 0,
  cbs_aliquota REAL DEFAULT 0,
  cbs_valor REAL DEFAULT 0,
  is_cst TEXT,
  is_valor REAL DEFAULT 0,
  regime_reforma_tributaria TEXT DEFAULT 'transicao_2026_dispensa_mei_simples',
  status TEXT NOT NULL DEFAULT 'rascunho',
  motivo_rejeicao TEXT,
  motivo_rejeicao_traduzido TEXT,
  motivo_cancelamento TEXT,
  xml_url TEXT,
  pdf_url TEXT,
  xml_base64 TEXT,
  pdf_base64 TEXT,
  payload_enviado TEXT DEFAULT '{}',
  resposta_sefaz TEXT DEFAULT '{}',
  enviada_whatsapp INTEGER NOT NULL DEFAULT 0,
  enviada_whatsapp_at TEXT,
  autorizada_em TEXT,
  cancelada_em TEXT,
  is_teste INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now()),
  updated_at TEXT DEFAULT (now())
);
CREATE INDEX IF NOT EXISTS idx_notas_fiscais_tenant_status ON notas_fiscais(tenant_id, status, data_competencia DESC);
CREATE INDEX IF NOT EXISTS idx_notas_fiscais_tenant_cliente ON notas_fiscais(tenant_id, cliente_id);

CREATE TABLE IF NOT EXISTS notas_fiscais_itens (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nota_fiscal_id TEXT NOT NULL REFERENCES notas_fiscais(id) ON DELETE CASCADE,
  line_order INTEGER DEFAULT 1,
  tipo_item TEXT NOT NULL DEFAULT 'SERVICO',
  material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
  codigo_item TEXT,
  descricao TEXT NOT NULL,
  codigo_servico_lc116 TEXT,
  codigo_nbs TEXT,
  ncm TEXT,
  cfop TEXT,
  csosn_cst TEXT,
  unidade TEXT DEFAULT 'un',
  quantidade REAL NOT NULL DEFAULT 1,
  valor_unitario REAL NOT NULL DEFAULT 0,
  valor_total REAL NOT NULL DEFAULT 0,
  ibs_cst TEXT,
  ibs_cclass_trib TEXT,
  ibs_base_calculo REAL DEFAULT 0,
  ibs_aliquota_uf REAL DEFAULT 0,
  ibs_aliquota_mun REAL DEFAULT 0,
  ibs_valor REAL DEFAULT 0,
  cbs_cst TEXT,
  cbs_cclass_trib TEXT,
  cbs_base_calculo REAL DEFAULT 0,
  cbs_aliquota REAL DEFAULT 0,
  cbs_valor REAL DEFAULT 0,
  is_cst TEXT,
  is_valor REAL DEFAULT 0,
  created_at TEXT DEFAULT (now())
);
CREATE INDEX IF NOT EXISTS idx_notas_fiscais_itens_nota ON notas_fiscais_itens(tenant_id, nota_fiscal_id, line_order);

CREATE TABLE IF NOT EXISTS notas_fiscais_eventos (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nota_fiscal_id TEXT NOT NULL REFERENCES notas_fiscais(id) ON DELETE CASCADE,
  tipo_evento TEXT NOT NULL,
  protocolo TEXT,
  descricao TEXT,
  detalhes TEXT DEFAULT '{}',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (now())
);
CREATE INDEX IF NOT EXISTS idx_notas_fiscais_eventos_nota ON notas_fiscais_eventos(tenant_id, nota_fiscal_id, created_at DESC);

CREATE TABLE IF NOT EXISTS fiscal_audit_logs (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  summary TEXT,
  details TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (now())
);
CREATE INDEX IF NOT EXISTS idx_fiscal_audit_tenant ON fiscal_audit_logs(tenant_id, created_at DESC);
`;

function parseDateValue(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T12:00:00-03:00`);
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function getSaoPauloParts(dateVal) {
  const d = parseDateValue(dateVal);
  if (!d) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(d);
  const get = t => parts.find(p => p.type === t)?.value || '00';
  let hour = get('hour');
  if (hour === '24') hour = '00';
  return {
    yyyy: get('year'),
    mm: get('month'),
    dd: get('day'),
    hh: hour,
    mi: get('minute'),
    ss: get('second')
  };
}

function formatToChar(val, fmt) {
  const p = getSaoPauloParts(val);
  if (!p) return null;
  return String(fmt || 'YYYY-MM-DD')
    .replace('YYYY', p.yyyy)
    .replace('MM', p.mm)
    .replace('DD', p.dd)
    .replace('HH24', p.hh)
    .replace('MI', p.mi)
    .replace('SS', p.ss);
}

function addIntervalToIso(baseVal, spec) {
  const isDateOnlyInput = typeof baseVal === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(baseVal.trim());
  const d = parseDateValue(baseVal) || new Date();
  const str = String(spec || '').trim();
  const sign = str.startsWith('-') ? -1 : 1;
  const clean = str.replace(/^[+-]\s*/, '');
  let totalMs = 0;
  let hasSubDayUnit = false;
  for (const m of clean.matchAll(/(\d+(?:\.\d+)?)\s*(days?|hours?|minutes?|mins?|seconds?|secs?|months?|years?)/gi)) {
    const qty = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (unit.startsWith('day')) totalMs += qty * 86400000;
    else if (unit.startsWith('hour')) { totalMs += qty * 3600000; hasSubDayUnit = true; }
    else if (unit.startsWith('min')) { totalMs += qty * 60000; hasSubDayUnit = true; }
    else if (unit.startsWith('sec')) { totalMs += qty * 1000; hasSubDayUnit = true; }
    else if (unit.startsWith('month')) totalMs += qty * 30 * 86400000;
    else if (unit.startsWith('year')) totalMs += qty * 365 * 86400000;
  }
  const out = new Date(d.getTime() + sign * totalMs);
  if (isDateOnlyInput && !hasSubDayUnit) {
    return formatToChar(out, 'YYYY-MM-DD');
  }
  return out.toISOString();
}

function extractBalancedParen(str, openParenIdx) {
  let depth = 0;
  let inSingle = false;
  for (let i = openParenIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      if (str[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function rewriteExtractEpoch(sql) {
  let out = sql;
  const re = /\bEXTRACT\s*\(\s*EPOCH\s+FROM\s*/gi;
  let match;
  while ((match = re.exec(out)) !== null) {
    const openIdx = out.indexOf('(', match.index);
    const closeIdx = extractBalancedParen(out, openIdx);
    if (closeIdx === -1) break;
    const inner = out.slice(match.index + match[0].length, closeIdx).trim();
    const unwrapped = (inner.startsWith('(') && extractBalancedParen(inner, 0) === inner.length - 1)
      ? inner.slice(1, -1).trim()
      : inner;
    // Encontra o operador '-' no nível raiz (fora de parênteses/aspas)
    let depth = 0;
    let inSingle = false;
    let minusIdx = -1;
    for (let i = 0; i < unwrapped.length; i++) {
      const c = unwrapped[i];
      if (c === "'") { if (unwrapped[i + 1] === "'") { i++; continue; } inSingle = !inSingle; continue; }
      if (inSingle) continue;
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === '-' && depth === 0) {
        minusIdx = i;
        break;
      }
    }
    if (minusIdx !== -1) {
      const lhs = unwrapped.slice(0, minusIdx).trim();
      const rhs = unwrapped.slice(minusIdx + 1).trim();
      const repl = `pg_epoch_diff(${lhs}, ${rhs})`;
      out = out.slice(0, match.index) + repl + out.slice(closeIdx + 1);
      re.lastIndex = match.index + repl.length;
    } else {
      break;
    }
  }
  return out;
}

function translatePgToSqlite(rawSql) {
  let sql = String(rawSql || '');

  // Mapeia tabela legacy warnat_panel.tenant_settings
  sql = sql.replace(/\bwarnat_panel\.tenant_settings\b/gi, 'warnat_panel_tenant_settings');
  sql = sql.replace(/\bCREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+warnat_panel\b/gi, 'SELECT 1');

  // Consultas de inspeção de tabelas PostgreSQL (migrator.js)
  if (/FROM\s+information_schema\.tables/i.test(sql)) {
    return sql
      .replace(/information_schema\.tables/gi, 'sqlite_master')
      .replace(/table_name/gi, 'name as table_name')
      .replace(/table_schema\s*=\s*'public'/gi, "type = 'table'")
      .replace(/\bname as table_name\s*=\s*ANY\s*\(\s*\$(\d+)(?:::[a-z\[\]]+)?\s*\)/gi, 'pg_any_contains(name, ?$1)')
      .replace(/\bORDER\s+BY\s+name as table_name/gi, 'ORDER BY name');
  }

  // Substitui strings E'\n' (tanto escapadas quanto newline literal de template JS)
  sql = sql.replace(/E'\\n'/g, 'char(10)').replace(/E'\r?\n'/g, 'char(10)');

  // Remove casts de tipo PostgreSQL (::jsonb, ::timestamptz, ::uuid, ::int, ::numeric, ::text[], etc.)
  sql = sql.replace(/::text\[\]/gi, '');
  sql = sql.replace(/::(?:jsonb|json|timestamptz|timestamp|date|uuid|text|varchar(?:\(\d+\))?|numeric|int(?:eger)?|boolean|bool|real)\b/gi, '');

  // Em DDL CREATE TABLE no SQLite, DEFAULT now() precisa de parênteses DEFAULT (now())
  sql = sql.replace(/\bDEFAULT\s+now\(\)/gi, 'DEFAULT (now())');
  sql = sql.replace(/\bjsonb\b/gi, 'TEXT');
  sql = sql.replace(/\btimestamptz\b/gi, 'TEXT');

  // Converte EXTRACT(EPOCH FROM (a - b)) e EXTRACT(HOUR FROM x)
  sql = rewriteExtractEpoch(sql);
  sql = sql.replace(/\bEXTRACT\s*\(\s*HOUR\s+FROM\s+([^)]+)\)/gi, 'pg_extract_hour($1)');

  // Remove AT TIME ZONE 'America/Sao_Paulo' dentro de TO_CHAR (to_char já formata em Brasília)
  sql = sql.replace(/\bAT\s+TIME\s+ZONE\s+'America\/Sao_Paulo'/gi, '');

  // Converte jsonb ->> 'campo' para json_extract(col, '$.campo')
  sql = sql.replace(/([a-zA-Z0-9_.]+)\s*->>\s*'([^']+)'/g, "json_extract($1, '$.$2')");

  // Converte ILIKE em LIKE (nossa função like() customizada ignora acento/caixa)
  sql = sql.replace(/\bILIKE\b/gi, 'LIKE');

  // Converte CURRENT_DATE em função simples pg_current_date() (compatível com ± INTERVAL)
  sql = sql.replace(/\bCURRENT_DATE\b/gi, 'pg_current_date()');

  // Converte $1, $2 -> ?1, ?2 fora de strings simples
  let out = '';
  let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'") {
      if (sql[i + 1] === "'") { out += "''"; i++; continue; }
      inSingle = !inSingle;
      out += c;
      continue;
    }
    if (!inSingle && c === '$' && /\d/.test(sql[i + 1] || '')) {
      out += '?';
      continue;
    }
    out += c;
  }
  sql = out;

  // Converte expr (+|-) INTERVAL '...' em pg_date_add(expr, '±...')
  sql = sql.replace(/([a-zA-Z0-9_().]+|\?\d+)\s*([+-])\s*INTERVAL\s*'([^']+)'/gi, "pg_date_add($1, '$2$3')");

  // Converte @> (contenção de array JSONB)
  sql = sql.replace(/([a-zA-Z0-9_.]+)\s*@>\s*(\?\d+|'[^']*')/g, 'jsonb_contains($1, $2)');

  // Converte = ANY(?1)
  sql = sql.replace(/([a-zA-Z0-9_.]+)\s*=\s*ANY\s*\(\s*(\?\d+)\s*\)/gi, 'pg_any_contains($1, $2)');

  // Converte json_agg(a.* ORDER BY ...) usado em /api/v2/tenant/customers
  sql = sql.replace(
    /json_agg\s*\(\s*([a-zA-Z0-9_]+)\.\*\s+ORDER\s+BY\s+[^)]+\)/gi,
    "json_group_array(json_object('id', $1.id, 'servico', $1.servico, 'data_agendada', $1.data_agendada, 'status', $1.status))"
  );

  // Converte tabela.coluna dentro de ON CONFLICT (...) DO UPDATE SET (SQLite usa excluded/tabela normalmente,
  // mas caso tenha referência qualificada ou EXCLUDED em maiúsculo, normaliza EXCLUDED -> excluded)
  sql = sql.replace(/\bEXCLUDED\./g, 'excluded.');

  // Garante compatibilidade com NULLS FIRST / NULLS LAST (já nativo no SQLite 3.30+)
  return sql;
}

function normalizeSqlParams(params) {
  if (!Array.isArray(params) || params.length === 0) return [];
  return params.map(p => {
    if (p === undefined || p === null) return null;
    if (p instanceof Date) return p.toISOString();
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (Array.isArray(p)) return JSON.stringify(p);
    if (typeof p === 'object') return JSON.stringify(p);
    return p;
  });
}

function hydrateRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, val] of Object.entries(row)) {
    if (val === null || val === undefined) {
      out[k] = null;
      continue;
    }
    if (BOOL_COLUMNS.has(k) && (val === 0 || val === 1 || val === '0' || val === '1')) {
      out[k] = Number(val) === 1;
      continue;
    }
    if (JSON_COLUMNS.has(k) && typeof val === 'string') {
      const trimmed = val.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          out[k] = JSON.parse(trimmed);
          continue;
        } catch {}
      }
    }
    out[k] = val;
  }
  return out;
}

class SqlitePgAdapter {
  constructor(dbFilePath) {
    this.dbFilePath = dbFilePath;
    this.SQL = null;
    this.db = null;
    this.txDepth = 0;
    this.saveTimer = null;
    this.queue = Promise.resolve();
  }

  async init() {
    const initSqlJs = require('sql.js');
    this.SQL = await initSqlJs();
    fs.mkdirSync(path.dirname(this.dbFilePath), { recursive: true });
    if (fs.existsSync(this.dbFilePath)) {
      const buf = fs.readFileSync(this.dbFilePath);
      this.db = new this.SQL.Database(buf);
    } else {
      this.db = new this.SQL.Database();
    }
    this._registerFunctions();
    this.db.run(SQLITE_SCHEMA_DDL);
    this._ensureAdditiveColumns();
    this.persistSync();
  }

  _ensureAdditiveColumns() {
    const ensureCol = (table, col, ddlType) => {
      const info = this.db.exec(`PRAGMA table_info(${table})`);
      const cols = info[0] ? info[0].values.map(r => r[1]) : [];
      if (!cols.includes(col)) {
        this.db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlType}`);
      }
    };
    ensureCol('tenant_ai_configs', 'incluir_assinatura_inicio', 'INTEGER DEFAULT 0');
    ensureCol('tenant_ai_configs', 'assinatura_inicio_texto', 'TEXT');
    // Extensões CRM nativo
    ensureCol('customer_profiles', 'telefone_normalizado', 'TEXT');
    ensureCol('customer_profiles', 'email', 'TEXT');
    ensureCol('customer_profiles', 'empresa', 'TEXT');
    ensureCol('customer_profiles', 'cpf_cnpj', 'TEXT');
    ensureCol('customer_profiles', 'segmento', 'TEXT');
    ensureCol('chat_sessions', 'telefone_normalizado', 'TEXT');
    ensureCol('chat_sessions', 'email', 'TEXT');
    ensureCol('chat_sessions', 'empresa', 'TEXT');
    ensureCol('chat_sessions', 'cpf_cnpj', 'TEXT');
    ensureCol('chat_sessions', 'segmento', 'TEXT');
    ensureCol('chat_sessions', 'cidade_bairro', 'TEXT');
    ensureCol('chat_sessions', 'origem', "TEXT DEFAULT 'WhatsApp Automático'");
    ensureCol('chat_sessions', 'valor_estimado', 'REAL');
    ensureCol('chat_sessions', 'responsavel_id', 'TEXT');
    ensureCol('chat_sessions', 'tags', "TEXT DEFAULT '[]'");
    ensureCol('chat_sessions', 'observacoes_tecnicas', 'TEXT');
    ensureCol('chat_sessions', 'lifecycle_status', "TEXT DEFAULT 'ativo'");
    ensureCol('chat_sessions', 'last_inbound_at', 'TEXT');
    ensureCol('chat_sessions', 'last_outbound_at', 'TEXT');
    ensureCol('chat_sessions', 'last_contact_at', 'TEXT');
    ensureCol('chat_sessions', 'next_followup_at', 'TEXT');
    ensureCol('chat_sessions', 'lost_at', 'TEXT');
    ensureCol('chat_sessions', 'lost_returned_contact', 'INTEGER DEFAULT 0');
    // Extensões módulo de fornecedores
    ensureCol('tenant_suppliers', 'razao_social', 'TEXT');
    ensureCol('tenant_suppliers', 'nome_fantasia', 'TEXT');
    ensureCol('tenant_suppliers', 'cnpj', 'TEXT');
    ensureCol('tenant_suppliers', 'inscricao_estadual', 'TEXT');
    ensureCol('tenant_suppliers', 'cidade', 'TEXT');
    ensureCol('tenant_suppliers', 'uf', 'TEXT');
    ensureCol('tenant_suppliers', 'endereco', 'TEXT');
    ensureCol('tenant_suppliers', 'vendedor_nome', 'TEXT');
    ensureCol('tenant_suppliers', 'email', 'TEXT');
    ensureCol('tenant_suppliers', 'site', 'TEXT');
    ensureCol('tenant_suppliers', 'issues_nfe', 'INTEGER NOT NULL DEFAULT 1');
    ensureCol('tenant_suppliers', 'allows_direct_billing', 'INTEGER NOT NULL DEFAULT 0');
    ensureCol('tenant_suppliers', 'pickup_available', 'INTEGER NOT NULL DEFAULT 1');
    ensureCol('tenant_suppliers', 'avg_delivery_days', 'INTEGER DEFAULT 2');
    ensureCol('tenant_suppliers', 'payment_terms', 'TEXT');
    ensureCol('tenant_suppliers', 'min_order_value', 'REAL DEFAULT 0');
    ensureCol('tenant_suppliers', 'quality_rating', 'REAL DEFAULT 4.0');
    ensureCol('tenant_suppliers', 'reliability_rating', 'REAL DEFAULT 4.0');
    // Extensões catálogo unificado, empresa, instalações & orçamentos/financeiro
    ensureCol('tenant_ai_configs', 'mei_annual_limit_cents', 'INTEGER DEFAULT 8100000');
    ensureCol('tenant_ai_configs', 'empresa_telefone', 'TEXT');
    ensureCol('tenant_ai_configs', 'empresa_email', 'TEXT');
    ensureCol('tenant_ai_configs', 'empresa_endereco', 'TEXT');
    ensureCol('tenant_ai_configs', 'empresa_site', 'TEXT');
    ensureCol('materials', 'code_sku', 'TEXT');
    ensureCol('materials', 'item_type', "TEXT DEFAULT 'equipamento'");
    ensureCol('materials', 'default_cost_cents', 'INTEGER DEFAULT 0');
    ensureCol('materials', 'default_margin_percent', 'REAL DEFAULT 40.00');
    ensureCol('materials', 'default_sale_price_cents', 'INTEGER DEFAULT 0');
    ensureCol('materials', 'technical_spec', 'TEXT');
    ensureCol('materials', 'warranty_months', 'INTEGER DEFAULT 12');
    ensureCol('installations', 'quote_id', 'TEXT');
    // Extensões fiscais em clientes e transações financeiras
    ['inscricao_municipal', 'inscricao_estadual', 'cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'uf', 'codigo_ibge_municipio'].forEach(col => {
      ensureCol('chat_sessions', col, 'TEXT');
      ensureCol('customer_profiles', col, 'TEXT');
    });
    ensureCol('financial_transactions', 'nota_fiscal_id', 'TEXT');
    ensureCol('notas_fiscais', 'is_teste', 'INTEGER NOT NULL DEFAULT 0');
    // Índices dependentes de colunas aditivas (criados após garantir as colunas em bancos pré-existentes)
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_customer_profiles_phone_norm ON customer_profiles(tenant_id, telefone_normalizado);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_chat_sessions_phone_norm ON chat_sessions(tenant_id, telefone_normalizado);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_chat_sessions_last_contact ON chat_sessions(tenant_id, last_contact_at DESC);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_chat_sessions_lifecycle ON chat_sessions(tenant_id, lifecycle_status);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_tenant_suppliers_cnpj ON tenant_suppliers(tenant_id, cnpj);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_materials_tenant_type ON materials(tenant_id, item_type, ativo);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_installations_quote ON installations(tenant_id, quote_id);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_nota_fiscal ON financial_transactions(tenant_id, nota_fiscal_id);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_notas_fiscais_teste ON notas_fiscais(tenant_id, is_teste, status);`);
    // Backfill seguro em SQLite para sessões antigas
    try {
      this.db.run(`
        UPDATE chat_sessions
        SET last_contact_at = COALESCE(last_contact_at, last_interaction, created_at, now()),
            lifecycle_status = CASE
              WHEN etapa_funil = 'perdido' THEN 'perdido'
              WHEN etapa_funil IN ('ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido') THEN 'ganho'
              ELSE COALESCE(NULLIF(lifecycle_status, ''), 'ativo')
            END
        WHERE last_contact_at IS NULL OR lifecycle_status IS NULL;
      `);
    } catch {}
  }

  _registerFunctions() {
    const db = this.db;
    db.create_function('gen_random_uuid', () => crypto.randomUUID());
    db.create_function('now', () => new Date().toISOString());
    db.create_function('pg_current_date', () => formatToChar(new Date(), 'YYYY-MM-DD'));
    db.create_function('pg_advisory_xact_lock', (k) => '');
    db.create_function('pg_advisory_xact_lock', (k1, k2) => '');
    db.create_function('hashtext', (s) => {
      const str = String(s || '');
      let h = 0;
      for (let i = 0; i < str.length; i++) {
        h = ((h << 5) - h + str.charCodeAt(i)) | 0;
      }
      return h;
    });
    db.create_function('pg_date_add', (baseVal, spec) => addIntervalToIso(baseVal, spec));
    db.create_function('to_char', (val, fmt) => formatToChar(val, fmt));
    db.create_function('pg_extract_hour', (val) => {
      const p = getSaoPauloParts(val);
      return p ? parseInt(p.hh, 10) : null;
    });
    db.create_function('to_timestamp', (epochSec) => {
      const n = Number(epochSec) || 0;
      return new Date(n * 1000).toISOString();
    });
    db.create_function('pg_epoch_diff', (aVal, bVal) => {
      const a = parseDateValue(aVal);
      const b = parseDateValue(bVal);
      if (!a || !b) return null;
      return (a.getTime() - b.getTime()) / 1000.0;
    });
    db.create_function('left', (s, n) => {
      if (s === null || s === undefined) return null;
      return String(s).slice(0, Number(n) || 0);
    });
    const pickExtreme = (vals, findMax) => {
      const clean = vals.filter(v => v !== null && v !== undefined && v !== '');
      if (clean.length === 0) return null;
      const allNums = clean.every(v => typeof v === 'number' && Number.isFinite(v));
      return clean.reduce((m, cur) => {
        if (allNums) return findMax ? (cur > m ? cur : m) : (cur < m ? cur : m);
        return findMax ? (String(cur) > String(m) ? cur : m) : (String(cur) < String(m) ? cur : m);
      });
    };
    db.create_function('greatest', (a, b) => pickExtreme([a, b], true));
    db.create_function('greatest', (a, b, c) => pickExtreme([a, b, c], true));
    db.create_function('greatest', (a, b, c, d) => pickExtreme([a, b, c, d], true));
    db.create_function('least', (a, b) => pickExtreme([a, b], false));
    db.create_function('least', (a, b, c) => pickExtreme([a, b, c], false));
    db.create_function('least', (a, b, c, d) => pickExtreme([a, b, c, d], false));
    db.create_function('jsonb_contains', (haystack, needle) => {
      try {
        const arr = typeof haystack === 'string' ? JSON.parse(haystack) : haystack;
        const target = typeof needle === 'string' ? JSON.parse(needle) : needle;
        if (!Array.isArray(arr)) return 0;
        if (Array.isArray(target)) return target.every(item => arr.includes(item)) ? 1 : 0;
        return arr.includes(target) ? 1 : 0;
      } catch {
        return 0;
      }
    });
    db.create_function('pg_any_contains', (val, arrJson) => {
      try {
        const arr = typeof arrJson === 'string' ? JSON.parse(arrJson) : arrJson;
        if (!Array.isArray(arr)) return 0;
        return arr.includes(val) ? 1 : 0;
      } catch {
        return 0;
      }
    });
    // LIKE Unicode-aware (suporta ç/á/é/ã/õ em ILIKE e LIKE no SQLite)
    db.create_function('like', (pattern, value) => {
      if (pattern === null || value === null || pattern === undefined || value === undefined) return 0;
      const escaped = String(pattern)
        .toLowerCase()
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/%/g, '[\\s\\S]*')
        .replace(/_/g, '.');
      return new RegExp(`^${escaped}$`, 'i').test(String(value)) ? 1 : 0;
    });
  }

  persistSync() {
    if (!this.db) return;
    const data = this.db.export();
    const tmpPath = `${this.dbFilePath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, this.dbFilePath);
  }

  schedulePersist() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.persistSync();
      } catch (e) {
        console.warn('[SQLite Adapter] Aviso ao persistir snapshot:', e.message);
      }
    }, 50);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  acquireLock() {
    let releaseFn;
    const next = new Promise(resolve => { releaseFn = resolve; });
    const prev = this.queue;
    this.queue = this.queue.then(() => next);
    return prev.then(() => {
      let released = false;
      return () => {
        if (!released) {
          released = true;
          releaseFn();
        }
      };
    });
  }

  _execRaw(rawSql, params) {
    const trimmed = String(rawSql || '').trim();
    if (!trimmed) return { rows: [], rowCount: 0 };

    // Se migrator.js enviar o script completo schema.sql (contém DO $$ ou múltiplos ';'),
    // garantimos que o schema SQLite idempotente está aplicado sem falhar em DDL específico do Postgres.
    if ((!params || params.length === 0) && (trimmed.includes('DO $$') || (trimmed.match(/;/g) || []).length > 3)) {
      this.db.run(SQLITE_SCHEMA_DDL);
      this._ensureAdditiveColumns();
      this.schedulePersist();
      return { rows: [], rowCount: 0 };
    }

    if (/^\s*BEGIN\s*;?\s*$/i.test(trimmed)) {
      if (this.txDepth === 0) this.db.run('BEGIN IMMEDIATE');
      this.txDepth++;
      return { rows: [], rowCount: 0 };
    }
    if (/^\s*COMMIT\s*;?\s*$/i.test(trimmed)) {
      if (this.txDepth > 0) {
        this.txDepth--;
        if (this.txDepth === 0) {
          this.db.run('COMMIT');
          this.persistSync();
        }
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^\s*ROLLBACK\s*;?\s*$/i.test(trimmed)) {
      if (this.txDepth > 0) {
        this.txDepth = 0;
        try { this.db.run('ROLLBACK'); } catch {}
      }
      return { rows: [], rowCount: 0 };
    }

    const sql = translatePgToSqlite(trimmed);
    const cleanParams = normalizeSqlParams(params);
    const stmt = this.db.prepare(sql);
    const rows = [];
    try {
      if (cleanParams.length > 0) {
        stmt.bind(cleanParams);
      }
      while (stmt.step()) {
        rows.push(hydrateRow(stmt.getAsObject()));
      }
    } finally {
      stmt.free();
    }

    const isWrite = /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(sql);
    const changes = isWrite ? this.db.getRowsModified() : rows.length;
    if (isWrite && this.txDepth === 0) {
      this.schedulePersist();
    }
    return {
      rows,
      rowCount: isWrite ? (rows.length > 0 ? rows.length : changes) : rows.length
    };
  }

  async query(rawSql, params) {
    const release = await this.acquireLock();
    try {
      return this._execRaw(rawSql, params);
    } finally {
      release();
    }
  }

  async getClient() {
    const release = await this.acquireLock();
    let released = false;
    return {
      query: async (rawSql, params) => this._execRaw(rawSql, params),
      release: () => {
        if (!released) {
          released = true;
          if (this.txDepth > 0) {
            this.txDepth = 0;
            try { this.db.run('ROLLBACK'); } catch {}
          }
          release();
        }
      }
    };
  }

  async close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.db) {
      this.persistSync();
      this.db.close();
      this.db = null;
    }
  }
}

module.exports = { SqlitePgAdapter, translatePgToSqlite };
