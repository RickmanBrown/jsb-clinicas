// Testes do módulo financeiro. Banco em memória e SOMENTE pacientes fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const fin = require('../src/financeiro');
const u = require('../src/util');

let T, db, server, base;

const centroId = async () => (await db.prepare("SELECT id FROM unidade WHERE nome = 'Centro'").get()).id;

test.before(async () => {
  T = await bancoDeTeste();
  db = T.db;
  // Estado conhecido: nenhum caixa aberto.
  (await db.prepare("UPDATE caixa SET fechado_em = agora(), fechado_por = 1, esperado_centavos = 0, contado_centavos = 0 WHERE fechado_em IS NULL").run());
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
    get: async (c) => (await req('GET', c)),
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
function diaUtil(apos) {
  let d = u.somarDias(u.dataISO(), apos);
  while ([0, 5, 6].includes(u.paraDate(d).getDay())) d = u.somarDias(d, 1);
  return d;
}
const paciente = async (nome) => Number((await db.prepare("INSERT INTO paciente (nome, observacoes) VALUES (?, 'Paciente fictício de teste')").run(nome)).lastInsertRowid);
const marina = async () => (await sel("SELECT id FROM profissional WHERE nome = 'Dra. Marina Teles'")).id;

// Profissional de teste com preço e repasse próprios, para não depender dos dados de demonstração.
async function profissionalTeste(nome, { preco = 20000, tipo = 'percentual', repasse = 4000 } = {}) {
  const esp = (await sel("SELECT id FROM especialidade WHERE nome = 'Psicologia'")).id;
  const id = Number((await db.prepare('INSERT INTO profissional (nome, duracao_consulta, repasse_tipo, repasse_valor) VALUES (?, 50, ?, ?)').run(nome, tipo, repasse)).lastInsertRowid);
  (await db.prepare('INSERT INTO profissional_especialidade (profissional_id, especialidade_id) VALUES (?, ?)').run(id, esp));
  if (preco !== null) (await db.prepare('INSERT INTO preco (profissional_id, especialidade_id, valor_centavos) VALUES (?, ?, ?)').run(id, esp, preco));
  for (const d of [1, 2, 3, 4, 5]) (await db.prepare("INSERT INTO horario_atendimento (unidade_id, profissional_id, dia_semana, hora_inicio, hora_fim) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, '08:00', '18:00')").run(id, d));
  return { id, esp };
}

// Consulta já realizada (inserida direto, pois a agenda não aceita datas passadas) com cobrança.
async function consultaPassada(profId, esp, pacId, dia, hora, status = 'finalizada') {
  const cid = Number((await db.prepare('INSERT INTO consulta (unidade_id, paciente_id, profissional_id, especialidade_id, inicio, fim, status) VALUES ((SELECT id FROM unidade WHERE nome = \'Centro\'), ?, ?, ?, ?, ?, ?)')
    .run(pacId, profId, esp, `${dia} ${hora}`, u.somarMinutos(`${dia} ${hora}`, 50), status)).lastInsertRowid);
  return { cid, cob: (await fin.criarCobranca(db, cid, null, null)) };
}

test('lerMoeda entende os formatos usuais', () => {
  assert.equal(fin.lerMoeda('250'), 25000);
  assert.equal(fin.lerMoeda('250,5'), 25050);
  assert.equal(fin.lerMoeda('1.250,00'), 125000);
  assert.equal(fin.lerMoeda('1250.75'), 125075);
  assert.equal(fin.lerMoeda('R$ 99,90'), 9990);
  assert.equal(fin.lerMoeda(''), null);
  assert.throws(() => fin.lerMoeda('abc'), /Valor inválido/);
  assert.equal(fin.moeda(125050).replace(/\s/g, ' '), 'R$ 1.250,50');
});

test('agendar gera cobrança com o preço da tabela, ou com o valor informado', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  const prof = (await marina());
  const p1 = (await paciente('Paciente Fictício Fin Um'));
  const p2 = (await paciente('Paciente Fictício Fin Dois'));
  const dia = diaUtil(45);
  await rec.seguir('/consultas', { paciente_id: p1, profissional_id: prof, data: dia, hora: '09:00' });
  await rec.seguir('/consultas', { paciente_id: p2, profissional_id: prof, data: dia, hora: '10:00', valor: '180,00' });
  const c1 = (await sel('SELECT v.* FROM v_cobranca v JOIN consulta c ON c.id = v.consulta_id WHERE c.paciente_id = ?', p1));
  const c2 = (await sel('SELECT v.* FROM v_cobranca v JOIN consulta c ON c.id = v.consulta_id WHERE c.paciente_id = ?', p2));
  assert.equal(c1.valor_centavos, 25000);
  assert.equal(c1.situacao, 'pendente');
  assert.equal(c2.valor_centavos, 18000);

  // Sem preço na tabela: consulta sem cobrança, que pode ser gerada depois.
  const sem = (await profissionalTeste('Profissional Fictício Sem Preço', { preco: null }));
  const p3 = (await paciente('Paciente Fictício Fin Três'));
  await rec.seguir('/consultas', { paciente_id: p3, profissional_id: sem.id, data: dia, hora: '09:00' });
  const cid = (await sel('SELECT id FROM consulta WHERE paciente_id = ?', p3)).id;
  assert.equal((await sel('SELECT COUNT(*) n FROM cobranca WHERE consulta_id = ?', cid)).n, 0);
  const g = await rec.seguir(`/financeiro/consultas/${cid}/cobranca`, { valor: '150' });
  assert.match(g.pagina.html, /Cobrança gerada/);
  assert.equal((await sel('SELECT valor_centavos FROM cobranca WHERE consulta_id = ?', cid)).valor_centavos, 15000);

  // Cancelar a consulta (sem pagamento) cancela a cobrança.
  const cons1 = (await sel('SELECT id FROM consulta WHERE paciente_id = ?', p1)).id;
  await rec.seguir(`/consultas/${cons1}/status`, { status: 'cancelada' });
  assert.equal((await sel('SELECT situacao FROM v_cobranca WHERE consulta_id = ?', cons1)).situacao, 'cancelada');
});

test('caixa, recebimento parcial e total, estorno e fechamento', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  const t = (await profissionalTeste('Profissional Fictício Caixa'));
  const pac = (await paciente('Paciente Fictício Caixa'));
  const { cob } = (await consultaPassada(t.id, t.esp, pac, diaUtil(-30 + 0), '09:00'));

  // Sem caixa aberto, não recebe.
  const semCaixa = await rec.seguir(`/financeiro/cobrancas/${cob}/receber`, { forma: 'pix', valor: '50' });
  assert.match(semCaixa.pagina.html, /Abra o caixa/);

  const ab = await rec.seguir('/financeiro/caixa/abrir', { saldo_inicial: '100,00' });
  assert.match(ab.pagina.html, /Caixa aberto/);
  const duplo = await rec.seguir('/financeiro/caixa/abrir', { saldo_inicial: '0' });
  assert.match(duplo.pagina.html, /Já existe um caixa aberto/);

  await rec.seguir(`/financeiro/cobrancas/${cob}/receber`, { forma: 'dinheiro', valor: '80,00' });
  assert.equal((await sel('SELECT situacao FROM v_cobranca WHERE id = ?', cob)).situacao, 'parcial');

  const demais = await rec.seguir(`/financeiro/cobrancas/${cob}/receber`, { forma: 'pix', valor: '500' });
  assert.match(demais.pagina.html, /maior que o saldo/);

  // Com pagamento, o valor não pode mais ser ajustado.
  const aj = await rec.seguir(`/financeiro/cobrancas/${cob}/ajustar`, { valor: '100', desconto: '' });
  assert.match(aj.pagina.html, /Estorne antes/);

  await rec.seguir(`/financeiro/cobrancas/${cob}/receber`, { forma: 'pix', valor: '' }); // saldo restante
  const v = (await sel('SELECT * FROM v_cobranca WHERE id = ?', cob));
  assert.equal(v.situacao, 'paga');
  assert.equal(v.pago_centavos, 20000);

  // Estorno exige motivo, gera lançamento negativo e não pode repetir.
  const pix = (await sel("SELECT id FROM pagamento WHERE cobranca_id = ? AND forma = 'pix'", cob)).id;
  const semMotivo = await rec.seguir(`/financeiro/pagamentos/${pix}/estornar`, { motivo: '' });
  assert.match(semMotivo.pagina.html, /motivo do estorno/);
  await rec.seguir(`/financeiro/pagamentos/${pix}/estornar`, { motivo: 'Pix devolvido ao paciente' });
  assert.equal((await sel('SELECT situacao FROM v_cobranca WHERE id = ?', cob)).situacao, 'parcial');
  assert.equal((await sel('SELECT valor_centavos FROM pagamento WHERE estorno_de = ?', pix)).valor_centavos, -12000);
  const de_novo = await rec.seguir(`/financeiro/pagamentos/${pix}/estornar`, { motivo: 'x' });
  assert.match(de_novo.pagina.html, /já foi estornado/);

  // Pagamentos não podem ser alterados nem apagados no banco.
  await assert.rejects(async () => (await db.prepare('DELETE FROM pagamento WHERE id = ?').run(pix)), /FINANCEIRO_IMUTAVEL/);
  await assert.rejects(async () => (await db.prepare('UPDATE pagamento SET valor_centavos = 1 WHERE id = ?').run(pix)), /FINANCEIRO_IMUTAVEL/);

  // Fechamento: esperado = 100 de troco + 80 em dinheiro. Diferença exige observação.
  const cx = (await fin.caixaAberto(db, (await centroId())));
  assert.equal((await fin.resumoCaixa(db, cx.id)).esperadoDinheiro, 18000);
  const dif = await rec.seguir('/financeiro/caixa/fechar', { contado: '170,00', observacao: '' });
  assert.match(dif.pagina.html, /Explique na observação/);
  const fechou = await rec.seguir('/financeiro/caixa/fechar', { contado: '180,00' });
  assert.match(fechou.pagina.html, /sem diferenças/);
  assert.equal((await fin.caixaAberto(db, (await centroId()))), null);
  await assert.rejects(async () => (await db.prepare("INSERT INTO pagamento (cobranca_id, caixa_id, forma, valor_centavos, usuario_id) VALUES (?, ?, 'pix', 100, 1)").run(cob, cx.id)), /CAIXA_FECHADO/);
  await assert.rejects(async () => (await db.prepare('UPDATE caixa SET contado_centavos = 0 WHERE id = ?').run(cx.id)), /FINANCEIRO_IMUTAVEL/);

  // Recepção não estorna pagamento de caixa já fechado; administrador sim (no caixa atual).
  await rec.seguir('/financeiro/caixa/abrir', { saldo_inicial: '0' });
  const dinheiro = (await sel("SELECT id FROM pagamento WHERE cobranca_id = ? AND forma = 'dinheiro'", cob)).id;
  const negado = await rec.seguir(`/financeiro/pagamentos/${dinheiro}/estornar`, { motivo: 'teste' });
  assert.match(negado.pagina.html, /Só o administrador/);
  const adm = await cliente().login('admin@jsb.local');
  const ok = await adm.seguir(`/financeiro/pagamentos/${dinheiro}/estornar`, { motivo: 'Lançado em duplicidade' });
  assert.match(ok.pagina.html, /Estorno registrado/);
  assert.equal((await sel('SELECT situacao FROM v_cobranca WHERE id = ?', cob)).situacao, 'pendente');
});

test('repasse: cálculo, registro sem duplicidade e bloqueio de estorno depois do repasse', async () => {
  const adm = await cliente().login('admin@jsb.local');
  const t = (await profissionalTeste('Profissional Fictício Repasse', { preco: 20000, tipo: 'percentual', repasse: 4000 })); // 40%
  const pac = (await paciente('Paciente Fictício Repasse'));
  const de = u.somarDias(u.dataISO(), -20), ate = u.somarDias(u.dataISO(), -1);
  const dia1 = diaUtil(-15), dia2 = diaUtil(-10);
  const a = (await consultaPassada(t.id, t.esp, pac, dia1, '09:00'));
  const b = (await consultaPassada(t.id, t.esp, pac, dia2, '09:00'));
  (await consultaPassada(t.id, t.esp, pac, dia2, '11:00')); // finalizada, mas não paga: fica fora
  if (!(await fin.caixaAberto(db, (await centroId())))) (await fin.abrirCaixa(db, { id: 1 }, {}, (await centroId())));
  const recep = { id: (await sel("SELECT id FROM usuario WHERE email = 'recepcao@jsb.local'")).id, perfil: 'recepcao' };
  (await db.prepare('UPDATE cobranca SET desconto_centavos = 5000 WHERE id = ?').run(b.cob)); // paga 150
  (await fin.receber(db, recep, a.cob, { forma: 'pix' }, (await centroId())));
  (await fin.receber(db, recep, b.cob, { forma: 'debito' }, (await centroId())));

  const calc = (await fin.itensARepassar(db, t.id, de, ate));
  assert.equal(calc.itens.length, 2);
  assert.equal(calc.total, 8000 + 6000); // 40% de 200 + 40% de 150

  const tela = await adm.get(`/financeiro/repasses/profissional/${t.id}?de=${de}&ate=${ate}`);
  assert.equal(tela.status, 200);
  const r = await adm.seguir('/financeiro/repasses', { profissional_id: String(t.id), de, ate, forma: 'Pix' });
  assert.match(r.pagina.html, /Repasse registrado/);
  const rep = (await sel('SELECT * FROM repasse WHERE profissional_id = ?', t.id));
  assert.equal(rep.valor_centavos, 14000);
  assert.equal(rep.qtd_consultas, 2);

  const dup = await adm.seguir('/financeiro/repasses', { profissional_id: String(t.id), de, ate });
  assert.match(dup.pagina.html, /Não há consultas a repassar/);

  const pag = (await sel('SELECT id FROM pagamento WHERE cobranca_id = ?', a.cob)).id;
  const est = await adm.seguir(`/financeiro/pagamentos/${pag}/estornar`, { motivo: 'teste' });
  assert.match(est.pagina.html, /repasse desta consulta já foi pago/);

  // Valor fixo nunca passa do recebido.
  assert.equal(fin.valorRepasse({ repasse_tipo: 'fixo', repasse_valor: 12000 }, 10000), 10000);
});

test('permissões do financeiro por perfil', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  for (const p of ['/financeiro', '/financeiro/caixa']) assert.equal((await rec.get(p)).status, 200, p);
  for (const p of ['/financeiro/despesas', '/financeiro/precos', '/financeiro/repasses', '/financeiro/resumo', '/financeiro/caixa/1', '/financeiro/meu-repasse']) {
    assert.equal((await rec.get(p)).status, 403, `recepção ${p}`);
  }
  const prof = await cliente().login('marina@jsb.local');
  for (const p of ['/financeiro', '/financeiro/caixa', '/financeiro/despesas', '/financeiro/repasses']) assert.equal((await prof.get(p)).status, 403, `profissional ${p}`);
  const meu = await prof.get('/financeiro/meu-repasse');
  assert.equal(meu.status, 200);
  assert.match(meu.html, /60% do recebido/);
  const outro = (await sel("SELECT r.id FROM repasse r JOIN profissional p ON p.id = r.profissional_id WHERE p.nome <> 'Dra. Marina Teles' LIMIT 1"));
  if (outro) assert.equal((await prof.get(`/financeiro/repasses/${outro.id}`)).status, 403);
  // Profissional não vê o bloco financeiro da consulta.
  const cid = (await sel('SELECT consulta_id FROM cobranca WHERE profissional_id = ? LIMIT 1', (await marina()))).consulta_id;
  assert.doesNotMatch((await prof.get(`/consultas/${cid}`)).html, /Receber pagamento|Ver cobrança/);
});

test('todas as telas do financeiro renderizam para o administrador', async () => {
  const adm = await cliente().login('admin@jsb.local');
  const cob = (await sel('SELECT id FROM cobranca LIMIT 1')).id;
  const cx = (await sel('SELECT id FROM caixa WHERE fechado_em IS NOT NULL LIMIT 1')).id;
  const rep = (await sel('SELECT id FROM repasse LIMIT 1')).id;
  for (const p of ['/', '/financeiro', '/financeiro?q=Fict', `/financeiro/cobrancas/${cob}`, '/financeiro/caixa', `/financeiro/caixa/${cx}`,
    '/financeiro/precos', '/financeiro/despesas', '/financeiro/despesas?status=pendente', '/financeiro/repasses',
    `/financeiro/repasses/${rep}`, `/financeiro/repasses/profissional/${(await marina())}`, '/financeiro/resumo', '/financeiro/resumo?mes=2026-01']) {
    assert.equal((await adm.get(p)).status, 200, p);
  }
});

test('preços: administrador altera tabela e regra de repasse', async () => {
  const adm = await cliente().login('admin@jsb.local');
  const prof = (await marina());
  const esp = (await sel('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?', prof)).especialidade_id;
  const corpo = {};
  for (const p of (await db.prepare('SELECT id, repasse_tipo, repasse_valor FROM profissional WHERE ativo = 1').all())) {
    for (const e of (await db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?').all(p.id))) {
      const pr = (await sel('SELECT valor_centavos FROM preco WHERE profissional_id = ? AND especialidade_id = ?', p.id, e.especialidade_id));
      corpo[`preco_${p.id}_${e.especialidade_id}`] = pr ? String(pr.valor_centavos / 100) : '';
    }
    corpo[`repasse_tipo_${p.id}`] = p.repasse_tipo;
    corpo[`repasse_valor_${p.id}`] = p.repasse_tipo === 'fixo' ? String(p.repasse_valor / 100) : String(p.repasse_valor / 100);
  }
  corpo[`preco_${prof}_${esp}`] = '275,50';
  corpo[`repasse_valor_${prof}`] = '55';
  const r = await adm.seguir('/financeiro/precos', corpo);
  assert.match(r.pagina.html, /Preços e regras de repasse salvos/);
  assert.equal((await sel('SELECT valor_centavos FROM preco WHERE profissional_id = ? AND especialidade_id = ?', prof, esp)).valor_centavos, 27550);
  assert.equal((await sel('SELECT repasse_valor FROM profissional WHERE id = ?', prof)).repasse_valor, 5500);
});

test('despesas: lançar, pagar e não alterar depois de paga', async () => {
  const adm = await cliente().login('admin@jsb.local');
  const venc = u.somarDias(u.dataISO(), 3);
  const r = await adm.seguir('/financeiro/despesas', { descricao: 'Despesa fictícia de teste', categoria: 'Serviços', valor: '1.234,56', vencimento: venc });
  assert.match(r.pagina.html, /Despesa lançada/);
  const d = (await sel("SELECT * FROM despesa WHERE descricao = 'Despesa fictícia de teste'"));
  assert.equal(d.valor_centavos, 123456);
  assert.equal(d.status, 'pendente');

  const futuro = await adm.seguir('/financeiro/despesas', { descricao: 'Outra fictícia', categoria: 'Serviços', valor: '10', vencimento: venc, ja_paga: '1' });
  assert.match(futuro.pagina.html, /não pode ter data futura/);

  await adm.seguir(`/financeiro/despesas/${d.id}/pagar`, { pago_em: u.dataISO(), forma: 'Pix' });
  assert.equal((await sel('SELECT status FROM despesa WHERE id = ?', d.id)).status, 'paga');
  await assert.rejects(async () => (await db.prepare('UPDATE despesa SET valor_centavos = 1 WHERE id = ?').run(d.id)), /FINANCEIRO_IMUTAVEL/);
  await assert.rejects(async () => (await db.prepare('DELETE FROM despesa WHERE id = ?').run(d.id)), /FINANCEIRO_IMUTAVEL/);
  const rec = await cliente().login('recepcao@jsb.local');
  assert.equal((await rec.get('/financeiro/despesas')).status, 403);
});
