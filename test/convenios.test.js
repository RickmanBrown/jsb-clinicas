// Testes do módulo de convênios e do XML TISS. Banco em memória e SOMENTE pacientes fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateXML } = require('xmllint-wasm');
const { bancoDeTeste } = require('./ajuda');
const { SENHAS_DEMO } = require('../src/seed');
const { criarApp } = require('../src/app');
const fin = require('../src/financeiro');
const conv = require('../src/convenios');
const tiss = require('../src/tiss/xml');
const u = require('../src/util');

let T, db, server, base;

const centroId = async () => (await db.prepare("SELECT id FROM unidade WHERE nome = 'Centro'").get()).id;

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
    const buf = Buffer.from(await r.arrayBuffer());
    const html = buf.toString('utf8');
    const m = html.match(/name="_csrf" value="([^"]+)"/);
    if (m) csrf = m[1];
    return { status: r.status, html, buf, tipo: r.headers.get('content-type'), local: r.headers.get('location') };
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
const todos = async (sql, ...p) => (await db.prepare(sql).all(...p));
function diaUtil(apos) {
  let d = u.somarDias(u.dataISO(), apos);
  while ([0, 5, 6].includes(u.paraDate(d).getDay())) d = u.somarDias(d, 1);
  return d;
}
const paciente = async (nome) => Number((await db.prepare("INSERT INTO paciente (nome, observacoes) VALUES (?, 'Paciente fictício de teste')").run(nome)).lastInsertRowid);
const admin = async () => (await sel("SELECT * FROM usuario WHERE email = 'admin@jsb.local'"));

// Convênio de teste isolado dos dados de demonstração: um plano sem coparticipação e outro com 25%.
async function convenioTeste(nome, ans, { exige = 0 } = {}) {
  const esp = (await sel("SELECT id FROM especialidade WHERE nome = 'Psicologia'")).id;
  const id = Number((await db.prepare('INSERT INTO convenio (nome, registro_ans, exige_autorizacao) VALUES (?, ?, ?)').run(nome, ans, exige)).lastInsertRowid);
  const sem = Number((await db.prepare("INSERT INTO plano (convenio_id, nome) VALUES (?, 'Sem copart')").run(id)).lastInsertRowid);
  const com = Number((await db.prepare("INSERT INTO plano (convenio_id, nome, copart_tipo, copart_valor) VALUES (?, 'Copart 25%', 'percentual', 2500)").run(id)).lastInsertRowid);
  (await db.prepare('INSERT INTO convenio_preco (convenio_id, especialidade_id, valor_centavos) VALUES (?, ?, 16000)').run(id, esp));
  const prof = Number((await db.prepare(`INSERT INTO profissional (nome, duracao_consulta, repasse_tipo, repasse_valor, conselho_tiss, numero_conselho, uf_conselho, cbos)
                                  VALUES (?, 50, 'percentual', 5000, '09', '06/00000', '35', '251510')`).run(`Psicóloga Teste ${nome}`)).lastInsertRowid);
  (await db.prepare('INSERT INTO profissional_especialidade (profissional_id, especialidade_id) VALUES (?, ?)').run(prof, esp));
  (await db.prepare('INSERT INTO profissional_convenio (profissional_id, convenio_id) VALUES (?, ?)').run(prof, id));
  for (const d of [1, 2, 3, 4, 5]) (await db.prepare("INSERT INTO horario_atendimento (unidade_id, profissional_id, dia_semana, hora_inicio, hora_fim) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, '08:00', '18:00')").run(prof, d));
  return { id, sem, com, prof, esp };
}
async function carteirinha(pac, cv, plano, numero, validade = null) {
  return Number((await db.prepare('INSERT INTO carteirinha (paciente_id, convenio_id, plano_id, numero, validade) VALUES (?, ?, ?, ?, ?)').run(pac, cv.id, plano, numero, validade)).lastInsertRowid);
}
// Atendimento já realizado (inserido direto: a agenda não aceita datas passadas), com guia e cobrança da coparticipação.
async function atendimentoPassado(cv, pac, dia, hora, dados = {}) {
  const inicio = `${dia} ${hora}`;
  const cid = Number((await db.prepare("INSERT INTO consulta (unidade_id, paciente_id, profissional_id, especialidade_id, inicio, fim, status) VALUES ((SELECT id FROM unidade WHERE nome = 'Centro'), ?, ?, ?, ?, ?, 'finalizada')")
    .run(pac, cv.prof, cv.esp, inicio, u.somarMinutos(inicio, 50))).lastInsertRowid);
  const prep = (await conv.prepararAtendimento(db, { pacienteId: pac, profissionalId: cv.prof, especialidadeId: cv.esp, convenioId: cv.id, data: dia }));
  const gid = (await conv.criarGuia(db, cid, prep, null, dados));
  const cob = prep.copart > 0 ? (await fin.criarCobranca(db, cid, null, null)) : null;
  return { cid, gid, cob };
}

async function validarXSD(xmlBuffer) {
  const dir = path.join(__dirname, 'tiss-xsd-4.03.00');
  const arquivos = fs.readdirSync(dir).map((f) => ({ fileName: f, contents: fs.readFileSync(path.join(dir, f), 'latin1') }));
  const principal = arquivos.find((f) => f.fileName === 'tissV4_03_00.xsd');
  return validateXML({
    xml: [{ fileName: 'lote.xml', contents: xmlBuffer.toString('latin1') }],
    schema: [principal], preload: arquivos.filter((f) => f !== principal),
  });
}

test('coparticipação: percentual, fixo limitado ao valor e nenhuma', () => {
  assert.equal(conv.coparticipacao({ copart_tipo: 'percentual', copart_valor: 2500 }, 16000), 4000);
  assert.equal(conv.coparticipacao({ copart_tipo: 'fixo', copart_valor: 3000 }, 2000), 2000);
  assert.equal(conv.coparticipacao({ copart_tipo: 'nenhuma', copart_valor: 0 }, 16000), 0);
});

test('recepção cadastra carteirinha e agenda por convênio: guia + cobrança só da coparticipação', async () => {
  const cv = (await convenioTeste('Conv Agenda', '999990'));
  const pac = (await paciente('Paciente Convênio Fictício Um'));
  const rec = await cliente().login('recepcao@jsb.local');
  let r = await rec.seguir(`/pacientes/${pac}/carteirinhas`, { plano_id: String(cv.com), numero: '7700000000000001', validade: u.somarDias(u.dataISO(), 400) });
  assert.match(r.pagina.html, /Carteirinha cadastrada/);
  r = await rec.seguir(`/pacientes/${pac}/carteirinhas`, { plano_id: String(cv.sem), numero: '7700000000000099' });
  assert.match(r.pagina.html, /já tem carteirinha ativa/);

  const dia = diaUtil(20);
  r = await rec.seguir('/consultas', { profissional_id: String(cv.prof), data: dia, hora: '09:00', paciente_id: String(pac), especialidade_id: String(cv.esp), convenio_id: String(cv.id) });
  assert.match(r.pagina.html, /Consulta agendada/);
  const c = (await sel('SELECT * FROM consulta WHERE paciente_id = ?', pac));
  const g = (await conv.guiaDaConsulta(db, c.id));
  assert.equal(g.valor_centavos, 12000);
  assert.equal(g.coparticipacao_centavos, 4000);
  assert.equal(g.numero_carteira, '7700000000000001');
  assert.equal((await fin.cobrancaDaConsulta(db, c.id)).valor_centavos, 4000);

  // A página da consulta mostra o convênio para a recepção, e a agenda marca a consulta.
  r = await rec.get(`/consultas/${c.id}`);
  assert.match(r.html, /Conv Agenda/);
  assert.match(r.html, /Coparticipação/);
  r = await rec.get(`/agenda?data=${dia}&profissional=${cv.prof}`);
  assert.match(r.html, /Convênio: Conv Agenda/);

  // Cancelar a consulta cancela a guia e a cobrança.
  r = await rec.seguir(`/consultas/${c.id}/status`, { status: 'cancelada' });
  assert.equal((await conv.guiaDaConsulta(db, c.id)).situacao, 'cancelada');
  assert.equal((await fin.cobrancaDaConsulta(db, c.id)).situacao, 'cancelada');
});

test('agendamento por convênio recusa credenciamento, carteirinha, validade e valor ausentes', async () => {
  const cv = (await convenioTeste('Conv Regras', '999991'));
  const rec = await cliente().login('recepcao@jsb.local');
  const dia = diaUtil(21);
  const agendar = async (pac, extra = {}) => (await rec.seguir('/consultas', { profissional_id: String(cv.prof), data: dia, hora: '10:00', paciente_id: String(pac), especialidade_id: String(cv.esp), convenio_id: String(cv.id), ...extra }));

  const semCart = (await paciente('Paciente Sem Carteirinha Fictício'));
  let r = await agendar(semCart);
  assert.match(r.pagina.html, /não tem carteirinha ativa/);

  const vencida = (await paciente('Paciente Carteirinha Vencida Fictício'));
  (await carteirinha(vencida, cv, cv.sem, '7711000000000001', u.somarDias(dia, -1)));
  r = await agendar(vencida);
  assert.match(r.pagina.html, /vence em/);

  const ok = (await paciente('Paciente Credenciamento Fictício'));
  (await carteirinha(ok, cv, cv.sem, '7711000000000002'));
  (await db.prepare('DELETE FROM profissional_convenio WHERE profissional_id = ?').run(cv.prof));
  r = await agendar(ok);
  assert.match(r.pagina.html, /não é credenciado/);
  (await db.prepare('INSERT INTO profissional_convenio (profissional_id, convenio_id) VALUES (?, ?)').run(cv.prof, cv.id));

  (await db.prepare('DELETE FROM convenio_preco WHERE convenio_id = ?').run(cv.id));
  r = await agendar(ok);
  assert.match(r.pagina.html, /não tem valor cadastrado/);
  assert.equal((await sel('SELECT COUNT(*) AS n FROM consulta WHERE paciente_id IN (?, ?, ?)', semCart, vencida, ok)).n, 0);
});

test('autorização: guia fica "sem autorização" até registrar o número da operadora', async () => {
  const cv = (await convenioTeste('Conv Autoriza', '999992', { exige: 1 }));
  const pac = (await paciente('Paciente Autorização Fictício'));
  (await carteirinha(pac, cv, cv.sem, '7722000000000001'));
  const { gid } = (await atendimentoPassado(cv, pac, diaUtil(-12 - 2 * 7), '09:00'));
  assert.equal((await conv.obterGuia(db, gid)).situacao, 'sem_autorizacao');

  const rec = await cliente().login('recepcao@jsb.local');
  let r = await rec.get('/financeiro/autorizacoes');
  assert.match(r.html, /Paciente Autorização Fictício/);
  r = await rec.seguir(`/guias/${gid}/autorizar`, { numero_guia_operadora: 'AUT-TESTE-1', cod_validacao: '', ausencia_cod_validacao: '07', tipo_consulta: '2', voltar: '/financeiro/autorizacoes' });
  assert.equal(r.local, '/financeiro/autorizacoes');
  const g = (await conv.obterGuia(db, gid));
  assert.equal(g.situacao, 'pronta');
  assert.equal(g.tipo_consulta, '2');
  assert.equal(g.ausencia_cod_validacao, '07');
});

test('lote: pendências TISS bloqueiam o envio; o XML gerado é válido no XSD oficial 4.03.00', async () => {
  const cv = (await convenioTeste('Conv Lote', '999993'));
  const pa = (await paciente('Paciente Lote Fictício A'));
  const pb = (await paciente('Paciente Lote Fictício B & Cia'));
  (await carteirinha(pa, cv, cv.sem, '7733000000000001'));
  (await carteirinha(pb, cv, cv.com, '7733 0000 0000 0002'));
  const dia = diaUtil(-30);
  const g1 = (await atendimentoPassado(cv, pa, dia, '08:00', { numero_guia_operadora: 'OP-1' }));
  const g2 = (await atendimentoPassado(cv, pb, dia, '09:00'));

  const adm = await cliente().login('admin@jsb.local');
  let r = await adm.seguir(`/financeiro/convenios/${cv.id}/lotes`);
  const loteId = Number(r.local.split('/').pop());
  assert.equal((await conv.obterLote(db, loteId)).qtd, 2);
  assert.equal((await conv.obterGuia(db, g1.gid)).situacao, 'em_lote');

  // Sem CNES a clínica não consegue enviar.
  const cnes = (await sel('SELECT cnes FROM unidade WHERE nome = \'Centro\'')).cnes;
  (await db.prepare('UPDATE unidade SET cnes = NULL WHERE nome = \'Centro\'').run());
  r = await adm.seguir(`/financeiro/lotes/${loteId}/enviar`);
  assert.match(r.pagina.html, /CNES/);
  assert.equal((await conv.obterLote(db, loteId)).enviado_em, null);
  (await db.prepare('UPDATE unidade SET cnes = ? WHERE nome = \'Centro\'').run(cnes));

  const seqAntes = (await sel('SELECT sequencial_transacao AS s FROM convenio WHERE id = ?', cv.id)).s;
  r = await adm.seguir(`/financeiro/lotes/${loteId}/enviar`, { protocolo: 'P-123' });
  assert.match(r.pagina.html, /XML TISS 4\.03\.00 gerado/);
  assert.equal((await sel('SELECT sequencial_transacao AS s FROM convenio WHERE id = ?', cv.id)).s, seqAntes + 1);
  assert.equal((await conv.obterGuia(db, g2.gid)).situacao, 'enviada');

  r = await adm.get(`/financeiro/lotes/${loteId}/tiss.xml`);
  assert.equal(r.status, 200);
  assert.match(r.tipo, /application\/xml; charset=ISO-8859-1/i);
  const xml = r.buf.toString('latin1');
  assert.match(xml, /<ans:Padrao>4\.03\.00<\/ans:Padrao>/);
  assert.match(xml, /<ans:registroANS>999993<\/ans:registroANS>/);
  assert.match(xml, /<ans:numeroCarteira>7733000000000002<\/ans:numeroCarteira>/);
  assert.match(xml, /<ans:valorProcedimento>120\.00<\/ans:valorProcedimento>/); // 160 − 25% de coparticipação
  const val = await validarXSD(r.buf);
  assert.equal(val.valid, true, JSON.stringify(val.errors.slice(0, 3)));

  // Também valida o lote dos dados de demonstração (outro convênio, com autorização e CNPJ).
  const demo = (await sel('SELECT xml FROM lote WHERE numero = 1 AND convenio_id = (SELECT id FROM convenio WHERE nome = ?)', 'Saúde Fictícia'));
  assert.equal((await validarXSD(Buffer.from(demo.xml))).valid, true);

  // Lote enviado é imutável.
  await assert.rejects(async () => (await db.prepare('UPDATE guia SET valor_centavos = 1 WHERE id = ?').run(g1.gid)), /LOTE_ENVIADO/);
  await assert.rejects(async () => (await db.prepare('DELETE FROM lote WHERE id = ?').run(loteId)), /LOTE_ENVIADO|FINANCEIRO_IMUTAVEL/);
  r = await adm.seguir(`/financeiro/lotes/${loteId}/excluir`);
  assert.match(r.pagina.html, /não pode ser excluído/);
});

test('XML inválido é detectado pelo XSD (o teste de validação não é vazio)', async () => {
  const r = tiss.loteGuiasConsulta({
    sequencialTransacao: '1', data: '2026-01-05', hora: '10:00:00', prestador: { codigo: 'X1' }, registroANS: '99999', numeroLote: '1',
    guias: [{ registroANS: '99999', numeroGuiaPrestador: '1', numeroCarteira: '1', contratado: { codigo: 'X1' }, cnes: '0000000',
      profissional: { nome: 'Teste', conselho: '99', numero: '1', uf: '35', cbos: '225125' }, dataAtendimento: '2026-01-05', tipoConsulta: '1',
      codigoTabela: '22', codigoProcedimento: '10101012', valorCentavos: 100 }],
  });
  assert.equal((await validarXSD(r.xml)).valid, false);
});

test('recebimento do lote gera glosa; recurso e reversão; repasse só depois de resolvida', async () => {
  const cv = (await convenioTeste('Conv Glosa', '999994'));
  const pa = (await paciente('Paciente Glosa Fictício A'));
  const pb = (await paciente('Paciente Glosa Fictício B'));
  (await carteirinha(pa, cv, cv.sem, '7744000000000001'));
  (await carteirinha(pb, cv, cv.sem, '7744000000000002'));
  const dia = diaUtil(-40);
  const a = (await atendimentoPassado(cv, pa, dia, '08:00'));
  const b = (await atendimentoPassado(cv, pb, dia, '09:00'));
  const adm = await cliente().login('admin@jsb.local');
  const loteId = Number((await adm.seguir(`/financeiro/convenios/${cv.id}/lotes`)).local.split('/').pop());
  await adm.seguir(`/financeiro/lotes/${loteId}/enviar`);

  const hoje = u.dataISO();
  let r = await adm.seguir(`/financeiro/lotes/${loteId}/receber`, { recebido_em: hoje, [`pago_${a.gid}`]: '160,00', [`pago_${b.gid}`]: '100,00' });
  assert.match(r.pagina.html, /informe o código ou o motivo/);
  r = await adm.seguir(`/financeiro/lotes/${loteId}/receber`, { recebido_em: hoje, [`pago_${b.gid}`]: '100,00', [`glosa_codigo_${b.gid}`]: '0000' });
  assert.match(r.pagina.html, /não existe na tabela TISS/);
  r = await adm.seguir(`/financeiro/lotes/${loteId}/receber`, { recebido_em: hoje, [`pago_${b.gid}`]: '100,00', [`glosa_codigo_${b.gid}`]: '1705' });
  assert.match(r.pagina.html, /Pagamento do lote registrado/);
  assert.equal((await conv.obterGuia(db, a.gid)).situacao, 'paga');
  assert.equal((await conv.obterGuia(db, b.gid)).situacao, 'glosa');
  const x = (await sel('SELECT * FROM glosa WHERE guia_id = ?', b.gid));
  assert.equal(x.valor_centavos, 6000);
  assert.equal((await sel('SELECT valor_recebido_centavos AS v FROM lote WHERE id = ?', loteId)).v, 26000);

  // Com glosa aberta, a guia B não entra no repasse; a guia A entra (50% de 160).
  let itens = (await fin.itensARepassar(db, cv.prof, dia, dia));
  assert.deepEqual(itens.itens.map((i) => i.guia_id), [a.gid]);
  assert.equal(itens.total, 8000);

  r = await adm.seguir(`/financeiro/glosas/${x.id}/resolver`, { resultado: 'revertida', valor_revertido: '60', resolvido_em: hoje });
  assert.match(r.pagina.html, /Registre o recurso antes/);
  r = await adm.seguir(`/financeiro/glosas/${x.id}/recorrer`, { recurso_texto: '' });
  assert.match(r.pagina.html, /justificativa/);
  await adm.seguir(`/financeiro/glosas/${x.id}/recorrer`, { recurso_texto: 'Valor conforme tabela contratada (teste).' });
  r = await adm.seguir(`/financeiro/glosas/${x.id}/resolver`, { resultado: 'revertida', valor_revertido: '40,00', resolvido_em: hoje });
  assert.match(r.pagina.html, /Glosa revertida/);
  assert.equal((await conv.obterGuia(db, b.gid)).situacao, 'paga');
  assert.equal((await conv.obterGuia(db, b.gid)).recebido_centavos, 14000);
  await assert.rejects(async () => (await db.prepare("UPDATE glosa SET status = 'aberta' WHERE id = ?").run(x.id)));
  await assert.rejects(async () => (await db.prepare('DELETE FROM glosa WHERE id = ?').run(x.id)), /FINANCEIRO_IMUTAVEL/);

  itens = (await fin.itensARepassar(db, cv.prof, dia, dia));
  assert.equal(itens.itens.length, 2);
  assert.equal(itens.total, 8000 + 7000);
  const rid = (await fin.registrarRepasse(db, (await admin()), cv.prof, { de: dia, ate: dia, forma: 'Pix' }));
  assert.equal((await sel('SELECT SUM(repasse_centavos) AS t FROM guia WHERE repasse_id = ?', rid)).t, 15000);
  assert.equal((await fin.itensARepassar(db, cv.prof, dia, dia)).itens.length, 0);

  // O resumo do mês soma o recebido de convênios.
  r = await adm.get(`/financeiro/resumo?mes=${hoje.slice(0, 7)}`);
  assert.match(r.html, /Recebido de convênios/);
  assert.match(r.html, /Conv Glosa/);
});

test('repasse com coparticipação soma o pago pelo paciente e pelo convênio', async () => {
  const cv = (await convenioTeste('Conv Copart', '999995'));
  const pac = (await paciente('Paciente Copart Fictício'));
  (await carteirinha(pac, cv, cv.com, '7755000000000001'));
  const dia = diaUtil(-50);
  const { gid, cob } = (await atendimentoPassado(cv, pac, dia, '08:00'));
  const cx = (await fin.caixaAberto(db, (await centroId()))) ? (await fin.caixaAberto(db, (await centroId()))).id : (await fin.abrirCaixa(db, (await admin()), { saldo_inicial: '0' }, (await centroId())));
  (await db.prepare("INSERT INTO pagamento (cobranca_id, caixa_id, forma, valor_centavos, usuario_id, data_hora) VALUES (?, ?, 'pix', 4000, 1, ?)").run(cob, cx, `${dia} 09:00:00`));
  assert.equal((await fin.itensARepassar(db, cv.prof, dia, dia)).itens.length, 0); // guia ainda não paga
  const l = (await conv.criarLote(db, cv.id, (await admin()), (await centroId())));
  (await conv.enviarLote(db, l, (await admin())));
  (await conv.receberLote(db, l, (await admin()), { recebido_em: u.dataISO() }));
  const it = (await fin.itensARepassar(db, cv.prof, dia, dia));
  assert.equal(it.itens.length, 1);
  assert.equal(it.itens[0].pago_centavos, 16000);
  assert.equal(it.total, 8000);
  assert.equal((await conv.obterGuia(db, gid)).situacao, 'paga');
});

test('permissões: faturamento e cadastro só do administrador; profissional não vê convênios', async () => {
  const rec = await cliente().login('recepcao@jsb.local');
  for (const p of ['/convenios', '/unidades', '/financeiro/convenios', '/financeiro/glosas']) {
    assert.equal((await rec.get(p)).status, 403, p);
  }
  assert.equal((await rec.get('/financeiro/autorizacoes')).status, 200);
  const prof = await cliente().login('marina@jsb.local');
  for (const p of ['/financeiro/autorizacoes', '/convenios', '/financeiro/lotes/1']) {
    assert.equal((await prof.get(p)).status, 403, p);
  }
  const pac = (await sel('SELECT paciente_id FROM carteirinha LIMIT 1')).paciente_id;
  const r = await rec.get(`/pacientes/${pac}`);
  assert.match(r.html, /Nova carteirinha/);
});

test('administrador cadastra convênio, plano, valores, credenciamento, dados da clínica e TISS do profissional', async () => {
  const adm = await cliente().login('admin@jsb.local');
  let r = await adm.seguir('/convenios', { nome: 'Conv Cadastro Fictício', registro_ans: '12345', prazo_pagamento_dias: '30' });
  assert.match(r.pagina.html, /6 dígitos/);
  r = await adm.seguir('/convenios', { nome: 'Conv Cadastro Fictício', registro_ans: '999989', prazo_pagamento_dias: '30', exige_autorizacao: '1' });
  const id = Number(r.local.split('/').pop());
  assert.equal((await sel('SELECT exige_autorizacao FROM convenio WHERE id = ?', id)).exige_autorizacao, 1);

  r = await adm.seguir(`/convenios/${id}/planos`, { nome: 'Ouro', copart_tipo: 'fixo', copart_valor: '15,00' });
  assert.equal((await sel("SELECT copart_valor FROM plano WHERE convenio_id = ? AND nome = 'Ouro'", id)).copart_valor, 1500);
  const esp = (await sel("SELECT id FROM especialidade WHERE nome = 'Nutrição'")).id;
  r = await adm.seguir(`/convenios/${id}/precos`, { [`valor_${esp}`]: '95,50', [`tabela_${esp}`]: '22', [`proc_${esp}`]: '10101012' });
  assert.equal((await sel('SELECT valor_centavos FROM convenio_preco WHERE convenio_id = ? AND especialidade_id = ?', id, esp)).valor_centavos, 9550);
  const lucia = (await sel("SELECT id FROM profissional WHERE nome = 'Lúcia Andrade'")).id;
  await adm.seguir(`/convenios/${id}/credenciados`, { profissionais: String(lucia) });
  assert.ok((await sel('SELECT 1 FROM profissional_convenio WHERE profissional_id = ? AND convenio_id = ?', lucia, id)));

  const centro = (await sel("SELECT id FROM unidade WHERE nome = 'Centro'")).id;
  r = await adm.seguir('/unidades', { id: String(centro), nome: 'Centro', ativo: '1', razao_social: 'Clínica Fictícia', cnpj: '00.000.000/0000-00', cnes: '123' });
  assert.match(r.pagina.html, /7 dígitos/);

  r = await adm.get(`/profissionais/${lucia}`);
  assert.match(r.html, /Dados para convênios \(TISS\)/);
  const p = (await sel('SELECT * FROM profissional WHERE id = ?', lucia));
  const especs = (await todos('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?', lucia)).map((e) => String(e.especialidade_id));
  const corpo = new URLSearchParams({ id: String(lucia), nome: p.nome, duracao_consulta: String(p.duracao_consulta), ativo: '1',
    conselho_tiss: '07', numero_conselho: '11111', uf_conselho: '33', cbos: '223710' });
  for (const e of especs) corpo.append('especialidades', e);
  await adm.seguir('/profissionais', Object.fromEntries(corpo));
  assert.equal((await sel('SELECT uf_conselho FROM profissional WHERE id = ?', lucia)).uf_conselho, '33');
});

test('telas de convênios abrem sem erro', async () => {
  const adm = await cliente().login('admin@jsb.local');
  const cv = (await sel('SELECT id FROM convenio LIMIT 1')).id;
  const lote = (await sel('SELECT id FROM lote LIMIT 1')).id;
  for (const p of ['/convenios', `/convenios/${cv}`, '/unidades', '/unidades/nova', '/financeiro/convenios', `/financeiro/lotes/${lote}`, '/financeiro/glosas',
    '/financeiro/glosas?status=aceita', '/financeiro/autorizacoes', '/financeiro/resumo', '/financeiro', '/agenda']) {
    const r = await adm.get(p);
    assert.equal(r.status, 200, p);
  }
});

test('remarcação por convênio confere a carteirinha na nova data (vencida, renovada, desativada, outro plano)', async () => {
  const cv = (await convenioTeste('Conv Remarca', '999997'));
  const rec = await cliente().login('recepcao@jsb.local');
  const dia = diaUtil(22), depois = diaUtil(36);
  const pac = (await paciente('Paciente Remarcação Fictício'));
  const ca1 = (await carteirinha(pac, cv, cv.sem, '7799000000000001', u.somarDias(dia, 7))); // vale para a data marcada, não para "depois"
  let r = await rec.seguir('/consultas', { profissional_id: String(cv.prof), data: dia, hora: '10:00', paciente_id: String(pac),
    especialidade_id: String(cv.esp), convenio_id: String(cv.id) });
  const cid = (await sel('SELECT id FROM consulta WHERE paciente_id = ?', pac)).id;
  const remarcar = async (data) => (await rec.seguir(`/consultas/${cid}/remarcar`, { data, hora: '11:00' }));
  const inicio = async () => (await sel('SELECT inicio FROM consulta WHERE id = ?', cid)).inicio;

  r = await remarcar(depois);
  assert.match(r.pagina.html, /vence em .*antes da nova data/);
  assert.equal((await inicio()), `${dia} 10:00`, 'não remarcou');

  r = await remarcar(u.somarDias(dia, 7)); // até o vencimento continua permitido
  assert.match(r.pagina.html, /Consulta remarcada/);

  // Renovada: carteirinha nova do mesmo plano; a guia passa a usar a nova.
  (await db.prepare('UPDATE carteirinha SET ativo = 0 WHERE id = ?').run(ca1));
  r = await remarcar(depois);
  assert.match(r.pagina.html, /não tem mais carteirinha ativa/);
  const ca2 = (await carteirinha(pac, cv, cv.sem, '7799 0000 0000 0002', u.somarDias(depois, 30)));
  r = await remarcar(depois);
  assert.match(r.pagina.html, /Consulta remarcada/);
  const g = (await conv.guiaDaConsulta(db, cid));
  assert.equal(g.carteirinha_id, ca2);
  assert.equal(g.numero_carteira, '7799000000000002');

  // Outro plano (outros valores): pede para cancelar e agendar de novo.
  (await db.prepare('UPDATE carteirinha SET ativo = 0 WHERE id = ?').run(ca2));
  (await carteirinha(pac, cv, cv.com, '7799000000000003'));
  r = await remarcar(dia);
  assert.match(r.pagina.html, /outro plano/);
  assert.equal((await inicio()), `${depois} 11:00`);
});
