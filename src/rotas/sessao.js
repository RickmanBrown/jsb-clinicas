// Login, logout e troca da própria senha.
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const auth = require('../auth');
const { comEmpresa } = require('../db');

module.exports = (app, db) => {
  app.get('/login', (req, res) => {
    if (req.usuario) return res.redirect('/');
    if (req.operador) return res.redirect('/plataforma');
    res.render('login', { erro: null, email: '' });
  });

  app.post('/login', async (req, res, next) => {
    const { email, senha } = req.body;
    const r = (await auth.autenticar(db, email, senha, req.ip));
    if (r.erro) return res.status(401).render('login', { erro: r.erro, email: email || '' });
    // Com a verificação em duas etapas ligada, a senha certa só leva ao pedido do código.
    const mfaAtivo = r.usuarioId
      ? !!(await comEmpresa(r.empresaId, () => db.prepare('SELECT mfa_ativo FROM usuario WHERE id = ?').get(r.usuarioId))).mfa_ativo : false;
    req.session.regenerate((err) => {
      if (err) return next(err);
      if (r.operadorId) req.session.operadorId = r.operadorId;
      else if (mfaAtivo) req.session.mfaPendente = { usuarioId: r.usuarioId, empresaId: r.empresaId, em: Date.now() };
      else { req.session.usuarioId = r.usuarioId; req.session.empresaId = r.empresaId; }
      req.session.csrf = crypto.randomBytes(24).toString('hex');
      res.redirect(r.operadorId ? '/plataforma' : mfaAtivo ? '/login/codigo' : '/');
    });
  });

  app.post('/sair', (req, res) => {
    req.session.destroy(() => {
      res.clearCookie('jsb.sid');
      res.redirect('/login');
    });
  });

  // Troca da unidade de trabalho (só entre as unidades a que o usuário tem acesso).
  app.post('/unidade', auth.exigirLogin, (req, res) => {
    const id = Number(req.body.unidade_id);
    if (req.unidades.some((x) => x.id === id)) req.session.unidadeId = id;
    const v = req.body.voltar;
    res.redirect(typeof v === 'string' && /^\/[a-z]/i.test(v) && !v.startsWith('//') ? v : '/');
  });

  app.get('/conta/senha', auth.exigirLogin, (req, res) => res.render('conta-senha', { titulo: 'Alterar senha', ativo: '' }));

  app.post('/conta/senha', auth.exigirLogin, async (req, res) => {
    const { atual, nova, confirmacao } = req.body;
    const row = (await db.prepare('SELECT senha_hash FROM usuario WHERE id = ?').get(req.usuario.id));
    if (!bcrypt.compareSync(String(atual || ''), row.senha_hash)) {
      req.avisar('Senha atual incorreta.', 'erro');
    } else if (String(nova || '').length < 8) {
      req.avisar('A nova senha deve ter pelo menos 8 caracteres.', 'erro');
    } else if (nova !== confirmacao) {
      req.avisar('A confirmação não confere com a nova senha.', 'erro');
    } else {
      (await db.prepare('UPDATE usuario SET senha_hash = ? WHERE id = ?').run(auth.hashSenha(nova), req.usuario.id));
      req.avisar('Senha alterada.');
      return res.redirect('/');
    }
    res.redirect('/conta/senha');
  });
};
