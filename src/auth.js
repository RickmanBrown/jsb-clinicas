// Login, sessão persistida no SQLite, controle de perfil e CSRF.
const crypto = require('node:crypto');
const session = require('express-session');
const bcrypt = require('bcryptjs');

const PERFIS = { admin: 'Administrador', recepcao: 'Recepção', profissional: 'Profissional de saúde' };

class SqliteStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.limpeza = setInterval(() => db.prepare('DELETE FROM sessao WHERE expira < ?').run(Date.now()), 15 * 60 * 1000);
    this.limpeza.unref();
  }
  get(sid, cb) {
    try {
      const r = this.db.prepare('SELECT dados, expira FROM sessao WHERE sid = ?').get(sid);
      cb(null, r && r.expira > Date.now() ? JSON.parse(r.dados) : null);
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const expira = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600e3;
      this.db.prepare('INSERT INTO sessao (sid, dados, expira) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET dados = excluded.dados, expira = excluded.expira')
        .run(sid, JSON.stringify(sess), expira);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) {
    try { this.db.prepare('DELETE FROM sessao WHERE sid = ?').run(sid); cb && cb(null); } catch (e) { cb && cb(e); }
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

function middlewareSessao(db, segredo) {
  return session({
    name: 'jsb.sid',
    secret: segredo,
    store: new SqliteStore(db),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 8 * 3600e3 },
  });
}

// Bloqueio simples após tentativas de login seguidas sem sucesso.
const falhas = new Map();
const MAX_FALHAS = 5, BLOQUEIO_MS = 10 * 60 * 1000;

function bloqueado(chave) {
  const f = falhas.get(chave);
  return f && f.n >= MAX_FALHAS && Date.now() - f.em < BLOQUEIO_MS;
}

function autenticar(db, email, senha, ip) {
  const chave = `${String(email).toLowerCase()}|${ip}`;
  if (bloqueado(chave)) return { erro: 'Muitas tentativas. Aguarde 10 minutos e tente novamente.' };
  const usuario = db.prepare('SELECT * FROM usuario WHERE email = ? AND ativo = 1').get(String(email || '').trim());
  const ok = usuario && bcrypt.compareSync(String(senha || ''), usuario.senha_hash);
  if (!ok) {
    const f = falhas.get(chave) || { n: 0, em: 0 };
    falhas.set(chave, { n: Date.now() - f.em > BLOQUEIO_MS ? 1 : f.n + 1, em: Date.now() });
    return { erro: 'E-mail ou senha inválidos.' };
  }
  falhas.delete(chave);
  return { usuario };
}

const hashSenha = (s) => bcrypt.hashSync(s, 10);

// Carrega o usuário da sessão em req.usuario / res.locals.usuario.
function carregarUsuario(db) {
  return (req, res, next) => {
    if (req.session && req.session.usuarioId) {
      const us = db.prepare('SELECT id, nome, email, perfil, profissional_id FROM usuario WHERE id = ? AND ativo = 1')
        .get(req.session.usuarioId);
      if (us) req.usuario = { ...us };
      else delete req.session.usuarioId;
    }
    res.locals.usuario = req.usuario || null;
    next();
  };
}

function exigirLogin(req, res, next) {
  if (!req.usuario) return res.redirect('/login');
  next();
}

function exigirPerfil(...perfis) {
  return (req, res, next) => {
    if (!req.usuario) return res.redirect('/login');
    if (!perfis.includes(req.usuario.perfil)) {
      return res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Seu perfil não tem acesso a esta área.' });
    }
    next();
  };
}

// Token CSRF por sessão, exigido em todo POST.
function csrf(req, res, next) {
  if (req.session && !req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session ? req.session.csrf : '';
  if (req.method === 'POST') {
    const t = (req.body && req.body._csrf) || req.get('x-csrf-token');
    const esperado = req.session && req.session.csrf;
    if (!t || !esperado || t.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(esperado))) {
      return res.status(403).render('erro', { titulo: 'Sessão expirada', mensagem: 'Recarregue a página e tente novamente.' });
    }
  }
  next();
}

module.exports = { PERFIS, middlewareSessao, autenticar, hashSenha, carregarUsuario, exigirLogin, exigirPerfil, csrf };
