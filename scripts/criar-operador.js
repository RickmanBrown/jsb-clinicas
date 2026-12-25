// Cria um operador da plataforma (quem cria e suspende empresas). Uso:
//   npm run criar-operador -- "Nome Completo" email@dominio
// A senha vem de OPERADOR_SENHA ou é gerada e mostrada uma única vez.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const env = path.join(__dirname, '..', '.env');
if (fs.existsSync(env)) process.loadEnvFile(env);
const { abrir, comEmpresa } = require('../src/db');
const { hashSenha } = require('../src/auth');

(async () => {
  const [nome, email] = process.argv.slice(2);
  if (!nome || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    console.error('Uso: npm run criar-operador -- "Nome Completo" email@dominio');
    process.exit(2);
  }
  const senha = process.env.OPERADOR_SENHA || crypto.randomBytes(12).toString('base64url');
  if (senha.length < 12) { console.error('OPERADOR_SENHA deve ter pelo menos 12 caracteres.'); process.exit(2); }
  const db = await abrir();
  try {
    await comEmpresa(null, () => db.prepare('SELECT plataforma_criar_operador(?, ?, ?) AS id').get(nome, email, hashSenha(senha)));
    console.log(`Operador criado: ${email}`);
    if (!process.env.OPERADOR_SENHA) console.log(`Senha inicial (anote agora, ela não é mostrada de novo): ${senha}`);
  } catch (e) {
    console.error(String(e.message).includes('UNIQUE') || String(e.message).includes('EMAIL') ? 'Este e-mail já está em uso.' : e.message);
    process.exitCode = 1;
  } finally {
    await db.fechar();
  }
})();
