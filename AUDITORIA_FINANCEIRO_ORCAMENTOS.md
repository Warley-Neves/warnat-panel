# AUDITORIA_FINANCEIRO_ORCAMENTOS.md — Fase 1: Diagnóstico Completo do Sistema Atual

**Projeto:** AtendeAI / WarNat Tech SaaS (`d:\Projetos\evolution`)  
**Escopo da Expansão:** Catálogo Unificado de Equipamentos/Itens, Importador Inteligente de Orçamentos de Fornecedores, Calculadora de Instalação & Gestão de Orçamentos, Modelos Word (`.docx`) & Gerador DOCX/PDF, Fluxo de Caixa Completo e Visão Estratégica Financeira (DRE, MEI, MRR/SLA, Orçado vs. Realizado e Projeção 30/60/90d).

---

## 1. Stack, Dependências, Armazenamento e Ferramentas DOCX/PDF

- **Runtime & Servidor:** Node.js `v24.17.0` / npm `11.13.0` (CommonJS), servidor HTTP nativo em `panel/server.js` (limite de body 22 MB suportando `JSON` e `multipart/form-data`) + roteador SaaS multi-tenant `panel/routes/v2.routes.js`.
- **Banco Dual-Engine (`database/db.js`):**
  - **Produção:** PostgreSQL na nuvem (Neon) via `pg` com `database/migrator.js` e `database/schema.sql`.
  - **Desenvolvimento / Testes Locais:** Adaptador embutido `sql.js` (`database/sqlite-pg-adapter.js`). Toda nova tabela/coluna/índice deve ser replicada de forma compatível em `schema.sql` e `sqlite-pg-adapter.js`.
- **Frontend:** SPA em `panel/public/index.html` (Tailwind CSS CDN com paleta `dark-900/850/800/700` e `brand-500/600`, Lucide Icons, menu lateral esquerdo fixo `#leftSidebar`, modais e gráficos/tabelas responsivas).
- **Dependências Instaladas (`package.json`):** `pg`, `sql.js`, `pdf-parse` (`^2.4.5`), `openai` (`^7.47.0`), `bcryptjs`, `jsonwebtoken`, `googleapis`, `dotenv`.
- **Binários DOCX/PDF/OCR no Ambiente Local & Render:**
  - `soffice` / `libreoffice`, `pdftoppm`, `gs`, `tesseract`: **ausentes** no host local e no ambiente padrão Node Free do Render.
  - **Estratégia Arquitetural Resiliente (100% Node + Fallback Inteligente):**
    - Adicionar pacotes puros JavaScript: `pizzip`, `docxtemplater` (manipulação XML `.docx` corrigindo *runs* divididos e loops de tabelas `{{#itens}}...{{/itens}}` preservando layout/cabeçalho/rodapé/logos), `xlsx` (parser de `.xlsx`/`.xls`/`.csv`) e `pdfkit` (geração fiel de `.pdf` puro Node sem depender de binários externos).
    - Engine dual para PDF: se `soffice`/`libreoffice` estiver presente no `PATH`, usa LibreOffice headless; caso contrário, utiliza automaticamente o renderizador pure-Node (`pizzip` + `pdfkit`) lendo o `.docx` preenchido (parágrafos, tabelas, cabeçalhos, rodapés e imagens/logos de `word/media/*`) — zero erro 500 em qualquer ambiente!
    - Imagens/prints e PDFs escaneados no importador: `pdf-parse` para PDFs digitais + `xlsx` para planilhas + parser estruturado para texto WhatsApp + OpenAI Vision (`openai` SDK) quando `OPENAI_API_KEY` estiver configurada, com fallback gracioso mantendo anexo original e edição manual.
- **Estratégia de Armazenamento de Arquivos:**
  - Como o painel roda no plano Free Node do Render (sistema de arquivos efêmero entre deploys/reinícios) sem S3/R2 configurado, modelos `.docx`, anexos originais de orçamentos de fornecedores, comprovantes financeiros e propostas geradas (`.docx`/`.pdf`) devem ser persistidos de forma segura diretamente nas tabelas multi-tenant do banco (`file_base64`, `docx_base64`, `pdf_base64`) com validação estrita de MIME, extensão, tamanho (máx. 15 MB) e sanitização de nome de arquivo.

---

## 2. Mapeamento do Schema Atual e Plano de Unificação Nativa

### Tabelas Existentes Reutilizadas (Sem Duplicação)
1. **`tenants`, `users`, `tenant_ai_configs`:** Autenticação JWT, RBAC (`admin`/`supervisor`/`atendente`/`operador`), consentimento LGPD e isolamento estrito por `tenant_id`.
   - *Extensão aditiva em `tenant_ai_configs`:* `mei_annual_limit_cents BIGINT DEFAULT 8100000` (R$ 81.000,00 configurável) + dados opcionais da empresa para propostas (`empresa_telefone`, `empresa_email`, `empresa_endereco`, `empresa_site`).
2. **`chat_sessions` e `customer_profiles`:** Entidade unificada de Leads e Clientes (`dados_lead`, `etapa_funil`, `lifecycle_status`, `valor_estimado`, `last_contact_at`, `cpf_cnpj`, `empresa`, `cidade_bairro`, `email`).
3. **`lead_activities` e `lead_losses`:** Timeline unificada e histórico imutável de perdas (modal obrigatório de perda).
4. **`installations`:** Projetos entregues/em andamento, garantias (90d/12m), `has_sla_contract`, `sla_monthly_value`, `equipment_billing_mode`.
5. **`material_categories`, `materials`, `tenant_suppliers`, `supplier_material_categories`, `supplier_material_prices`, `supplier_price_history`:** Catálogo unificado existente + comparador `#1 Melhor Preço` e ranking composto.
   - *Unificação obrigatória:* Em vez de criar uma tabela paralela `catalog_items`, estendemos **`materials`** com `code_sku`, `item_type` (`equipamento` | `infraestrutura` | `consumivel` | `mao_de_obra`), `default_cost_cents`, `default_margin_percent`, `default_sale_price_cents`, `technical_spec`, `warranty_months`.
6. **`crm_proposals`:** Mantida intacta para propostas rápidas da IA no WhatsApp; será exibida em conjunto com os novos orçamentos detalhados (`quotes`) na Ficha 360°.
7. **`subscriptions` e `invoices`:** Pertencem exclusivamente ao faturamento SaaS da plataforma (Pagar.me), **não** ao fluxo de caixa operacional de cada tenant. Nenhuma tabela de fluxo de caixa operacional existia antes.

---

## 3. Design System e Navegação Atual (`panel/public/index.html`)

- **Navegação:** Menu lateral esquerdo fixo (`#leftSidebar`) dividido em grupos (`Operação`, `Configurações`), com botões `.tab-btn` chamando `switchTab(tab)` e drawer responsivo no mobile (`toggleMobileSidebar`).
- **Estilo:** Dark slate (`bg-dark-900` página, `bg-dark-850` cards/containers, `bg-dark-800` inputs/subcards, `border-slate-800`/`700`, acentos `brand-500/600`, `emerald`, `amber`, `rose`, `cyan`), formatação `pt-BR / BRL`, proteção XSS (`escapeHtml`, `escapeJsArg`) e ícones `lucide.createIcons()`.

---

## 4. Plano Estruturado de Integração Nativa (Fases 2 a 5)

1. **Migrations (`database/schema.sql`, `database/sqlite-pg-adapter.js`, `database/migrator.js`):**
   - Extensão aditiva de `materials`, `tenant_ai_configs` e `installations` (`quote_id`).
   - Novas tabelas com valores inteiros em centavos (`BIGINT`) e índices multi-tenant:
     - `supplier_quotes`, `supplier_quote_items`
     - `quotes`, `quote_items`
     - `proposal_templates`, `generated_proposals`
     - `financial_accounts`, `financial_categories`, `financial_transactions`, `financial_recurrences`
2. **Serviços Dedicados (`services/`):**
   - `services/supplier-quote-importer.service.js`: Upload, extração multi-formato (PDF, XLSX/XLS/CSV, texto WhatsApp, imagem/OCR fallback), matching automático ao catálogo `materials`, conferência editável, atualização opcional de `supplier_material_prices` + `supplier_price_history` e envio para a calculadora.
   - `services/quote-calculator.service.js`: Cálculos precisos em centavos inteiros para os 3 modos (Margem Líquida Alvo %, Markup %, Preço Fechado Reverso), 2 regimes (Faturamento Direto vs. Pacote Fechado), revisão (`v1`/`v2`), snapshot imutável em `quote_items`, integração com aprovação (CRM `ganho` + pré-preenchimento de Instalação + geração atômica de Contas a Receber/Pagar) e recusa (Modal Obrigatório de Perda).
   - `services/proposal-doc.service.js`: Gestão de templates `.docx`, gerador de `.docx` exemplo dinâmico, extrator/validador de placeholders quebrados em XML Word, preenchimento completo preservando layout (com blindagem absoluta de custos internos/margem), conversão DOCX → PDF (LibreOffice ou pure-Node PDFKit fidelity renderer) e envio via WhatsApp (com trava `3198357-9692` em modo teste).
   - `services/financial.service.js`: Contas/carteiras, transferência entre contas (`is_transfer = true` isolada da DRE/MEI), plano de contas DRE pré-populado por tenant, lançamentos simples/parcelados com ajuste exato de centavos na última parcela, baixa rápida, atrasados no fuso `America/Sao_Paulo`, recorrências mensais idempotentes, DRE Gerencial Caixa vs. Competência, Termômetro MEI, MRR & Cobertura de Custos Fixos, Ponto de Equilíbrio, Orçado vs. Realizado por Obra, Projeção 30/60/90 dias e exportação CSV `UTF-8 BOM`.
3. **Rotas & UI/UX Nativas:**
   - Endpoints `/api/v2/tenant/catalog*`, `/supplier-quotes*`, `/quotes*`, `/proposal-templates*`, `/proposals/generate*`, `/financial/*` com isolamento `tenant_id`, RBAC e validação estrita.
   - Novos menus laterais integrados (`Equipamentos e Itens`, `Orçamentos & Calculadora`, `Modelos de Proposta (.docx)`, `Financeiro` com 4 sub-abas) + abas **"Orçamentos & Propostas"** e **"Financeiro do Cliente"** dentro da Ficha 360° do Lead.
