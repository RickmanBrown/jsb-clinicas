// Testes de ponta a ponta via HTTP. Usam banco em memória e SOMENTE pacientes fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const u = require('../src/util');

let T, db, server, base;

test.before(async () => {
  T = await bancoDeTeste();
  db = T.db;
  server = criarApp(T.app, { segredo: 'teste' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await T.fechar(); });

// Cliente HTTP mínimo com cookie de sessão e token CSRF.
function cliente() {
  let cookie = '';
  let csrf = '';
  async function req(metodo, caminho, corpo) {
    const r = await fetch(base + caminho, {
      method: metodo,
      redirect: 'manual',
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
    get: async (c) => (await req('GET', c)),
    post: async (c, corpo = {}) => (await req('POST', c, corpo)),
    async seguir(c, corpo) { const r = await req('POST', c, corpo); return r.local ? { ...r, pagina: await req('GET', r.local) } : r; },
    async login(email) {
      await req('GET', '/login');
      const r = await req('POST', '/login', { email, senha: SENHAS_DEMO[email] });
      assert.equal(r.status, 302, `login de ${email}`);
      await req('GET', '/');
      return this;
    },
  };
}

const marinaProfId = async () => (await db.prepare("SELECT profissional_id FROM usuario WHERE email = 'marina@jsb.local'").get()).profissional_id;

// Próximo dia útil (seg–sex) a partir de amanhã, onde Dra. Marina atende.
function proximoDiaUtil(apos = 1) {
  let d = u.somarDias(u.dataISO(), apos);
  while ([0, 5, 6].includes(u.paraDate(d).getDay())) d = u.somarDias(d, 1);
  return d;
}

async function novoPacienteFicticio(nome) {
  return Number((await db.prepare("INSERT INTO paciente (nome, observacoes) VALUES (?, 'Paciente fictício de teste')").run(nome)).lastInsertRowid);
}

test('login recusa senha errada e aceita a correta', async () => {
  const c = cliente();
  await c.get('/login');
  const r = await c.post('/login', { email: 'admin@jsb.local', senha: 'errada' });
  assert.equal(r.status, 401);
  assert.match(r.html, /E-mail ou senha inválidos/);
  await c.login('admin@jsb.local');
});

test('sem login, redireciona para /login', async () => {
  const r = await cliente().get('/pacientes');
  assert.equal(r.status, 302);
  assert.equal(r.local, '/login');
});

test('POST sem token CSRF é recusado', async () => {
  const c = await cliente().login('recepcao@jsb.local');
  const r = await fetch(`${base}/pacientes`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'nome=Teste' });
  assert.notEqual(r.status, 302);
  assert.ok(c);
});

test('todas as telas renderizam para cada perfil', async () => {
  const admin = await cliente().login('admin@jsb.local');
  const pid = (await db.prepare('SELECT id FROM paciente LIMIT 1').get()).id;
  const cid = (await db.prepare('SELECT id FROM consulta LIMIT 1').get()).id;
  const mid = (await db.prepare('SELECT id FROM modelo_ficha LIMIT 1').get()).id;
  for (const p of ['/', '/agenda', '/pacientes', `/pacientes/${pid}`, '/pacientes/novo', `/pacientes/${pid}/editar`, `/consultas/${cid}`,
    '/profissionais', '/profissionais/novo', '/profissionais/1', '/especialidades', '/especialidades?editar=1', '/usuarios',
    '/usuarios/novo', '/usuarios/1', '/modelos', `/modelos/${mid}`, `/modelos/${mid}?campo=1`, '/logs', '/conta/senha']) {
    const r = await admin.get(p);
    assert.equal(r.status, 200, `admin ${p}`);
  }
  const rec = await cliente().login('recepcao@jsb.local');
  for (const p of ['/', '/agenda', `/agenda?data=${proximoDiaUtil()}&hora=09:00`, '/pacientes', `/pacientes/${pid}`, `/consultas/${cid}`]) {
    assert.equal((await rec.get(p)).status, 200, `recepção ${p}`);
  }
  const prof = await cliente().login('marina@jsb.local');
  const meuPac = (await db.prepare("SELECT paciente_id FROM consulta WHERE profissional_id = ? AND status <> 'cancelada' LIMIT 1").get((await marinaProfId()))).paciente_id;
  const reg = (await db.prepare('SELECT id FROM prontuario WHERE profissional_id = ? LIMIT 1').get((await marinaProfId()))).id;
  for (const p of ['/', '/agenda', '/pacientes', `/pacientes/${meuPac}`, `/pacientes/${meuPac}/prontuario`, `/prontuario/novo?paciente=${meuPac}`,
    `/prontuario/${reg}`, `/prontuario/${reg}/historico`]) {
    assert.equal((await prof.get(p)).status, 200, `profissional ${p}`);
  }
});

test('recepção e administrador não acessam o conteúdo do prontuário', async () => {
  const pid = (await db.prepare('SELECT paciente_id FROM prontuario LIMIT 1').get()).paciente_id;
  const reg = (await db.prepare('SELECT id FROM prontuario LIMIT 1').get()).id;
  for (const email of ['recepcao@jsb.local', 'admin@jsb.local']) {
    const c = await cliente().login(email);
    assert.equal((await c.get(`/pacientes/${pid}/prontuario`)).status, 403);
    assert.equal((await c.get(`/prontuario/${reg}`)).status, 403);
  }
});

test('recepção não acessa a área do administrador', async () => {
  const c = await cliente().login('recepcao@jsb.local');
  for (const p of ['/usuarios', '/profissionais', '/especialidades', '/modelos', '/logs']) {
    assert.equal((await c.get(p)).status, 403, p);
  }
});

test('profissional não vê prontuário de paciente que não é seu e a tentativa fica no log', async () => {
  const estranho = (await novoPacienteFicticio('Paciente Fictício Sem Vínculo'));
  const c = await cliente().login('marina@jsb.local');
  const antes = (await db.prepare("SELECT COUNT(*) n FROM log_acesso WHERE acao = 'negado' AND paciente_id = ?").get(estranho)).n;
  assert.equal((await c.get(`/pacientes/${estranho}/prontuario`)).status, 403);
  assert.equal((await c.get(`/pacientes/${estranho}`)).status, 403);
  const depois = (await db.prepare("SELECT COUNT(*) n FROM log_acesso WHERE acao = 'negado' AND paciente_id = ?").get(estranho)).n;
  assert.equal(depois, antes + 1);
});

test('agenda: recepção agenda, e o sistema recusa conflito, fora do expediente e passado', async () => {
  const c = await cliente().login('recepcao@jsb.local');
  const prof = (await marinaProfId());
  const p1 = (await novoPacienteFicticio('Paciente Fictício Agenda Um'));
  const p2 = (await novoPacienteFicticio('Paciente Fictício Agenda Dois'));
  const dia = proximoDiaUtil(20); // longe dos dados de demonstração
  (await db.prepare("DELETE FROM consulta WHERE profissional_id = ? AND inicio LIKE ?").run(prof, `${dia}%`));

  const ok = await c.seguir('/consultas', { paciente_id: p1, profissional_id: prof, data: dia, hora: '09:00' });
  assert.match(ok.pagina.html, /Consulta agendada/);

  const conflito = await c.seguir('/consultas', { paciente_id: p2, profissional_id: prof, data: dia, hora: '09:15' });
  assert.match(conflito.pagina.html, /Conflito de horário/);

  const mesmoPaciente = (await db.prepare('SELECT id FROM profissional WHERE id <> ? LIMIT 1').get(prof)).id;
  // O mesmo paciente não pode estar em dois lugares ao mesmo tempo (se o outro profissional atender nesse horário).
  const r = await c.seguir('/consultas', { paciente_id: p1, profissional_id: mesmoPaciente, data: dia, hora: '09:00' });
  assert.match(r.pagina.html, /Conflito de horário|fora do expediente/);

  const fora = await c.seguir('/consultas', { paciente_id: p2, profissional_id: prof, data: dia, hora: '12:15' });
  assert.match(fora.pagina.html, /fora do expediente/);

  const passado = await c.seguir('/consultas', { paciente_id: p2, profissional_id: prof, data: u.somarDias(u.dataISO(), -3), hora: '09:00' });
  assert.match(passado.pagina.html, /já passou/);

  assert.equal((await db.prepare("SELECT COUNT(*) n FROM consulta WHERE profissional_id = ? AND inicio LIKE ? AND status <> 'cancelada'").get(prof, `${dia}%`)).n, 1);

  // Cancelar libera o horário.
  const cid = (await db.prepare('SELECT id FROM consulta WHERE paciente_id = ?').get(p1)).id;
  await c.seguir(`/consultas/${cid}/status`, { status: 'cancelada' });
  const depois = await c.seguir('/consultas', { paciente_id: p2, profissional_id: prof, data: dia, hora: '09:00' });
  assert.match(depois.pagina.html, /Consulta agendada/);
});

test('o banco recusa conflito mesmo se a aplicação for contornada', async () => {
  const prof = (await marinaProfId());
  const dia = proximoDiaUtil(25);
  const p = (await novoPacienteFicticio('Paciente Fictício Trigger'));
  (await db.prepare("INSERT INTO consulta (unidade_id, paciente_id, profissional_id, inicio, fim) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, ?, ?)").run(p, prof, `${dia} 10:00`, `${dia} 10:30`));
  await assert.rejects(async () => (await db.prepare("INSERT INTO consulta (unidade_id, paciente_id, profissional_id, inicio, fim) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, ?, ?)")
    .run(p, prof, `${dia} 10:15`, `${dia} 10:45`)), /CONFLITO_HORARIO/);
});

test('status: transições inválidas são recusadas', async () => {
  const c = await cliente().login('recepcao@jsb.local');
  const fin = (await db.prepare("SELECT id FROM consulta WHERE status = 'finalizada' LIMIT 1").get()).id;
  await c.seguir(`/consultas/${fin}/status`, { status: 'agendada' });
  assert.equal((await db.prepare('SELECT status FROM consulta WHERE id = ?').get(fin)).status, 'finalizada');
  // Falta só depois do horário da consulta.
  const futura = (await db.prepare("SELECT id FROM consulta WHERE status = 'agendada' AND inicio > ? LIMIT 1").get(u.agora())).id;
  await c.seguir(`/consultas/${futura}/status`, { status: 'faltou' });
  assert.equal((await db.prepare('SELECT status FROM consulta WHERE id = ?').get(futura)).status, 'agendada');
  await c.seguir(`/consultas/${futura}/status`, { status: 'confirmada' });
  assert.equal((await db.prepare('SELECT status FROM consulta WHERE id = ?').get(futura)).status, 'confirmada');
});

test('prontuário: atendimento completo, correção versionada e log de cada acesso', async () => {
  const prof = (await marinaProfId());
  const pac = (await novoPacienteFicticio('Paciente Fictício Prontuário'));
  const dia = proximoDiaUtil(30);
  // Consulta já em atendimento (inserida diretamente para não depender do relógio).
  const cid = Number((await db.prepare("INSERT INTO consulta (unidade_id, paciente_id, profissional_id, especialidade_id, inicio, fim, status) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, (SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?), ?, ?, 'em_atendimento')")
    .run(pac, prof, prof, `${dia} 14:00`, `${dia} 14:30`)).lastInsertRowid);
  const c = await cliente().login('marina@jsb.local');

  const form = await c.get(`/prontuario/novo?paciente=${pac}&consulta=${cid}`);
  assert.equal(form.status, 200);
  assert.match(form.html, /Ficha clínica/); // campos extras da Clínica Geral
  const campoFc = (await db.prepare("SELECT id FROM campo_ficha WHERE rotulo LIKE 'Frequência%'").get()).id;

  const invalido = await c.seguir(`/pacientes/${pac}/prontuario`, { consulta_id: cid, queixa: 'Cefaleia', [`campo_${campoFc}`]: 'abc' });
  assert.match(invalido.pagina.html, /deve ser um número/);

  const salvo = await c.seguir(`/pacientes/${pac}/prontuario`, {
    consulta_id: cid, queixa: 'Cefaleia há 3 dias', alergias: 'Nega alergias', conduta: 'Hidratação', [`campo_${campoFc}`]: '80', finalizar: '1',
  });
  assert.match(salvo.pagina.html, /Registro salvo/);
  assert.equal((await db.prepare('SELECT status FROM consulta WHERE id = ?').get(cid)).status, 'finalizada');
  const v1 = (await db.prepare('SELECT * FROM prontuario WHERE paciente_id = ?').get(pac));
  assert.equal(v1.versao, 1);

  // Correção exige motivo.
  const semMotivo = await c.seguir(`/prontuario/${v1.id}/corrigir`, { queixa: 'Cefaleia há 4 dias' });
  assert.match(semMotivo.pagina.html, /motivo da correção/i);

  const corr = await c.seguir(`/prontuario/${v1.id}/corrigir`, { queixa: 'Cefaleia há 4 dias', alergias: 'Nega alergias', conduta: 'Hidratação', motivo_correcao: 'Duração informada errada', [`campo_${campoFc}`]: '80' });
  assert.match(corr.pagina.html, /nova versão/);
  const versoes = (await db.prepare('SELECT * FROM prontuario WHERE paciente_id = ? ORDER BY versao').all(pac));
  assert.equal(versoes.length, 2);
  assert.equal(versoes[0].queixa, 'Cefaleia há 3 dias', 'versão 1 preservada');
  assert.equal(versoes[1].registro_id, v1.id);
  assert.equal(versoes[1].versao, 2);

  // Não se corrige uma versão antiga.
  const antiga = await c.seguir(`/prontuario/${v1.id}/corrigir`, { queixa: 'x', motivo_correcao: 'y' });
  assert.match(antiga.pagina.html, /já foi corrigido/);

  // Lista mostra só a versão atual.
  const lista = await c.get(`/pacientes/${pac}/prontuario`);
  assert.match(lista.html, /Cefaleia há 4 dias/);
  assert.doesNotMatch(lista.html, /Cefaleia há 3 dias/);
  assert.match(lista.html, /Versão 2 de 2/);

  const hist = await c.get(`/prontuario/${versoes[1].id}/historico`);
  assert.match(hist.html, /Cefaleia há 3 dias/);
  assert.match(hist.html, /Duração informada errada/);

  const acoes = (await db.prepare('SELECT acao FROM log_acesso WHERE paciente_id = ? ORDER BY id').all(pac)).map((r) => r.acao);
  for (const a of ['criar', 'corrigir', 'visualizar', 'historico']) assert.ok(acoes.includes(a), `log contém ${a}`);

  // Nenhum registro pode ser apagado ou alterado, nem diretamente no banco.
  await assert.rejects(async () => (await db.prepare('DELETE FROM prontuario WHERE id = ?').run(v1.id)), /PRONTUARIO_IMUTAVEL/);
  await assert.rejects(async () => (await db.prepare("UPDATE prontuario SET queixa = 'x' WHERE id = ?").run(v1.id)), /PRONTUARIO_IMUTAVEL/);
  await assert.rejects(async () => (await db.prepare('DELETE FROM resposta_ficha').run()), /PRONTUARIO_IMUTAVEL/);
  await assert.rejects(async () => (await db.prepare('DELETE FROM log_acesso').run()), /LOG_IMUTAVEL/);
});

test('profissional só corrige registros próprios', async () => {
  const rafael = await cliente().login('rafael@jsb.local');
  const regMarina = (await db.prepare('SELECT id, paciente_id FROM prontuario WHERE profissional_id = ? LIMIT 1').get((await marinaProfId())));
  const r = await rafael.get(`/prontuario/${regMarina.id}/corrigir`);
  assert.equal(r.status, 403);
});

test('admin cria modelo de ficha e campo obrigatório é exigido no prontuário', async () => {
  const admin = await cliente().login('admin@jsb.local');
  const psi = (await db.prepare("SELECT id FROM especialidade WHERE nome = 'Psicologia'").get()).id;
  const m = await admin.seguir('/modelos', { especialidade_id: psi, nome: 'Sessão' });
  assert.match(m.pagina.html, /Modelo criado e ativo/);
  const mid = (await db.prepare('SELECT id FROM modelo_ficha WHERE especialidade_id = ?').get(psi)).id;
  const semOpcoes = await admin.seguir(`/modelos/${mid}/campos`, { rotulo: 'Humor', tipo: 'selecao', opcoes: 'Bom' });
  assert.match(semOpcoes.pagina.html, /pelo menos duas opções/);
  await admin.seguir(`/modelos/${mid}/campos`, { rotulo: 'Humor', tipo: 'selecao', opcoes: 'Bom; Regular; Ruim', obrigatorio: '1' });
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM campo_ficha WHERE modelo_ficha_id = ?').get(mid)).n, 1);

  // Novo profissional de Psicologia, com acesso, horário e um paciente fictício.
  await admin.seguir('/profissionais', { nome: 'Psicóloga Fictícia', duracao_consulta: '50', especialidades: String(psi) });
  const pid = (await db.prepare("SELECT id FROM profissional WHERE nome = 'Psicóloga Fictícia'").get()).id;
  await admin.seguir('/usuarios', { nome: 'Psicóloga Fictícia', email: 'psi@jsb.local', perfil: 'profissional', profissional_id: String(pid), senha: 'Psi@12345' });
  const pac = (await novoPacienteFicticio('Paciente Fictício Psicologia'));
  const dia = proximoDiaUtil(35);
  const cid = Number((await db.prepare("INSERT INTO consulta (unidade_id, paciente_id, profissional_id, especialidade_id, inicio, fim, status) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, ?, ?, ?, 'em_atendimento')")
    .run(pac, pid, psi, `${dia} 10:00`, `${dia} 10:50`)).lastInsertRowid);

  const psiCli = cliente();
  await psiCli.get('/login');
  assert.equal((await psiCli.post('/login', { email: 'psi@jsb.local', senha: 'Psi@12345' })).status, 302);
  await psiCli.get(`/prontuario/novo?paciente=${pac}&consulta=${cid}`);
  const r = await psiCli.seguir(`/pacientes/${pac}/prontuario`, { consulta_id: cid, queixa: 'Ansiedade' });
  assert.match(r.pagina.html, /campo obrigatório &#34;Humor&#34;/);
  const campo = (await db.prepare('SELECT id FROM campo_ficha WHERE modelo_ficha_id = ?').get(mid)).id;
  const ok = await psiCli.seguir(`/pacientes/${pac}/prontuario`, { consulta_id: cid, queixa: 'Ansiedade', [`campo_${campo}`]: 'Regular' });
  assert.match(ok.pagina.html, /Registro salvo/);
  assert.match(ok.pagina.html, /Regular/);
});

test('painel do profissional mostra só a própria agenda', async () => {
  const c = await cliente().login('lucia@jsb.local');
  const r = await c.get('/');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.html, /Dra\. Marina Teles<\/span>/);
});
