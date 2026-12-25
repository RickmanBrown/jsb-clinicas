// Montagem da aplicação Express.
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const auth = require('./auth');
const u = require('./util');
const { ROTULO_STATUS } = require('./agenda');
const lembretes = require('./lembretes');

// opcoes.whatsapp / opcoes.enviarWhatsApp: configuração e envio dos lembretes (os testes passam versões próprias).
// opcoes.exportacao: configuração das exportações criptografadas por empresa (sem ela, a tela avisa que não está configurado).
function criarApp(db, { segredo, whatsapp, enviarWhatsApp, exportacao = null } = {}) {
  const app = express();
  const cfgWpp = whatsapp || lembretes.configDoAmbiente();
  const enviarWpp = enviarWhatsApp || lembretes.criarEnviador(cfgWpp);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
  require('./rotas/whatsapp').webhook(app, db, cfgWpp); // avisos da Meta: antes da sessão e do CSRF
  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  const segredoSessao = segredo || process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  require('./mfa').configurar(segredoSessao);
  app.use(auth.middlewareSessao(db, segredoSessao));
  app.use(auth.csrf);
  app.use(auth.carregarUsuario(db));

  // Mensagens de uma requisição para a seguinte (após redirect).
  app.use(async (req, res, next) => {
    res.locals.flash = req.session.flash || null;
    res.locals.form = req.session.form || null;
    delete req.session.flash;
    res.locals.lembretesPendentes = req.usuario && req.usuario.perfil !== 'profissional' ? (await lembretes.pendentes(db)) : 0;
    delete req.session.form;
    res.locals.caminho = req.originalUrl;
    req.avisar = (msg, tipo = 'ok') => { req.session.flash = { tipo, msg }; };
    // Em erro de regra de negócio: guarda os dados digitados e volta para o formulário.
    req.voltar = (e, url) => {
      if (!(e instanceof u.ErroNegocio)) throw e;
      req.session.flash = { tipo: 'erro', msg: e.message };
      const { _csrf, ...dados } = req.body || {};
      req.session.form = dados;
      res.redirect(url);
    };
    next();
  });

  Object.assign(app.locals, { ativo: '', usuario: null, operador: null, unidade: null, unidades: [], flash: null, form: null, csrf: '', lembretesPendentes: 0, caminho: '/' });
  app.locals.fmt = u.formatarData;
  app.locals.moeda = require('./financeiro').moeda;
  app.locals.idade = u.idade;
  app.locals.DIAS = u.DIAS;
  app.locals.ROTULO_STATUS = ROTULO_STATUS;
  app.locals.PERFIS = auth.PERFIS;
  app.locals.valor = (form, obj, campo) => {
    if (form && form[campo] !== undefined) return form[campo];
    return obj && obj[campo] !== null && obj[campo] !== undefined ? obj[campo] : '';
  };

  require('./rotas/sessao')(app, db);
  require('./rotas/mfa')(app, db);
  require('./rotas/documentos').publico(app, db); // verificação de documento pelo QR, sem login
  require('./rotas/plataforma')(app, db);         // equipe da plataforma: empresas e unidades
  app.use(auth.exigirLogin);
  require('./rotas/painel')(app, db, exportacao);
  require('./rotas/pacientes')(app, db);
  require('./rotas/agenda')(app, db);
  require('./rotas/prontuario')(app, db);
  require('./rotas/cadastros')(app, db);
  require('./rotas/unidades')(app, db);
  require('./rotas/modelos')(app, db);
  require('./rotas/financeiro')(app, db);
  require('./rotas/convenios')(app, db);
  require('./rotas/documentos').privado(app, db);
  require('./rotas/whatsapp').privado(app, db, cfgWpp, enviarWpp);
  require('./rotas/exportacao')(app, db, exportacao);

  app.use((req, res) => res.status(404).render('erro', { titulo: 'Página não encontrada', mensagem: 'O endereço acessado não existe.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof u.ErroNegocio) {
      return res.status(err.status).render('erro', { titulo: err.status === 403 ? 'Acesso negado' : 'Não foi possível continuar', mensagem: err.message });
    }
    console.error(err);
    res.status(500).render('erro', { titulo: 'Erro interno', mensagem: 'Ocorreu um erro inesperado. Tente novamente.' });
  });

  return app;
}

module.exports = { criarApp };
