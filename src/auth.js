// Login, sessão persistida no PostgreSQL, empresa e unidade da sessão, controle de perfil e CSRF.
const crypto = require('node:crypto');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { comEmpresa } = require('./db');

const PERFIS = { admin: 'Administrador', recepcao: 'Recepção', profissional: 'Profissional de saúde' };

class PgStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.limpeza = setInterval(() => db.prepare('DELETE FROM sessao WHERE expira < ?').run(Date.now()).catch(() => {}), 15 * 60 * 1000);
    this.limpeza.unref();
  }
  get(sid, cb) {
    this.db.prepare('SELECT dados, expira FROM sessao WHERE sid = ?').get(sid)
      .then((r) => cb(null, r && r.expira > Date.now() ? JSON.parse(r.dados) : null), cb);
  }
  set(sid, sess, cb) {
    const expira = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600e3;
    this.db.prepare('INSERT INTO sessao (sid, dados, expira) VALUES (?, ?, ?) ON CONFLICT (sid) DO UPDATE SET dados = excluded.dados, expira = excluded.expira')
      .run(sid, JSON.stringify(sess), expira).then(() => cb && cb(null), (e) => cb && cb(e));
  }
  destroy(sid, cb) {
    this.db.prepare('DELETE FROM sessao WHERE sid = ?').run(sid).then(() => cb && cb(null), (e) => cb && cb(e));
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

function middlewareSessao(db, segredo) {
  return session({
    name: 'jsb.sid',
    secret: segredo,
    store: new PgStore(db),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 8 * 3600e3 },
  });
}

// Bloqueio simples após tentativas de login seguidas sem sucesso.
const falhas = new Map();
const MAX_FALHAS = 5, BLOQUEIO_MS = 10 * 60 * 1000;
const HASH_FALSO = bcrypt.hashSync('senha-que-nao-existe', 10); // tempo de resposta igual para e-mail inexistente

function bloqueado(chave) {
  const f = falhas.get(chave);
  return f && f.n >= MAX_FALHAS && Date.now() - f.em < BLOQUEIO_MS;
}

// O e-mail identifica a empresa (cada login pertence a uma só) ou um operador da plataforma.
async function autenticar(db, email, senha, ip) {
  const chave = `${String(email).toLowerCase()}|${ip}`;
  if (bloqueado(chave)) return { erro: 'Muitas tentativas. Aguarde 10 minutos e tente novamente.' };
  const r = await db.prepare('SELECT * FROM login_buscar(?)').get(String(email || '').trim());
  const ok = bcrypt.compareSync(String(senha || ''), r ? r.senha_hash : HASH_FALSO) && r && r.ativo === 1 && r.empresa_ativa === 1;
  if (!ok) {
    const f = falhas.get(chave) || { n: 0, em: 0 };
    falhas.set(chave, { n: Date.now() - f.em > BLOQUEIO_MS ? 1 : f.n + 1, em: Date.now() });
    if (r && r.ativo === 1 && r.empresa_ativa === 0 && bcrypt.compareSync(String(senha || ''), r.senha_hash)) {
      return { erro: 'O acesso desta empresa está suspenso. Fale com o suporte.' };
    }
    return { erro: 'E-mail ou senha inválidos.' };
  }
  falhas.delete(chave);
  return r.tipo === 'operador' ? { operadorId: r.id } : { usuarioId: r.id, empresaId: r.empresa_id };
}

function registrarFalha(chave) {
  const f = falhas.get(chave) || { n: 0, em: 0 };
  falhas.set(chave, { n: Date.now() - f.em > BLOQUEIO_MS ? 1 : f.n + 1, em: Date.now() });
}
const limparFalhas = (chave) => falhas.delete(chave);

const hashSenha = (s) => bcrypt.hashSync(s, 10);

// Unidades que o usuário pode usar: administrador e profissional, todas as ativas; recepção, as atribuídas a ela.
async function unidadesDoUsuario(db, usuario) {
  if (usuario.perfil !== 'recepcao') return db.prepare('SELECT id, nome FROM unidade WHERE ativo = 1 ORDER BY nome').all();
  return db.prepare(`SELECT un.id, un.nome FROM unidade un JOIN usuario_unidade uu ON uu.unidade_id = un.id
                      WHERE uu.usuario_id = ? AND un.ativo = 1 ORDER BY un.nome`).all(usuario.id);
}

// Carrega a sessão: empresa (todas as consultas seguintes só enxergam dados dela), usuário e unidade atual.
function carregarUsuario(db) {
  return async (req, res, next) => {
    res.locals.usuario = null;
    res.locals.unidade = null;
    res.locals.unidades = [];
    res.locals.operador = null;
    const s = req.session;
    if (s && s.operadorId) {
      const op = await db.prepare('SELECT * FROM operador_obter(?)').get(s.operadorId).catch(() => null);
      if (op) { req.operador = op; res.locals.operador = op; }
      else delete s.operadorId;
      return next();
    }
    if (!s || !s.usuarioId || !s.empresaId) return next();
    return comEmpresa(s.empresaId, async () => {
      const us = await db.prepare(`SELECT u.id, u.nome, u.email, u.perfil, u.profissional_id, u.empresa_id, e.nome AS empresa_nome,
                                          u.mfa_ativo, e.mfa_obrigatorio AS empresa_mfa_obrigatorio
                                     FROM usuario u JOIN empresa e ON e.id = u.empresa_id
                                    WHERE u.id = ? AND u.ativo = 1 AND e.ativo = 1`).get(s.usuarioId);
      if (!us) {
        delete s.usuarioId;
        delete s.empresaId;
        return next();
      }
      req.usuario = { ...us };
      // Empresa exige verificação em duas etapas e o usuário ainda não configurou: só pode ir para a configuração.
      req.precisaConfigurarMfa = require('./mfa').obrigatorio(us) && !us.mfa_ativo;
      req.unidades = await unidadesDoUsuario(db, us);
      req.unidade = req.unidades.find((x) => x.id === s.unidadeId) || req.unidades[0] || null;
      if (req.unidade) s.unidadeId = req.unidade.id;
      res.locals.usuario = req.usuario;
      res.locals.unidades = req.unidades;
      res.locals.unidade = req.unidade;
      next();
    });
  };
}

function exigirLogin(req, res, next) {
  if (req.operador) return res.redirect('/plataforma');
  if (!req.usuario) return res.redirect('/login');
  if (req.precisaConfigurarMfa && !req.path.startsWith('/conta/2fa')) return res.redirect('/conta/2fa');
  next();
}

function exigirPerfil(...perfis) {
  return (req, res, next) => {
    if (!req.usuario) return res.redirect(req.operador ? '/plataforma' : '/login');
    if (!perfis.includes(req.usuario.perfil)) {
      return res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Seu perfil não tem acesso a esta área.' });
    }
    next();
  };
}

// Telas da operação (agenda, caixa...) precisam de uma unidade.
function exigirUnidade(req, res, next) {
  if (!req.unidade) {
    return res.status(403).render('erro', { titulo: 'Sem unidade', mensagem: 'Seu usuário não tem acesso a nenhuma unidade. Fale com o administrador da empresa.' });
  }
  next();
}

function exigirOperador(req, res, next) {
  if (!req.operador) return res.redirect('/login');
  next();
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

module.exports = { bloqueado, registrarFalha, limparFalhas, PERFIS, middlewareSessao, autenticar, hashSenha, carregarUsuario, unidadesDoUsuario, exigirLogin, exigirPerfil, exigirUnidade, exigirOperador, csrf };
