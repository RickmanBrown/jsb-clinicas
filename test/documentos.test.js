// Testes de receitas e documentos em PDF. Banco em memória e SOMENTE pacientes fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const { abrir } = require('../src/db');
const { semear, SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const docs = require('../src/documentos');
const u = require('../src/util');

let db, server, base;

test.before(async () => {
  db = abrir(':memory:');
  semear(db, { log: false });
  server = criarApp(db, { segredo: 'teste' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

function cliente() {
  let cookie = '', csrf = '';
  async function req(metodo, caminho, corpo) {
    const body = corpo ? new URLSearchParams({ _csrf: csrf }) : undefined;
    if (corpo) for (const [k, v] of Object.entries(corpo)) for (const x of [].concat(v)) body.append(k, x);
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
    return { status: r.status, html, buf, tipo: r.headers.get('content-type'), local: r.headers.get('location') };
  }
  return {
    get: (c) => req('GET', c),
    post: (c, corpo = {}) => req('POST', c, corpo),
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

const sel = (sql, ...p) => db.prepare(sql).get(...p);
const prof = (nome) => sel('SELECT id FROM profissional WHERE nome = ?', nome).id;
const usuario = (email) => sel('SELECT * FROM usuario WHERE email = ?', email);
let diaTeste = 60; // cada consulta de teste num dia passado diferente: sem conflito de horário
// Paciente fictício com consulta finalizada com o profissional (vínculo que libera o prontuário e os documentos).
function pacienteDe(profId, nome, { endereco = null } = {}) {
  const p = Number(db.prepare("INSERT INTO paciente (nome, endereco, observacoes) VALUES (?, ?, 'Paciente fictício de teste')").run(nome, endereco).lastInsertRowid);
  const esp = sel('SELECT especialidade_id AS e FROM profissional_especialidade WHERE profissional_id = ?', profId).e;
  const ini = `${u.somarDias(u.dataISO(), -(diaTeste++))} 08:00`;
  const c = Number(db.prepare("INSERT INTO consulta (paciente_id, profissional_id, especialidade_id, inicio, fim, status) VALUES (?, ?, ?, ?, ?, 'finalizada')")
    .run(p, profId, esp, ini, u.somarMinutos(ini, 20)).lastInsertRowid);
  return { p, c };
}
const contarPaginas = (buf) => (buf.toString('latin1').match(/\/Type \/Page[^s]/g) || []).length;

test('profissional emite receita simples: PDF, código de verificação, favorito e log', async () => {
  const { p, c } = pacienteDe(prof('Dra. Marina Teles'), 'Paciente Receita Fictício');
  const marina = await cliente().login('marina@jsb.local');
  let r = await marina.get(`/pacientes/${p}/documentos/novo?tipo=receita_simples&consulta=${c}`);
  assert.equal(r.status, 200);
  assert.match(r.html, /Inserir favorito/);
  r = await marina.seguir(`/pacientes/${p}/documentos`, {
    tipo: 'receita_simples', consulta_id: String(c),
    medicamento: ['Dipirona 500 mg, comprimido (teste)', '', ''], posologia: ['1 comprimido de 6/6 h se dor', '', ''], quantidade: ['10 comprimidos', '', ''],
    favoritar_idx: '0',
  });
  const id = Number(r.local.split('/').pop());
  assert.match(r.pagina.html, /Receita simples emitido/);
  assert.match(r.pagina.html, /Dipirona 500 mg/);
  const d = docs.obter(db, id);
  assert.equal(d.consulta_id, c);
  assert.match(d.codigo, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(d.dados.profissional.registro, 'CRM 00000/SP');
  assert.equal(d.dados.itens.length, 1);
  assert.ok(sel("SELECT 1 FROM favorito WHERE medicamento = 'Dipirona 500 mg, comprimido (teste)'"));
  assert.ok(sel("SELECT 1 FROM log_acesso WHERE documento_id = ? AND acao = 'documento_emitir'", id));

  r = await marina.get(`/documentos/${id}/pdf`);
  assert.equal(r.status, 200);
  assert.match(r.tipo, /application\/pdf/);
  assert.equal(r.buf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(contarPaginas(r.buf), 1);
  assert.ok(sel("SELECT 1 FROM log_acesso WHERE documento_id = ? AND acao = 'documento_imprimir'", id));
});

test('validações: medicamento sem posologia, CID sem autorização, declaração futura, tipo inválido', async () => {
  const { p } = pacienteDe(prof('Dra. Marina Teles'), 'Paciente Validação Fictício');
  const marina = await cliente().login('marina@jsb.local');
  let r = await marina.seguir(`/pacientes/${p}/documentos`, { tipo: 'receita_simples', medicamento: 'Ibuprofeno 400 mg', posologia: '', quantidade: '' });
  assert.match(r.pagina.html, /informe a posologia/);
  assert.match(r.pagina.html, /value="Ibuprofeno 400 mg"/); // mantém o que foi digitado
  r = await marina.seguir(`/pacientes/${p}/documentos`, { tipo: 'atestado', dias: '3', inicio: u.dataISO(), cid: 'J06.9' });
  assert.match(r.pagina.html, /autorização expressa do paciente/);
  r = await marina.seguir(`/pacientes/${p}/documentos`, { tipo: 'atestado', dias: '3', inicio: u.dataISO(), cid: 'j06.9', cid_autorizado: '1' });
  assert.equal(docs.obter(db, Number(r.local.split('/').pop())).dados.cid, 'J06.9');
  r = await marina.seguir(`/pacientes/${p}/documentos`, { tipo: 'declaracao', data: u.somarDias(u.dataISO(), 2), hora_inicio: '08:00', hora_fim: '09:00' });
  assert.match(r.pagina.html, /data futura/);
  r = await marina.seguir(`/pacientes/${p}/documentos`, { tipo: 'exames', exames: '\n  \n' });
  assert.match(r.pagina.html, /ao menos um exame/);
  assert.equal(sel('SELECT COUNT(*) AS n FROM documento WHERE paciente_id = ?', p).n, 1);
});

test('receita de controle especial: exige endereços, até 3 itens com quantidade, PDF em 2 vias', async () => {
  const marinaU = usuario('marina@jsb.local');
  const sem = pacienteDe(marinaU.profissional_id, 'Paciente Sem Endereço Fictício');
  const dados = { medicamento: ['Fármaco controlado fictício 10 mg'], posologia: ['1 comprimido à noite'], quantidade: ['30 (trinta) comprimidos'] };
  assert.throws(() => docs.emitir(db, marinaU, sem.p, 'receita_controle', dados), /endereço do paciente/);
  const com = pacienteDe(marinaU.profissional_id, 'Paciente Com Endereço Fictício', { endereco: 'Rua de Teste, 1' });
  assert.throws(() => docs.emitir(db, marinaU, com.p, 'receita_controle', { ...dados, quantidade: [''] }), /quantidade é obrigatória/);
  const quatro = { medicamento: ['A', 'B', 'C', 'D'], posologia: ['x', 'x', 'x', 'x'], quantidade: ['1', '1', '1', '1'] };
  assert.throws(() => docs.emitir(db, marinaU, com.p, 'receita_controle', quatro), /No máximo 3/);
  const end = sel('SELECT endereco FROM clinica WHERE id = 1').endereco;
  db.prepare('UPDATE clinica SET endereco = NULL WHERE id = 1').run();
  assert.throws(() => docs.emitir(db, marinaU, com.p, 'receita_controle', dados), /endereço da clínica/);
  db.prepare('UPDATE clinica SET endereco = ? WHERE id = 1').run(end);

  const id = docs.emitir(db, marinaU, com.p, 'receita_controle', dados);
  const marina = await cliente().login('marina@jsb.local');
  const r = await marina.get(`/documentos/${id}/pdf`);
  assert.equal(contarPaginas(r.buf), 2);
});

test('acesso: profissional só para seus pacientes; recepção reimprime sem ver conteúdo; administrador não abre', async () => {
  const { p } = pacienteDe(prof('Dra. Marina Teles'), 'Paciente Acesso Fictício');
  const id = docs.emitir(db, usuario('marina@jsb.local'), p, 'receita_simples', { medicamento: 'Medicamento Sigiloso Teste', posologia: 'uso conforme orientação' });

  const rafael = await cliente().login('rafael@jsb.local');
  assert.equal((await rafael.get(`/pacientes/${p}/documentos/novo`)).status, 403);
  assert.equal((await rafael.post(`/pacientes/${p}/documentos`, { tipo: 'receita_simples', medicamento: 'X', posologia: 'Y' })).status, 403);
  assert.equal((await rafael.get(`/documentos/${id}/pdf`)).status, 403);
  assert.ok(sel("SELECT 1 FROM log_acesso WHERE documento_id = ? AND acao = 'negado'", id));

  const rec = await cliente().login('recepcao@jsb.local');
  assert.equal((await rec.post(`/pacientes/${p}/documentos`, { tipo: 'receita_simples', medicamento: 'X', posologia: 'Y' })).status, 403);
  let r = await rec.get(`/pacientes/${p}`);
  assert.match(r.html, /Documentos emitidos/);
  assert.match(r.html, /Reimprimir/);
  r = await rec.get(`/documentos/${id}`);
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.html, /Medicamento Sigiloso/);
  r = await rec.get(`/documentos/${id}/pdf`);
  assert.equal(r.status, 200);
  assert.ok(sel("SELECT 1 FROM log_acesso l JOIN usuario us ON us.id = l.usuario_id WHERE l.documento_id = ? AND l.acao = 'documento_imprimir' AND us.perfil = 'recepcao'", id));

  const adm = await cliente().login('admin@jsb.local');
  assert.equal((await adm.get(`/documentos/${id}`)).status, 403);
  assert.equal((await adm.get(`/documentos/${id}/pdf`)).status, 403);
  r = await adm.get(`/pacientes/${p}`);
  assert.match(r.html, /Receita simples/);
  assert.doesNotMatch(r.html, /Reimprimir/);

  // Outro profissional que também atende o paciente vê o documento (como no prontuário), mas não cancela.
  pacienteDeExistente(prof('Dr. Rafael Nunes'), p);
  assert.equal((await rafael.get(`/documentos/${id}`)).status, 200);
  r = await rafael.seguir(`/documentos/${id}/cancelar`, { motivo: 'teste' });
  assert.match(r.pagina.html, /Só quem emitiu/);
});

function pacienteDeExistente(profId, p) {
  const esp = sel('SELECT especialidade_id AS e FROM profissional_especialidade WHERE profissional_id = ?', profId).e;
  const ini = `${u.somarDias(u.dataISO(), -(diaTeste++))} 10:00`;
  db.prepare("INSERT INTO consulta (paciente_id, profissional_id, especialidade_id, inicio, fim, status) VALUES (?, ?, ?, ?, ?, 'finalizada')")
    .run(p, profId, esp, ini, u.somarMinutos(ini, 20));
}

test('cancelamento com motivo; documento não pode ser alterado nem apagado; verificação pública', async () => {
  const { p } = pacienteDe(prof('Dra. Marina Teles'), 'Maria Fictícia de Teste');
  const id = docs.emitir(db, usuario('marina@jsb.local'), p, 'exames', { exames: 'Hemograma\nFerritina', indicacao: 'Conteúdo sigiloso de teste' });
  const { codigo } = docs.obter(db, id);

  const anon = cliente();
  let r = await anon.get(`/validar/${codigo.toLowerCase().replace(/-/g, '')}`);
  assert.equal(r.status, 200);
  assert.match(r.html, /Documento autêntico/);
  assert.match(r.html, /M\. F\. T\./);
  assert.doesNotMatch(r.html, /Maria Fictícia/);
  assert.doesNotMatch(r.html, /Hemograma|sigiloso/);
  assert.equal((await anon.get('/validar/ZZZZ-ZZZZ-ZZZZ')).status, 404);
  assert.equal((await anon.get(`/validar?codigo=${codigo}`)).status, 302);

  assert.throws(() => db.prepare("UPDATE documento SET conteudo = '{}' WHERE id = ?").run(id), /DOCUMENTO_IMUTAVEL/);
  assert.throws(() => db.prepare('DELETE FROM documento WHERE id = ?').run(id), /DOCUMENTO_IMUTAVEL/);

  const marina = await cliente().login('marina@jsb.local');
  r = await marina.seguir(`/documentos/${id}/cancelar`, { motivo: '' });
  assert.match(r.pagina.html, /motivo do cancelamento/);
  r = await marina.seguir(`/documentos/${id}/cancelar`, { motivo: 'Exame solicitado em duplicidade (teste)' });
  assert.match(r.pagina.html, /Documento cancelado/);
  assert.throws(() => db.prepare('UPDATE documento SET cancelado_em = NULL WHERE id = ?').run(id), /DOCUMENTO_IMUTAVEL/);
  r = await anon.get(`/validar/${codigo}`);
  assert.match(r.html, /CANCELADO/);
  assert.equal((await marina.get(`/documentos/${id}/pdf`)).status, 200); // continua reimprimível, marcado como cancelado
  assert.ok(sel("SELECT 1 FROM log_acesso WHERE documento_id = ? AND acao = 'documento_cancelar'", id));
});

test('favoritos e telas de documentos abrem sem erro', async () => {
  const marina = await cliente().login('marina@jsb.local');
  let r = await marina.seguir('/documentos/favoritos', { medicamento: 'Omeprazol 20 mg, cápsula (teste)', posologia: '1 cápsula em jejum', quantidade: '28 cápsulas' });
  assert.match(r.pagina.html, /Omeprazol 20 mg/);
  const fav = sel("SELECT id FROM favorito WHERE medicamento LIKE 'Omeprazol%'").id;
  await marina.seguir(`/documentos/favoritos/${fav}/remover`);
  assert.equal(sel('SELECT COUNT(*) AS n FROM favorito WHERE id = ?', fav).n, 0);

  const p = sel('SELECT paciente_id AS p FROM documento WHERE profissional_id = ? LIMIT 1', prof('Dra. Marina Teles')).p;
  for (const caminho of [`/pacientes/${p}/documentos`, ...Object.keys(docs.TIPOS).map((t) => `/pacientes/${p}/documentos/novo?tipo=${t}`),
    `/pacientes/${p}/prontuario`, `/pacientes/${p}`]) {
    assert.equal((await marina.get(caminho)).status, 200, caminho);
  }
  const adm = await cliente().login('admin@jsb.local');
  r = await adm.get('/logs?acao=documento_emitir');
  assert.equal(r.status, 200);
  assert.match(r.html, /Emitiu documento/);
  assert.equal((await adm.get('/clinica')).status, 200);
  assert.equal((await cliente().get('/validar')).status, 200);
});
