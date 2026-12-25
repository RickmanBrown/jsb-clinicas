// Verificação em duas etapas. Banco temporário com SOMENTE dados fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const { comEmpresa } = require('../src/db');
const mfa = require('../src/mfa');

let T, db, server, base;

test.before(async () => {
  T = await bancoDeTeste();
  db = T.db;
  server = criarApp(T.app, { segredo: 'teste' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await T.fechar(); });

function cliente() {
  let cookie = '', csrf = '';
  async function req(metodo, caminho, corpo) {
    const r = await fetch(base + caminho, {
      method: metodo, redirect: 'manual',
      headers: { cookie, ...(corpo ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: corpo ? new URLSearchParams({ _csrf: csrf, ...corpo }).toString() : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const html = await r.text();
    const m = html.match(/name="_csrf" value="([^"]+)"/);
    if (m) csrf = m[1];
    return { status: r.status, html, local: r.headers.get('location') };
  }
  return {
    get: (c) => req('GET', c),
    post: (c, corpo = {}) => req('POST', c, corpo),
    async login(email, senha = SENHAS_DEMO[email]) {
      await req('GET', '/login');
      const r = await req('POST', '/login', { email, senha });
      if (r.local) await req('GET', r.local);
      return r;
    },
  };
}

const jsb = (sql, ...p) => comEmpresa(T.empresas.jsb, () => db.prepare(sql).get(...p));
const idDe = async (email) => Number((await jsb('SELECT id FROM usuario WHERE email = ?', email)).id);
// Código válido num passo de 30 s diferente do último aceito (o mesmo passo não vale duas vezes).
const codigoNoPasso = (segredo, delta = 0) => mfa.codigo(segredo, mfa.passoAtual() + delta);

// Liga a verificação pela tela, como o usuário faria. Devolve o segredo e os códigos de recuperação.
async function ativar(c) {
  const pg = await c.get('/conta/2fa');
  assert.equal(pg.status, 200);
  const segredo = pg.html.match(/<strong class="mono quebra chave-manual">([A-Z2-7 ]+)<\/strong>/)[1].replace(/ /g, '');
  assert.match(pg.html, /<img src="data:image\/png;base64,/);
  const r = await c.post('/conta/2fa/ativar', { codigo: codigoNoPasso(segredo, -1) });
  assert.equal(r.status, 200);
  const codigos = [...r.html.matchAll(/<li>([A-Z2-7]{4}-[A-Z2-7]{4})<\/li>/g)].map((m) => m[1]);
  assert.equal(codigos.length, 8);
  return { segredo, codigos };
}

test('TOTP segue a RFC 6238 e não aceita o mesmo código duas vezes', () => {
  const s = mfa.base32(Buffer.from('12345678901234567890'));
  assert.equal(mfa.codigo(s, Math.floor(59 / 30)), '287082');
  assert.equal(mfa.codigo(s, Math.floor(1111111109 / 30)), '081804');
  assert.equal(mfa.codigo(s, Math.floor(2000000000 / 30)), '279037');
  const agora = mfa.passoAtual();
  const passo = mfa.verificar(s, mfa.codigo(s, agora), 0);
  assert.equal(passo, agora);
  assert.equal(mfa.verificar(s, mfa.codigo(s, agora), passo), null);
  assert.equal(mfa.verificar(s, '000000x', 0), null);
  assert.equal(mfa.decifrar(mfa.cifrar(s)), s);
  assert.notEqual(mfa.cifrar(s), mfa.cifrar(s));
});

test('com a verificação ativa, a senha leva ao pedido do código; o segredo fica cifrado no banco', async () => {
  const email = 'recepcao@jsb.local';
  const c = cliente();
  await c.login(email);
  const { segredo } = await ativar(c);

  const salvo = await jsb('SELECT mfa_segredo, mfa_ativo FROM usuario WHERE email = ?', email);
  assert.equal(salvo.mfa_ativo, 1);
  assert.ok(salvo.mfa_segredo.startsWith('v1:') && !salvo.mfa_segredo.includes(segredo));

  const d = cliente();
  const r = await d.login(email);
  assert.equal(r.local, '/login/codigo');
  assert.equal((await d.get('/')).local, '/login', 'sem o código não entra');
  const errado = await d.post('/login/codigo', { codigo: '000000' });
  assert.equal(errado.status, 401);
  const certo = await d.post('/login/codigo', { codigo: codigoNoPasso(segredo, 0) });
  assert.equal(certo.local, '/');
  assert.equal((await d.get('/')).status, 200);

  // O mesmo código, já usado, não abre outra sessão.
  const e = cliente();
  await e.login(email);
  assert.equal((await e.post('/login/codigo', { codigo: codigoNoPasso(segredo, 0) })).status, 401);
});

test('código de recuperação vale uma única vez e fica no log', async () => {
  const email = 'rafael@jsb.local';
  const c = cliente();
  await c.login(email);
  const { codigos } = await ativar(c);

  const d = cliente();
  await d.login(email);
  assert.equal((await d.post('/login/codigo', { codigo: codigos[0].toLowerCase() })).local, '/');
  const e = cliente();
  await e.login(email);
  assert.equal((await e.post('/login/codigo', { codigo: codigos[0] })).status, 401);
  const log = await jsb("SELECT COUNT(*) AS n FROM log_acesso WHERE acao = 'mfa_recuperacao_usada' AND usuario_id = ?", await idDe(email));
  assert.equal(Number(log.n), 1);
});

test('5 códigos errados derrubam o login pendente', async () => {
  const email = 'lucia@jsb.local';
  const c = cliente();
  await c.login(email);
  const { segredo } = await ativar(c);
  const d = cliente();
  await d.login(email);
  for (let i = 0; i < 4; i++) assert.equal((await d.post('/login/codigo', { codigo: '111111' })).status, 401);
  const quinta = await d.post('/login/codigo', { codigo: '111111' });
  assert.match(quinta.html, /Entre de novo com e-mail e senha/);
  assert.equal((await d.post('/login/codigo', { codigo: codigoNoPasso(segredo, 1) })).local, '/login');
});

test('empresa que exige: administrador e profissional só usam o sistema depois de configurar', async () => {
  const adm = cliente();
  await adm.login('admin@jsb.local');
  assert.equal((await adm.post('/seguranca', { mfa_obrigatorio: '1' })).local, '/seguranca');

  const p = cliente();
  const r = await p.login('marina@jsb.local');
  assert.equal(r.local, '/');
  assert.equal((await p.get('/agenda')).local, '/conta/2fa');
  assert.match((await p.get('/conta/2fa')).html, /Sua empresa exige/);
  const { segredo } = await ativar(p);
  assert.equal((await p.get('/agenda')).status, 200);
  // Exigida, não pode ser desligada pelo próprio usuário.
  await p.post('/conta/2fa/desativar', { codigo: codigoNoPasso(segredo, 1) });
  assert.equal((await jsb("SELECT mfa_ativo FROM usuario WHERE email = 'marina@jsb.local'")).mfa_ativo, 1);

  // A recepção continua opcional; a outra empresa não muda.
  const rec = cliente();
  await rec.login('norte@jsb.local');
  assert.equal((await rec.get('/agenda')).status, 200);
  const vida = cliente();
  await vida.login('admin@vida.local');
  assert.equal((await vida.get('/')).status, 200);

  // O administrador também passa a ser levado à configuração.
  assert.equal((await adm.get('/usuarios')).local, '/conta/2fa');
  await ativar(adm);

  // Redefinir: só para outro usuário; a pessoa configura de novo no próximo acesso.
  const marinaId = await idDe('marina@jsb.local');
  assert.equal((await adm.post(`/usuarios/${marinaId}/mfa/redefinir`)).local, `/usuarios/${marinaId}`);
  assert.equal((await jsb('SELECT mfa_ativo FROM usuario WHERE id = ?', marinaId)).mfa_ativo, 0);
  assert.equal(Number((await jsb('SELECT COUNT(*) AS n FROM mfa_recuperacao WHERE usuario_id = ?', marinaId)).n), 0);
  const admId = await idDe('admin@jsb.local');
  assert.equal((await adm.post(`/usuarios/${admId}/mfa/redefinir`)).status, 403);
  const p2 = cliente();
  assert.equal((await p2.login('marina@jsb.local')).local, '/');
  assert.equal((await p2.get('/agenda')).local, '/conta/2fa');

  // Recepção não abre a página de segurança.
  assert.equal((await rec.get('/seguranca')).status, 403);
  await adm.post('/seguranca', {});
});

test('quem não é obrigado pode desligar, com o código do aplicativo', async () => {
  const email = 'recepcao@jsb.local';
  await comEmpresa(T.empresas.jsb, () => db.prepare("UPDATE usuario SET mfa_ativo = 0, mfa_segredo = NULL WHERE email = ?").run(email));
  const c = cliente();
  await c.login(email);
  const { segredo } = await ativar(c);
  await c.post('/conta/2fa/desativar', { codigo: '123456' });
  assert.equal((await jsb('SELECT mfa_ativo FROM usuario WHERE email = ?', email)).mfa_ativo, 1, 'código errado não desliga');
  await c.post('/conta/2fa/desativar', { codigo: codigoNoPasso(segredo, 0) });
  assert.equal((await jsb('SELECT mfa_ativo FROM usuario WHERE email = ?', email)).mfa_ativo, 0);
});
