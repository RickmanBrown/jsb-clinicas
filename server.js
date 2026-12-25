// Ponto de entrada: node server.js (lê o arquivo .env, se existir).
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const arquivoEnv = path.join(__dirname, '.env');
if (fs.existsSync(arquivoEnv)) process.loadEnvFile(arquivoEnv);

const { abrir } = require('./src/db');
const { criarApp } = require('./src/app');
const lembretes = require('./src/lembretes');
const exportacao = require('./src/exportacao');
const { semear } = require('./src/seed');

async function main() {
  // Migra com DATABASE_ADMIN_URL (dono das tabelas) e roda com DATABASE_URL (usuário sem privilégios, sujeito ao isolamento por empresa).
  const db = await abrir();
  if (process.env.SEED_DEMO !== '0') await semear(db);

  // Pasta local do servidor: segredo da sessão gerado e exportações (se EXPORT_DIR não for definido).
  const dirDados = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'dados'));
  let segredo = process.env.SESSION_SECRET;
  if (!segredo) {
    const f = path.join(dirDados, '.segredo-sessao');
    if (!fs.existsSync(f)) {
      fs.mkdirSync(dirDados, { recursive: true });
      fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    }
    segredo = fs.readFileSync(f, 'utf8').trim();
  }

  const porta = Number(process.env.PORT) || 3000;
  const whatsapp = lembretes.configDoAmbiente();
  const cfgExport = exportacao.configDoAmbiente(dirDados);
  criarApp(db, { segredo, whatsapp, exportacao: cfgExport }).listen(porta, () => {
    console.log(`JSB Clínicas em http://localhost:${porta}`);
    console.log(whatsapp.ativo ? 'Lembretes por WhatsApp: envio pela API oficial ativo.' : 'Lembretes por WhatsApp: modo de teste (configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID para enviar).');
    console.log(cfgExport.ativo ? `Exportação diária por empresa a partir das ${cfgExport.hora}h em ${cfgExport.dir}` : 'Exportação automática desligada (EXPORT=0).');
  });
  lembretes.iniciarAgendador(db, whatsapp);
  exportacao.iniciarAgendador(db, cfgExport);
}

main().catch((e) => {
  console.error('Não foi possível iniciar o JSB Clínicas:', e.message);
  process.exit(1);
});
