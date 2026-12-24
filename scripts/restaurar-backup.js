// Restaura (ou só testa) um backup do JSB Clínicas. Use com o servidor PARADO.
//   npm run restaurar -- caminho/do/arquivo.jsbbak --testar
//   npm run restaurar -- caminho/do/arquivo.jsbbak --confirmar
// A chave vem de BACKUP_KEY ou do arquivo .chave-backup na pasta do banco (DB_FILE, padrão dados/jsb.db).
const path = require('node:path');
const fs = require('node:fs');
const bk = require('../src/backup');

const args = process.argv.slice(2);
const arquivo = args.find((a) => !a.startsWith('--'));
const testar = args.includes('--testar'), confirmar = args.includes('--confirmar');
const destino = path.resolve(process.env.DB_FILE || path.join(__dirname, '..', 'dados', 'jsb.db'));

if (!arquivo || (!testar && !confirmar)) {
  console.log('Uso: npm run restaurar -- <arquivo.jsbbak> --testar | --confirmar');
  process.exit(1);
}
if (!fs.existsSync(arquivo)) { console.error(`Arquivo não encontrado: ${arquivo}`); process.exit(1); }
const dirDados = path.dirname(destino);
if (!process.env.BACKUP_KEY && !fs.existsSync(path.join(dirDados, '.chave-backup'))) {
  console.error(`Chave não encontrada: defina BACKUP_KEY ou coloque o arquivo .chave-backup em ${dirDados}.`);
  process.exit(1);
}
const cfg = bk.configDoAmbiente(dirDados);
try {
  if (testar) {
    const r = bk.testarArquivo(path.resolve(arquivo), cfg.chave, dirDados);
    console.log(`Backup íntegro: ${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário.`);
  } else {
    const r = bk.restaurar(path.resolve(arquivo), destino, cfg.chave);
    console.log(`Banco restaurado em ${destino}: ${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário.`);
    if (r.anterior) console.log(`O banco anterior foi guardado como ${r.anterior}`);
    console.log('Pode iniciar o servidor.');
  }
} catch (e) {
  console.error(`Falhou: ${e.message}`);
  process.exit(1);
}
