// Prontuário eletrônico: só o perfil profissional, sempre com registro em log_acesso.
const u = require('../util');
const pront = require('../prontuario');
const { exigirPerfil } = require('../auth');

module.exports = (app, db) => {
  const prof = exigirPerfil('profissional');

  async function paciente(id) {
    const p = (await db.prepare('SELECT * FROM paciente WHERE id = ?').get(id));
    if (!p) throw new u.ErroNegocio('Paciente não encontrado.', 404);
    return p;
  }

  app.get('/pacientes/:id/prontuario', prof, async (req, res) => {
    const p = (await paciente(u.int(req.params.id)));
    (await pront.exigirAcesso(db, req.usuario, p.id, req.ip));
    const registros = (await pront.listarRegistros(db, p.id));
    for (const r of registros) r.respostas = (await db.prepare('SELECT * FROM resposta_ficha WHERE prontuario_id = ?').all(r.id));
    (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: p.id, acao: 'visualizar', detalhe: `lista (${registros.length} registros)`, ip: req.ip }));
    // Todas as alergias distintas já registradas (da mais recente para a mais antiga), para não esconder nenhuma.
    const alergias = [];
    for (const r of registros) {
      if (r.alergias && !alergias.some((a) => a.texto.toLowerCase() === r.alergias.toLowerCase())) {
        alergias.push({ texto: r.alergias, data: r.consulta_inicio || r.criado_em, profissional: r.profissional_nome });
      }
    }
    const emAtendimento = (await db.prepare(`
      SELECT id, inicio FROM consulta WHERE paciente_id = ? AND profissional_id = ? AND status = 'em_atendimento'
       ORDER BY inicio DESC LIMIT 1`).get(p.id, req.usuario.profissional_id));
    res.render('prontuario/lista', {
      titulo: `Prontuário · ${p.nome}`, ativo: 'pacientes', p, registros, alergias, emAtendimento,
      meuProf: req.usuario.profissional_id,
    });
  });

  async function especialidadesDoProf(profId) {
    return (await db.prepare(`SELECT e.id, e.nome FROM especialidade e JOIN profissional_especialidade pe ON pe.especialidade_id = e.id
                        WHERE pe.profissional_id = ? ORDER BY e.nome`).all(profId));
  }

  app.get('/prontuario/novo', prof, async (req, res) => {
    const p = (await paciente(u.int(req.query.paciente)));
    (await pront.exigirAcesso(db, req.usuario, p.id, req.ip));
    const consulta = u.int(req.query.consulta)
      ? (await db.prepare('SELECT * FROM consulta WHERE id = ? AND paciente_id = ? AND profissional_id = ?')
        .get(u.int(req.query.consulta), p.id, req.usuario.profissional_id))
      : null;
    const especialidades = (await especialidadesDoProf(req.usuario.profissional_id));
    const form = res.locals.form || {};
    const espId = u.int(form.especialidade_id) || u.int(req.query.especialidade) || (consulta && consulta.especialidade_id) || (especialidades[0] && especialidades[0].id);
    const modelo = (await pront.modeloAtivo(db, espId));
    // Alergias já registradas aparecem como referência (não são copiadas automaticamente).
    const alergiasConhecidas = [...new Set((await pront.listarRegistros(db, p.id)).map((r) => r.alergias).filter(Boolean))];
    (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: p.id, acao: 'visualizar', detalhe: 'formulário de novo registro', ip: req.ip }));
    res.render('prontuario/form', {
      titulo: 'Novo registro', ativo: 'pacientes', p, consulta, especialidades, espId, modelo,
      campos: modelo ? modelo.campos : [], registro: {}, respostas: {}, alergiasConhecidas,
      acao: `/pacientes/${p.id}/prontuario`, correcao: false,
    });
  });

  app.post('/pacientes/:id/prontuario', prof, async (req, res) => {
    const pid = u.int(req.params.id);
    (await paciente(pid));
    try {
      const id = (await pront.criar(db, req.usuario, pid, req.body, req.ip));
      // Registro feito durante o atendimento finaliza a consulta, se solicitado.
      const cid = u.int(req.body.consulta_id);
      if (cid && req.body.finalizar === '1') {
        (await db.prepare(`UPDATE consulta SET status = 'finalizada', atualizado_em = agora()
                     WHERE id = ? AND profissional_id = ? AND status = 'em_atendimento'`).run(cid, req.usuario.profissional_id));
      }
      req.avisar('Registro salvo no prontuário.');
      res.redirect(`/prontuario/${id}`);
    } catch (e) {
      const q = new URLSearchParams({ paciente: pid, consulta: req.body.consulta_id || '', especialidade: req.body.especialidade_id || '' });
      req.voltar(e, `/prontuario/novo?${q}`);
    }
  });

  async function versao(req) {
    const r = (await pront.obterVersao(db, u.int(req.params.id)));
    if (!r) throw new u.ErroNegocio('Registro não encontrado.', 404);
    (await pront.exigirAcesso(db, req.usuario, r.paciente_id, req.ip, r.id));
    return r;
  }

  app.get('/prontuario/:id', prof, async (req, res) => {
    const r = (await versao(req));
    (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: r.paciente_id, prontuarioId: r.id, acao: 'visualizar', ip: req.ip }));
    res.render('prontuario/ver', { titulo: 'Registro do prontuário', ativo: 'pacientes', r, p: (await paciente(r.paciente_id)), meuProf: req.usuario.profissional_id });
  });

  app.get('/prontuario/:id/historico', prof, async (req, res) => {
    const r = (await versao(req));
    const versoes = (await pront.historico(db, r.grupo));
    (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: r.paciente_id, prontuarioId: r.id, acao: 'historico', detalhe: `${versoes.length} versões`, ip: req.ip }));
    res.render('prontuario/historico', { titulo: 'Histórico de versões', ativo: 'pacientes', r, versoes, p: (await paciente(r.paciente_id)) });
  });

  app.get('/prontuario/:id/corrigir', prof, async (req, res) => {
    const r = (await versao(req));
    if (r.profissional_id !== req.usuario.profissional_id) throw new u.ErroNegocio('Somente o profissional autor pode corrigir este registro.', 403);
    if (!r.ultima) throw new u.ErroNegocio('Este registro já foi corrigido. Abra a versão mais recente.', 409);
    (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: r.paciente_id, prontuarioId: r.id, acao: 'visualizar', detalhe: 'formulário de correção', ip: req.ip }));
    const respostas = Object.fromEntries(r.respostas.map((x) => [x.campo_ficha_id, x.valor]));
    res.render('prontuario/form', {
      titulo: 'Corrigir registro', ativo: 'pacientes', p: (await paciente(r.paciente_id)), consulta: null, especialidades: [],
      espId: r.especialidade_id, modelo: null, campos: (await pront.camposParaCorrecao(db, r)), registro: r, respostas,
      acao: `/prontuario/${r.id}/corrigir`, correcao: true, alergiasConhecidas: [],
    });
  });

  app.post('/prontuario/:id/corrigir', prof, async (req, res) => {
    const vid = u.int(req.params.id);
    try {
      const id = (await pront.corrigir(db, req.usuario, vid, req.body, req.ip));
      req.avisar('Correção salva como nova versão. A versão anterior foi preservada.');
      res.redirect(`/prontuario/${id}`);
    } catch (e) {
      req.voltar(e, `/prontuario/${vid}/corrigir`);
    }
  });
};
