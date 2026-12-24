// Ponto de entrada: node server.js
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { abrir } = require('./src/db');
const { criarApp } = require('./src/app');
const lembretes = require('./src/lembretes');
const backup = require('./src/backup');
const { semear, semearFinanceiro, semearConvenios, semearDocumentos, semearLembretes } = require('./src/seed');

const arquivo = process.env.DB_FILE || path.join(__dirname, 'dados', 'jsb.db');
const db = abrir(arquivo);
if (process.env.SEED_DEMO !== '0' && !semear(db)) { // banco de demonstração antigo ganha os módulos novos
  semearFinanceiro(db);
  semearConvenios(db);
  semearDocumentos(db);
  semearLembretes(db);
}

// Segredo da sessão: variável de ambiente ou arquivo local gerado na primeira execução.
let segredo = process.env.SESSION_SECRET;
if (!segredo) {
  const f = path.join(path.dirname(arquivo), '.segredo-sessao');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  segredo = fs.readFileSync(f, 'utf8').trim();
}

const porta = Number(process.env.PORT) || 3000;
const whatsapp = lembretes.configDoAmbiente();
const cfgBackup = backup.configDoAmbiente(path.dirname(path.resolve(arquivo)));
criarApp(db, { segredo, whatsapp, backup: cfgBackup }).listen(porta, () => {
  console.log(`JSB Clínicas em http://localhost:${porta}`);
  console.log(whatsapp.ativo ? 'Lembretes por WhatsApp: envio pela API oficial ativo.' : 'Lembretes por WhatsApp: modo de teste (configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID para enviar).');
});
lembretes.iniciarAgendador(db, whatsapp);
backup.iniciarAgendador(db, cfgBackup);
console.log(cfgBackup.ativo ? `Backup diário a partir das ${cfgBackup.hora}h em ${cfgBackup.dir}` : 'Backup automático desligado (BACKUP=0).');
