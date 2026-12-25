// Área do administrador: especialidades, profissionais, horários, usuários e log de acesso.
const u = require('../util');
const tiss = require('../tiss/xml');
const { exigirPerfil, hashSenha, PERFIS } = require('../auth');
const { transacao } = require('../db');

module.exports = (app, db) => {
  const admin = exigirPerfil('admin');

  // ---------- Especialidades ----------
  app.get('/especialidades', admin, async (req, res) => {
    const especialidades = (await db.prepare(`
      SELECT e.*, (SELECT COUNT(*) FROM profissional_especialidade pe WHERE pe.especialidade_id = e.id) AS profissionais,
             (SELECT nome FROM modelo_ficha m WHERE m.especialidade_id = e.id AND m.ativo = 1) AS modelo
        FROM especialidade e ORDER BY e.nome`).all());
    const editar = u.int(req.query.editar);
    res.render('especialidades', { titulo: 'Especialidades', ativo: 'especialidades', especialidades, editar });
  });

  app.post('/especialidades', admin, async (req, res) => {
    try {
      const nome = u.txt(req.body.nome, 100);
      if (!nome) throw new u.ErroNegocio('Informe o nome da especialidade.');
      const id = u.int(req.body.id);
      try {
        if (id) {
          (await db.prepare('UPDATE especialidade SET nome = ?, descricao = ?, ativo = ? WHERE id = ?')
            .run(nome, u.txt(req.body.descricao, 300), req.body.ativo === '1' ? 1 : 0, id));
        } else {
          (await db.prepare('INSERT INTO especialidade (nome, descricao) VALUES (?, ?)').run(nome, u.txt(req.body.descricao, 300)));
        }
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new u.ErroNegocio('Já existe uma especialidade com este nome.');
        throw e;
      }
      req.avisar(id ? 'Especialidade atualizada.' : 'Especialidade cadastrada.');
      res.redirect('/especialidades');
    } catch (e) {
      req.voltar(e, '/especialidades');
    }
  });

  // ---------- Profissionais ----------
  app.get('/profissionais', admin, async (req, res) => {
    const profissionais = (await db.prepare(`
      SELECT p.*, (SELECT string_agg(e.nome, ', ') FROM profissional_especialidade pe JOIN especialidade e ON e.id = pe.especialidade_id
                    WHERE pe.profissional_id = p.id) AS especialidades,
             (SELECT email FROM usuario us WHERE us.profissional_id = p.id AND us.ativo = 1 LIMIT 1) AS login
        FROM profissional p ORDER BY p.ativo DESC, p.nome`).all());
    res.render('profissionais/lista', { titulo: 'Profissionais', ativo: 'profissionais', profissionais });
  });

  async function formProf(res, prof) {
    const especialidades = (await db.prepare('SELECT * FROM especialidade WHERE ativo = 1 OR id IN (SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?) ORDER BY nome')
      .all(prof ? prof.id : 0));
    const marcadas = prof
      ? (await db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?').all(prof.id)).map((r) => r.especialidade_id)
      : [];
    const horarios = prof
      ? (await db.prepare(`SELECT h.*, un.nome AS unidade_nome FROM horario_atendimento h JOIN unidade un ON un.id = h.unidade_id
                            WHERE h.profissional_id = ? ORDER BY un.nome, h.dia_semana, h.hora_inicio`).all(prof.id))
      : [];
    const unidadesAtivas = await db.prepare('SELECT id, nome FROM unidade WHERE ativo = 1 ORDER BY nome').all();
    res.render('profissionais/form', {
      titulo: prof ? prof.nome : 'Novo profissional', ativo: 'profissionais', prof, especialidades, marcadas, horarios, unidadesAtivas, TISS: tiss,
    });
  }

  app.get('/profissionais/novo', admin, async (req, res) => (await formProf(res, null)));

  app.get('/profissionais/:id', admin, async (req, res) => {
    const prof = (await db.prepare('SELECT * FROM profissional WHERE id = ?').get(u.int(req.params.id)));
    if (!prof) throw new u.ErroNegocio('Profissional não encontrado.', 404);
    (await formProf(res, prof));
  });

  app.post('/profissionais', admin, async (req, res) => {
    const id = u.int(req.body.id);
    try {
      const b = req.body;
      const nome = u.txt(b.nome, 150);
      if (!nome) throw new u.ErroNegocio('Informe o nome do profissional.');
      const duracao = u.int(b.duracao_consulta) || 30;
      if (duracao < 5 || duracao > 480) throw new u.ErroNegocio('Duração da consulta deve estar entre 5 e 480 minutos.');
      const especs = [].concat(b.especialidades || []).map(u.int).filter(Boolean);
      const conselho = tiss.CONSELHOS[b.conselho_tiss] ? b.conselho_tiss : null;
      const ufConselho = Object.values(tiss.UFS).includes(b.uf_conselho) ? b.uf_conselho : null;
      const numConselho = u.txt(b.numero_conselho, 15);
      const cbos = u.txt(b.cbos, 6);
      if (cbos && !/^\d{6}$/.test(cbos)) throw new u.ErroNegocio('O CBO tem 6 dígitos (ex.: 225125 para médico clínico).');
      if (!especs.length) throw new u.ErroNegocio('Selecione ao menos uma especialidade.');

      const novoId = (await transacao(db, async () => {
        let pid = id;
        const campos = [nome, u.txt(b.registro, 50), u.txt(b.telefone, 30), u.txt(b.email, 150), duracao, conselho, numConselho, ufConselho, cbos];
        if (pid) {
          (await db.prepare(`UPDATE profissional SET nome = ?, registro = ?, telefone = ?, email = ?, duracao_consulta = ?,
                        conselho_tiss = ?, numero_conselho = ?, uf_conselho = ?, cbos = ?, ativo = ? WHERE id = ?`)
            .run(...campos, b.ativo === '1' ? 1 : 0, pid));
        } else {
          pid = Number((await db.prepare(`INSERT INTO profissional (nome, registro, telefone, email, duracao_consulta, conselho_tiss, numero_conselho, uf_conselho, cbos)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...campos)).lastInsertRowid);
        }
        (await db.prepare('DELETE FROM profissional_especialidade WHERE profissional_id = ?').run(pid));
        const ins = db.prepare('INSERT INTO profissional_especialidade (profissional_id, especialidade_id) VALUES (?, ?)');
        for (const e of new Set(especs)) (await ins.run(pid, e));
        return pid;
      }));
      req.avisar(id ? 'Profissional atualizado.' : 'Profissional cadastrado. Agora defina os horários de atendimento.');
      res.redirect(`/profissionais/${novoId}`);
    } catch (e) {
      req.voltar(e, id ? `/profissionais/${id}` : '/profissionais/novo');
    }
  });

  app.post('/profissionais/:id/horarios', admin, async (req, res) => {
    const pid = u.int(req.params.id);
    try {
      const dias = [].concat(req.body.dias || []).map(u.int).filter((d) => d !== null && d >= 0 && d <= 6);
      const { hora_inicio: hi, hora_fim: hf } = req.body;
      if (!dias.length) throw new u.ErroNegocio('Selecione ao menos um dia da semana.');
      if (!u.horaValida(hi) || !u.horaValida(hf) || hi >= hf) throw new u.ErroNegocio('Informe um intervalo de horário válido.');
      const unidade = await db.prepare('SELECT id FROM unidade WHERE id = ? AND ativo = 1').get(u.int(req.body.unidade_id));
      if (!unidade) throw new u.ErroNegocio('Selecione a unidade do atendimento.');
      (await transacao(db, async () => {
        for (const d of dias) {
          // O profissional não pode estar em duas unidades ao mesmo tempo.
          const sobrepoe = (await db.prepare(`SELECT un.nome FROM horario_atendimento h JOIN unidade un ON un.id = h.unidade_id
               WHERE h.profissional_id = ? AND h.dia_semana = ? AND h.hora_inicio < ? AND ? < h.hora_fim`).get(pid, d, hf, hi));
          if (sobrepoe) throw new u.ErroNegocio(`Já existe horário que se sobrepõe a este na ${u.DIAS[d].toLowerCase()} (unidade ${sobrepoe.nome}).`);
          (await db.prepare('INSERT INTO horario_atendimento (profissional_id, unidade_id, dia_semana, hora_inicio, hora_fim) VALUES (?, ?, ?, ?, ?)').run(pid, unidade.id, d, hi, hf));
        }
      }));
      req.avisar('Horário de atendimento adicionado.');
    } catch (e) {
      if (!(e instanceof u.ErroNegocio)) throw e;
      req.avisar(e.message, 'erro');
    }
    res.redirect(`/profissionais/${pid}#horarios`);
  });

  app.post('/profissionais/:id/horarios/:hid/remover', admin, async (req, res) => {
    const pid = u.int(req.params.id);
    (await db.prepare('DELETE FROM horario_atendimento WHERE id = ? AND profissional_id = ?').run(u.int(req.params.hid), pid));
    req.avisar('Horário removido. Consultas já marcadas foram mantidas.');
    res.redirect(`/profissionais/${pid}#horarios`);
  });

  // ---------- Usuários ----------
  app.get('/usuarios', admin, async (req, res) => {
    const usuarios = (await db.prepare(`SELECT us.*, p.nome AS profissional_nome FROM usuario us
                                 LEFT JOIN profissional p ON p.id = us.profissional_id ORDER BY us.ativo DESC, us.nome`).all());
    res.render('usuarios/lista', { titulo: 'Usuários', ativo: 'usuarios', usuarios });
  });

  async function formUsuario(res, usuarioEd) {
    const profissionais = (await db.prepare('SELECT id, nome FROM profissional WHERE ativo = 1 ORDER BY nome').all());
    const unidadesAtivas = await db.prepare('SELECT id, nome FROM unidade WHERE ativo = 1 ORDER BY nome').all();
    const unidadesMarcadas = usuarioEd
      ? (await db.prepare('SELECT unidade_id FROM usuario_unidade WHERE usuario_id = ?').all(usuarioEd.id)).map((r) => r.unidade_id) : [];
    res.render('usuarios/form', { titulo: usuarioEd ? 'Editar usuário' : 'Novo usuário', ativo: 'usuarios', ed: usuarioEd, profissionais, unidadesAtivas, unidadesMarcadas });
  }

  app.get('/usuarios/novo', admin, async (req, res) => (await formUsuario(res, null)));
  app.get('/usuarios/:id', admin, async (req, res) => {
    const ed = (await db.prepare('SELECT * FROM usuario WHERE id = ?').get(u.int(req.params.id)));
    if (!ed) throw new u.ErroNegocio('Usuário não encontrado.', 404);
    (await formUsuario(res, ed));
  });

  app.post('/usuarios', admin, async (req, res) => {
    const id = u.int(req.body.id);
    try {
      const b = req.body;
      const nome = u.txt(b.nome, 150);
      const email = u.txt(b.email, 150);
      const perfil = b.perfil;
      if (!nome) throw new u.ErroNegocio('Informe o nome.');
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new u.ErroNegocio('Informe um e-mail válido.');
      if (!PERFIS[perfil]) throw new u.ErroNegocio('Selecione o perfil de acesso.');
      const profissionalId = perfil === 'profissional' ? u.int(b.profissional_id) : null;
      if (perfil === 'profissional' && !profissionalId) throw new u.ErroNegocio('Vincule o usuário a um profissional.');
      const senha = String(b.senha || '');
      if ((!id || senha) && senha.length < 8) throw new u.ErroNegocio('A senha deve ter pelo menos 8 caracteres.');
      const ativo = id ? (b.ativo === '1' ? 1 : 0) : 1;
      if (id === req.usuario.id && (perfil !== 'admin' || !ativo)) {
        throw new u.ErroNegocio('Você não pode remover o próprio acesso de administrador.');
      }
      // Recepção trabalha nas unidades marcadas; administrador e profissional veem todas.
      const validas = new Set((await db.prepare('SELECT id FROM unidade WHERE ativo = 1').all()).map((r) => r.id));
      const unidadesSel = [...new Set([].concat(b.unidades || []).map(u.int))].filter((x) => validas.has(x));
      if (perfil === 'recepcao' && !unidadesSel.length) throw new u.ErroNegocio('Marque ao menos uma unidade para a recepção.');
      try {
        await transacao(db, async () => {
          let uid = id;
          if (id) {
            const r = await db.prepare('UPDATE usuario SET nome = ?, email = ?, perfil = ?, profissional_id = ?, ativo = ? WHERE id = ?')
              .run(nome, email, perfil, profissionalId, ativo, id);
            if (!r.changes) throw new u.ErroNegocio('Usuário não encontrado.', 404);
            if (senha) (await db.prepare('UPDATE usuario SET senha_hash = ? WHERE id = ?').run(hashSenha(senha), id));
          } else {
            uid = (await db.prepare('INSERT INTO usuario (nome, email, senha_hash, perfil, profissional_id) VALUES (?, ?, ?, ?, ?)')
              .run(nome, email, hashSenha(senha), perfil, profissionalId)).lastInsertRowid;
          }
          await db.prepare('DELETE FROM usuario_unidade WHERE usuario_id = ?').run(uid);
          if (perfil === 'recepcao') {
            for (const un of unidadesSel) await db.prepare('INSERT INTO usuario_unidade (usuario_id, unidade_id) VALUES (?, ?)').run(uid, un);
          }
        });
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new u.ErroNegocio('Este e-mail já é usado por outro usuário (o login vale para todo o sistema).');
        throw e;
      }
      req.avisar(id ? 'Usuário atualizado.' : 'Usuário criado.');
      res.redirect('/usuarios');
    } catch (e) {
      req.voltar(e, id ? `/usuarios/${id}` : '/usuarios/novo');
    }
  });

  // ---------- Log de acesso ao prontuário ----------
  app.get('/logs', admin, async (req, res) => {
    const de = u.dataValida(req.query.de) ? req.query.de : u.somarDias(u.dataISO(), -7);
    const ate = u.dataValida(req.query.ate) ? req.query.ate : u.dataISO();
    const acao = u.txt(req.query.acao, 20);
    const params = [`${de} 00:00`, `${u.somarDias(ate, 1)} 00:00`];
    let extra = '';
    if (acao) { extra = 'AND l.acao = ?'; params.push(acao); }
    const logs = (await db.prepare(`
      SELECT l.*, us.nome AS usuario_nome, us.perfil, pa.nome AS paciente_nome
        FROM log_acesso l LEFT JOIN usuario us ON us.id = l.usuario_id LEFT JOIN paciente pa ON pa.id = l.paciente_id
       WHERE l.data_hora >= ? AND l.data_hora < ? ${extra}
       ORDER BY l.id DESC LIMIT 500`).all(...params));
    res.render('logs', { titulo: 'Log de acesso ao prontuário', ativo: 'logs', logs, de, ate, acao: acao || '' });
  });
};
