// Testes da exportação por empresa. Banco temporário com SOMENTE pacientes fictícios; a pasta das exportações some ao final.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const { comEmpresa } = require('../src/db');
const exp = require('../src/exportacao');

let T, db, dir, cfg, server, base;

test.before(async () => {
  T = await bancoDeTeste();
  db = T.db;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsb-exportacao-'));
  cfg = exp.configDoAmbiente(dir, {}); // chave gerada em arquivo, pasta padrão
  server = criarApp(T.app, { segredo: 'teste', exportacao: cfg }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await T.fechar(); fs.rmSync(dir, { recursive: true, force: true }); });

function cliente() {
  let cookie = '', csrf = '';
  async function req(metodo, caminho, corpo) {
    const body = corpo ? new URLSearchParams({ _csrf: csrf, ...corpo }) : undefined;
    const r = await fetch(base + caminho, {
      method: metodo, redirect: 'manual',
      headers: { cookie, ...(corpo ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? body.toString() : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const buf = Buffer.from(await r.arrayBuffer());
    const html = buf.toString('utf8');
    const m = html.match(/name="_csrf" value="([^"]+)"/);
    if (m) csrf = m[1];
    return { status: r.status, html, buf, local: r.headers.get('location'), disp: r.headers.get('content-disposition') };
  }
  return {
    get: (c) => req('GET', c),
    async seguir(c, corpo = {}) { const r = await req('POST', c, corpo); return r.local ? { ...r, pagina: await req('GET', r.local) } : r; },
    async login(email) {
      await req('GET', '/login');
      assert.equal((await req('POST', '/login', { email, senha: SENHAS_DEMO[email] })).status, 302);
      await req('GET', '/');
      return this;
    },
  };
}
const contar = async (empresaId, t) => Number((await comEmpresa(empresaId, () => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get())).n);

test('chave gerada em arquivo na primeira vez e reaproveitada; EXPORT_KEY tem prioridade', () => {
  assert.ok(fs.existsSync(path.join(dir, '.chave-exportacao')));
  assert.equal(exp.configDoAmbiente(dir, {}).chave, cfg.chave);
  const c2 = exp.configDoAmbiente(dir, { EXPORT_KEY: 'outra-chave', EXPORT_DIR: path.join(dir, 'fora'), EXPORT_HORA: '0', EXPORT_RETER_DIAS: '10' });
  assert.deepEqual([c2.chave, c2.origemChave, c2.dir, c2.hora, c2.reterDias], ['outra-chave', 'ambiente', path.join(dir, 'fora'), 0, 10]);
});

test('exportação: arquivo criptografado, testado, registrado e só com os dados da própria empresa', async () => {
  const { jsb, vida } = T.empresas;
  const r = await exp.exportar(T.app, cfg, jsb, { motivo: 'manual' });
  const arquivo = path.join(exp.pastaEmpresa(cfg, jsb), r.arquivo);
  const bruto = fs.readFileSync(arquivo);
  assert.ok(!bruto.includes('Fictícia'), 'nomes de pacientes não aparecem em texto claro');
  assert.equal(r.pacientes, await contar(jsb, 'paciente'));
  assert.equal(r.prontuarios, await contar(jsb, 'prontuario'));
  const reg = await comEmpresa(jsb, () => db.prepare('SELECT * FROM exportacao_registro WHERE id = ?').get(r.id));
  assert.equal(reg.status, 'ok');
  assert.equal(reg.tamanho, bruto.length);

  const dados = JSON.parse(exp.descriptografar(bruto, cfg.chave).toString('utf8'));
  assert.equal(Number(dados.empresa.id), jsb);
  assert.equal(dados.tabelas.unidade.length, 2);
  const nomesVida = (await comEmpresa(vida, () => db.prepare('SELECT nome FROM paciente').all())).map((p) => p.nome);
  assert.ok(nomesVida.length > 0);
  for (const n of nomesVida) assert.ok(!dados.tabelas.paciente.some((p) => p.nome === n), 'paciente da outra empresa não entra');
  for (const [t, linhas] of Object.entries(dados.tabelas)) {
    assert.ok(linhas.every((l) => Number(l.empresa_id) === jsb), `tabela ${t} só com a empresa exportada`);
  }
  // O XML do lote TISS (binário) volta igual.
  const lote = dados.tabelas.lote.find((l) => l.xml);
  if (lote) {
    const orig = await comEmpresa(jsb, () => db.prepare('SELECT xml FROM lote WHERE id = ?').get(lote.id));
    assert.equal(Buffer.from(lote.xml.$base64, 'base64').toString('utf8'), orig.xml.toString('utf8'));
  }

  assert.equal(exp.testarArquivo(arquivo, cfg.chave, jsb).pacientes, r.pacientes);
  assert.throws(() => exp.testarArquivo(arquivo, cfg.chave, vida), /outra empresa/);
});

test('arquivo com chave errada ou adulterado é recusado', async () => {
  const { jsb } = T.empresas;
  const r = await exp.exportar(T.app, cfg, jsb, { motivo: 'manual', agora: new Date(Date.now() + 1000) });
  const arquivo = path.join(exp.pastaEmpresa(cfg, jsb), r.arquivo);
  assert.throws(() => exp.testarArquivo(arquivo, 'chave-errada'), /chave errada ou arquivo corrompido/);
  const adulterado = path.join(dir, 'adulterado.jsbexp');
  const b = fs.readFileSync(arquivo);
  b[b.length - 5] ^= 0xff;
  fs.writeFileSync(adulterado, b);
  assert.throws(() => exp.testarArquivo(adulterado, cfg.chave), /chave errada ou arquivo corrompido/);
  fs.writeFileSync(adulterado, 'qualquer coisa');
  assert.throws(() => exp.testarArquivo(adulterado, cfg.chave), /não é uma exportação/);
});

test('falha (pasta inválida) fica registrada e não deixa arquivo', async () => {
  const { jsb } = T.empresas;
  const arquivoNoCaminho = path.join(dir, 'um-arquivo');
  fs.writeFileSync(arquivoNoCaminho, 'x');
  const ruim = { ...cfg, dir: arquivoNoCaminho };
  await assert.rejects(() => exp.exportar(T.app, ruim, jsb, { motivo: 'manual' }));
  const sit = await exp.situacao(T.app, cfg, jsb);
  assert.equal(sit.ultimaFalhou, true);
});

test('retenção: apaga cópias antigas, mas mantém sempre as 7 mais recentes', async () => {
  const { vida } = T.empresas;
  const pasta = exp.pastaEmpresa(cfg, vida);
  fs.mkdirSync(pasta, { recursive: true });
  const base0 = new Date(Date.now() - 60 * 86400e3);
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(pasta, exp.nomeArquivo(vida, new Date(base0.getTime() + i * 86400e3))), 'x');
  const removidos = await exp.limpar(T.app, cfg, vida);
  assert.equal(removidos.length, 3);
  assert.equal(exp.arquivos(cfg, vida).length, 7);
});

test('agenda: precisa exportar uma vez por dia a partir da hora; situação fica atrasada depois de 26 h', async () => {
  const { jsb } = T.empresas;
  const cedo = new Date(); cedo.setHours(cfg.hora > 0 ? cfg.hora - 1 : 0, 0, 0, 0);
  if (cfg.hora > 0) assert.equal(await exp.precisaExportar(T.app, cfg, jsb, cedo), false);
  assert.equal(await exp.precisaExportar(T.app, { ...cfg, ativo: false }, jsb), false);
  const sit = await exp.situacao(T.app, cfg, jsb, new Date(Date.now() + 27 * 3600e3));
  assert.equal(sit.estado, 'atrasado');
});

test('tela: só o administrador; exportar, testar e baixar (download fica no log)', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  assert.equal((await rec.get('/exportacoes')).status, 403);
  const adm = await cliente().login('admin@jsb.local');
  let r = await adm.seguir('/exportacoes', {});
  assert.match(r.pagina.html, /Exportação criada e testada/);
  const nome = exp.arquivos(cfg, T.empresas.jsb)[0].arquivo;
  r = await adm.seguir(`/exportacoes/${encodeURIComponent(nome)}/testar`, {});
  assert.match(r.pagina.html, /está completa/);
  r = await adm.get(`/exportacoes/${encodeURIComponent(nome)}/baixar`);
  assert.equal(r.status, 200);
  assert.match(r.disp, /attachment/);
  const log = await db.prepare("SELECT * FROM log_acesso WHERE acao = 'exportacao_baixar' ORDER BY id DESC LIMIT 1").get();
  assert.equal(log.detalhe, nome);
  // Caminhos e arquivos de outra empresa não são servidos.
  assert.equal((await adm.get(`/exportacoes/${encodeURIComponent('../.chave-exportacao')}/baixar`)).status, 404);
  const daVida = exp.arquivos(cfg, T.empresas.vida)[0].arquivo;
  assert.equal((await adm.get(`/exportacoes/${encodeURIComponent(daVida)}/baixar`)).status, 404);
  assert.equal((await adm.get('/backups')).status, 302);
});

test('restauração: volta os dados de uma empresa sem tocar nas outras; travas de imutabilidade continuam valendo', async () => {
  const { jsb, vida } = T.empresas;
  const r = await exp.exportar(T.app, cfg, jsb, { motivo: 'manual', agora: new Date(Date.now() + 5000) });
  const arquivo = path.join(exp.pastaEmpresa(cfg, jsb), r.arquivo);
  const antes = { pac: await contar(jsb, 'paciente'), pront: await contar(jsb, 'prontuario'), vida: await contar(vida, 'paciente') };
  const [p1] = await comEmpresa(jsb, () => db.prepare('SELECT id, nome FROM paciente ORDER BY id LIMIT 1').all());

  // Mudanças depois da exportação: paciente novo, nome alterado e um paciente novo na outra empresa.
  await comEmpresa(jsb, () => db.prepare("INSERT INTO paciente (nome, observacoes) VALUES ('Depois da Exportação Fictício', 'Paciente fictício de teste')").run());
  await comEmpresa(jsb, () => db.prepare("UPDATE paciente SET nome = 'Nome Alterado Fictício' WHERE id = ?").run(p1.id));
  await comEmpresa(vida, () => db.prepare("INSERT INTO paciente (nome, observacoes) VALUES ('Vida Depois Fictício', 'Paciente fictício de teste')").run());

  const fim = await exp.restaurarEmpresa(T.adminUrl, arquivo, cfg.chave);
  assert.equal(fim.empresaId, jsb);
  assert.equal(await contar(jsb, 'paciente'), antes.pac);
  assert.equal(await contar(jsb, 'prontuario'), antes.pront);
  assert.equal((await comEmpresa(jsb, () => db.prepare('SELECT nome FROM paciente WHERE id = ?').get(p1.id))).nome, p1.nome);
  assert.equal(await contar(vida, 'paciente'), antes.vida + 1, 'a outra empresa não muda');

  // Travas de volta: prontuário continua sem poder ser apagado; novos cadastros continuam funcionando.
  const [pr] = await comEmpresa(jsb, () => db.prepare('SELECT id FROM prontuario LIMIT 1').all());
  await assert.rejects(() => comEmpresa(jsb, () => db.prepare('DELETE FROM prontuario WHERE id = ?').run(pr.id)), /PRONTUARIO_IMUTAVEL/);
  await comEmpresa(jsb, () => db.prepare("INSERT INTO paciente (nome, observacoes) VALUES ('Novo Após Restaurar Fictício', 'Paciente fictício de teste')").run());
  // Pelas telas, tudo abre.
  const adm = await cliente().login('admin@jsb.local');
  for (const p of ['/', '/agenda', '/pacientes', `/pacientes/${p1.id}`, '/financeiro/resumo']) assert.equal((await adm.get(p)).status, 200, p);
});

test('restauração recusa arquivo de outra versão do banco', async () => {
  const { jsb } = T.empresas;
  const r = await exp.exportar(T.app, cfg, jsb, { motivo: 'manual', agora: new Date(Date.now() + 9000) });
  const arquivo = path.join(exp.pastaEmpresa(cfg, jsb), r.arquivo);
  const dados = JSON.parse(exp.descriptografar(fs.readFileSync(arquivo), cfg.chave).toString('utf8'));
  dados.versao_schema = 999;
  const outro = path.join(dir, 'versao-errada.jsbexp');
  fs.writeFileSync(outro, exp.criptografar(Buffer.from(JSON.stringify(dados)), cfg.chave));
  await assert.rejects(() => exp.restaurarEmpresa(T.adminUrl, outro, cfg.chave), /mesma versão/);
});
