// Unidades da empresa (filiais): identificação usada nas guias TISS, nos documentos e nos lembretes.
const u = require('../util');
const { exigirPerfil } = require('../auth');

module.exports = (app, db) => {
  const admin = exigirPerfil('admin');

  app.get('/unidades', admin, async (req, res) => {
    const unidades = await db.prepare(`
      SELECT un.*, (SELECT COUNT(*) FROM horario_atendimento h WHERE h.unidade_id = un.id) AS horarios,
             (SELECT COUNT(*) FROM usuario_unidade uu WHERE uu.unidade_id = un.id) AS recepcionistas
        FROM unidade un ORDER BY un.ativo DESC, un.nome`).all();
    res.render('unidades/lista', { titulo: 'Unidades', ativo: 'unidades', unidades });
  });

  app.get('/unidades/nova', admin, (req, res) => res.render('unidades/form', { titulo: 'Nova unidade', ativo: 'unidades', ed: null }));

  app.get('/unidades/:id', admin, async (req, res) => {
    const ed = await db.prepare('SELECT * FROM unidade WHERE id = ?').get(u.int(req.params.id));
    if (!ed) throw new u.ErroNegocio('Unidade não encontrada.', 404);
    res.render('unidades/form', { titulo: ed.nome, ativo: 'unidades', ed });
  });

  app.post('/unidades', admin, async (req, res) => {
    const id = u.int(req.body.id);
    try {
      const b = req.body;
      const nome = u.txt(b.nome, 80);
      if (!nome) throw new u.ErroNegocio('Informe o nome da unidade (ex.: Centro, Filial Norte).');
      const cnpj = String(b.cnpj || '').replace(/[^0-9A-Z]/gi, '').toUpperCase();
      const cnes = String(b.cnes || '').replace(/\D/g, '');
      if (cnpj && !/^[A-Z0-9]{12}[0-9]{2}$/.test(cnpj)) throw new u.ErroNegocio('CNPJ deve ter 14 caracteres (os 2 últimos numéricos).');
      if (cnes && cnes.length !== 7) throw new u.ErroNegocio('O CNES tem 7 dígitos.');
      const campos = [nome, u.txt(b.razao_social, 150), cnpj || null, cnes || null, u.txt(b.endereco, 200), u.txt(b.cidade, 80), u.txt(b.telefone, 30)];
      try {
        if (id) {
          const ativo = b.ativo === '1' ? 1 : 0;
          if (!ativo) {
            const resta = await db.prepare('SELECT COUNT(*) AS n FROM unidade WHERE ativo = 1 AND id <> ?').get(id);
            if (!resta.n) throw new u.ErroNegocio('A empresa precisa de pelo menos uma unidade ativa.');
            const futuras = await db.prepare(`SELECT COUNT(*) AS n FROM consulta WHERE unidade_id = ? AND inicio > agora() AND status IN ('agendada','confirmada')`).get(id);
            if (futuras.n) throw new u.ErroNegocio(`A unidade tem ${futuras.n} consulta(s) futura(s). Remarque ou cancele antes de desativar.`);
          }
          const r = await db.prepare('UPDATE unidade SET nome = ?, razao_social = ?, cnpj = ?, cnes = ?, endereco = ?, cidade = ?, telefone = ?, ativo = ? WHERE id = ?')
            .run(...campos, ativo, id);
          if (!r.changes) throw new u.ErroNegocio('Unidade não encontrada.', 404);
        } else {
          await db.prepare('INSERT INTO unidade (nome, razao_social, cnpj, cnes, endereco, cidade, telefone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(...campos);
        }
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new u.ErroNegocio('Já existe unidade com este nome.');
        throw e;
      }
      req.avisar(id ? 'Unidade atualizada.' : 'Unidade criada. Cadastre os horários dos profissionais nela e as unidades da recepção.');
      res.redirect('/unidades');
    } catch (e) { req.voltar(e, id ? `/unidades/${id}` : '/unidades/nova'); }
  });
};
