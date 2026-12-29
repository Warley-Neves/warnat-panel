// ==============================================================================
// Migrador do Banco de Dados - Multi-Tenant SaaS
// ==============================================================================

const fs = require('fs');
const path = require('path');
const { pool, query } = require('./db');

async function runMigration() {
  console.log('------------------------------------------------------------');
  console.log('🚀 Iniciando Migração do Banco de Dados (SaaS Multi-Tenant)...');
  console.log('------------------------------------------------------------');

  const schemaPath = path.join(__dirname, 'schema.sql');
  if (!fs.existsSync(schemaPath)) {
    throw new Error(`Arquivo de schema não encontrado em: ${schemaPath}`);
  }

  const sql = fs.readFileSync(schemaPath, 'utf8');
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Executa o script DDL completo dentro de uma transação segura
    await client.query(sql);

    await client.query('COMMIT');
    console.log('✅ Tabelas criadas/atualizadas com sucesso:');
    console.log('   - tenants (Empresas)');
    console.log('   - users (Usuários Admin e Operadores)');
    console.log('   - tenant_whatsapp_instances (Instâncias Evolution API)');
    console.log('   - tenant_ai_configs (Parâmetros da IA por Tenant)');
    console.log('   - customer_profiles (Perfis e Dossiê de Clientes)');
    console.log('   - appointments (Agendamentos de Visitas e Instalações)');
    console.log('   - chat_sessions (Sessões e Funil CRM)');
    console.log('   - chat_messages (Histórico de Mensagens)');
    console.log('   - knowledge_documents & knowledge_chunks (Base de Conhecimento RAG)');
    console.log('   - crm_proposals & crm_followups (Propostas Comerciais e Follow-ups)');
    console.log('   - tenant_suppliers (Fornecedores & Precificação Avançada)');
    console.log('   - lead_losses, lead_activities & installations (CRM Completo)');
    console.log('   - material_categories, materials, supplier_material_prices & history');
    console.log('✅ Índices de isolamento multi-tenant criados com sucesso.');

    const expectedTables = [
      'tenants',
      'users',
      'tenant_whatsapp_instances',
      'tenant_ai_configs',
      'customer_profiles',
      'appointments',
      'chat_sessions',
      'chat_messages',
      'knowledge_documents',
      'knowledge_chunks',
      'crm_proposals',
      'crm_followups',
      'tenant_suppliers',
      'lead_losses',
      'lead_activities',
      'installations',
      'material_categories',
      'supplier_material_categories',
      'materials',
      'supplier_material_prices',
      'supplier_price_history',
      'quotes',
      'quote_items',
      'supplier_quotes',
      'supplier_quote_items',
      'proposal_templates',
      'generated_proposals',
      'financial_accounts',
      'financial_categories',
      'financial_recurrences',
      'financial_transactions',
      'empresa_config_fiscal',
      'notas_fiscais',
      'notas_fiscais_itens',
      'notas_fiscais_eventos',
      'fiscal_audit_logs'
    ];

    // Verificação de tabelas criadas no banco
    const tablesRes = await client.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_name = ANY($1::text[])
      ORDER BY table_name;
    `, [expectedTables]);

    console.log(`\n📊 Tabelas essenciais ativas no banco de dados (${tablesRes.rows.length}/${expectedTables.length}):`);
    tablesRes.rows.forEach(r => console.log(`   ✔️ ${r.table_name}`));

    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Falha na execução da migração:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  runMigration()
    .then(() => {
      console.log('------------------------------------------------------------');
      console.log('🎉 Migração concluída com sucesso!');
      console.log('------------------------------------------------------------');
      process.exit(0);
    })
    .catch((err) => {
      console.error('💥 Erro fatal:', err);
      process.exit(1);
    });
}

module.exports = { runMigration };
