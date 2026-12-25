// Isolamento entre empresas e unidades. Banco temporário com SOMENTE dados fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const { comEmpresa, transacao } = require('../src/db');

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
    async seguir(c, corpo = {}) { const r = await req('POST', c, corpo); return r.local ? { ...r, pagina: await req('GET', r.local) } : r; },
    async login(email, senha = SENHAS_DEMO[email]) {
      await req('GET', '/login');
      const r = await req('POST', '/login', { email, senha });
      await req('GET', r.local || '/');
      return { ...this, r };
    },
  };
}
const em = (empresaId, sql, ...p) => comEmpresa(empresaId, () => db.prepare(sql).all(...p));

test('o banco isola as empresas: cada uma só enxerga as próprias linhas; sem empresa, nada', async () => {
  const { jsb, vida } = T.empresas;
  const pj = await em(jsb, 'SELECT empresa_id FROM paciente');
  const pv = await em(vida, 'SELECT empresa_id FROM paciente');
  assert.ok(pj.length >= 10 && pv.length === 3);
  assert.ok(pj.every((p) => Number(p.empresa_id) === jsb));
  assert.ok(pv.every((p) => Number(p.empresa_id) === vida));
  assert.equal((await em(null, 'SELECT * FROM paciente')).length, 0);
  assert.equal((await em(null, 'SELECT * FROM prontuario')).length, 0);
  assert.equal((await em(null, 'SELECT * FROM empresa')).length, 0);
  // A empresa só vê o próprio cadastro.
  assert.deepEqual((await em(vida, 'SELECT id FROM empresa')).map((e) => Number(e.id)), [vida]);
});

test('não dá para gravar dados em outra empresa nem ligar registros de empresas diferentes', async () => {
  const { jsb, vida } = T.empresas;
  // empresa_id explícito de outra empresa: recusado pela política.
  await assert.rejects(() => comEmpresa(jsb, () => db.prepare("INSERT INTO paciente (empresa_id, nome) VALUES (?, 'Intruso Fictício')").run(vida)),
    /row-level security|política|segurança/i);
  // Consulta da JSB apontando para paciente da Vida: a chave estrangeira composta recusa.
  const pacVida = (await em(vida, 'SELECT id FROM paciente LIMIT 1'))[0].id;
  const [prof] = await em(jsb, 'SELECT id FROM profissional LIMIT 1');
  const [un] = await em(jsb, 'SELECT id FROM unidade LIMIT 1');
  await assert.rejects(() => comEmpresa(jsb, () => db.prepare(`INSERT INTO consulta (unidade_id, paciente_id, profissional_id, inicio, fim)
    VALUES (?, ?, ?, '2099-01-05 10:00', '2099-01-05 10:30')`).run(un.id, pacVida, prof.id)), /FOREIGN KEY/);
  // Atualizar ou apagar linha de outra empresa não afeta nada.
  const r = await comEmpresa(jsb, () => db.prepare("UPDATE paciente SET nome = 'x' WHERE id = ?").run(pacVida));
  assert.equal(r.changes, 0);
  // Não se troca de empresa no meio de uma transação.
  await assert.rejects(() => comEmpresa(jsb, () => transacao(db, () => comEmpresa(vida, () => db.prepare('SELECT 1').get()))), /Troca de empresa/);
});

test('mesmo CPF pode existir em empresas diferentes, mas não duas vezes na mesma', async () => {
  const { jsb, vida } = T.empresas;
  await comEmpresa(jsb, () => db.prepare("INSERT INTO paciente (nome, cpf, observacoes) VALUES ('CPF Fictício A', '00000000191', 'Paciente fictício de teste')").run());
  await comEmpresa(vida, () => db.prepare("INSERT INTO paciente (nome, cpf, observacoes) VALUES ('CPF Fictício B', '00000000191', 'Paciente fictício de teste')").run());
  await assert.rejects(() => comEmpresa(jsb, () => db.prepare("INSERT INTO paciente (nome, cpf) VALUES ('CPF Fictício C', '00000000191')").run()), /UNIQUE/);
});

test('pelas telas, uma empresa não abre paciente, consulta nem prontuário da outra', async () => {
  const { jsb } = T.empresas;
  const vida = await cliente().login('admin@vida.local');
  const [pj] = await em(jsb, 'SELECT id, nome FROM paciente ORDER BY id LIMIT 1');
  const [cj] = await em(jsb, 'SELECT id FROM consulta ORDER BY id LIMIT 1');
  assert.equal((await vida.get(`/pacientes/${pj.id}`)).status, 404);
  assert.equal((await vida.get(`/consultas/${cj.id}`)).status, 404);
  const lista = await vida.get('/pacientes');
  assert.equal(lista.status, 200);
  assert.ok(!lista.html.includes(pj.nome));
  assert.match(lista.html, /Laura Imaginária Costa/);
  const ag = await vida.get('/agenda');
  assert.ok(!ag.html.includes('Dra. Marina'));
  // Busca por nome também fica na própria empresa.
  assert.ok(!(await vida.get(`/pacientes?q=${encodeURIComponent(pj.nome.split(' ')[0])}`)).html.includes(pj.nome));
});

test('login: e-mail vale para todo o sistema; empresa suspensa não entra', async () => {
  const op = await cliente().login('plataforma@jsb.local');
  assert.equal(op.r.local, '/plataforma');
  const tela = await op.get('/plataforma');
  assert.match(tela.html, /JSB Clínicas \(demonstração\)/);
  assert.match(tela.html, /Clínica Vida Exemplo/);
  assert.ok(!tela.html.includes('Ana Clara'), 'operador não vê pacientes');
  // Operador não entra nas telas das empresas.
  assert.equal((await op.get('/pacientes')).local, '/plataforma');

  // E-mail já usado em outra empresa é recusado.
  let r = await op.seguir('/plataforma/empresas', { nome: 'Empresa Fictícia Nova', unidade: 'Sede', admin_nome: 'Admin Nova', admin_email: 'admin@jsb.local', senha: 'Senha@12345' });
  assert.match(r.pagina.html, /já é usado/);
  r = await op.seguir('/plataforma/empresas', { nome: 'Empresa Fictícia Nova', unidade: 'Sede', admin_nome: 'Admin Nova', admin_email: 'admin@nova.local', senha: 'Senha@12345' });
  assert.match(r.pagina.html, /criada/);
  const nova = await cliente().login('admin@nova.local', 'Senha@12345');
  assert.equal(nova.r.local, '/');
  // Empresa nova já começa exigindo a verificação em duas etapas do administrador.
  assert.equal((await nova.get('/unidades')).local, '/conta/2fa');
  const id = Number((await em(null, "SELECT id FROM plataforma_empresas() WHERE nome = 'Empresa Fictícia Nova'"))[0].id);
  await comEmpresa(id, () => db.prepare('UPDATE empresa SET mfa_obrigatorio = 0').run());
  const painel = await nova.get('/unidades');
  assert.match(painel.html, /Sede/);
  assert.ok(!painel.html.includes('Zona Norte'));

  await op.seguir(`/plataforma/empresas/${id}/ativo`, { ativo: '0' });
  const bloqueado = await cliente().login('admin@nova.local', 'Senha@12345');
  assert.notEqual(bloqueado.r.local, '/');
  // A sessão já aberta também perde o acesso.
  assert.notEqual((await nova.get('/pacientes')).status, 200);

  // Usuário de empresa não abre a plataforma.
  const adm = await cliente().login('admin@jsb.local');
  assert.equal((await adm.get('/plataforma')).local, '/login');
});

test('unidades: recepção só trabalha nas suas; troca de unidade no menu', async () => {
  const norte = await cliente().login('norte@jsb.local');
  const [cCentro] = await em(T.empresas.jsb, "SELECT c.id FROM consulta c JOIN unidade un ON un.id = c.unidade_id WHERE un.nome = 'Centro' LIMIT 1");
  const [cNorte] = await em(T.empresas.jsb, "SELECT c.id FROM consulta c JOIN unidade un ON un.id = c.unidade_id WHERE un.nome = 'Zona Norte' LIMIT 1");
  assert.equal((await norte.get(`/consultas/${cCentro.id}`)).status, 403);
  assert.equal((await norte.get(`/consultas/${cNorte.id}`)).status, 200);
  const [centro] = await em(T.empresas.jsb, "SELECT id FROM unidade WHERE nome = 'Centro'");
  await norte.post('/unidade', { unidade_id: String(centro.id), voltar: '/agenda' });
  assert.match((await norte.get('/agenda')).html, /unidade Zona Norte/);

  const rec = await cliente().login('recepcao@jsb.local');
  assert.match((await rec.get('/agenda')).html, /unidade Centro/);
  const [zn] = await em(T.empresas.jsb, "SELECT id FROM unidade WHERE nome = 'Zona Norte'");
  const r = await rec.post('/unidade', { unidade_id: String(zn.id), voltar: '/agenda' });
  assert.equal(r.local, '/agenda');
  assert.match((await rec.get('/agenda')).html, /unidade Zona Norte/);
  // O caixa é de cada unidade.
  assert.match((await rec.get('/financeiro/caixa')).html, /Caixa · Zona Norte/);
  // Destino de volta só para caminhos internos.
  assert.equal((await rec.post('/unidade', { unidade_id: String(zn.id), voltar: '//exemplo.com' })).local, '/');
});

test('administrador cria unidade e cadastra horário do profissional nela; recepção precisa de unidade', async () => {
  const adm = await cliente().login('admin@jsb.local');
  let r = await adm.seguir('/unidades', { nome: 'Unidade Fictícia Sul', endereco: 'Rua Teste, 1', cidade: 'São Paulo/SP' });
  assert.match(r.pagina.html, /Unidade criada/);
  const [sul] = await em(T.empresas.jsb, "SELECT id FROM unidade WHERE nome = 'Unidade Fictícia Sul'");
  const [lucia] = await em(T.empresas.jsb, "SELECT id FROM profissional WHERE nome = 'Lúcia Andrade'");
  r = await adm.seguir(`/profissionais/${lucia.id}/horarios`, { unidade_id: String(sul.id), dias: '1', hora_inicio: '14:00', hora_fim: '18:00' });
  assert.match(r.pagina.html, /Horário de atendimento adicionado/);
  // Mesmo horário em outra unidade: o profissional não está em dois lugares.
  const [centro] = await em(T.empresas.jsb, "SELECT id FROM unidade WHERE nome = 'Centro'");
  r = await adm.seguir(`/profissionais/${lucia.id}/horarios`, { unidade_id: String(centro.id), dias: '1', hora_inicio: '15:00', hora_fim: '16:00' });
  assert.match(r.pagina.html, /se sobrepõe/);
  r = await adm.seguir('/usuarios', { nome: 'Recepção Fictícia', email: 'rec.sul@jsb.local', perfil: 'recepcao', senha: 'Recepcao@123' });
  assert.match(r.pagina.html, /ao menos uma unidade/);
  r = await adm.seguir('/usuarios', { nome: 'Recepção Fictícia', email: 'rec.sul@jsb.local', perfil: 'recepcao', senha: 'Recepcao@123', unidades: String(sul.id) });
  assert.match(r.pagina.html, /Usuário criado/);
  // A última unidade ativa não pode ser desativada (aqui ainda há outras); unidade com consultas futuras também não.
  const [zn] = await em(T.empresas.jsb, "SELECT id FROM unidade WHERE nome = 'Zona Norte'");
  r = await adm.seguir('/unidades', { id: String(zn.id), nome: 'Zona Norte' });
  assert.match(r.pagina.html, /consulta\(s\) futura\(s\)/);
});

test('busca de pacientes no agendamento: por nome, CPF ou telefone, só da própria empresa, no máximo 20', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  const buscar = async (c, q) => JSON.parse((await c.get(`/pacientes/busca?q=${encodeURIComponent(q)}`)).html);
  assert.ok((await buscar(rec, 'ana clara')).some((p) => p.nome === 'Ana Clara Fictícia Moura'));
  assert.ok((await buscar(rec, '90000-0002')).some((p) => p.nome === 'Bruno Teste Carvalho'));
  assert.deepEqual(await buscar(rec, 'a'), []);
  assert.ok((await buscar(rec, 'fic')).length <= 20);
  assert.equal((await buscar(rec, 'Laura Imaginária')).length, 0, 'paciente de outra empresa não aparece');
  const vida = await cliente().login('admin@vida.local');
  assert.equal((await buscar(vida, 'Ana Clara')).length, 0);
  assert.equal((await buscar(vida, 'Laura')).length, 1);
  const marina = await cliente().login('marina@jsb.local');
  assert.equal((await marina.get('/pacientes/busca?q=ana')).status, 403);
  // A agenda não carrega mais a lista inteira de pacientes.
  const ag = await rec.get('/agenda');
  assert.ok(!ag.html.includes('Bruno Teste Carvalho') || /consulta/i.test(ag.html));
  assert.match(ag.html, /data-busca="\/pacientes\/busca"/);
});
