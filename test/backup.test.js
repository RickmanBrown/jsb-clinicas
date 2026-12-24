// Testes do backup automático. Banco temporário com SOMENTE pacientes fictícios, numa pasta que some ao final.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { abrir } = require('../src/db');
const { semear, SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const bk = require('../src/backup');

let dir, db, cfg, server, base;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsb-backup-'));
  db = abrir(path.join(dir, 'jsb.db'));
  semear(db, { log: false });
  cfg = bk.configDoAmbiente(dir, {}); // chave gerada em arquivo, pasta padrão
  server = criarApp(db, { segredo: 'teste', backup: cfg }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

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
const contar = (d, t) => d.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

test('chave gerada em arquivo na primeira vez e reaproveitada; BACKUP_KEY tem prioridade', () => {
  assert.ok(fs.existsSync(path.join(dir, '.chave-backup')));
  assert.equal(bk.configDoAmbiente(dir, {}).chave, cfg.chave);
  const c2 = bk.configDoAmbiente(dir, { BACKUP_KEY: 'outra-chave', BACKUP_DIR: path.join(dir, 'fora'), BACKUP_HORA: '0', BACKUP_RETER_DIAS: '10' });
  assert.deepEqual([c2.chave, c2.origemChave, c2.dir, c2.hora, c2.reterDias], ['outra-chave', 'ambiente', path.join(dir, 'fora'), 0, 10]);
});

test('backup: arquivo criptografado, testado, registrado e restaurável com o mesmo conteúdo', async () => {
  const r = await bk.fazerBackup(db, cfg, { motivo: 'manual' });
  const arquivo = path.join(cfg.dir, r.arquivo);
  const bruto = fs.readFileSync(arquivo);
  assert.ok(!bruto.includes('SQLite format'), 'o banco não aparece em texto claro');
  assert.ok(!bruto.includes('Fictícia'), 'nomes de pacientes não aparecem em texto claro');
  assert.equal(r.pacientes, contar(db, 'paciente'));
  assert.equal(r.prontuarios, contar(db, 'prontuario'));
  const reg = db.prepare('SELECT * FROM backup_registro WHERE id = ?').get(r.id);
  assert.equal(reg.status, 'ok');
  assert.equal(reg.tamanho, bruto.length);

  const destino = path.join(dir, 'restaurado.db');
  const rest = bk.restaurar(arquivo, destino, cfg.chave);
  assert.equal(rest.anterior, null);
  const { DatabaseSync } = require('node:sqlite');
  const d2 = new DatabaseSync(destino, { readOnly: true });
  assert.equal(contar(d2, 'paciente'), contar(db, 'paciente'));
  assert.equal(contar(d2, 'consulta'), contar(db, 'consulta'));
  d2.close();

  // Restaurar por cima guarda o banco anterior em vez de apagar.
  const rest2 = bk.restaurar(arquivo, destino, cfg.chave);
  assert.ok(rest2.anterior && fs.existsSync(rest2.anterior));
});

test('chave errada e arquivo adulterado são recusados', async () => {
  const [f] = bk.arquivos(cfg);
  const arquivo = path.join(cfg.dir, f.arquivo);
  assert.throws(() => bk.testarArquivo(arquivo, 'chave-errada'), /chave errada ou arquivo corrompido/);
  const adulterado = path.join(dir, 'adulterado.jsbbak');
  const b = fs.readFileSync(arquivo);
  b[b.length - 10] ^= 0xff;
  fs.writeFileSync(adulterado, b);
  assert.throws(() => bk.testarArquivo(adulterado, cfg.chave), /chave errada ou arquivo corrompido/);
  fs.writeFileSync(adulterado, 'qualquer coisa');
  assert.throws(() => bk.testarArquivo(adulterado, cfg.chave), /não é um backup/);
  assert.throws(() => bk.restaurar(adulterado, path.join(dir, 'nao-deve-existir.db'), cfg.chave));
  assert.ok(!fs.existsSync(path.join(dir, 'nao-deve-existir.db')));
});

test('agendamento: uma vez por dia a partir da hora configurada; atrasado depois de 26 h', () => {
  const c = { ...cfg, hora: 2 };
  const hoje = new Date(); hoje.setHours(1, 0, 0, 0);
  assert.equal(bk.precisaBackup(db, c, hoje), false, 'antes da hora');
  hoje.setHours(3);
  assert.equal(bk.precisaBackup(db, c, hoje), false, 'já existe backup bom de hoje');
  const amanha = new Date(hoje.getTime() + 864e5);
  assert.equal(bk.precisaBackup(db, c, amanha), true);
  assert.equal(bk.precisaBackup(db, { ...c, ativo: false }, amanha), false, 'desligado');
  assert.equal(bk.situacao(db, c, new Date(Date.now() + 27 * 3600e3)).estado, 'atrasado');
  assert.equal(bk.situacao(db, c, new Date(Date.now() + 20 * 3600e3)).estado, 'ok');
});

test('falha no backup fica registrada e não deixa arquivo pela metade', async () => {
  const antes = bk.arquivos(cfg).length;
  const ruim = { ...cfg, dir: path.join(dir, 'arquivo-no-lugar-da-pasta') };
  fs.writeFileSync(ruim.dir, 'não é pasta');
  await assert.rejects(bk.fazerBackup(db, ruim));
  const f = bk.ultimo(db, 'falhou');
  assert.ok(f && f.erro);
  assert.equal(bk.situacao(db, cfg).ultimaFalhou, true);
  const depoisDaHora = new Date(Date.now() + 864e5); depoisDaHora.setHours(12, 0, 0, 0);
  db.prepare("UPDATE backup_registro SET criado_em = ? WHERE id = ?").run(`${require('../src/util').dataISO(depoisDaHora)} 11:30:00`, f.id);
  assert.equal(bk.precisaBackup(db, { ...cfg, hora: 0 }, depoisDaHora), false, 'falhou há 30 min: espera');
  depoisDaHora.setHours(13);
  assert.equal(bk.precisaBackup(db, { ...cfg, hora: 0 }, depoisDaHora), true, 'depois de 1 h tenta de novo');
  assert.equal(bk.arquivos(cfg).length, antes);
  await bk.fazerBackup(db, cfg); // um backup bom depois limpa o aviso
  assert.equal(bk.situacao(db, cfg).ultimaFalhou, false);
});

test('retenção: apaga cópias antigas, mas guarda sempre as 7 mais recentes', async () => {
  const c = { ...cfg, dir: path.join(dir, 'retencao'), reterDias: 30 };
  fs.mkdirSync(c.dir);
  const conteudo = fs.readFileSync(path.join(cfg.dir, bk.arquivos(cfg)[0].arquivo));
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.now() - (40 + i) * 864e5); // todas com mais de 30 dias
    fs.writeFileSync(path.join(c.dir, bk.nomeArquivo(d)), conteudo);
  }
  fs.writeFileSync(path.join(c.dir, 'outro-arquivo.txt'), 'não é backup');
  const removidos = bk.limpar(db, c);
  assert.equal(removidos.length, 5);
  assert.equal(bk.arquivos(c).length, 7);
  assert.ok(fs.existsSync(path.join(c.dir, 'outro-arquivo.txt')), 'só mexe nos arquivos de backup');
  await bk.fazerBackup(db, c); // cópia nova: a mais antiga das 7 sai
  assert.equal(bk.arquivos(c).length, 7);
});

test('script de restauração: --testar confere o arquivo; sem a chave recusa', () => {
  const [f] = bk.arquivos(cfg);
  const script = path.join(__dirname, '..', 'scripts', 'restaurar-backup.js');
  const env = { ...process.env, DB_FILE: path.join(dir, 'jsb.db'), BACKUP_KEY: '' };
  const saida = execFileSync(process.execPath, [script, path.join(cfg.dir, f.arquivo), '--testar'], { env, encoding: 'utf8' });
  assert.match(saida, /Backup íntegro: \d+ pacientes/);
  const semChave = path.join(dir, 'sem-chave');
  fs.mkdirSync(semChave);
  assert.throws(() => execFileSync(process.execPath, [script, path.join(cfg.dir, f.arquivo), '--testar'],
    { env: { ...env, DB_FILE: path.join(semChave, 'jsb.db') }, stdio: 'pipe' }), /Chave não encontrada/);
});

test('tela de backups: só o administrador; baixar fica no log; aviso no painel quando atrasado', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  assert.equal((await rec.get('/backups')).status, 403);
  const marina = await cliente().login('marina@jsb.local');
  assert.equal((await marina.get('/backups')).status, 403);

  const adm = await cliente().login('admin@jsb.local');
  let r = await adm.get('/backups');
  assert.equal(r.status, 200);
  assert.match(r.html, /Guarde a chave fora do servidor/);
  assert.doesNotMatch(r.html, new RegExp(cfg.chave), 'a chave nunca aparece na tela');
  r = await adm.seguir('/backups');
  assert.match(r.pagina.html, /Backup criado e testado/);
  const [f] = bk.arquivos(cfg);
  r = await adm.seguir(`/backups/${f.arquivo}/testar`);
  assert.match(r.pagina.html, /abre com a chave atual e está íntegro/);
  r = await adm.get(`/backups/${f.arquivo}/baixar`);
  assert.equal(r.status, 200);
  assert.match(r.disp, /attachment/);
  assert.ok(r.buf.subarray(0, 8).equals(Buffer.from('JSBBKP1\n')));
  assert.ok(db.prepare("SELECT 1 FROM log_acesso WHERE acao = 'backup_baixar' AND detalhe = ?").get(f.arquivo));
  assert.equal((await adm.get('/backups/..%2Fjsb.db/baixar')).status, 404);
  assert.equal((await rec.get(`/backups/${f.arquivo}/baixar`)).status, 403);

  assert.doesNotMatch((await adm.get('/')).html, /Backup:/, 'sem aviso com backup em dia');
  db.prepare("UPDATE backup_registro SET criado_em = datetime('now','localtime','-3 days') WHERE status = 'ok'").run();
  assert.match((await adm.get('/')).html, /Backup:.*há mais de um dia/s);
  assert.doesNotMatch((await rec.get('/')).html, /Backup:/, 'recepção não vê o aviso');
});
