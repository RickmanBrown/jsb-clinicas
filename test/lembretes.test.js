// Testes dos lembretes por WhatsApp. Banco em memória, SOMENTE pacientes fictícios e nenhuma chamada real à Meta.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const lemb = require('../src/lembretes');
const u = require('../src/util');

const SEGREDO_APP = 'segredo-de-teste';
const cfgTeste = lemb.configDoAmbiente({ WHATSAPP_APP_SECRET: SEGREDO_APP, WHATSAPP_VERIFY_TOKEN: 'token-verificacao' }); // modo de teste
let T, db, server, base;

test.before(async () => {
  T = await bancoDeTeste();
  db = T.db;
  server = criarApp(T.app, { segredo: 'teste', whatsapp: cfgTeste }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await T.fechar(); });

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
    const html = await r.text();
    const m = html.match(/name="_csrf" value="([^"]+)"/);
    if (m) csrf = m[1];
    return { status: r.status, html, local: r.headers.get('location') };
  }
  return {
    get: async (c) => (await req('GET', c)),
    post: async (c, corpo = {}) => (await req('POST', c, corpo)),
    async seguir(c, corpo = {}) { const r = await req('POST', c, corpo); return r.local ? { ...r, pagina: await req('GET', r.local) } : r; },
    async login(email) {
      await req('GET', '/login');
      const r = await req('POST', '/login', { email, senha: SENHAS_DEMO[email] });
      assert.equal(r.status, 302);
      await req('GET', '/');
      return this;
    },
  };
}

const sel = async (sql, ...p) => (await db.prepare(sql).get(...p));
const profId = async () => (await sel("SELECT id FROM profissional WHERE nome = 'Dra. Marina Teles'")).id;
let seq = 0;
// Cada consulta de teste tem um profissional próprio: os horários nunca entram em conflito.
const profissionalProprio = async () => Number((await db.prepare("INSERT INTO profissional (nome, duracao_consulta) VALUES (?, 5)").run(`Profissional Fictício Lembrete ${seq}`)).lastInsertRowid);
const BASE = Date.now() + 400 * 864e5; // consultas de teste daqui a ~400 dias: longe da agenda de demonstração
// Paciente fictício com consulta agendada `horas` horas depois de BASE (cada um num minuto diferente: sem conflito de horário).
async function consultaFutura(horas, { autorizado = true, telefone = null, status = 'agendada' } = {}) {
  seq++;
  const tel = telefone || `(21) 9${String(7000 + seq).padStart(4, '0')}-${String(1000 + seq).slice(-4)}`;
  const p = Number((await db.prepare(`INSERT INTO paciente (nome, telefone, observacoes, whatsapp_autorizado) VALUES (?, ?, 'Paciente de teste', ?)`)
    .run(`Paciente Lembrete Fictício ${seq}`, tel, autorizado ? 1 : 0)).lastInsertRowid);
  const d = new Date(BASE + horas * 3600e3 + seq * 7 * 60e3);
  const ini = u.agora(d);
  const c = Number((await db.prepare(`INSERT INTO consulta (unidade_id, paciente_id, profissional_id, inicio, fim, status) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, ?, ?, ?)`)
    .run(p, await profissionalProprio(), ini, u.somarMinutos(ini, 5), status)).lastInsertRowid);
  return { p, c, ini, tel: lemb.celularWhatsApp(tel) };
}
const enviador = () => {
  const chamadas = [];
  const f = async (x) => { chamadas.push(x); return { wamid: `wamid.teste.${crypto.randomBytes(4).toString('hex')}`, simulado: false }; };
  f.chamadas = chamadas;
  return f;
};
const msgDe = async (c) => (await sel('SELECT * FROM mensagem_whatsapp WHERE consulta_id = ? ORDER BY id DESC LIMIT 1', c));
const assinar = (corpo) => `sha256=${crypto.createHmac('sha256', SEGREDO_APP).update(corpo).digest('hex')}`;
async function webhook(obj, { assinatura } = {}) {
  const corpo = JSON.stringify(obj);
  const r = await fetch(`${base}/webhooks/whatsapp`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': assinatura === undefined ? assinar(corpo) : assinatura }, body: corpo,
  });
  return r.status;
}
const evento = (value) => ({ object: 'whatsapp_business_account', entry: [{ id: '0', changes: [{ field: 'messages', value }] }] });
const botao = (from, payload) => evento({ messages: [{ id: `wamid.in.${crypto.randomBytes(5).toString('hex')}`, from, type: 'button', button: { payload, text: 'x' } }] });
// "Agora" simulado às 10h do dia BASE (dentro do horário de envio), para o teste não depender do relógio.
const dezHoras = () => { const d = new Date(BASE); d.setHours(10, 0, 0, 0); return d; };
const rel = (agora, h) => (agora.getTime() - BASE) / 3600e3 + h;

test('celular: só número móvel brasileiro com DDD; número recebido sem o nono dígito é reconhecido', () => {
  assert.equal(lemb.celularWhatsApp('(11) 98765-4321'), '5511987654321');
  assert.equal(lemb.celularWhatsApp('+55 11 98765-4321'), '5511987654321');
  assert.equal(lemb.celularWhatsApp('(11) 3456-7890'), null); // fixo
  assert.equal(lemb.celularWhatsApp('98765-4321'), null); // sem DDD
  assert.equal(lemb.numeroRecebido('551187654321'), '5511987654321');
});

test('envio automático: janela de 24 h, mínimo de 2 h, horário permitido, autorização e sem repetir', async () => {
  const agora = dezHoras();
  const dentro = (await consultaFutura(rel(agora, 20)));
  const longe = (await consultaFutura(rel(agora, 30)));
  const perto = (await consultaFutura(rel(agora, 1)));
  const semAut = (await consultaFutura(rel(agora, 20), { autorizado: false }));
  const fixo = (await consultaFutura(rel(agora, 21), { telefone: '(11) 3456-7890' }));
  const cancelada = (await consultaFutura(rel(agora, 22), { status: 'cancelada' }));
  const enviar = enviador();
  const cfg = { ...cfgTeste, ativo: true };

  const fora = new Date(agora); fora.setHours(22);
  assert.equal((await lemb.processar(db, { cfg, enviar, agora: fora })).foraDoHorario, true);
  assert.equal(enviar.chamadas.length, 0);

  await lemb.processar(db, { cfg, enviar, agora });
  const ids = enviar.chamadas.map((x) => x.telefone);
  assert.ok(ids.includes(dentro.tel));
  for (const x of [longe, perto, semAut, fixo, cancelada]) assert.equal((await msgDe(x.c)), undefined);
  const m = (await msgDe(dentro.c));
  assert.equal(m.status, 'enviada');
  const chamada = enviar.chamadas.find((x) => x.telefone === dentro.tel);
  assert.equal(chamada.params.length, 6);
  assert.match(chamada.params[0], /^Paciente$/); // só o primeiro nome
  assert.ok(!chamada.params.join(' ').match(/Clínica Geral|Cardiologia|Fisioterapia/), 'mensagem não leva especialidade');

  const antes = enviar.chamadas.length;
  await lemb.processar(db, { cfg, enviar, agora });
  assert.equal(enviar.chamadas.length, antes, 'não reenvia a mesma consulta');
  await assert.rejects(() => lemb.enviarManual(db, dentro.c, { cfg, enviar, usuario: { id: 1 } }), /já foi enviado/);
});

test('falha no envio fica registrada e permite nova tentativa (até 3)', async () => {
  const agora = dezHoras();
  const x = (await consultaFutura(rel(agora, 23)));
  const cfg = { ...cfgTeste, ativo: true };
  const falha = async () => { throw new Error('131026: Message undeliverable'); };
  await lemb.processar(db, { cfg, enviar: falha, agora });
  assert.equal((await msgDe(x.c)).status, 'falhou');
  assert.match((await msgDe(x.c)).erro, /131026/);
  await lemb.processar(db, { cfg, enviar: falha, agora });
  await lemb.processar(db, { cfg, enviar: falha, agora });
  const ok = enviador();
  await lemb.processar(db, { cfg, enviar: ok, agora });
  assert.equal(ok.chamadas.filter((c) => c.telefone === x.tel).length, 0, 'depois de 3 falhas para de tentar sozinho');
  assert.equal((await sel('SELECT COUNT(*) AS n FROM mensagem_whatsapp WHERE consulta_id = ?', x.c)).n, 3);
});

test('pedido à API oficial: modelo, idioma, parâmetros e botões de resposta rápida', async () => {
  let pedido;
  const fetchFalso = async (url, op) => { pedido = { url, op, corpo: JSON.parse(op.body) }; return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.ABC' }] }) }; };
  const cfg = lemb.configDoAmbiente({ WHATSAPP_TOKEN: 'tk', WHATSAPP_PHONE_NUMBER_ID: '123456' });
  const r = await lemb.criarEnviador(cfg, fetchFalso)({ telefone: '5511987654321', params: ['A', 'B', 'C', 'D', 'E', 'F'], mensagemId: 42 });
  assert.deepEqual(r, { wamid: 'wamid.ABC', simulado: false });
  assert.equal(pedido.url, 'https://graph.facebook.com/v26.0/123456/messages');
  assert.equal(pedido.op.headers.Authorization, 'Bearer tk');
  assert.equal(pedido.corpo.messaging_product, 'whatsapp');
  assert.equal(pedido.corpo.template.name, 'lembrete_consulta');
  assert.equal(pedido.corpo.template.language.code, 'pt_BR');
  const [body, b0, b1] = pedido.corpo.template.components;
  assert.equal(body.parameters.length, 6);
  assert.deepEqual([b0.sub_type, b0.parameters[0].payload, b1.parameters[0].payload], ['quick_reply', 'C:42', 'N:42']);

  const recusa = async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 132001, message: 'Template does not exist' } }) });
  await assert.rejects(lemb.criarEnviador(cfg, recusa)({ telefone: '5511987654321', params: [], mensagemId: 1 }), /132001: Template does not exist/);
  assert.equal((await lemb.criarEnviador(cfgTeste)({})).simulado, true); // sem token: nada sai do servidor
});

test('webhook: verificação da Meta e assinatura obrigatória', async () => {
  let r = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=token-verificacao&hub.challenge=987`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '987');
  r = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=987`);
  assert.equal(r.status, 403);
  assert.equal(await webhook(evento({}), { assinatura: 'sha256=00' }), 401);
  assert.equal(await webhook(evento({}), { assinatura: '' }), 401);
  assert.equal(await webhook(evento({})), 200);
});

test('webhook: status de entrega avança e não volta; botão Confirmar confirma a consulta', async () => {
  const x = (await consultaFutura(20));
  const enviar = enviador();
  await lemb.enviarManual(db, x.c, { cfg: { ...cfgTeste, ativo: true }, enviar, usuario: { id: 1 } });
  const m = (await msgDe(x.c));
  const st = (status) => evento({ statuses: [{ id: m.wamid, status, recipient_id: x.tel }] });
  assert.equal(await webhook(st('read')), 200);
  assert.equal(await webhook(st('delivered')), 200); // chega atrasado
  assert.equal((await msgDe(x.c)).status, 'lida');

  assert.equal(await webhook(botao('5599999999999', `C:${m.id}`)), 200); // outro número: ignorado
  assert.equal((await sel('SELECT status FROM consulta WHERE id = ?', x.c)).status, 'agendada');
  assert.equal(await webhook(botao(x.tel, `C:${m.id}`)), 200);
  assert.equal((await sel('SELECT status FROM consulta WHERE id = ?', x.c)).status, 'confirmada');
  assert.equal((await msgDe(x.c)).resposta, 'confirmou');
});

test('webhook: "Não poderei ir" avisa a recepção sem cancelar; resposta de antes da remarcação não confirma', async () => {
  const x = (await consultaFutura(21));
  await lemb.enviarManual(db, x.c, { cfg: { ...cfgTeste, ativo: true }, enviar: enviador(), usuario: { id: 1 } });
  const m = (await msgDe(x.c));
  const evt = botao(x.tel, `N:${m.id}`);
  await webhook(evt);
  await webhook(evt); // a Meta pode reenviar o mesmo aviso
  assert.equal((await sel('SELECT status FROM consulta WHERE id = ?', x.c)).status, 'agendada');
  assert.equal((await msgDe(x.c)).resposta, 'nao_ira');
  assert.ok((await lemb.pendentes(db)) >= 1);

  const y = (await consultaFutura(22));
  await lemb.enviarManual(db, y.c, { cfg: { ...cfgTeste, ativo: true }, enviar: enviador(), usuario: { id: 1 } });
  const my = (await msgDe(y.c));
  (await db.prepare('UPDATE consulta SET inicio = ?, fim = ? WHERE id = ?').run(u.somarMinutos(y.ini, 60 * 24), u.somarMinutos(y.ini, 60 * 24 + 5), y.c));
  await webhook(botao(y.tel, `C:${my.id}`));
  assert.equal((await sel('SELECT status FROM consulta WHERE id = ?', y.c)).status, 'agendada', 'lembrete do horário antigo não confirma o novo');
});

test('webhook: texto livre vai para a recepção e SAIR retira a autorização', async () => {
  const x = (await consultaFutura(19));
  await lemb.enviarManual(db, x.c, { cfg: { ...cfgTeste, ativo: true }, enviar: enviador(), usuario: { id: 1 } });
  await webhook(evento({ messages: [{ id: 'wamid.txt1', from: x.tel, type: 'text', text: { body: 'Posso chegar 10 min atrasado?' } }] }));
  assert.equal((await msgDe(x.c)).resposta, 'texto');
  assert.equal((await msgDe(x.c)).resposta_texto, 'Posso chegar 10 min atrasado?');
  await webhook(evento({ messages: [{ id: 'wamid.txt2', from: x.tel, type: 'text', text: { body: 'SAIR' } }] }));
  const p = (await sel('SELECT * FROM paciente WHERE id = ?', x.p));
  assert.equal(p.whatsapp_autorizado, 0);
  assert.ok(p.whatsapp_revogado_em);
});

test('tela de lembretes: recepção vê e simula em modo de teste; profissional não acessa', async () => {
  const marina = await cliente().login('marina@jsb.local');
  assert.equal((await marina.get('/lembretes')).status, 403);
  assert.doesNotMatch((await marina.get('/')).html, /href="\/lembretes"/);

  const rec = await cliente().login('recepcao@jsb.local');
  let r = await rec.get('/lembretes');
  assert.equal(r.status, 200);
  assert.match(r.html, /Modo de teste/);
  assert.match(r.html, /Respostas a tratar/);
  assert.doesNotMatch(r.html, /Configuração da API oficial/); // só o administrador vê

  const x = (await consultaFutura(18));
  r = await rec.seguir(`/lembretes/consultas/${x.c}/enviar`);
  assert.match(r.pagina.html, /modo de teste/);
  const m = (await msgDe(x.c));
  assert.equal(m.status, 'simulada');
  r = await rec.seguir(`/lembretes/${m.id}/simular`, { tipo: 'nao' });
  assert.equal((await msgDe(x.c)).resposta, 'nao_ira');
  r = await rec.seguir(`/lembretes/${m.id}/tratado`, { voltar: `/consultas/${x.c}` });
  assert.equal(r.local, `/consultas/${x.c}`);
  assert.ok((await msgDe(x.c)).tratado_em);
  assert.match(r.pagina.html, /Lembrete por WhatsApp/);

  const admin = await cliente().login('admin@jsb.local');
  r = await admin.get('/lembretes');
  assert.match(r.html, /Configuração da API oficial/);
  assert.match(r.html, /\/webhooks\/whatsapp/);
  assert.doesNotMatch(r.html, /token-verificacao|segredo-de-teste/, 'nunca mostra os segredos');
});

test('autorização no cadastro do paciente registra quando e quem; com a API ligada, paciente fictício da demonstração não recebe', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  await rec.get('/pacientes/novo');
  let r = await rec.post('/pacientes', { nome: 'Paciente Autoriza Fictício', telefone: '(31) 97777-1234', whatsapp_autorizado: '1' });
  const id = Number(r.local.split('/').pop());
  let p = (await sel('SELECT * FROM paciente WHERE id = ?', id));
  assert.equal(p.whatsapp_autorizado, 1);
  assert.equal(p.whatsapp_autorizado_por, (await sel("SELECT id FROM usuario WHERE email = 'recepcao@jsb.local'")).id);
  r = await rec.get(`/pacientes/${id}`);
  assert.match(r.html, /Lembretes autorizados/);
  await rec.get(`/pacientes/${id}/editar`);
  await rec.post(`/pacientes/${id}`, { nome: 'Paciente Autoriza Fictício', telefone: '(31) 97777-1234' });
  p = (await sel('SELECT * FROM paciente WHERE id = ?', id));
  assert.equal(p.whatsapp_autorizado, 0);
  assert.ok(p.whatsapp_revogado_em);

  const demo = (await sel(`SELECT c.id FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id
                     WHERE pa.observacoes LIKE 'Paciente fictício%' AND pa.whatsapp_autorizado = 1 AND c.status IN ('agendada','confirmada') AND c.inicio > ?
                       AND NOT EXISTS (SELECT 1 FROM mensagem_whatsapp m WHERE m.consulta_id = c.id) LIMIT 1`, u.agora()));
  if (demo) {
    await assert.rejects(() => lemb.enviarManual(db, demo.id, { cfg: { ...cfgTeste, ativo: true }, enviar: enviador(), usuario: { id: 1 } }), /fictício da demonstração/);
  }
});
