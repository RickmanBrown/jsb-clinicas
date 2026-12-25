// Restaura os dados de UMA empresa a partir de uma exportação (.jsbexp). As outras empresas não são tocadas.
//   npm run restaurar-empresa -- caminho/do/arquivo.jsbexp --testar      só confere o arquivo
//   npm run restaurar-empresa -- caminho/do/arquivo.jsbexp --confirmar   restaura
// Antes de restaurar, exporta o estado atual da empresa (para desfazer, restaure essa cópia).
// Usa DATABASE_ADMIN_URL e a chave EXPORT_KEY (ou o arquivo dados/.chave-exportacao).
const path = require('node:path');
const fs = require('node:fs');

const env = path.join(__dirname, '..', '.env');
if (fs.existsSync(env)) process.loadEnvFile(env);
const exp = require('../src/exportacao');

(async () => {
  const [arquivo, modo] = process.argv.slice(2);
  if (!arquivo || !['--testar', '--confirmar'].includes(modo)) {
    console.error('Uso: npm run restaurar-empresa -- arquivo.jsbexp --testar | --confirmar');
    process.exit(2);
  }
  const cfg = exp.configDoAmbiente(path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'dados')));
  try {
    const r = exp.testarArquivo(arquivo, cfg.chave);
    console.log(`Arquivo íntegro: ${r.empresa}, gerado em ${r.gerado_em} (${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário).`);
    if (modo === '--testar') return;
    if (!process.env.DATABASE_ADMIN_URL) throw new Error('Defina DATABASE_ADMIN_URL (veja o README).');
    const dados = JSON.parse(exp.descriptografar(fs.readFileSync(arquivo), cfg.chave).toString('utf8'));
    const { abrir } = require('../src/db');
    const db = await abrir();
    try {
      const existe = await require('../src/db').comEmpresa(Number(dados.empresa.id), () => db.prepare('SELECT 1 FROM empresa').get());
      if (existe) {
        const antes = await exp.exportar(db, cfg, Number(dados.empresa.id), { motivo: 'manual' });
        console.log(`Estado atual guardado antes de restaurar: ${antes.arquivo}`);
      }
    } finally { await db.fechar(); }
    const fim = await exp.restaurarEmpresa(process.env.DATABASE_ADMIN_URL, arquivo, cfg.chave);
    console.log(`Empresa restaurada: ${fim.empresa} (${fim.pacientes} pacientes, ${fim.consultas} consultas, ${fim.prontuarios} registros de prontuário).`);
  } catch (e) {
    console.error(`Não foi possível: ${e.message}`);
    process.exitCode = 1;
  }
})();
