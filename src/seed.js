// Dados de demonstração. Todos os pacientes e profissionais são FICTÍCIOS.
const u = require('./util');
const { hashSenha } = require('./auth');
const { transacao } = require('./db');
const pront = require('./prontuario');

const SENHAS_DEMO = {
  'admin@jsb.local': 'Admin@123',
  'recepcao@jsb.local': 'Recepcao@123',
  'marina@jsb.local': 'Marina@123',
  'rafael@jsb.local': 'Rafael@123',
  'lucia@jsb.local': 'Lucia@123',
};

const PACIENTES = [
  ['Ana Clara Fictícia Moura', '1988-03-14', 'Feminino', '(11) 90000-0001'],
  ['Bruno Teste Carvalho', '1975-11-02', 'Masculino', '(11) 90000-0002'],
  ['Carla Exemplo Duarte', '1994-07-21', 'Feminino', '(11) 90000-0003'],
  ['Diego Simulado Ribeiro', '2001-01-30', 'Masculino', '(11) 90000-0004'],
  ['Elisa Demo Fonseca', '1962-09-08', 'Feminino', '(11) 90000-0005'],
  ['Fábio Fictício Lima', '1983-05-17', 'Masculino', '(11) 90000-0006'],
  ['Gabriela Teste Rocha', '2010-12-03', 'Feminino', '(11) 90000-0007'],
  ['Heitor Exemplo Santos', '1958-02-25', 'Masculino', '(11) 90000-0008'],
  ['Isabela Demo Araújo', '1999-08-11', 'Feminino', '(11) 90000-0009'],
  ['João Simulado Pereira', '1970-04-06', 'Masculino', '(11) 90000-0010'],
];

function semear(db, { log = true } = {}) {
  if (db.prepare('SELECT COUNT(*) AS n FROM usuario').get().n > 0) return false;

  const ids = transacao(db, () => {
    const esp = {};
    for (const [nome, desc] of [
      ['Clínica Geral', 'Atendimento clínico geral'],
      ['Nutrição', 'Avaliação e acompanhamento nutricional'],
      ['Fisioterapia', 'Reabilitação e fisioterapia ortopédica'],
      ['Psicologia', 'Atendimento psicológico'],
    ]) esp[nome] = Number(db.prepare('INSERT INTO especialidade (nome, descricao) VALUES (?, ?)').run(nome, desc).lastInsertRowid);

    const prof = (nome, registro, duracao, especs, horarios) => {
      const id = Number(db.prepare('INSERT INTO profissional (nome, registro, duracao_consulta, telefone) VALUES (?, ?, ?, ?)')
        .run(nome, registro, duracao, '(11) 4000-0000').lastInsertRowid);
      for (const e of especs) db.prepare('INSERT INTO profissional_especialidade VALUES (?, ?)').run(id, esp[e]);
      for (const [dias, hi, hf] of horarios) {
        for (const d of dias) db.prepare('INSERT INTO horario_atendimento (profissional_id, dia_semana, hora_inicio, hora_fim) VALUES (?, ?, ?, ?)').run(id, d, hi, hf);
      }
      return id;
    };
    const marina = prof('Dra. Marina Teles', 'CRM 00000 (fictício)', 30, ['Clínica Geral'], [[[1, 2, 3, 4, 5], '08:00', '12:00'], [[1, 2, 3, 4, 5], '13:00', '17:00']]);
    const rafael = prof('Dr. Rafael Nunes', 'CREFITO 00000 (fictício)', 45, ['Fisioterapia'], [[[1, 3, 5], '08:00', '12:30'], [[2, 4], '14:00', '18:30']]);
    const lucia = prof('Lúcia Andrade', 'CRN 00000 (fictício)', 40, ['Nutrição'], [[[2, 3, 4, 5, 6], '09:00', '13:00']]);

    const usuario = (nome, email, perfil, profissionalId = null) => Number(db.prepare(
      'INSERT INTO usuario (nome, email, senha_hash, perfil, profissional_id) VALUES (?, ?, ?, ?, ?)')
      .run(nome, email, hashSenha(SENHAS_DEMO[email]), perfil, profissionalId).lastInsertRowid);
    usuario('Administração JSB', 'admin@jsb.local', 'admin');
    const recepcao = usuario('Recepção JSB', 'recepcao@jsb.local', 'recepcao');
    usuario('Dra. Marina Teles', 'marina@jsb.local', 'profissional', marina);
    usuario('Dr. Rafael Nunes', 'rafael@jsb.local', 'profissional', rafael);
    usuario('Lúcia Andrade', 'lucia@jsb.local', 'profissional', lucia);

    // Modelos de ficha (campos extras por especialidade).
    const modelo = (espNome, nome, campos) => {
      const mid = Number(db.prepare('INSERT INTO modelo_ficha (especialidade_id, nome) VALUES (?, ?)').run(esp[espNome], nome).lastInsertRowid);
      campos.forEach(([rotulo, tipo, opcoes, obrig], i) => db.prepare(
        'INSERT INTO campo_ficha (modelo_ficha_id, rotulo, tipo, opcoes, obrigatorio, ordem) VALUES (?, ?, ?, ?, ?, ?)')
        .run(mid, rotulo, tipo, opcoes, obrig ? 1 : 0, (i + 1) * 10));
    };
    modelo('Clínica Geral', 'Ficha clínica', [
      ['Pressão arterial (mmHg)', 'texto', null, false],
      ['Frequência cardíaca (bpm)', 'numero', null, false],
      ['Medicamentos em uso', 'texto_longo', null, false],
    ]);
    modelo('Nutrição', 'Avaliação nutricional', [
      ['Peso (kg)', 'numero', null, true],
      ['Altura (m)', 'numero', null, true],
      ['Objetivo', 'selecao', 'Emagrecimento; Ganho de massa; Reeducação alimentar; Controle glicêmico', false],
      ['Restrições alimentares', 'texto', null, false],
    ]);
    modelo('Fisioterapia', 'Avaliação fisioterapêutica', [
      ['Região acometida', 'texto', null, true],
      ['Dor (escala 0 a 10)', 'numero', null, false],
      ['Limitação de movimento', 'sim_nao', null, false],
      ['Possui encaminhamento médico', 'sim_nao', null, false],
    ]);

    const pacientes = PACIENTES.map(([nome, nasc, sexo, tel]) => Number(db.prepare(
      'INSERT INTO paciente (nome, data_nascimento, sexo, telefone, observacoes) VALUES (?, ?, ?, ?, ?)')
      .run(nome, nasc, sexo, tel, 'Paciente fictício — dados de demonstração').lastInsertRowid));

    return { profs: [marina, rafael, lucia], pacientes, recepcao, esp };
  });

  // Consultas: últimos 10 dias, hoje e próximos 7 dias.
  const agora = u.agora();
  const hoje = u.dataISO();
  const insC = db.prepare(`INSERT INTO consulta (paciente_id, profissional_id, especialidade_id, inicio, fim, status, criado_por)
                           VALUES (?, ?, (SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ? LIMIT 1), ?, ?, ?, ?)`);
  const pacOcupado = db.prepare("SELECT 1 FROM consulta WHERE paciente_id = ? AND status NOT IN ('cancelada','faltou') AND inicio < ? AND ? < fim");
  let seq = 0;
  transacao(db, () => {
    for (let d = -10; d <= 7; d++) {
      const data = u.somarDias(hoje, d);
      ids.profs.forEach((pid, pi) => {
        const dur = db.prepare('SELECT duracao_consulta FROM profissional WHERE id = ?').get(pid).duracao_consulta;
        const dia = u.paraDate(data).getDay();
        const hs = db.prepare('SELECT * FROM horario_atendimento WHERE profissional_id = ? AND dia_semana = ? ORDER BY hora_inicio').all(pid, dia);
        hs.forEach((h) => {
          for (let m = u.minutos(h.hora_inicio), k = 0; m + dur <= u.minutos(h.hora_fim); m += dur, k++) {
            seq++;
            if ((seq * 7 + pi) % 3 === 0) continue; // deixa horários livres
            const inicio = `${data} ${u.hhmm(m)}`;
            const fim = u.somarMinutos(inicio, dur);
            let pac = null;
            for (let t = 0; t < ids.pacientes.length; t++) {
              const cand = ids.pacientes[(seq + t) % ids.pacientes.length];
              if (!pacOcupado.get(cand, fim, inicio)) { pac = cand; break; }
            }
            if (!pac) continue;
            let status;
            if (fim <= agora) status = seq % 9 === 0 ? 'faltou' : seq % 13 === 0 ? 'cancelada' : 'finalizada';
            else if (inicio <= agora) status = 'em_atendimento';
            else status = d <= 1 && seq % 2 === 0 ? 'confirmada' : 'agendada';
            insC.run(pac, pid, pid, inicio, fim, status, ids.recepcao);
          }
        });
      });
    }
  });

  // Alguns registros de prontuário para consultas finalizadas, incluindo uma correção.
  const finalizadas = db.prepare(`SELECT c.*, us.id AS usuario_id FROM consulta c JOIN usuario us ON us.profissional_id = c.profissional_id
                                  WHERE c.status = 'finalizada' ORDER BY c.inicio LIMIT 12`).all();
  const textos = [
    { queixa: 'Dor lombar há duas semanas, piora ao final do dia.', historico: 'Trabalho sentado, sedentário.', alergias: 'Dipirona', evolucao: 'Dor 6/10, sem irradiação.', conduta: 'Orientações posturais e retorno em 15 dias.' },
    { queixa: 'Cansaço frequente.', historico: 'Sem comorbidades conhecidas.', alergias: 'Nega alergias', evolucao: 'Exame físico sem alterações.', conduta: 'Solicitados exames laboratoriais.' },
    { queixa: 'Deseja melhorar a alimentação.', historico: 'Refeições irregulares.', alergias: 'Lactose (intolerância)', evolucao: 'Primeira avaliação.', conduta: 'Plano alimentar inicial.' },
  ];
  const extras = [
    [/Pressão/, '120/80'], [/Frequência/, '72'], [/Medicamentos/, 'Nenhum'], [/Peso/, '68.5'], [/Altura/, '1.68'],
    [/Objetivo/, 'Reeducação alimentar'], [/Restrições/, 'Lactose'], [/Região/, 'Região lombar'], [/Dor/, '6'],
    [/Limitação/, 'sim'], [/encaminhamento/, 'nao'],
  ];
  let primeiro = null;
  finalizadas.forEach((c, i) => {
    const usuario = { id: c.usuario_id, perfil: 'profissional', profissional_id: c.profissional_id };
    const dados = { ...textos[i % textos.length], consulta_id: c.id };
    const m = pront.modeloAtivo(db, c.especialidade_id);
    if (m) {
      for (const campo of m.campos) {
        const e = extras.find(([re]) => re.test(campo.rotulo));
        if (e) dados[`campo_${campo.id}`] = e[1];
      }
    }
    const id = pront.criar(db, usuario, c.paciente_id, dados, 'seed');
    if (!primeiro) primeiro = { id, usuario, dados };
  });
  if (primeiro) {
    pront.corrigir(db, primeiro.usuario, primeiro.id, {
      ...primeiro.dados, evolucao: `${primeiro.dados.evolucao} Reavaliação: melhora parcial após alongamentos.`,
      motivo_correcao: 'Complemento da evolução (exemplo de correção versionada)',
    }, 'seed');
  }

  semearConvenios(db, { guias: true });
  semearFinanceiro(db);
  semearFaturamento(db);
  semearDocumentos(db);
  semearLembretes(db);

  if (log) {
    console.log('Banco criado com dados de demonstração (fictícios). Acessos:');
    for (const [email, senha] of Object.entries(SENHAS_DEMO)) console.log(`  ${email.padEnd(22)} ${senha}`);
  }
  return true;
}

// Financeiro de demonstração: preços, cobranças, caixas, despesas e um repasse.
// Roda só em banco de demonstração (usuário admin@jsb.local) que ainda não tem preços.
function semearFinanceiro(db) {
  const admin = db.prepare("SELECT * FROM usuario WHERE email = 'admin@jsb.local'").get();
  const recepcao = db.prepare("SELECT * FROM usuario WHERE email = 'recepcao@jsb.local'").get();
  if (!admin || !recepcao || db.prepare('SELECT COUNT(*) AS n FROM preco').get().n > 0) return false;
  const fin = require('./financeiro');
  const hoje = u.dataISO();

  transacao(db, () => {
    const regras = { 'Dra. Marina Teles': [25000, 'percentual', 6000], 'Dr. Rafael Nunes': [18000, 'percentual', 5000], 'Lúcia Andrade': [22000, 'fixo', 12000] };
    for (const p of db.prepare('SELECT * FROM profissional').all()) {
      const [preco, tipo, valor] = regras[p.nome] || [20000, 'percentual', 5000];
      for (const { especialidade_id: e } of db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?').all(p.id)) {
        db.prepare('INSERT INTO preco VALUES (?, ?, ?)').run(p.id, e, preco);
      }
      db.prepare('UPDATE profissional SET repasse_tipo = ?, repasse_valor = ? WHERE id = ?').run(tipo, valor, p.id);
    }
    for (const c of db.prepare("SELECT id FROM consulta WHERE status NOT IN ('cancelada','faltou') AND id NOT IN (SELECT consulta_id FROM cobranca)").all()) {
      fin.criarCobranca(db, c.id, null, recepcao);
    }

    // Um caixa por dia passado (e o de hoje, aberto), com pagamentos das consultas finalizadas.
    const formas = ['pix', 'credito', 'dinheiro', 'debito', 'pix', 'dinheiro', 'credito'];
    let k = 0;
    const insCaixa = db.prepare('INSERT INTO caixa (aberto_por, aberto_em, saldo_inicial_centavos) VALUES (?, ?, 10000)');
    const insPag = db.prepare('INSERT INTO pagamento (cobranca_id, caixa_id, forma, parcelas, valor_centavos, usuario_id, data_hora) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (let d = -10; d <= 0; d++) {
      const data = u.somarDias(hoje, d);
      const cobs = db.prepare(`SELECT v.*, c.fim FROM v_cobranca v JOIN consulta c ON c.id = v.consulta_id
                                WHERE c.status = 'finalizada' AND c.inicio LIKE ? ORDER BY c.inicio`).all(`${data}%`);
      if (!cobs.length) continue;
      const cx = Number(insCaixa.run(recepcao.id, `${data} 07:50:00`).lastInsertRowid);
      for (const c of cobs) {
        k++;
        if (k % 9 === 0) continue; // algumas ficam em aberto
        const desc = k % 11 === 0 && c.valor_centavos >= 10000 ? 2500 : 0; // coparticipações pequenas ficam sem desconto
        if (desc) db.prepare('UPDATE cobranca SET desconto_centavos = ? WHERE id = ?').run(desc, c.id);
        const valor = c.valor_centavos - desc;
        const forma = formas[k % formas.length];
        if (k % 13 === 0) { // pagamento parcial
          insPag.run(c.id, cx, 'dinheiro', 1, Math.round(valor / 2), recepcao.id, `${c.fim}:30`);
          continue;
        }
        insPag.run(c.id, cx, forma, forma === 'credito' ? 1 + (k % 3) : 1, valor, recepcao.id, `${c.fim}:30`);
      }
      if (d < 0) {
        const r = fin.resumoCaixa(db, cx);
        const falta = d === -2 ? 1000 : 0;
        db.prepare('UPDATE caixa SET fechado_por = ?, fechado_em = ?, esperado_centavos = ?, contado_centavos = ?, observacao = ? WHERE id = ?')
          .run(recepcao.id, `${data} 18:05:00`, r.esperadoDinheiro, r.esperadoDinheiro - falta, falta ? 'Faltaram R$ 10,00 de troco (exemplo)' : null, cx);
      }
    }

    const mes = hoje.slice(0, 7);
    const desp = db.prepare(`INSERT INTO despesa (descricao, categoria, valor_centavos, vencimento, status, pago_em, forma, criado_por, baixado_por)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    desp.run('Aluguel da sala', 'Aluguel', 420000, `${mes}-05`, 'paga', `${mes}-05` <= hoje ? `${mes}-05` : hoje, 'Transferência', admin.id, admin.id);
    desp.run('Internet e telefone', 'Contas (água, luz, internet)', 18990, u.somarDias(hoje, 5), 'pendente', null, null, admin.id, null);
    desp.run('Luvas, seringas e álcool', 'Materiais e insumos', 64350, u.somarDias(hoje, -3), 'pendente', null, null, admin.id, null);
    desp.run('Energia elétrica', 'Contas (água, luz, internet)', 31240, u.somarDias(hoje, -8), 'paga', u.somarDias(hoje, -8), 'Boleto', admin.id, admin.id);
  });

  // Um repasse já pago, de exemplo.
  const rafael = db.prepare("SELECT id FROM profissional WHERE nome = 'Dr. Rafael Nunes'").get();
  if (rafael) {
    try { fin.registrarRepasse(db, admin, rafael.id, { de: u.somarDias(hoje, -10), ate: u.somarDias(hoje, -6), forma: 'Pix', observacao: 'Exemplo de repasse' }); } catch { /* sem consultas no período */ }
  }
  return true;
}

// Convênios de demonstração (operadoras, registros ANS, CNPJ e CNES fictícios).
// Com guias: true (banco novo, antes do financeiro), parte das consultas dos pacientes com carteirinha vira atendimento por convênio.
function semearConvenios(db, { guias = false } = {}) {
  const admin = db.prepare("SELECT * FROM usuario WHERE email = 'admin@jsb.local'").get();
  const recepcao = db.prepare("SELECT * FROM usuario WHERE email = 'recepcao@jsb.local'").get();
  if (!admin || !recepcao || db.prepare('SELECT COUNT(*) AS n FROM convenio').get().n > 0) return false;
  const conv = require('./convenios');
  const hoje = u.dataISO();
  transacao(db, () => {
    db.prepare(`INSERT INTO clinica (id, razao_social, cnpj, cnes) VALUES (1, 'JSB Clínicas (demonstração)', '00000000000000', '0000000')
                ON CONFLICT(id) DO NOTHING`).run();
    const tissProf = { 'Dra. Marina Teles': ['06', '225125'], 'Dr. Rafael Nunes': ['05', '223605'], 'Lúcia Andrade': ['07', '223710'] };
    for (const p of db.prepare('SELECT id, nome FROM profissional').all()) {
      const t = tissProf[p.nome];
      if (t) db.prepare("UPDATE profissional SET conselho_tiss = ?, numero_conselho = '00000', uf_conselho = '35', cbos = ? WHERE id = ?").run(t[0], t[1], p.id);
    }
    const esp = Object.fromEntries(db.prepare('SELECT nome, id FROM especialidade').all().map((e) => [e.nome, e.id]));
    const prof = Object.fromEntries(db.prepare('SELECT nome, id FROM profissional').all().map((p) => [p.nome, p.id]));
    const novoConv = (nome, ans, exige, prazo, planos, precos, credenciados) => {
      const id = Number(db.prepare('INSERT INTO convenio (nome, registro_ans, exige_autorizacao, prazo_pagamento_dias) VALUES (?, ?, ?, ?)')
        .run(nome, ans, exige, prazo).lastInsertRowid);
      const pls = planos.map(([n, tipo, valor]) => Number(db.prepare('INSERT INTO plano (convenio_id, nome, copart_tipo, copart_valor) VALUES (?, ?, ?, ?)')
        .run(id, n, tipo, valor).lastInsertRowid));
      for (const [e, v] of precos) if (esp[e]) db.prepare('INSERT INTO convenio_preco (convenio_id, especialidade_id, valor_centavos) VALUES (?, ?, ?)').run(id, esp[e], v);
      for (const p of credenciados) if (prof[p]) db.prepare('INSERT INTO profissional_convenio VALUES (?, ?)').run(prof[p], id);
      return { id, pls };
    };
    const a = novoConv('Saúde Fictícia', '999999', 1, 30, [['Essencial', 'fixo', 3000], ['Executivo', 'nenhuma', 0]],
      [['Clínica Geral', 12000], ['Fisioterapia', 9000], ['Nutrição', 10000]], ['Dra. Marina Teles', 'Dr. Rafael Nunes']);
    const b = novoConv('Plano Exemplo', '999998', 0, 45, [['Único', 'percentual', 2000]],
      [['Clínica Geral', 11000], ['Nutrição', 9500]], ['Dra. Marina Teles', 'Lúcia Andrade']);

    const pac = db.prepare('SELECT id FROM paciente ORDER BY id LIMIT 6').all().map((p) => p.id);
    const cart = [[pac[0], a, 0, '0099000000000001'], [pac[1], a, 1, '0099000000000002'], [pac[2], b, 0, 'PEX-000003'],
      [pac[3], a, 0, '0099000000000004'], [pac[4], b, 0, 'PEX-000005']];
    for (const [p, c, pl, num] of cart) {
      if (p) db.prepare('INSERT INTO carteirinha (paciente_id, convenio_id, plano_id, numero, validade) VALUES (?, ?, ?, ?, ?)')
        .run(p, c.id, c.pls[pl], num, u.somarDias(hoje, 365));
    }
    if (!guias) return;
    // Consultas desses pacientes com profissional credenciado: uma a cada duas vira convênio.
    const consultas = db.prepare(`
      SELECT c.*, ca.convenio_id FROM consulta c JOIN carteirinha ca ON ca.paciente_id = c.paciente_id AND ca.ativo = 1
        JOIN profissional_convenio pc ON pc.profissional_id = c.profissional_id AND pc.convenio_id = ca.convenio_id
       WHERE c.status NOT IN ('cancelada','faltou') AND c.id NOT IN (SELECT consulta_id FROM cobranca) ORDER BY c.inicio`).all();
    consultas.forEach((c, i) => {
      if (i % 2) return;
      const prep = conv.prepararAtendimento(db, { pacienteId: c.paciente_id, profissionalId: c.profissional_id, especialidadeId: c.especialidade_id, convenioId: c.convenio_id, data: c.inicio.slice(0, 10) });
      // Quase todas autorizadas; algumas ficam sem número para aparecer nas pendências.
      conv.criarGuia(db, c.id, prep, recepcao, { numero_guia_operadora: i % 10 === 4 ? null : `AUT${String(100000 + c.id)}` });
    });
  });
  return true;
}

// Um lote de demonstração enviado e pago, com uma glosa; as guias mais recentes ficam prontas para o próximo lote.
function semearFaturamento(db) {
  const admin = db.prepare("SELECT * FROM usuario WHERE email = 'admin@jsb.local'").get();
  if (!admin || db.prepare('SELECT COUNT(*) AS n FROM lote').get().n > 0) return false;
  const conv = require('./convenios');
  const cv = db.prepare("SELECT id FROM convenio WHERE nome = 'Saúde Fictícia'").get();
  if (!cv || !db.prepare("SELECT 1 FROM v_guia WHERE convenio_id = ? AND situacao = 'pronta'").get(cv.id)) return false;
  const id = conv.criarLote(db, cv.id, admin);
  const l = conv.obterLote(db, id);
  for (const g of l.guias.slice(Math.ceil(l.guias.length / 2))) conv.removerDoLote(db, g.id);
  conv.enviarLote(db, id, admin, { protocolo: 'PROT-DEMO-0001' });
  const enviados = conv.obterLote(db, id).guias;
  const dados = { recebido_em: u.dataISO() };
  if (enviados.length > 1) {
    const g = enviados[0];
    dados[`pago_${g.id}`] = ((g.valor_centavos - 2000) / 100).toFixed(2).replace('.', ',');
    dados[`glosa_codigo_${g.id}`] = '1705';
    dados[`glosa_motivo_${g.id}`] = 'Exemplo: valor acima da tabela vigente';
  }
  conv.receberLote(db, id, admin, dados);
  return true;
}

// Documentos de demonstração: endereço da clínica e dos pacientes fictícios, favoritos e alguns documentos emitidos.
function semearDocumentos(db) {
  const marina = db.prepare("SELECT us.*, us.profissional_id FROM usuario us WHERE us.email = 'marina@jsb.local'").get();
  if (!marina || db.prepare('SELECT COUNT(*) AS n FROM documento').get().n > 0 || db.prepare('SELECT COUNT(*) AS n FROM favorito').get().n > 0) return false;
  const docs = require('./documentos');
  transacao(db, () => {
    db.prepare(`INSERT INTO clinica (id, razao_social) VALUES (1, 'JSB Clínicas (demonstração)') ON CONFLICT(id) DO NOTHING`).run();
    db.prepare(`UPDATE clinica SET endereco = COALESCE(endereco, 'Rua Exemplo Fictícia, 100 – Centro'), cidade = COALESCE(cidade, 'São Paulo/SP'),
                telefone = COALESCE(telefone, '(11) 4000-0000') WHERE id = 1`).run();
    db.prepare(`UPDATE paciente SET endereco = 'Rua Fictícia, ' || (id * 10) || ' – Bairro Demonstração, São Paulo/SP'
                WHERE endereco IS NULL AND observacoes LIKE 'Paciente fictício%'`).run();
    const fav = db.prepare('INSERT INTO favorito (profissional_id, medicamento, posologia, quantidade) VALUES (?, ?, ?, ?)');
    fav.run(marina.profissional_id, 'Paracetamol 750 mg, comprimido', '1 comprimido de 6 em 6 horas, se dor ou febre. Máximo 4 ao dia.', '1 caixa');
    fav.run(marina.profissional_id, 'Amoxicilina 500 mg, cápsula', '1 cápsula de 8 em 8 horas por 7 dias.', '21 cápsulas');
    fav.run(marina.profissional_id, 'Loratadina 10 mg, comprimido', '1 comprimido ao dia por 5 dias.', '5 comprimidos');
  });
  const consultas = db.prepare(`SELECT * FROM consulta WHERE profissional_id = ? AND status = 'finalizada' ORDER BY inicio DESC LIMIT 3`).all(marina.profissional_id);
  if (!consultas.length) return true;
  const [c1, c2, c3] = consultas;
  docs.emitir(db, marina, c1.paciente_id, 'receita_simples', {
    consulta_id: c1.id, medicamento: ['Paracetamol 750 mg, comprimido', 'Loratadina 10 mg, comprimido'],
    posologia: ['1 comprimido de 6 em 6 horas, se dor ou febre. Máximo 4 ao dia.', '1 comprimido ao dia por 5 dias.'],
    quantidade: ['1 caixa', '5 comprimidos'], orientacoes: 'Hidratação oral abundante. Retornar se febre persistir por mais de 3 dias.',
  }, 'seed');
  docs.emitir(db, marina, c1.paciente_id, 'atestado', { consulta_id: c1.id, dias: '2', inicio: c1.inicio.slice(0, 10) }, 'seed');
  if (c2) {
    docs.emitir(db, marina, c2.paciente_id, 'exames', { consulta_id: c2.id, exames: 'Hemograma completo\nGlicemia de jejum\nTSH e T4 livre', indicacao: 'Investigação de cansaço (exemplo fictício).' }, 'seed');
  }
  if (c3) {
    const id = docs.emitir(db, marina, c3.paciente_id, 'declaracao', { consulta_id: c3.id }, 'seed');
    docs.cancelar(db, marina, id, 'Exemplo: emitida para o paciente errado', 'seed');
  }
  return true;
}

// Lembretes: 7 pacientes fictícios autorizam o WhatsApp; lembretes simulados (nada é enviado) para as próximas consultas.
function semearLembretes(db) {
  const recepcao = db.prepare("SELECT id FROM usuario WHERE email = 'recepcao@jsb.local'").get();
  if (!recepcao || db.prepare('SELECT COUNT(*) AS n FROM mensagem_whatsapp').get().n > 0
      || db.prepare('SELECT COUNT(*) AS n FROM paciente WHERE whatsapp_autorizado = 1 OR whatsapp_revogado_em IS NOT NULL').get().n > 0) return false;
  const lemb = require('./lembretes');
  const agora = u.agora();
  const ids = transacao(db, () => {
    db.prepare(`UPDATE paciente SET whatsapp_autorizado = 1, whatsapp_autorizado_em = ?, whatsapp_autorizado_por = ?
                WHERE id IN (SELECT id FROM paciente WHERE observacoes LIKE 'Paciente fictício%' ORDER BY id LIMIT 7)`).run(agora, recepcao.id);
    const proximas = db.prepare(`SELECT c.* FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id
       WHERE c.status IN ('agendada','confirmada') AND pa.whatsapp_autorizado = 1 AND c.inicio > ? AND c.inicio <= ?
       ORDER BY c.inicio LIMIT 3`).all(agora, u.agora(new Date(Date.now() + 30 * 3600e3)));
    const ins = db.prepare(`INSERT INTO mensagem_whatsapp (consulta_id, paciente_id, consulta_inicio, telefone, status, wamid)
                            SELECT ?, ?, ?, ?, 'simulada', ? `);
    return proximas.map((c) => {
      const tel = db.prepare('SELECT telefone FROM paciente WHERE id = ?').get(c.paciente_id).telefone;
      return Number(ins.run(c.id, c.paciente_id, c.inicio, lemb.celularWhatsApp(tel), `simulado-seed-${c.id}`).lastInsertRowid);
    });
  });
  if (ids[0]) lemb.simularResposta(db, ids[0], 'confirmar'); // a consulta passa para confirmada
  if (ids[1]) lemb.simularResposta(db, ids[1], 'nao');       // fica para a recepção tratar
  return true;
}

module.exports = { semear, semearFinanceiro, semearConvenios, semearFaturamento, semearDocumentos, semearLembretes, SENHAS_DEMO };
