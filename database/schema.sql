-- ==============================================================================
-- SAAS MULTI-TENANT ENGINE - PRODUCTION DATABASE SCHEMA (8 TABLES)
-- Strict tenant_id isolation, cumulative customer memory & authentication
-- ==============================================================================

-- gen_random_uuid() é nativo no PostgreSQL 13+ e no PostgreSQL embutido (PGlite), sem exigir extensões externas.

-- ------------------------------------------------------------------------------
-- 1. Empresas Assinantes (Tenants)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nome_empresa VARCHAR(150) NOT NULL,
    documento VARCHAR(20),
    plano VARCHAR(50) DEFAULT 'start',
    limite_conversas_mes INT DEFAULT 300,
    ativo BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ------------------------------------------------------------------------------
-- 2. Usuários Administrativos do Tenant
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    nome VARCHAR(100) NOT NULL,
    email VARCHAR(150) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(20) DEFAULT 'admin', -- 'admin', 'supervisor', 'atendente'
    ativo BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_users_tenant_email ON users(tenant_id, email);
CREATE INDEX IF NOT EXISTS idx_users_tenant_id ON users(tenant_id);

-- ------------------------------------------------------------------------------
-- 3. Instâncias de Conexão WhatsApp (Evolution API)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_whatsapp_instances (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    instance_name VARCHAR(100) UNIQUE NOT NULL,
    instance_token VARCHAR(255),
    numero_telefone VARCHAR(25),
    status VARCHAR(30) DEFAULT 'disconnected', -- 'connecting', 'open', 'disconnected'
    webhook_url VARCHAR(500),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_instances_tenant_id ON tenant_whatsapp_instances(tenant_id);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_tenant_whatsapp_instances_tenant'
  ) THEN
    ALTER TABLE tenant_whatsapp_instances ADD CONSTRAINT uq_tenant_whatsapp_instances_tenant UNIQUE (tenant_id);
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 4. Configurações Comerciais e Regras da IA por Tenant
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_ai_configs (
    tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    modo_atendimento VARCHAR(30) DEFAULT 'automacao', -- 'automacao' (IA ativa) ou 'manual' (atendimento humano para todo o tenant)
    nome_assistente VARCHAR(60) DEFAULT 'Natália',
    responsavel_tecnico VARCHAR(100) DEFAULT 'Warley Santos',
    regiao_atendimento VARCHAR(150) DEFAULT 'Belo Horizonte, Barreiro e Grande BH',
    taxa_manutencao_reais NUMERIC(10,2) DEFAULT 140.00,
    tom_de_voz VARCHAR(50) DEFAULT 'profissional_amigavel',
    sobre_empresa TEXT NOT NULL,
    servicos_oferecidos JSONB NOT NULL DEFAULT '[]', -- [{ "nome": "...", "faixa_preco": "...", "detalhes": "..." }]
    servicos_recusados TEXT,
    regras_agendamento JSONB DEFAULT '{}',
    instrucoes_personalizadas TEXT,
    whatsapp_notificacao_humana VARCHAR(25),
    pausa_automatica_minutos INT DEFAULT 45,
    automacao_horario_ativo BOOLEAN DEFAULT true,
    automacao_dias_semana JSONB DEFAULT '["segunda","terca","quarta","quinta","sexta","sabado"]'::jsonb,
    automacao_horario_inicio VARCHAR(10) DEFAULT '08:00',
    automacao_horario_fim VARCHAR(10) DEFAULT '18:00',
    automacao_enviar_msg_fora_expediente BOOLEAN DEFAULT true,
    automacao_fora_expediente_msg TEXT DEFAULT 'Olá! Nosso horário de atendimento é de segunda a sábado das 08:00 às 18:00. Registramos sua mensagem e responderemos assim que retornarmos!',
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Migrações seguras idempotentes para tenant_ai_configs
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS modo_atendimento VARCHAR(30) DEFAULT 'automacao';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS nome_assistente VARCHAR(60) DEFAULT 'Natália';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS responsavel_tecnico VARCHAR(100) DEFAULT 'Warley Santos';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS regiao_atendimento VARCHAR(150) DEFAULT 'Belo Horizonte, Barreiro e Grande BH';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS taxa_manutencao_reais NUMERIC(10,2) DEFAULT 140.00;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS instrucoes_personalizadas TEXT;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS atender_chamadas BOOLEAN DEFAULT true;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS mensagem_chamada TEXT DEFAULT 'Olá! Vi que você tentou me ligar por chamada. Como sou a assistente virtual Nat e nossos técnicos estão em visitas técnicas em campo, nosso atendimento aqui pelo WhatsApp é realizado com total agilidade por mensagens de áudio e texto! Como posso te ajudar agora? Pode me mandar um áudio ou escrever aqui o que precisa!';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS responder_com_audio VARCHAR(30) DEFAULT 'texto';
ALTER TABLE tenant_ai_configs ALTER COLUMN responder_com_audio SET DEFAULT 'texto';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS voz_ia VARCHAR(20) DEFAULT 'nova';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS nicho_atuacao VARCHAR(150);
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS tipo_negocio VARCHAR(50) DEFAULT 'servicos';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS objetivo_funil VARCHAR(100) DEFAULT 'agendamento';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS pergunta_inicial_qualificacao TEXT;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS diretrizes_funil TEXT;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS politicas_comerciais TEXT;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS tempo_resposta_segundos INT DEFAULT 3;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS automacao_horario_ativo BOOLEAN DEFAULT true;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS automacao_dias_semana JSONB DEFAULT '["segunda","terca","quarta","quinta","sexta","sabado"]'::jsonb;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS automacao_horario_inicio VARCHAR(10) DEFAULT '08:00';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS automacao_horario_fim VARCHAR(10) DEFAULT '18:00';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS automacao_enviar_msg_fora_expediente BOOLEAN DEFAULT true;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS automacao_fora_expediente_msg TEXT DEFAULT 'Olá! Nosso horário de atendimento é de segunda a sábado das 08:00 às 18:00. Registramos sua mensagem e responderemos assim que retornarmos!';
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS incluir_assinatura_inicio BOOLEAN DEFAULT false;
ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS assinatura_inicio_texto VARCHAR(150);

-- ------------------------------------------------------------------------------
-- 5. Dossiê Permanente do Cliente Final (Memória de Longo Prazo)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    remote_jid VARCHAR(60) NOT NULL,
    nome VARCHAR(100),
    telefone VARCHAR(25),
    endereco_completo TEXT,
    perfil_resumo TEXT, -- Resumo cumulativo de interações anteriores e preferências
    metadados JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uk_tenant_customer UNIQUE(tenant_id, remote_jid)
);
CREATE INDEX IF NOT EXISTS idx_customer_lookup ON customer_profiles(tenant_id, remote_jid);

-- ------------------------------------------------------------------------------
-- 6. Histórico de Agendamentos e Ordens de Serviço
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES customer_profiles(id) ON DELETE SET NULL,
    remote_jid VARCHAR(60) NOT NULL,
    servico VARCHAR(150) NOT NULL,
    data_agendada TIMESTAMPTZ NOT NULL,
    status VARCHAR(30) DEFAULT 'agendado', -- 'agendado', 'concluido', 'cancelado'
    tipo_agendamento VARCHAR(50) DEFAULT 'VISITA_TECNICA',
    endereco TEXT,
    google_event_id VARCHAR(255),
    google_event_link TEXT,
    valor_estimado NUMERIC(10, 2),
    observacoes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_appointments_lookup ON appointments(tenant_id, remote_jid, data_agendada DESC);

-- Migrações seguras idempotentes para appointments
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS client_name VARCHAR(150);
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS tipo_agendamento VARCHAR(50) DEFAULT 'VISITA_TECNICA';
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS endereco TEXT;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS google_event_id VARCHAR(255);
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS google_event_link TEXT;

-- ------------------------------------------------------------------------------
-- 7. Sessões de Atendimento e Human-in-the-Loop
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chat_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    remote_jid VARCHAR(60) NOT NULL,
    client_name VARCHAR(150),
    status_atendimento VARCHAR(30) DEFAULT 'ia_ativa' CHECK (status_atendimento IN ('ia_ativa', 'pausa_humana', 'transbordado', 'manual')),
    etapa_funil VARCHAR(30) DEFAULT 'novo', -- 'novo', 'qualificacao', 'manual', 'agendado', 'concluido', 'perdido'
    atendente_id UUID REFERENCES users(id) ON DELETE SET NULL,
    paused_until TIMESTAMPTZ,
    dados_lead JSONB DEFAULT '{}',
    last_interaction TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uk_tenant_session UNIQUE(tenant_id, remote_jid)
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_tenant_jid ON chat_sessions(tenant_id, remote_jid);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_paused_until ON chat_sessions(paused_until);

-- ------------------------------------------------------------------------------
-- 8. Mensagens da Sessão
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    role VARCHAR(20) NOT NULL, -- 'user', 'assistant', 'system'
    content TEXT NOT NULL,
    message_id VARCHAR(150), -- Rastreamento único Evolution API (anti-loop)
    media_type VARCHAR(30) DEFAULT 'text', -- 'text', 'audio', 'call_voice', 'call_video', 'image', 'document'
    media_url TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_flow ON chat_messages(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_tenant ON chat_messages(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_msg_id ON chat_messages(message_id);

-- Migrações seguras idempotentes para chat_messages e chat_sessions (Leitura & Bolinha Verde)
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS media_type VARCHAR(30) DEFAULT 'text';
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS media_url TEXT;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS is_read BOOLEAN DEFAULT false;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS unread_count INT DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_chat_sessions_unread ON chat_sessions(tenant_id, unread_count);
CREATE INDEX IF NOT EXISTS idx_chat_messages_unread ON chat_messages(session_id, role, is_read);

-- Migrações seguras idempotentes para retomada automática no início do expediente (fora do horário)
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS pending_after_hours_followup BOOLEAN DEFAULT false;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS after_hours_notice_sent_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS after_hours_notice_msg_id VARCHAR(150);
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS after_hours_last_user_msg TEXT;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS after_hours_followup_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_chat_sessions_after_hours_pending ON chat_sessions(pending_after_hours_followup) WHERE pending_after_hours_followup = true;

-- ------------------------------------------------------------------------------
-- ADAPTAÇÃO IDEMPOTENTE PARA TABELAS PRÉ-EXISTENTES
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    -- Garante constraint uk_tenant_session caso já existisse sob outro nome
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uk_tenant_session'
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'uq_tenant_remote_jid'
        ) THEN
            ALTER TABLE chat_sessions RENAME CONSTRAINT uq_tenant_remote_jid TO uk_tenant_session;
        ELSE
            ALTER TABLE chat_sessions ADD CONSTRAINT uk_tenant_session UNIQUE(tenant_id, remote_jid);
        END IF;
    END IF;

    -- Garante coluna message_id em chat_messages
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'chat_messages' AND column_name = 'message_id'
    ) THEN
        ALTER TABLE chat_messages ADD COLUMN message_id VARCHAR(150);
    END IF;

    -- Garante colunas client_name e created_at em chat_sessions
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'chat_sessions' AND column_name = 'client_name'
    ) THEN
        ALTER TABLE chat_sessions ADD COLUMN client_name VARCHAR(150);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'chat_sessions' AND column_name = 'created_at'
    ) THEN
        ALTER TABLE chat_sessions ADD COLUMN created_at TIMESTAMPTZ DEFAULT NOW();
    END IF;

    -- Garante colunas ativo e updated_at em users
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'users' AND column_name = 'ativo'
    ) THEN
        ALTER TABLE users ADD COLUMN ativo BOOLEAN DEFAULT TRUE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'users' AND column_name = 'updated_at'
    ) THEN
        ALTER TABLE users ADD COLUMN updated_at TIMESTAMPTZ DEFAULT NOW();
    END IF;

    -- Garante colunas etapa_funil e atendente_id em chat_sessions
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'chat_sessions' AND column_name = 'etapa_funil'
    ) THEN
        ALTER TABLE chat_sessions ADD COLUMN etapa_funil VARCHAR(30) DEFAULT 'novo';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'chat_sessions' AND column_name = 'atendente_id'
    ) THEN
        ALTER TABLE chat_sessions ADD COLUMN atendente_id UUID REFERENCES users(id) ON DELETE SET NULL;
    END IF;

    -- Atualiza constraint users_role_check para suportar admin, supervisor, atendente, operador
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'supervisor', 'atendente', 'operador'));

    -- Índices adicionais para tabelas adaptadas
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_etapa_funil ON chat_sessions(etapa_funil);

    -- Tabela de bloqueios e regras de disponibilidade da agenda (dias, horários e recorrência)
    CREATE TABLE IF NOT EXISTS agenda_bloqueios (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        data DATE,
        horario VARCHAR(10),
        tipo_recorrencia VARCHAR(30) DEFAULT 'unica', -- 'unica' (data específica), 'semanal' (toda semana), 'intervalo' (período de recesso/férias)
        dia_semana VARCHAR(20), -- 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo'
        dias_semana JSONB DEFAULT '[]', -- múltiplos dias para recorrência semanal
        data_fim DATE, -- para intervalos de datas (ex: recesso de fim de ano)
        tipo_acao VARCHAR(20) DEFAULT 'bloquear', -- 'bloquear' (trava) ou 'liberar' (exceção aberta para agendar)
        motivo VARCHAR(255) DEFAULT 'Bloqueado manualmente no painel',
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE agenda_bloqueios ALTER COLUMN data DROP NOT NULL;
    ALTER TABLE agenda_bloqueios ADD COLUMN IF NOT EXISTS tipo_recorrencia VARCHAR(30) DEFAULT 'unica';
    ALTER TABLE agenda_bloqueios ADD COLUMN IF NOT EXISTS dia_semana VARCHAR(20);
    ALTER TABLE agenda_bloqueios ADD COLUMN IF NOT EXISTS dias_semana JSONB DEFAULT '[]';
    ALTER TABLE agenda_bloqueios ADD COLUMN IF NOT EXISTS data_fim DATE;
    ALTER TABLE agenda_bloqueios ADD COLUMN IF NOT EXISTS tipo_acao VARCHAR(20) DEFAULT 'bloquear';
    CREATE INDEX IF NOT EXISTS idx_agenda_bloqueios_tenant_data ON agenda_bloqueios(tenant_id, data);
    CREATE INDEX IF NOT EXISTS idx_agenda_bloqueios_recorrencia ON agenda_bloqueios(tenant_id, tipo_recorrencia, dia_semana);
    CREATE INDEX IF NOT EXISTS idx_agenda_bloqueios_intervalo ON agenda_bloqueios(tenant_id, data, data_fim);

    -- --------------------------------------------------------------------------
    -- 9. GESTÃO DE DEPARTAMENTOS / SETORES OMNICHANNEL
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS departments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        nome VARCHAR(100) NOT NULL,
        descricao TEXT,
        cor VARCHAR(30) DEFAULT '#3b82f6',
        ativo BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_departments_tenant ON departments(tenant_id);

    -- Vínculo de Membros da Equipe com Departamentos / Equipes
    ALTER TABLE users ADD COLUMN IF NOT EXISTS department_id UUID REFERENCES departments(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_users_department_id ON users(department_id);

    -- --------------------------------------------------------------------------
    -- 9.1 GESTÃO DE CONSENTIMENTO & POLÍTICA DE PRIVACIDADE (LGPD LEI 13.709/18)
    -- --------------------------------------------------------------------------
    ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_policy_accepted_at TIMESTAMPTZ DEFAULT NULL;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_policy_version VARCHAR(20) DEFAULT NULL;

    CREATE TABLE IF NOT EXISTS user_consents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        policy_version VARCHAR(20) NOT NULL,
        accepted_at TIMESTAMPTZ DEFAULT NOW(),
        ip_address VARCHAR(50),
        user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_user_consents_user ON user_consents(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_consents_tenant ON user_consents(tenant_id);

    -- --------------------------------------------------------------------------
    -- 10. RESPOSTAS RÁPIDAS (CANNED RESPONSES)
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS canned_responses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        atalho VARCHAR(50) NOT NULL,
        titulo VARCHAR(120) NOT NULL,
        conteudo TEXT NOT NULL,
        categoria VARCHAR(60) DEFAULT 'Geral',
        criado_por UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uk_tenant_canned_shortcut UNIQUE(tenant_id, atalho)
    );
    CREATE INDEX IF NOT EXISTS idx_canned_lookup ON canned_responses(tenant_id, atalho);

    -- --------------------------------------------------------------------------
    -- 11. NOTAS INTERNAS PRIVADAS DA EQUIPE
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS chat_internal_notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        author_name VARCHAR(100) NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_internal_notes_session ON chat_internal_notes(session_id, created_at ASC);

    -- --------------------------------------------------------------------------
    -- 12. TRILHA DE AUDITORIA E HISTÓRICO DE EVENTOS DO TICKET
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS ticket_audit_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        tipo_evento VARCHAR(50) NOT NULL,
        descricao TEXT NOT NULL,
        metadados JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_audit_session ON ticket_audit_events(session_id, created_at ASC);

    -- --------------------------------------------------------------------------
    -- COLUNAS ADITIVAS EM CHAT_SESSIONS (FILA, CONCORRÊNCIA E SLA)
    -- --------------------------------------------------------------------------
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS department_id UUID REFERENCES departments(id) ON DELETE SET NULL;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS priority INT DEFAULT 3;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS locked_by UUID REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS queued_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS first_human_reply_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

    CREATE INDEX IF NOT EXISTS idx_chat_sessions_dept ON chat_sessions(tenant_id, department_id);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_locked ON chat_sessions(locked_by, locked_at);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_queue ON chat_sessions(tenant_id, queued_at, priority DESC);

    -- --------------------------------------------------------------------------
    -- 13. SAAS BILLING (PAGAR.ME V5), ASSINATURAS, FATURAS E SUPERADMIN
    -- --------------------------------------------------------------------------
    -- Extensão de usuários para SuperAdmin
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_super_admin BOOLEAN DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_users_is_super_admin ON users(is_super_admin);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS telefone VARCHAR(30);
    CREATE INDEX IF NOT EXISTS idx_users_telefone ON users(telefone);

    -- Extensão de tenants com ciclo de vida, trial de 7 dias e travas administrativas
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'TRIALING';
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '7 days');
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS is_manually_blocked BOOLEAN DEFAULT FALSE;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS admin_notes TEXT;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS courtesy_plan VARCHAR(20) DEFAULT NULL;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS past_due_since TIMESTAMPTZ DEFAULT NULL;
    CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(status);

    -- Tabela de assinaturas (subscriptions)
    CREATE TABLE IF NOT EXISTS subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        plan_id VARCHAR(50) NOT NULL,
        pagarme_subscription_id VARCHAR(100),
        pagarme_customer_id VARCHAR(100),
        status VARCHAR(50) DEFAULT 'active',
        payment_method VARCHAR(30) DEFAULT 'credit_card',
        current_period_start TIMESTAMPTZ DEFAULT NOW(),
        current_period_end TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '30 days'),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant ON subscriptions(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_subscriptions_pagarme ON subscriptions(pagarme_subscription_id);

    -- Tabela de faturas (invoices)
    CREATE TABLE IF NOT EXISTS invoices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        pagarme_invoice_id VARCHAR(100),
        amount_cents INT NOT NULL,
        status VARCHAR(30) DEFAULT 'PENDING',
        pix_qr_code TEXT,
        pix_copy_paste TEXT,
        paid_at TIMESTAMPTZ,
        due_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_invoices_tenant ON invoices(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_invoices_pagarme ON invoices(pagarme_invoice_id);

    -- Tabela de idempotência de webhooks
    CREATE TABLE IF NOT EXISTS processed_webhooks (
        event_id VARCHAR(150) PRIMARY KEY,
        event_type VARCHAR(100),
        processed_at TIMESTAMPTZ DEFAULT NOW(),
        payload JSONB DEFAULT '{}'
    );

    -- Tabela de logs de auditoria do SuperAdmin
    CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        target_tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
        action VARCHAR(60) NOT NULL,
        details JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit_logs(target_tenant_id);
    CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at DESC);

    -- 14. RECUPERAÇÃO DE SENHA MULTICANAL (EMAIL & WHATSAPP) - OWASP / NIST SP 800-63B
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash VARCHAR(64) NOT NULL,
        target_type VARCHAR(20) NOT NULL, -- 'email' ou 'telefone'
        target_value VARCHAR(150) NOT NULL,
        attempts INT DEFAULT 0,
        used BOOLEAN DEFAULT FALSE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_reset_user ON password_reset_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_reset_token_hash ON password_reset_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_reset_expires ON password_reset_tokens(expires_at);

    -- --------------------------------------------------------------------------
    -- 15. BASE DE CONHECIMENTO MULTI-TENANT (RAG, DOCUMENTOS & CHUNKS)
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS knowledge_documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        titulo VARCHAR(200) NOT NULL,
        nome_arquivo VARCHAR(255) NOT NULL,
        tipo_documento VARCHAR(50) NOT NULL, -- 'html', 'pdf', 'manual'
        mime_type VARCHAR(100),
        tamanho_bytes INT NOT NULL DEFAULT 0,
        versao VARCHAR(20) DEFAULT 'v1',
        ativo BOOLEAN DEFAULT TRUE,
        total_chunks INT DEFAULT 0,
        metadados JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_docs_tenant ON knowledge_documents(tenant_id, ativo);
    CREATE INDEX IF NOT EXISTS idx_knowledge_docs_titulo ON knowledge_documents(tenant_id, titulo);

    CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        chunk_index INT NOT NULL,
        content TEXT NOT NULL,
        token_count INT DEFAULT 0,
        metadados JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_tenant_doc ON knowledge_chunks(tenant_id, document_id);
    CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_tenant ON knowledge_chunks(tenant_id);

    -- --------------------------------------------------------------------------
    -- 16. CRM - PROPOSTAS COMERCIAIS & FUNIL CONSULTIVO (WISE / TIERS)
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS crm_proposals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        customer_id UUID REFERENCES customer_profiles(id) ON DELETE SET NULL,
        tier VARCHAR(50) NOT NULL, -- 'Essential', 'Plus ⭐', 'Premium', 'Personalizado'
        titulo VARCHAR(150),
        descricao TEXT,
        valor_total NUMERIC(10,2),
        condicoes_pagamento VARCHAR(150),
        status VARCHAR(50) DEFAULT 'enviada', -- 'rascunho', 'enviada', 'aceita', 'recusada'
        itens JSONB DEFAULT '[]',
        metadados JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_crm_proposals_tenant_session ON crm_proposals(tenant_id, session_id);

    -- --------------------------------------------------------------------------
    -- 17. CRM - FOLLOW-UPS AUTOMÁTICOS & PÓS-VENDA (D+7, D+30, 48H)
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS crm_followups (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        tipo VARCHAR(50) NOT NULL, -- 'validacao_48h', 'pos_venda_d7', 'pos_venda_d30', 'reativacao'
        data_prevista TIMESTAMPTZ NOT NULL,
        mensagem_planejada TEXT NOT NULL,
        status VARCHAR(30) DEFAULT 'pendente', -- 'pendente', 'enviado', 'cancelado_resposta', 'cancelado_manual'
        enviado_em TIMESTAMPTZ,
        cancelado_em TIMESTAMPTZ,
        motivo_cancelamento VARCHAR(100),
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_crm_followups_tenant_status ON crm_followups(tenant_id, status, data_prevista);
    CREATE INDEX IF NOT EXISTS idx_crm_followups_session ON crm_followups(session_id);

    -- Colunas adicionais no chat_sessions para CRM Avançado
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS lead_score INT DEFAULT 0;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS motivo_perda TEXT;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS proposta_ativa_id UUID REFERENCES crm_proposals(id) ON DELETE SET NULL;

    -- --------------------------------------------------------------------------
    -- 18. FORNECEDORES POR TENANT (ISENTOS DE AUTOMAÇÃO IA)
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS tenant_suppliers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        nome VARCHAR(150) NOT NULL,
        telefone VARCHAR(30) NOT NULL,
        telefone_normalizado VARCHAR(30) NOT NULL,
        empresa VARCHAR(150),
        categoria VARCHAR(100),
        observacoes TEXT,
        ativo BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_suppliers_tenant_phone ON tenant_suppliers(tenant_id, telefone_normalizado);
    CREATE INDEX IF NOT EXISTS idx_tenant_suppliers_tenant_id ON tenant_suppliers(tenant_id);

    -- Marco de reinício das métricas em tempo real (TMA Médio / TME Fila)
    ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS analytics_reset_at TIMESTAMPTZ DEFAULT NOW();

    -- --------------------------------------------------------------------------
    -- 19. EXTENSÃO NATIVA DO CRM COMPLETO (LEADS, TIMELINE, PERDAS E INSTALAÇÕES)
    -- --------------------------------------------------------------------------
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS telefone_normalizado VARCHAR(30);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS email VARCHAR(150);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS empresa VARCHAR(150);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS cpf_cnpj VARCHAR(20);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS segmento VARCHAR(80);
    CREATE INDEX IF NOT EXISTS idx_customer_profiles_phone_norm ON customer_profiles(tenant_id, telefone_normalizado);

    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS telefone_normalizado VARCHAR(30);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS email VARCHAR(150);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS empresa VARCHAR(150);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS cpf_cnpj VARCHAR(20);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS segmento VARCHAR(80);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS cidade_bairro VARCHAR(150);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS origem VARCHAR(60) DEFAULT 'WhatsApp Automático';
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS valor_estimado NUMERIC(12,2);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS responsavel_id UUID REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '[]';
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS observacoes_tecnicas TEXT;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS lifecycle_status VARCHAR(30) DEFAULT 'ativo';
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_inbound_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_outbound_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_contact_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS next_followup_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS lost_at TIMESTAMPTZ;
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS lost_returned_contact BOOLEAN DEFAULT FALSE;

    CREATE INDEX IF NOT EXISTS idx_chat_sessions_phone_norm ON chat_sessions(tenant_id, telefone_normalizado);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_lifecycle ON chat_sessions(tenant_id, lifecycle_status);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_last_contact ON chat_sessions(tenant_id, last_contact_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_tenant_etapa ON chat_sessions(tenant_id, etapa_funil);

    -- Histórico imutável de perdas (permite múltiplas entradas se reativado e perdido novamente)
    CREATE TABLE IF NOT EXISTS lead_losses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        loss_reason VARCHAR(120) NOT NULL,
        loss_details TEXT NOT NULL,
        competitor_name VARCHAR(150),
        lost_from_stage VARCHAR(50),
        lost_value NUMERIC(12,2),
        lost_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reactivate_at TIMESTAMPTZ,
        reactivated_at TIMESTAMPTZ,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_lead_losses_tenant_lost_at ON lead_losses(tenant_id, lost_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lead_losses_reason ON lead_losses(tenant_id, loss_reason);
    CREATE INDEX IF NOT EXISTS idx_lead_losses_session ON lead_losses(tenant_id, session_id, lost_at DESC);

    -- Timeline unificada de interações do lead/cliente
    CREATE TABLE IF NOT EXISTS lead_activities (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        activity_type VARCHAR(50) NOT NULL,
        channel VARCHAR(30) DEFAULT 'crm',
        title VARCHAR(200) NOT NULL,
        description TEXT,
        metadata JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_lead_activities_session ON lead_activities(tenant_id, session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lead_activities_type ON lead_activities(tenant_id, activity_type, created_at DESC);

    -- Instalações e pós-venda (carteira de clientes ativos)
    CREATE TABLE IF NOT EXISTS installations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        customer_id UUID REFERENCES customer_profiles(id) ON DELETE SET NULL,
        title VARCHAR(200) NOT NULL,
        service_type VARCHAR(80) NOT NULL,
        installed_at TIMESTAMPTZ,
        status VARCHAR(30) NOT NULL DEFAULT 'concluida',
        equipment_summary TEXT,
        service_value NUMERIC(12,2),
        equipment_billing_mode VARCHAR(50) DEFAULT 'Faturamento Direto',
        service_warranty_until TIMESTAMPTZ,
        equipment_warranty_until TIMESTAMPTZ,
        has_sla_contract BOOLEAN NOT NULL DEFAULT FALSE,
        sla_monthly_value NUMERIC(10,2),
        next_preventive_at TIMESTAMPTZ,
        technical_notes TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_installations_tenant_installed ON installations(tenant_id, installed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_installations_tenant_status ON installations(tenant_id, status);
    CREATE INDEX IF NOT EXISTS idx_installations_session ON installations(tenant_id, session_id);

    -- --------------------------------------------------------------------------
    -- 20. MÓDULO COMPLETO DE FORNECEDORES, MATERIAIS & CLASSIFICAÇÃO DE PREÇOS
    -- --------------------------------------------------------------------------
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS razao_social VARCHAR(180);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS nome_fantasia VARCHAR(150);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS cnpj VARCHAR(20);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS inscricao_estadual VARCHAR(40);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS cidade VARCHAR(100);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS uf VARCHAR(5);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS endereco TEXT;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS vendedor_nome VARCHAR(120);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS email VARCHAR(150);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS site VARCHAR(255);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS issues_nfe BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS allows_direct_billing BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS pickup_available BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS avg_delivery_days INT DEFAULT 2;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS payment_terms VARCHAR(150);
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS min_order_value NUMERIC(12,2) DEFAULT 0;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS quality_rating NUMERIC(3,2) DEFAULT 4.0;
    ALTER TABLE tenant_suppliers ADD COLUMN IF NOT EXISTS reliability_rating NUMERIC(3,2) DEFAULT 4.0;
    CREATE INDEX IF NOT EXISTS idx_tenant_suppliers_cnpj ON tenant_suppliers(tenant_id, cnpj);

    CREATE TABLE IF NOT EXISTS material_categories (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        slug VARCHAR(120) NOT NULL,
        sort_order INT DEFAULT 0,
        is_default BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_material_categories_tenant_slug UNIQUE(tenant_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_material_categories_tenant ON material_categories(tenant_id, sort_order, name);

    CREATE TABLE IF NOT EXISTS supplier_material_categories (
        supplier_id UUID NOT NULL REFERENCES tenant_suppliers(id) ON DELETE CASCADE,
        category_id UUID NOT NULL REFERENCES material_categories(id) ON DELETE CASCADE,
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        PRIMARY KEY (supplier_id, category_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sup_mat_cat_tenant_cat ON supplier_material_categories(tenant_id, category_id);

    CREATE TABLE IF NOT EXISTS materials (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        category_id UUID REFERENCES material_categories(id) ON DELETE SET NULL,
        name VARCHAR(180) NOT NULL,
        brand VARCHAR(100),
        model_sku VARCHAR(120),
        unit VARCHAR(30) DEFAULT 'un',
        specification TEXT,
        ativo BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_materials_tenant_cat ON materials(tenant_id, category_id, ativo);
    CREATE INDEX IF NOT EXISTS idx_materials_tenant_name ON materials(tenant_id, name);

    CREATE TABLE IF NOT EXISTS supplier_material_prices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        supplier_id UUID NOT NULL REFERENCES tenant_suppliers(id) ON DELETE CASCADE,
        material_id UUID NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
        min_qty NUMERIC(10,2) DEFAULT 1,
        in_stock BOOLEAN NOT NULL DEFAULT TRUE,
        price_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_supplier_material_price UNIQUE(tenant_id, supplier_id, material_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sup_mat_prices_best ON supplier_material_prices(tenant_id, material_id, unit_price ASC);
    CREATE INDEX IF NOT EXISTS idx_sup_mat_prices_sup ON supplier_material_prices(tenant_id, supplier_id);

    CREATE TABLE IF NOT EXISTS supplier_price_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        supplier_id UUID NOT NULL REFERENCES tenant_suppliers(id) ON DELETE CASCADE,
        material_id UUID NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        price_id UUID REFERENCES supplier_material_prices(id) ON DELETE SET NULL,
        previous_price NUMERIC(12,2),
        new_price NUMERIC(12,2) NOT NULL,
        changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
        notes TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_sup_price_history_lookup ON supplier_price_history(tenant_id, supplier_id, material_id, changed_at DESC);

    -- Backfill seguro e idempotente de sessões existentes (sem sobrescrever dados manuais)
    UPDATE chat_sessions
    SET last_contact_at = COALESCE(last_contact_at, last_interaction, created_at, NOW()),
        lifecycle_status = CASE
            WHEN etapa_funil = 'perdido' THEN 'perdido'
            WHEN etapa_funil IN ('ganho', 'instalacao', 'validacao', 'pos_venda', 'concluido') THEN 'ganho'
            ELSE COALESCE(NULLIF(lifecycle_status, ''), 'ativo')
        END,
        telefone_normalizado = CASE
            WHEN (telefone_normalizado IS NULL OR telefone_normalizado = '') AND remote_jid NOT LIKE '%@lid%'
                THEN regexp_replace(split_part(remote_jid, '@', 1), '\D', '', 'g')
            ELSE telefone_normalizado
        END
    WHERE last_contact_at IS NULL
       OR lifecycle_status IS NULL
       OR (telefone_normalizado IS NULL AND remote_jid NOT LIKE '%@lid%');

    -- --------------------------------------------------------------------------
    -- 21. CATÁLOGO UNIFICADO DE EQUIPAMENTOS/ITENS & DADOS EMPRESA P/ PROPOSTAS
    -- --------------------------------------------------------------------------
    ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS mei_annual_limit_cents BIGINT DEFAULT 8100000;
    ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS empresa_telefone VARCHAR(30);
    ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS empresa_email VARCHAR(150);
    ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS empresa_endereco TEXT;
    ALTER TABLE tenant_ai_configs ADD COLUMN IF NOT EXISTS empresa_site VARCHAR(255);

    ALTER TABLE materials ADD COLUMN IF NOT EXISTS code_sku VARCHAR(120);
    ALTER TABLE materials ADD COLUMN IF NOT EXISTS item_type VARCHAR(40) DEFAULT 'equipamento';
    ALTER TABLE materials ADD COLUMN IF NOT EXISTS default_cost_cents BIGINT DEFAULT 0;
    ALTER TABLE materials ADD COLUMN IF NOT EXISTS default_margin_percent NUMERIC(6,2) DEFAULT 40.00;
    ALTER TABLE materials ADD COLUMN IF NOT EXISTS default_sale_price_cents BIGINT DEFAULT 0;
    ALTER TABLE materials ADD COLUMN IF NOT EXISTS technical_spec TEXT;
    ALTER TABLE materials ADD COLUMN IF NOT EXISTS warranty_months INT DEFAULT 12;
    CREATE INDEX IF NOT EXISTS idx_materials_tenant_type ON materials(tenant_id, item_type, ativo);

    -- --------------------------------------------------------------------------
    -- 22. CALCULADORA DE INSTALAÇÕES & GESTÃO DE ORÇAMENTOS
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS quotes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        code VARCHAR(40) NOT NULL,
        version INT NOT NULL DEFAULT 1,
        parent_quote_id UUID,
        session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        customer_id UUID REFERENCES customer_profiles(id) ON DELETE SET NULL,
        crm_proposal_id UUID REFERENCES crm_proposals(id) ON DELETE SET NULL,
        title VARCHAR(200) NOT NULL,
        project_address TEXT,
        execution_deadline VARCHAR(120),
        payment_terms TEXT,
        service_warranty_text VARCHAR(200) DEFAULT '90 dias para serviços e mão de obra',
        equipment_warranty_text VARCHAR(200) DEFAULT '12 meses de garantia do fabricante',
        valid_until DATE,
        technical_notes TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'rascunho',
        billing_regime VARCHAR(40) NOT NULL DEFAULT 'pacote_fechado',
        pricing_mode VARCHAR(40) NOT NULL DEFAULT 'margem_alvo',
        target_margin_percent NUMERIC(6,2) DEFAULT 45.00,
        markup_percent NUMERIC(7,2) DEFAULT 80.00,
        closed_price_cents BIGINT,
        labor_own_cents BIGINT DEFAULT 0,
        partner_days NUMERIC(6,2) DEFAULT 0,
        partner_daily_cents BIGINT DEFAULT 0,
        partner_fixed_cents BIGINT DEFAULT 0,
        extra_consumables_cents BIGINT DEFAULT 0,
        travel_cost_cents BIGINT DEFAULT 0,
        warranty_reserve_percent NUMERIC(5,2) DEFAULT 3.00,
        tax_card_percent NUMERIC(5,2) DEFAULT 0.00,
        discount_type VARCHAR(20) DEFAULT 'fixed',
        discount_value NUMERIC(12,2) DEFAULT 0,
        include_sla BOOLEAN DEFAULT FALSE,
        sla_monthly_cents BIGINT DEFAULT 0,
        sla_description TEXT,
        direct_equipment_cents BIGINT DEFAULT 0,
        company_equipment_cents BIGINT DEFAULT 0,
        operational_cost_cents BIGINT DEFAULT 0,
        total_internal_cost_cents BIGINT DEFAULT 0,
        subtotal_equipment_client_cents BIGINT DEFAULT 0,
        subtotal_services_client_cents BIGINT DEFAULT 0,
        discount_cents BIGINT DEFAULT 0,
        final_client_total_cents BIGINT DEFAULT 0,
        estimated_net_profit_cents BIGINT DEFAULT 0,
        estimated_net_margin_percent NUMERIC(7,2) DEFAULT 0,
        approved_at TIMESTAMPTZ,
        financial_generated BOOLEAN DEFAULT FALSE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_quotes_tenant_code_ver UNIQUE(tenant_id, code, version)
    );
    CREATE INDEX IF NOT EXISTS idx_quotes_tenant_status ON quotes(tenant_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quotes_tenant_session ON quotes(tenant_id, session_id);

    CREATE TABLE IF NOT EXISTS quote_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        quote_id UUID NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
        material_id UUID REFERENCES materials(id) ON DELETE SET NULL,
        supplier_id UUID REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
        line_order INT DEFAULT 0,
        item_type VARCHAR(40) DEFAULT 'equipamento',
        billing_mode VARCHAR(40),
        name VARCHAR(200) NOT NULL,
        brand VARCHAR(100),
        model_sku VARCHAR(120),
        technical_spec TEXT,
        quantity NUMERIC(12,3) NOT NULL DEFAULT 1,
        unit VARCHAR(30) DEFAULT 'un',
        unit_cost_cents BIGINT NOT NULL DEFAULT 0,
        unit_sale_cents BIGINT NOT NULL DEFAULT 0,
        subtotal_cost_cents BIGINT NOT NULL DEFAULT 0,
        subtotal_sale_cents BIGINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_quote_items_quote ON quote_items(tenant_id, quote_id, line_order);

    ALTER TABLE installations ADD COLUMN IF NOT EXISTS quote_id UUID REFERENCES quotes(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_installations_quote ON installations(tenant_id, quote_id);

    -- --------------------------------------------------------------------------
    -- 23. IMPORTADOR INTELIGENTE DE ORÇAMENTOS DE FORNECEDORES
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS supplier_quotes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        supplier_id UUID REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
        quote_id UUID REFERENCES quotes(id) ON DELETE SET NULL,
        file_name VARCHAR(255),
        mime_type VARCHAR(120),
        file_size_bytes INT DEFAULT 0,
        file_base64 TEXT,
        source_type VARCHAR(30) NOT NULL DEFAULT 'text',
        raw_text TEXT,
        parser_status VARCHAR(30) DEFAULT 'parsed',
        parser_warnings JSONB DEFAULT '[]',
        freight_cents BIGINT DEFAULT 0,
        valid_until DATE,
        total_cents BIGINT DEFAULT 0,
        prices_updated_to_supplier BOOLEAN DEFAULT FALSE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_supplier_quotes_tenant ON supplier_quotes(tenant_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS supplier_quote_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        supplier_quote_id UUID NOT NULL REFERENCES supplier_quotes(id) ON DELETE CASCADE,
        line_order INT DEFAULT 0,
        raw_line TEXT,
        description TEXT NOT NULL,
        brand VARCHAR(100),
        model_sku VARCHAR(120),
        quantity NUMERIC(12,3) DEFAULT 1,
        unit VARCHAR(30) DEFAULT 'un',
        unit_cost_cents BIGINT DEFAULT 0,
        subtotal_cents BIGINT DEFAULT 0,
        confidence_score NUMERIC(4,2) DEFAULT 1.00,
        low_confidence BOOLEAN DEFAULT FALSE,
        resolution_action VARCHAR(30) DEFAULT 'adhoc',
        matched_material_id UUID REFERENCES materials(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_supplier_quote_items_sq ON supplier_quote_items(tenant_id, supplier_quote_id, line_order);

    -- --------------------------------------------------------------------------
    -- 24. MODELOS WORD (.DOCX) E GERADOR DE PROPOSTAS DOCX / PDF
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS proposal_templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name VARCHAR(150) NOT NULL,
        category_tag VARCHAR(80),
        file_name VARCHAR(255) NOT NULL,
        file_size_bytes INT NOT NULL DEFAULT 0,
        file_base64 TEXT NOT NULL,
        placeholders JSONB DEFAULT '[]',
        missing_recommended JSONB DEFAULT '[]',
        is_default BOOLEAN DEFAULT FALSE,
        ativo BOOLEAN DEFAULT TRUE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_proposal_templates_tenant ON proposal_templates(tenant_id, ativo, is_default);

    CREATE TABLE IF NOT EXISTS generated_proposals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        quote_id UUID NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
        template_id UUID REFERENCES proposal_templates(id) ON DELETE SET NULL,
        session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        version INT DEFAULT 1,
        title VARCHAR(200),
        docx_filename VARCHAR(255),
        pdf_filename VARCHAR(255),
        docx_base64 TEXT,
        pdf_base64 TEXT,
        render_engine VARCHAR(60) DEFAULT 'pdfkit-docx-renderer',
        sent_via_whatsapp BOOLEAN DEFAULT FALSE,
        sent_whatsapp_at TIMESTAMPTZ,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_generated_proposals_quote ON generated_proposals(tenant_id, quote_id, created_at DESC);

    -- --------------------------------------------------------------------------
    -- 25. MÓDULO FINANCEIRO COMPLETO (CONTAS, CATEGORIAS, FLUXO DE CAIXA, RECORRÊNCIAS)
    -- --------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS financial_accounts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        account_type VARCHAR(30) NOT NULL DEFAULT 'corrente',
        bank_name VARCHAR(100),
        initial_balance_cents BIGINT NOT NULL DEFAULT 0,
        ativo BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fin_accounts_tenant ON financial_accounts(tenant_id, ativo);

    CREATE TABLE IF NOT EXISTS financial_categories (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        slug VARCHAR(120) NOT NULL,
        type VARCHAR(20) NOT NULL,
        dre_group VARCHAR(40) NOT NULL,
        counts_for_mei_default BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INT DEFAULT 0,
        is_default BOOLEAN DEFAULT FALSE,
        ativo BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_fin_cat_tenant_slug UNIQUE(tenant_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_fin_categories_tenant ON financial_categories(tenant_id, type, sort_order);

    CREATE TABLE IF NOT EXISTS financial_recurrences (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        account_id UUID NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
        category_id UUID REFERENCES financial_categories(id) ON DELETE SET NULL,
        type VARCHAR(20) NOT NULL,
        description VARCHAR(250) NOT NULL,
        amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
        due_day INT NOT NULL CHECK (due_day >= 1 AND due_day <= 31),
        payment_method VARCHAR(40) DEFAULT 'Pix',
        counts_for_mei_limit BOOLEAN NOT NULL DEFAULT FALSE,
        start_date DATE NOT NULL,
        end_date DATE,
        session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        installation_id UUID REFERENCES installations(id) ON DELETE SET NULL,
        supplier_id UUID REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
        ativo BOOLEAN NOT NULL DEFAULT TRUE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fin_recurrences_tenant ON financial_recurrences(tenant_id, ativo);

    CREATE TABLE IF NOT EXISTS financial_transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        account_id UUID NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
        category_id UUID REFERENCES financial_categories(id) ON DELETE SET NULL,
        type VARCHAR(20) NOT NULL,
        description VARCHAR(250) NOT NULL,
        amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
        status VARCHAR(20) NOT NULL DEFAULT 'pendente',
        competence_date DATE NOT NULL,
        due_date DATE NOT NULL,
        paid_at DATE,
        payment_method VARCHAR(40) DEFAULT 'Pix',
        installment_number INT DEFAULT 1,
        installment_total INT DEFAULT 1,
        installment_group_id UUID,
        is_transfer BOOLEAN NOT NULL DEFAULT FALSE,
        transfer_pair_id UUID,
        counts_for_mei_limit BOOLEAN NOT NULL DEFAULT FALSE,
        session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        quote_id UUID REFERENCES quotes(id) ON DELETE SET NULL,
        installation_id UUID REFERENCES installations(id) ON DELETE SET NULL,
        supplier_id UUID REFERENCES tenant_suppliers(id) ON DELETE SET NULL,
        recurrence_id UUID REFERENCES financial_recurrences(id) ON DELETE SET NULL,
        recurrence_period VARCHAR(7),
        invoice_number VARCHAR(80),
        attachment_name VARCHAR(255),
        attachment_mime VARCHAR(100),
        attachment_base64 TEXT,
        notes TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fin_tx_tenant_dates ON financial_transactions(tenant_id, due_date, competence_date, status);
    CREATE INDEX IF NOT EXISTS idx_fin_tx_quote ON financial_transactions(tenant_id, quote_id);
    CREATE INDEX IF NOT EXISTS idx_fin_tx_session ON financial_transactions(tenant_id, session_id);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_fin_tx_recurrence_period ON financial_transactions(tenant_id, recurrence_id, recurrence_period);

    -- --------------------------------------------------------------------------
    -- 26. MÓDULO NATIVO FISCAL (MEI + REFORMA TRIBUTÁRIA LC 214/2025)
    -- --------------------------------------------------------------------------
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS inscricao_municipal VARCHAR(40);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS inscricao_estadual VARCHAR(40);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS cep VARCHAR(12);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS logradouro VARCHAR(200);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS numero VARCHAR(30);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS complemento VARCHAR(100);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS bairro VARCHAR(120);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS cidade VARCHAR(120);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS uf VARCHAR(5);
    ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS codigo_ibge_municipio VARCHAR(10);

    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS inscricao_municipal VARCHAR(40);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS inscricao_estadual VARCHAR(40);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS cep VARCHAR(12);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS logradouro VARCHAR(200);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS numero VARCHAR(30);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS complemento VARCHAR(100);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS bairro VARCHAR(120);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS cidade VARCHAR(120);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS uf VARCHAR(5);
    ALTER TABLE customer_profiles ADD COLUMN IF NOT EXISTS codigo_ibge_municipio VARCHAR(10);

    ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS nota_fiscal_id UUID;
    CREATE INDEX IF NOT EXISTS idx_fin_tx_nota_fiscal ON financial_transactions(tenant_id, nota_fiscal_id);

    CREATE TABLE IF NOT EXISTS empresa_config_fiscal (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
        cnpj VARCHAR(20),
        razao_social VARCHAR(200),
        nome_fantasia VARCHAR(180),
        inscricao_municipal VARCHAR(40),
        inscricao_estadual VARCHAR(40),
        cnae_principal VARCHAR(20),
        cnaes_secundarios JSONB DEFAULT '[]',
        codigo_ibge_municipio VARCHAR(10),
        uf VARCHAR(5),
        endereco_completo JSONB DEFAULT '{}',
        regime_tributario VARCHAR(40) NOT NULL DEFAULT 'mei',
        crt INT NOT NULL DEFAULT 4,
        certificado_a1_encrypted TEXT,
        certificado_senha_encrypted TEXT,
        certificado_nome VARCHAR(255),
        certificado_validade DATE,
        certificado_titular VARCHAR(200),
        provedor_fiscal VARCHAR(50) NOT NULL DEFAULT 'sandbox',
        api_token_encrypted TEXT,
        ambiente VARCHAR(20) NOT NULL DEFAULT 'homologacao',
        serie_nfse VARCHAR(20) NOT NULL DEFAULT '1',
        ultimo_numero_nfse INT NOT NULL DEFAULT 0,
        serie_nfe VARCHAR(20) NOT NULL DEFAULT '1',
        ultimo_numero_nfe INT NOT NULL DEFAULT 0,
        serie_nfce VARCHAR(20) NOT NULL DEFAULT '1',
        ultimo_numero_nfce INT NOT NULL DEFAULT 0,
        limite_anual_mei NUMERIC(14,2) NOT NULL DEFAULT 81000.00,
        aliquota_iss_padrao NUMERIC(5,2) DEFAULT 0,
        codigo_servico_padrao VARCHAR(20) DEFAULT '14.01',
        codigo_nbs_padrao VARCHAR(20) DEFAULT '120013900',
        auto_enviar_whatsapp BOOLEAN NOT NULL DEFAULT FALSE,
        mensagem_whatsapp_padrao TEXT,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS notas_fiscais (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        tipo_nota VARCHAR(10) NOT NULL,
        natureza_operacao VARCHAR(150) NOT NULL DEFAULT 'Prestação de Serviços',
        ambiente VARCHAR(20) NOT NULL DEFAULT 'homologacao',
        provedor_utilizado VARCHAR(50) DEFAULT 'sandbox',
        modelo VARCHAR(10),
        serie VARCHAR(20) NOT NULL DEFAULT '1',
        numero INT,
        chave_acesso VARCHAR(80),
        protocolo_autorizacao VARCHAR(100),
        codigo_verificacao VARCHAR(40),
        data_emissao TIMESTAMPTZ DEFAULT NOW(),
        data_competencia DATE NOT NULL DEFAULT CURRENT_DATE,
        cliente_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
        contrato_id UUID REFERENCES installations(id) ON DELETE SET NULL,
        orcamento_id UUID REFERENCES quotes(id) ON DELETE SET NULL,
        transacao_financeira_id UUID REFERENCES financial_transactions(id) ON DELETE SET NULL,
        tomador_documento VARCHAR(20),
        tomador_nome VARCHAR(200),
        tomador_im VARCHAR(40),
        tomador_ie VARCHAR(40),
        tomador_endereco JSONB DEFAULT '{}',
        tomador_email VARCHAR(150),
        tomador_whatsapp VARCHAR(30),
        valor_servicos NUMERIC(14,2) NOT NULL DEFAULT 0,
        valor_produtos NUMERIC(14,2) NOT NULL DEFAULT 0,
        valor_desconto NUMERIC(14,2) NOT NULL DEFAULT 0,
        valor_frete NUMERIC(14,2) NOT NULL DEFAULT 0,
        valor_outras_despesas NUMERIC(14,2) NOT NULL DEFAULT 0,
        valor_liquido NUMERIC(14,2) NOT NULL DEFAULT 0,
        iss_retido BOOLEAN NOT NULL DEFAULT FALSE,
        aliquota_iss NUMERIC(5,2) NOT NULL DEFAULT 0,
        valor_iss NUMERIC(14,2) NOT NULL DEFAULT 0,
        discriminacao_servico TEXT,
        codigo_servico_lc116 VARCHAR(20),
        codigo_nbs VARCHAR(20),
        cnae_servico VARCHAR(20),
        municipio_prestacao_ibge VARCHAR(10),
        ibs_cst VARCHAR(10),
        ibs_cclass_trib VARCHAR(20),
        ibs_base_calculo NUMERIC(14,2) DEFAULT 0,
        ibs_aliquota_uf NUMERIC(6,4) DEFAULT 0,
        ibs_aliquota_mun NUMERIC(6,4) DEFAULT 0,
        ibs_valor NUMERIC(14,2) DEFAULT 0,
        cbs_cst VARCHAR(10),
        cbs_cclass_trib VARCHAR(20),
        cbs_base_calculo NUMERIC(14,2) DEFAULT 0,
        cbs_aliquota NUMERIC(6,4) DEFAULT 0,
        cbs_valor NUMERIC(14,2) DEFAULT 0,
        is_cst VARCHAR(10),
        is_valor NUMERIC(14,2) DEFAULT 0,
        regime_reforma_tributaria VARCHAR(60) DEFAULT 'transicao_2026_dispensa_mei_simples',
        status VARCHAR(30) NOT NULL DEFAULT 'rascunho',
        motivo_rejeicao TEXT,
        motivo_rejeicao_traduzido TEXT,
        motivo_cancelamento TEXT,
        xml_url TEXT,
        pdf_url TEXT,
        xml_base64 TEXT,
        pdf_base64 TEXT,
        payload_enviado JSONB DEFAULT '{}',
        resposta_sefaz JSONB DEFAULT '{}',
        enviada_whatsapp BOOLEAN NOT NULL DEFAULT FALSE,
        enviada_whatsapp_at TIMESTAMPTZ,
        autorizada_em TIMESTAMPTZ,
        cancelada_em TIMESTAMPTZ,
        is_teste BOOLEAN NOT NULL DEFAULT FALSE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE notas_fiscais ADD COLUMN IF NOT EXISTS is_teste BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_notas_fiscais_tenant_status ON notas_fiscais(tenant_id, status, data_competencia DESC);
    CREATE INDEX IF NOT EXISTS idx_notas_fiscais_tenant_cliente ON notas_fiscais(tenant_id, cliente_id);
    CREATE INDEX IF NOT EXISTS idx_notas_fiscais_tenant_origem ON notas_fiscais(tenant_id, orcamento_id, contrato_id);
    CREATE INDEX IF NOT EXISTS idx_notas_fiscais_teste ON notas_fiscais(tenant_id, is_teste, status);

    CREATE TABLE IF NOT EXISTS notas_fiscais_itens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        nota_fiscal_id UUID NOT NULL REFERENCES notas_fiscais(id) ON DELETE CASCADE,
        line_order INT DEFAULT 1,
        tipo_item VARCHAR(20) NOT NULL DEFAULT 'SERVICO',
        material_id UUID REFERENCES materials(id) ON DELETE SET NULL,
        codigo_item VARCHAR(80),
        descricao TEXT NOT NULL,
        codigo_servico_lc116 VARCHAR(20),
        codigo_nbs VARCHAR(20),
        ncm VARCHAR(12),
        cfop VARCHAR(10),
        csosn_cst VARCHAR(10),
        unidade VARCHAR(20) DEFAULT 'un',
        quantidade NUMERIC(12,3) NOT NULL DEFAULT 1,
        valor_unitario NUMERIC(14,4) NOT NULL DEFAULT 0,
        valor_total NUMERIC(14,2) NOT NULL DEFAULT 0,
        ibs_cst VARCHAR(10),
        ibs_cclass_trib VARCHAR(20),
        ibs_base_calculo NUMERIC(14,2) DEFAULT 0,
        ibs_aliquota_uf NUMERIC(6,4) DEFAULT 0,
        ibs_aliquota_mun NUMERIC(6,4) DEFAULT 0,
        ibs_valor NUMERIC(14,2) DEFAULT 0,
        cbs_cst VARCHAR(10),
        cbs_cclass_trib VARCHAR(20),
        cbs_base_calculo NUMERIC(14,2) DEFAULT 0,
        cbs_aliquota NUMERIC(6,4) DEFAULT 0,
        cbs_valor NUMERIC(14,2) DEFAULT 0,
        is_cst VARCHAR(10),
        is_valor NUMERIC(14,2) DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_notas_fiscais_itens_nota ON notas_fiscais_itens(tenant_id, nota_fiscal_id, line_order);

    CREATE TABLE IF NOT EXISTS notas_fiscais_eventos (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        nota_fiscal_id UUID NOT NULL REFERENCES notas_fiscais(id) ON DELETE CASCADE,
        tipo_evento VARCHAR(40) NOT NULL,
        protocolo VARCHAR(100),
        descricao TEXT,
        detalhes JSONB DEFAULT '{}',
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_notas_fiscais_eventos_nota ON notas_fiscais_eventos(tenant_id, nota_fiscal_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS fiscal_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        action VARCHAR(80) NOT NULL,
        entity_type VARCHAR(50) NOT NULL,
        entity_id UUID,
        summary TEXT,
        details JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fiscal_audit_tenant ON fiscal_audit_logs(tenant_id, created_at DESC);
END $$;
