// Plataforma: a equipe que opera o sistema cria empresas (com a primeira unidade e o primeiro administrador) e suspende o acesso.
// O operador não entra em nenhuma empresa e não vê dados clínicos: só nome, CNPJ e totais.
const u = require('../util');
const { exigirOperador, hashSenha } = require('../auth');
const { comEmpresa } = require('../db');

module.exports = (app, db) => {
  const consulta = (sql, ...p) => comEmpresa(null, () => db.prepare(sql).all(...p));

  app.get('/plataforma', exigirOperador, async (req, res) => {
    const empresas = await consulta('SELECT * FROM plataforma_empresas()');
    res.render('plataforma/empresas', { titulo: 'Empresas', empresas });
  });

  app.post('/plataforma/empresas', exigirOperador, async (req, res) => {
    try {
      const b = req.body;
      const nome = u.txt(b.nome, 150);
      const unidade = u.txt(b.unidade, 80) || 'Matriz';
      const adminNome = u.txt(b.admin_nome, 150);
      const email = u.txt(b.admin_email, 150);
      const senha = String(b.senha || '');
      const cnpj = String(b.cnpj || '').replace(/[^0-9A-Z]/gi, '').toUpperCase();
      if (!nome) throw new u.ErroNegocio('Informe o nome da empresa.');
      if (cnpj && !/^[A-Z0-9]{12}[0-9]{2}$/.test(cnpj)) throw new u.ErroNegocio('CNPJ deve ter 14 caracteres (os 2 últimos numéricos).');
      if (!adminNome) throw new u.ErroNegocio('Informe o nome do primeiro administrador.');
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new u.ErroNegocio('Informe um e-mail válido para o administrador.');
      if (senha.length < 8) throw new u.ErroNegocio('A senha inicial deve ter pelo menos 8 caracteres.');
      try {
        await consulta('SELECT plataforma_criar_empresa(?, ?, ?, ?, ?, ?) AS id', nome, cnpj || null, unidade, adminNome, email, hashSenha(senha));
      } catch (e) {
        if (String(e.message).includes('UNIQUE') || String(e.message).includes('EMAIL_EM_USO')) {
          throw new u.ErroNegocio('Este e-mail já é usado por outro usuário (o login vale para todo o sistema).');
        }
        throw e;
      }
      req.avisar(`Empresa "${nome}" criada. O administrador entra com ${email} e cadastra unidades, profissionais e usuários.`);
      res.redirect('/plataforma');
    } catch (e) { req.voltar(e, '/plataforma'); }
  });

  app.post('/plataforma/empresas/:id/ativo', exigirOperador, async (req, res) => {
    const ativo = req.body.ativo === '1' ? 1 : 0;
    const r = await consulta('SELECT plataforma_ativar_empresa(?, ?) AS ativo', u.int(req.params.id), ativo);
    if (r[0].ativo === null) throw new u.ErroNegocio('Empresa não encontrada.', 404);
    req.avisar(ativo ? 'Acesso da empresa reativado.' : 'Empresa suspensa: os usuários dela não conseguem mais entrar. Os dados ficam guardados.');
    res.redirect('/plataforma');
  });
};
