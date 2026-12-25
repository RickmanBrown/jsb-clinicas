// Banco PostgreSQL temporário para cada arquivo de teste: criado a partir do .env (DATABASE_ADMIN_URL e DATABASE_URL),
// migrado do zero e apagado no final. Os testes usam SOMENTE dados fictícios.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const pg = require('pg');

const env = path.join(__dirname, '..', '.env');
if (fs.existsSync(env) && !process.env.DATABASE_URL) process.loadEnvFile(env);
const { abrir, Banco, comEmpresa } = require('../src/db');

const trocarBanco = (url, nome) => { const x = new URL(url); x.pathname = `/${nome}`; return x.toString(); };

// Devolve:
//   app: conexão que o sistema usa (sem empresa padrão: o isolamento é testado de verdade);
//   db:  conexão para o próprio teste consultar e chamar funções, com a empresa JSB como padrão;
//   empresas: { jsb, vida } (ids), e fechar().
async function bancoDeTeste({ semear = true } = {}) {
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  const appUrl = process.env.DATABASE_URL;
  if (!adminUrl || !appUrl) throw new Error('Os testes precisam de DATABASE_ADMIN_URL e DATABASE_URL (arquivo .env). Veja o README.');
  const nome = `jsb_teste_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const appRole = decodeURIComponent(new URL(appUrl).username);
  const adm = new pg.Client({ connectionString: adminUrl });
  await adm.connect();
  try {
    await adm.query(`CREATE DATABASE ${nome} TEMPLATE template0 ENCODING 'UTF8'`);
  } finally { await adm.end(); }
  const adm2 = new pg.Client({ connectionString: trocarBanco(adminUrl, nome) });
  await adm2.connect();
  try {
    await adm2.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT CONNECT ON DATABASE ${nome} TO ${appRole}`);
  } finally { await adm2.end(); }

  const app = await abrir({ url: trocarBanco(appUrl, nome), adminUrl: trocarBanco(adminUrl, nome) });
  if (semear) await require('../src/seed').semear(app, { log: false });
  const empresas = {};
  for (const e of await comEmpresa(null, () => app.prepare('SELECT id, nome FROM plataforma_empresas()').all())) {
    if (e.nome.startsWith('JSB')) empresas.jsb = e.id;
    else if (e.nome.startsWith('Clínica Vida')) empresas.vida = e.id;
  }
  const db = new Banco(trocarBanco(appUrl, nome), { empresaPadrao: empresas.jsb || null });
  return {
    app, db, empresas, nome, adminUrl: trocarBanco(adminUrl, nome),
    async fechar() {
      await db.fechar();
      await app.fechar();
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try { await c.query(`DROP DATABASE IF EXISTS ${nome} WITH (FORCE)`); } finally { await c.end(); }
    },
  };
}

module.exports = { bancoDeTeste };
