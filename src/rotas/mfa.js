// Verificação em duas etapas: pedido do código no login, configuração pelo próprio usuário e gestão pelo administrador.
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const u = require('../util');
const auth = require('../auth');
const mfa = require('../mfa');
const { comEmpresa, transacao } = require('../db');
const { registrarLog } = require('../prontuario');

const VALIDADE_PENDENTE_MS = 10 * 60 * 1000;
const MAX_TENTATIVAS = 5;
const ehRecuperacao = (c) => /^[A-Z2-7]{4}-?[A-Z2-7]{4}$/i.test(String(c || '').trim());

module.exports = (app, db) => {
  // Confere o código (do aplicativo ou de recuperação) de um usuário da empresa do contexto. Devolve 'app', 'recuperacao' ou null.
  async function conferir(usuarioId, digitado) {
    const us = await db.prepare('SELECT id, mfa_segredo, mfa_ultimo_passo, mfa_ativo FROM usuario WHERE id = ?').get(usuarioId);
    if (!us || !us.mfa_ativo || !us.mfa_segredo) return null;
    const passo = mfa.verificar(mfa.decifrar(us.mfa_segredo), digitado, us.mfa_ultimo_passo);
    if (passo) {
      // Só um uso por código, mesmo com dois servidores: a troca só vale se o passo for maior que o último aceito.
      const r = await db.prepare('UPDATE usuario SET mfa_ultimo_passo = ? WHERE id = ? AND mfa_ultimo_passo < ?').run(passo, us.id, passo);
      return r.changes ? 'app' : null;
    }
    if (ehRecuperacao(digitado)) {
      const r = await db.prepare('UPDATE mfa_recuperacao SET usado_em = agora() WHERE usuario_id = ? AND hash = ? AND usado_em IS NULL')
        .run(us.id, mfa.hashRecuperacao(digitado));
      return r.changes ? 'recuperacao' : null;
    }
    return null;
  }

  async function novosCodigos(usuarioId) {
    const codigos = mfa.novosCodigosRecuperacao();
    await db.prepare('DELETE FROM mfa_recuperacao WHERE usuario_id = ?').run(usuarioId);
    for (const c of codigos) await db.prepare('INSERT INTO mfa_recuperacao (usuario_id, hash) VALUES (?, ?)').run(usuarioId, mfa.hashRecuperacao(c));
    return codigos;
  }

  const pendente = (req) => {
    const p = req.session && req.session.mfaPendente;
    return p && Date.now() - p.em < VALIDADE_PENDENTE_MS ? p : null;
  };

  // ---------- Login: segundo passo ----------
  app.get('/login/codigo', (req, res) => {
    if (!pendente(req)) return res.redirect('/login');
    res.render('login-codigo', { erro: null });
  });

  app.post('/login/codigo', async (req, res, next) => {
    const p = pendente(req);
    if (!p) return res.redirect('/login');
    const chave = `mfa|${p.usuarioId}`;
    if (auth.bloqueado(chave)) {
      delete req.session.mfaPendente;
      return res.status(401).render('login', { erro: 'Muitos códigos errados. Aguarde 10 minutos e entre de novo.', email: '' });
    }
    const resultado = await comEmpresa(p.empresaId, async () => {
      const ativo = await db.prepare('SELECT 1 FROM usuario u JOIN empresa e ON e.id = u.empresa_id WHERE u.id = ? AND u.ativo = 1 AND e.ativo = 1').get(p.usuarioId);
      if (!ativo) return null;
      const r = await conferir(p.usuarioId, req.body.codigo);
      if (r === 'recuperacao') {
        await registrarLog(db, { usuario: { id: p.usuarioId }, acao: 'mfa_recuperacao_usada', detalhe: 'Entrou com código de recuperação', ip: req.ip });
      }
      return r;
    });
    if (!resultado) {
      auth.registrarFalha(chave);
      p.tentativas = (p.tentativas || 0) + 1;
      if (p.tentativas >= MAX_TENTATIVAS) {
        delete req.session.mfaPendente;
        return res.status(401).render('login', { erro: 'Muitos códigos errados. Entre de novo com e-mail e senha.', email: '' });
      }
      return res.status(401).render('login-codigo', { erro: 'Código inválido ou já usado. Confira o horário do celular e tente de novo.' });
    }
    auth.limparFalhas(chave);
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.usuarioId = p.usuarioId;
      req.session.empresaId = p.empresaId;
      req.session.csrf = crypto.randomBytes(24).toString('hex');
      if (resultado === 'recuperacao') req.session.flash = { tipo: 'alerta', msg: 'Você entrou com um código de recuperação, que não vale mais. Se perdeu o celular, gere novos códigos ou peça ao administrador para redefinir a verificação.' };
      res.redirect('/');
    });
  });

  // ---------- Configuração pelo próprio usuário ----------
  app.get('/conta/2fa', auth.exigirLogin, async (req, res) => {
    const us = await db.prepare('SELECT mfa_ativo, mfa_ativado_em FROM usuario WHERE id = ?').get(req.usuario.id);
    const restantes = Number((await db.prepare('SELECT COUNT(*) AS n FROM mfa_recuperacao WHERE usuario_id = ? AND usado_em IS NULL').get(req.usuario.id)).n);
    let qr = null, segredo = null;
    if (!us.mfa_ativo) {
      if (!req.session.mfaNovo) req.session.mfaNovo = mfa.novoSegredo();
      segredo = req.session.mfaNovo;
      qr = await QRCode.toDataURL(mfa.uri(segredo, req.usuario.email), { margin: 1, width: 220 });
    }
    res.set('Cache-Control', 'no-store');
    res.render('conta-2fa', {
      titulo: 'Verificação em duas etapas', ativo: '', us, restantes, qr, segredo: segredo && segredo.match(/.{1,4}/g).join(' '),
      obrigatorio: mfa.obrigatorio(req.usuario), precisaConfigurar: !!req.precisaConfigurarMfa,
    });
  });

  app.post('/conta/2fa/ativar', auth.exigirLogin, async (req, res) => {
    const segredo = req.session.mfaNovo;
    const passo = segredo ? mfa.verificar(segredo, req.body.codigo) : null;
    if (!passo) {
      req.avisar('Código inválido. Digite os 6 números que o aplicativo mostra agora.', 'erro');
      return res.redirect('/conta/2fa');
    }
    const codigos = await transacao(db, async () => {
      const r = await db.prepare(`UPDATE usuario SET mfa_segredo = ?, mfa_ativo = 1, mfa_ativado_em = agora(), mfa_ultimo_passo = ?
                                   WHERE id = ? AND mfa_ativo = 0`).run(mfa.cifrar(segredo), passo, req.usuario.id);
      if (!r.changes) throw new u.ErroNegocio('A verificação em duas etapas já está ativa.');
      await registrarLog(db, { usuario: req.usuario, acao: 'mfa_ativar', ip: req.ip });
      return novosCodigos(req.usuario.id);
    });
    delete req.session.mfaNovo;
    res.set('Cache-Control', 'no-store');
    res.render('conta-2fa-codigos', { titulo: 'Códigos de recuperação', ativo: '', codigos, primeiraVez: true });
  });

  app.post('/conta/2fa/codigos', auth.exigirLogin, async (req, res) => {
    if ((await conferir(req.usuario.id, req.body.codigo)) !== 'app') {
      req.avisar('Código do aplicativo inválido.', 'erro');
      return res.redirect('/conta/2fa');
    }
    const codigos = await transacao(db, async () => {
      await registrarLog(db, { usuario: req.usuario, acao: 'mfa_codigos_novos', ip: req.ip });
      return novosCodigos(req.usuario.id);
    });
    res.set('Cache-Control', 'no-store');
    res.render('conta-2fa-codigos', { titulo: 'Códigos de recuperação', ativo: '', codigos, primeiraVez: false });
  });

  app.post('/conta/2fa/desativar', auth.exigirLogin, async (req, res) => {
    if (mfa.obrigatorio(req.usuario)) {
      req.avisar('Sua empresa exige a verificação em duas etapas para o seu perfil.', 'erro');
      return res.redirect('/conta/2fa');
    }
    if ((await conferir(req.usuario.id, req.body.codigo)) !== 'app') {
      req.avisar('Código do aplicativo inválido.', 'erro');
      return res.redirect('/conta/2fa');
    }
    await transacao(db, async () => {
      await db.prepare('UPDATE usuario SET mfa_segredo = NULL, mfa_ativo = 0, mfa_ativado_em = NULL WHERE id = ?').run(req.usuario.id);
      await db.prepare('DELETE FROM mfa_recuperacao WHERE usuario_id = ?').run(req.usuario.id);
      await registrarLog(db, { usuario: req.usuario, acao: 'mfa_desativar', ip: req.ip });
    });
    req.avisar('Verificação em duas etapas desligada.');
    res.redirect('/conta/2fa');
  });

  // ---------- Administrador ----------
  const admin = auth.exigirPerfil('admin');

  app.get('/seguranca', auth.exigirLogin, admin, async (req, res) => {
    const empresa = await db.prepare('SELECT mfa_obrigatorio FROM empresa WHERE id = ?').get(req.usuario.empresa_id);
    const usuarios = await db.prepare(`SELECT us.id, us.nome, us.email, us.perfil, us.mfa_ativo, us.mfa_ativado_em,
             (SELECT COUNT(*) FROM mfa_recuperacao r WHERE r.usuario_id = us.id AND r.usado_em IS NULL) AS restantes
        FROM usuario us WHERE us.ativo = 1 ORDER BY us.mfa_ativo, us.nome`).all();
    res.render('seguranca', { titulo: 'Segurança', ativo: 'seguranca', empresa, usuarios, OBRIGATORIOS: mfa.PERFIS_OBRIGATORIOS });
  });

  app.post('/seguranca', auth.exigirLogin, admin, async (req, res) => {
    const valor = req.body.mfa_obrigatorio === '1' ? 1 : 0;
    await transacao(db, async () => {
      await db.prepare('UPDATE empresa SET mfa_obrigatorio = ? WHERE id = ?').run(valor, req.usuario.empresa_id);
      await registrarLog(db, { usuario: req.usuario, acao: 'mfa_politica', detalhe: valor ? 'Passou a exigir' : 'Deixou de exigir', ip: req.ip });
    });
    req.avisar(valor
      ? 'A verificação em duas etapas passou a ser exigida de administradores e profissionais. Quem ainda não configurou fará isso no próximo acesso.'
      : 'A verificação em duas etapas deixou de ser obrigatória. Quem já configurou continua usando.');
    res.redirect('/seguranca');
  });

  app.post('/usuarios/:id/mfa/redefinir', auth.exigirLogin, admin, async (req, res) => {
    const id = u.int(req.params.id);
    if (id === req.usuario.id) throw new u.ErroNegocio('Para redefinir a sua própria verificação, peça a outro administrador.', 403);
    const alvo = await db.prepare('SELECT id, email FROM usuario WHERE id = ?').get(id);
    if (!alvo) throw new u.ErroNegocio('Usuário não encontrado.', 404);
    await transacao(db, async () => {
      await db.prepare('UPDATE usuario SET mfa_segredo = NULL, mfa_ativo = 0, mfa_ativado_em = NULL WHERE id = ?').run(id);
      await db.prepare('DELETE FROM mfa_recuperacao WHERE usuario_id = ?').run(id);
      await registrarLog(db, { usuario: req.usuario, acao: 'mfa_redefinir', detalhe: alvo.email, ip: req.ip });
    });
    req.avisar(`Verificação em duas etapas de ${alvo.email} redefinida. No próximo acesso, a pessoa configura de novo.`);
    res.redirect(`/usuarios/${id}`);
  });
};
