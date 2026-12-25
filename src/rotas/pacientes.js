// Cadastro de pacientes (admin e recepção). Profissional consulta só os seus pacientes.
const u = require('../util');
const conv = require('../convenios');
const { exigirPerfil } = require('../auth');
const { podeAcessar } = require('../prontuario');

function lerPaciente(b) {
  const p = {
    nome: u.txt(b.nome, 150),
    cpf: u.txt(b.cpf, 20),
    data_nascimento: u.txt(b.data_nascimento, 10),
    sexo: u.txt(b.sexo, 20),
    telefone: u.txt(b.telefone, 30),
    email: u.txt(b.email, 150),
    endereco: u.txt(b.endereco, 300),
    observacoes: u.txt(b.observacoes, 1000),
  };
  if (!p.nome || p.nome.length < 3) throw new u.ErroNegocio('Informe o nome completo do paciente.');
  if (p.cpf) {
    const dig = p.cpf.replace(/\D/g, '');
    if (dig.length !== 11) throw new u.ErroNegocio('CPF deve ter 11 dígitos.');
    p.cpf = `${dig.slice(0, 3)}.${dig.slice(3, 6)}.${dig.slice(6, 9)}-${dig.slice(9)}`;
  }
  if (p.data_nascimento && (!u.dataValida(p.data_nascimento) || p.data_nascimento > u.dataISO())) {
    throw new u.ErroNegocio('Data de nascimento inválida.');
  }
  if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) throw new u.ErroNegocio('E-mail inválido.');
  return p;
}

// Autorização (LGPD) para lembretes por WhatsApp: guarda quando e por quem foi dada ou retirada.
async function gravarAutorizacaoWhatsApp(db, id, marcado, usuario) {
  const atual = (await db.prepare('SELECT whatsapp_autorizado FROM paciente WHERE id = ?').get(id));
  if (!atual || Boolean(atual.whatsapp_autorizado) === marcado) return;
  if (marcado) {
    (await db.prepare(`UPDATE paciente SET whatsapp_autorizado = 1, whatsapp_autorizado_em = ?, whatsapp_autorizado_por = ?, whatsapp_revogado_em = NULL
                 WHERE id = ?`).run(u.agora(), usuario.id, id));
  } else {
    (await db.prepare('UPDATE paciente SET whatsapp_autorizado = 0, whatsapp_revogado_em = ? WHERE id = ?').run(u.agora(), id));
  }
}

function erroUnico(e) {
  if (String(e.message).includes('UNIQUE') && String(e.message).includes('cpf')) {
    return new u.ErroNegocio('Já existe paciente com este CPF.');
  }
  return e;
}

module.exports = (app, db) => {
  const gestao = exigirPerfil('admin', 'recepcao');

  app.get('/pacientes', exigirPerfil('admin', 'recepcao', 'profissional'), async (req, res) => {
    const q = u.txt(req.query.q, 100);
    const params = [];
    let where = 'WHERE 1=1';
    if (q) {
      where += ' AND (p.nome ILIKE ? OR p.cpf LIKE ? OR p.telefone LIKE ?)';
      params.push(u.like(q), u.like(q), u.like(q));
    }
    if (req.usuario.perfil === 'profissional') {
      where += " AND EXISTS (SELECT 1 FROM consulta c WHERE c.paciente_id = p.id AND c.profissional_id = ? AND c.status <> 'cancelada')";
      params.push(req.usuario.profissional_id);
    }
    const pacientes = (await db.prepare(`
      SELECT p.*, (SELECT MIN(c.inicio) FROM consulta c WHERE c.paciente_id = p.id AND c.inicio >= ?
                     AND c.status IN ('agendada','confirmada')) AS proxima
        FROM paciente p ${where} ORDER BY p.nome LIMIT 200`).all(u.agora(), ...params));
    res.render('pacientes/lista', { titulo: 'Pacientes', ativo: 'pacientes', pacientes, q: q || '' });
  });

  // Busca para o agendamento (nome, CPF ou telefone): no máximo 20 resultados, sem carregar a lista inteira.
  app.get('/pacientes/busca', gestao, async (req, res) => {
    const q = u.txt(req.query.q, 100);
    res.set('Cache-Control', 'no-store');
    if (!q || q.length < 2) return res.json([]);
    const digitos = q.replace(/\D/g, '');
    const lista = await db.prepare(`SELECT id, nome, cpf FROM paciente
       WHERE nome ILIKE ? OR (? <> '' AND (cpf LIKE ? OR regexp_replace(COALESCE(telefone, ''), '\\D', '', 'g') LIKE ?))
       ORDER BY nome LIMIT 20`).all(u.like(q), digitos, `${digitos}%`, `%${digitos}%`);
    res.json(lista);
  });

  app.get('/pacientes/novo', gestao, (req, res) => {
    res.render('pacientes/form', { titulo: 'Novo paciente', ativo: 'pacientes', paciente: null });
  });

  app.post('/pacientes', gestao, async (req, res) => {
    try {
      const p = lerPaciente(req.body);
      let r;
      try {
        r = (await db.prepare(`INSERT INTO paciente (nome, cpf, data_nascimento, sexo, telefone, email, endereco, observacoes)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(p.nome, p.cpf, p.data_nascimento, p.sexo, p.telefone, p.email, p.endereco, p.observacoes));
      } catch (e) { throw erroUnico(e); }
      (await gravarAutorizacaoWhatsApp(db, Number(r.lastInsertRowid), req.body.whatsapp_autorizado === '1', req.usuario));
      req.avisar('Paciente cadastrado.');
      res.redirect(`/pacientes/${r.lastInsertRowid}`);
    } catch (e) {
      req.voltar(e, '/pacientes/novo');
    }
  });

  app.get('/pacientes/:id', exigirPerfil('admin', 'recepcao', 'profissional'), async (req, res) => {
    const id = u.int(req.params.id);
    const paciente = (await db.prepare(`SELECT p.*, us.nome AS whatsapp_autorizado_por_nome FROM paciente p
                                   LEFT JOIN usuario us ON us.id = p.whatsapp_autorizado_por WHERE p.id = ?`).get(id));
    if (!paciente) throw new u.ErroNegocio('Paciente não encontrado.', 404);
    const ehProf = req.usuario.perfil === 'profissional';
    if (ehProf && !(await podeAcessar(db, req.usuario, id))) throw new u.ErroNegocio('Este paciente não está na sua agenda.', 403);

    const consultas = (await db.prepare(`
      SELECT c.*, pr.nome AS profissional_nome, e.nome AS especialidade_nome
        FROM consulta c JOIN profissional pr ON pr.id = c.profissional_id
        LEFT JOIN especialidade e ON e.id = c.especialidade_id
       WHERE c.paciente_id = ? ${ehProf ? 'AND c.profissional_id = ?' : ''}
       ORDER BY c.inicio DESC LIMIT 50`).all(id, ...(ehProf ? [req.usuario.profissional_id] : [])));
    const carteirinhas = ehProf ? [] : (await conv.carteirinhasDoPaciente(db, id, { todas: true }));
    const planos = ehProf ? [] : (await db.prepare(`SELECT pl.id, pl.nome, cv.nome AS convenio_nome FROM plano pl JOIN convenio cv ON cv.id = pl.convenio_id
                                              WHERE pl.ativo = 1 AND cv.ativo = 1 ORDER BY cv.nome, pl.nome`).all());
    const documentos = ehProf ? [] : (await require('../documentos').listarDoPaciente(db, id));
    res.render('pacientes/ver', { titulo: paciente.nome, ativo: 'pacientes', paciente, consultas, ehProf, carteirinhas, planos, documentos,
      TIPOS_DOC: require('../documentos').TIPOS, hoje: u.dataISO(), celularWpp: require('../lembretes').celularWhatsApp(paciente.telefone) });
  });

  app.get('/pacientes/:id/editar', gestao, async (req, res) => {
    const paciente = (await db.prepare('SELECT * FROM paciente WHERE id = ?').get(u.int(req.params.id)));
    if (!paciente) throw new u.ErroNegocio('Paciente não encontrado.', 404);
    res.render('pacientes/form', { titulo: 'Editar paciente', ativo: 'pacientes', paciente });
  });

  app.post('/pacientes/:id', gestao, async (req, res) => {
    const id = u.int(req.params.id);
    try {
      const p = lerPaciente(req.body);
      try {
        (await db.prepare(`UPDATE paciente SET nome = ?, cpf = ?, data_nascimento = ?, sexo = ?, telefone = ?, email = ?,
                    endereco = ?, observacoes = ? WHERE id = ?`)
          .run(p.nome, p.cpf, p.data_nascimento, p.sexo, p.telefone, p.email, p.endereco, p.observacoes, id));
      } catch (e) { throw erroUnico(e); }
      (await gravarAutorizacaoWhatsApp(db, id, req.body.whatsapp_autorizado === '1', req.usuario));
      req.avisar('Dados do paciente atualizados.');
      res.redirect(`/pacientes/${id}`);
    } catch (e) {
      req.voltar(e, `/pacientes/${id}/editar`);
    }
  });
};
