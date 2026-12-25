// Agenda por profissional e ações sobre consultas.
const u = require('../util');
const agenda = require('../agenda');
const conv = require('../convenios');
const tiss = require('../tiss/xml');
const { exigirPerfil } = require('../auth');

// Só aceita retorno para caminhos internos.
const destino = (v, padrao) => (typeof v === 'string' && /^\/[a-z]/i.test(v) && !v.startsWith('//') ? v : padrao);

module.exports = (app, db) => {
  const todos = exigirPerfil('admin', 'recepcao', 'profissional');
  const gestao = exigirPerfil('admin', 'recepcao');

  app.get('/agenda', todos, async (req, res) => {
    const us = req.usuario;
    const data = u.dataValida(req.query.data) ? req.query.data : u.dataISO();
    const profissionais = (await db.prepare('SELECT id, nome, duracao_consulta FROM profissional WHERE ativo = 1 ORDER BY nome').all());
    let profId = us.perfil === 'profissional' ? us.profissional_id : u.int(req.query.profissional);
    if (!profissionais.some((p) => p.id === profId)) profId = profissionais[0] ? profissionais[0].id : null;
    const prof = profissionais.find((p) => p.id === profId) || null;

    // Grade da unidade escolhida; o profissional vê as consultas do dia em todas as unidades.
    const unidadeId = req.unidade ? req.unidade.id : null;
    const grade = profId && unidadeId ? (await agenda.gradeDoDia(db, profId, data, unidadeId)) : [];
    const consultas = profId ? (await agenda.consultasDoDia(db, profId, data, us.perfil === 'profissional' ? null : unidadeId)).map((c) => ({ ...c, acoes: agenda.proximosStatus(c, us) })) : [];
    const especialidades = profId ? (await db.prepare(`
      SELECT e.id, e.nome, pc.valor_centavos AS preco FROM especialidade e JOIN profissional_especialidade pe ON pe.especialidade_id = e.id
        LEFT JOIN preco pc ON pc.profissional_id = pe.profissional_id AND pc.especialidade_id = e.id
       WHERE pe.profissional_id = ? ORDER BY e.nome`).all(profId)) : [];
    // Não carrega todos os pacientes: só o escolhido e, sem JavaScript, o resultado da busca (?pq=).
    let pacientes = [];
    if (us.perfil !== 'profissional') {
      const escolhido = u.int((res.locals.form || {}).paciente_id) || u.int(req.query.paciente);
      const pq = u.txt(req.query.pq, 100);
      if (pq) pacientes = await db.prepare('SELECT id, nome, cpf FROM paciente WHERE nome ILIKE ? ORDER BY nome LIMIT 50').all(u.like(pq));
      if (escolhido && !pacientes.some((p) => p.id === escolhido)) {
        const p = await db.prepare('SELECT id, nome, cpf FROM paciente WHERE id = ?').get(escolhido);
        if (p) pacientes.unshift(p);
      }
    }
    const convenios = profId && us.perfil !== 'profissional' ? (await conv.conveniosDoProfissional(db, profId)) : [];

    res.render('agenda', {
      titulo: 'Agenda', ativo: 'agenda', data, prof, profissionais, grade, consultas, especialidades, pacientes, convenios,
      anterior: u.somarDias(data, -1), seguinte: u.somarDias(data, 1), hoje: u.dataISO(),
      diaSemana: u.DIAS[u.paraDate(data).getDay()], horaSel: u.horaValida(req.query.hora) ? req.query.hora : '',
      pacienteSel: u.int(req.query.paciente),
    });
  });

  app.post('/consultas', gestao, async (req, res) => {
    const volta = `/agenda?data=${encodeURIComponent(req.body.data || '')}&profissional=${u.int(req.body.profissional_id) || ''}`;
    try {
      (await agenda.agendar(db, req.body, req.usuario, req.unidade && req.unidade.id));
      req.avisar(`Consulta agendada para ${u.formatarData(`${req.body.data} ${req.body.hora}`)}.`);
      res.redirect(volta);
    } catch (e) {
      req.voltar(e, volta);
    }
  });

  async function carregar(req) {
    const c = (await db.prepare(`
      SELECT c.*, un.nome AS unidade_nome, pa.nome AS paciente_nome, pa.telefone AS paciente_telefone, pa.whatsapp_autorizado, pr.nome AS profissional_nome,
             e.nome AS especialidade_nome, us.nome AS criado_por_nome
        FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id
        JOIN unidade un ON un.id = c.unidade_id
        JOIN profissional pr ON pr.id = c.profissional_id
        LEFT JOIN especialidade e ON e.id = c.especialidade_id
        LEFT JOIN usuario us ON us.id = c.criado_por
       WHERE c.id = ?`).get(u.int(req.params.id)));
    if (!c) throw new u.ErroNegocio('Consulta não encontrada.', 404);
    if (req.usuario.perfil === 'profissional' && c.profissional_id !== req.usuario.profissional_id) {
      throw new u.ErroNegocio('Esta consulta não é da sua agenda.', 403);
    }
    if (req.usuario.perfil === 'recepcao' && !req.unidades.some((un) => un.id === c.unidade_id)) {
      throw new u.ErroNegocio('Esta consulta é de uma unidade em que você não atende.', 403);
    }
    return c;
  }

  app.get('/consultas/:id', todos, async (req, res) => {
    const c = (await carregar(req));
    const temRegistro = (await db.prepare('SELECT 1 FROM prontuario WHERE consulta_id = ? LIMIT 1').get(c.id));
    const cobranca = req.usuario.perfil === 'profissional' ? null : (await require('../financeiro').cobrancaDaConsulta(db, c.id));
    const guia = req.usuario.perfil === 'profissional' ? null : (await conv.guiaDaConsulta(db, c.id));
    res.render('consulta', {
      titulo: 'Consulta', ativo: 'agenda', c, acoes: agenda.proximosStatus(c, req.usuario), temRegistro: !!temRegistro, cobranca, guia,
      SITUACOES: require('../financeiro').SITUACOES, SITUACOES_GUIA: conv.SITUACOES_GUIA,
      TIPOS: tiss.TIPOS_CONSULTA, AUSENCIA: tiss.AUSENCIA_COD_VALIDACAO,
      mensagens: req.usuario.perfil === 'profissional' ? [] : (await db.prepare('SELECT * FROM mensagem_whatsapp WHERE consulta_id = ? ORDER BY id DESC').all(c.id)),
      WPP: require('../lembretes'),
    });
  });

  app.post('/consultas/:id/status', todos, async (req, res) => {
    const c = (await carregar(req));
    const volta = destino(req.body.voltar, `/consultas/${c.id}`);
    try {
      (await agenda.mudarStatus(db, c.id, req.body.status, req.usuario));
      req.avisar(`Consulta de ${c.paciente_nome}: ${agenda.ROTULO_STATUS[req.body.status]}.`);
      const g = (await conv.guiaDaConsulta(db, c.id));
      if (req.body.status === 'em_atendimento' && g && g.exige_autorizacao && !g.numero_guia_operadora && req.usuario.perfil !== 'profissional') {
        req.avisar(`Atendimento iniciado, mas o ${g.convenio_nome} exige autorização e a guia ainda não tem o número da operadora. Registre na consulta.`, 'alerta');
      }
      // Ao iniciar o atendimento, o profissional vai direto para o registro no prontuário.
      if (req.body.status === 'em_atendimento' && req.usuario.perfil === 'profissional') {
        return res.redirect(`/prontuario/novo?paciente=${c.paciente_id}&consulta=${c.id}`);
      }
      res.redirect(volta);
    } catch (e) {
      req.voltar(e, volta);
    }
  });

  app.post('/consultas/:id/remarcar', gestao, async (req, res) => {
    const c = (await carregar(req));
    try {
      (await agenda.remarcar(db, c.id, req.body, req.usuario));
      req.avisar(`Consulta remarcada para ${u.formatarData(`${req.body.data} ${req.body.hora}`)}.`);
      res.redirect(`/consultas/${c.id}`);
    } catch (e) {
      req.voltar(e, `/consultas/${c.id}`);
    }
  });
};
