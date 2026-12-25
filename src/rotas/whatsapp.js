// Lembretes por WhatsApp: webhook da Meta (público, autenticado pela assinatura) e tela da recepção.
const crypto = require('node:crypto');
const express = require('express');
const u = require('../util');
const lemb = require('../lembretes');
const { exigirPerfil } = require('../auth');

// Registrado antes da sessão e do CSRF: quem chama é a Meta, e a autenticidade vem da assinatura X-Hub-Signature-256.
function webhook(app, db, cfg) {
  app.get('/webhooks/whatsapp', (req, res) => {
    const t = String(req.query['hub.verify_token'] || '');
    const ok = req.query['hub.mode'] === 'subscribe' && cfg.verifyToken && t.length === cfg.verifyToken.length
      && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(cfg.verifyToken));
    if (!ok) return res.sendStatus(403);
    res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
  });

  app.post('/webhooks/whatsapp', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    if (!cfg.appSecret) return res.sendStatus(503); // sem segredo configurado não há como conferir a origem
    const bruto = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!lemb.assinaturaValida(cfg.appSecret, bruto, req.get('x-hub-signature-256'))) return res.sendStatus(401);
    let corpo;
    try { corpo = JSON.parse(bruto.toString('utf8')); } catch { return res.sendStatus(400); }
    (await lemb.processarWebhook(db, corpo));
    res.sendStatus(200);
  });
}

function privado(app, db, cfg, enviar) {
  const gestao = exigirPerfil('admin', 'recepcao');
  const baseURL = (req) => (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

  app.get('/lembretes', gestao, async (req, res) => {
    const agora = u.agora();
    const ate = u.agora(new Date(Date.now() + 48 * 3600e3));
    const proximas = (await db.prepare(`
      SELECT c.*, pa.nome AS paciente_nome, pa.telefone, pa.whatsapp_autorizado, pa.observacoes AS paciente_obs, pr.nome AS profissional_nome,
             m.id AS msg_id, m.status AS msg_status, m.resposta, m.erro, m.criado_em AS msg_em
        FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id JOIN profissional pr ON pr.id = c.profissional_id
        LEFT JOIN mensagem_whatsapp m ON m.id = (SELECT MAX(id) FROM mensagem_whatsapp x WHERE x.consulta_id = c.id AND x.consulta_inicio = c.inicio)
       WHERE c.status IN ('agendada','confirmada') AND c.inicio > ? AND c.inicio <= ? ORDER BY c.inicio`).all(agora, ate))
      .map((c) => ({ ...c, impedimento: lemb.impedimento(c, agora, cfg) }));
    const respostas = (await db.prepare(`
      SELECT m.*, pa.nome AS paciente_nome, c.inicio, c.status AS consulta_status, pr.nome AS profissional_nome
        FROM mensagem_whatsapp m JOIN paciente pa ON pa.id = m.paciente_id JOIN consulta c ON c.id = m.consulta_id JOIN profissional pr ON pr.id = c.profissional_id
       WHERE m.resposta IN ('nao_ira','texto') AND m.tratado_em IS NULL ORDER BY m.respondido_em`).all());
    const historico = (await db.prepare(`
      SELECT m.*, pa.nome AS paciente_nome FROM mensagem_whatsapp m JOIN paciente pa ON pa.id = m.paciente_id ORDER BY m.id DESC LIMIT 40`).all());
    res.render('lembretes', {
      titulo: 'Lembretes por WhatsApp', ativo: 'lembretes', cfg, proximas, respostas, historico, STATUS: lemb.STATUS, RESPOSTAS: lemb.RESPOSTAS,
      MODELO: lemb.MODELO, BOTOES: lemb.BOTOES, webhookURL: `${baseURL(req)}/webhooks/whatsapp`,
      autorizados: (await db.prepare('SELECT COUNT(*) AS n FROM paciente WHERE whatsapp_autorizado = 1').get()).n,
    });
  });

  app.post('/lembretes/consultas/:id/enviar', gestao, async (req, res) => {
    try {
      const r = await lemb.enviarManual(db, u.int(req.params.id), { cfg, enviar, usuario: req.usuario });
      if (r.ok) req.avisar(r.simulado ? 'Lembrete registrado em modo de teste (nada foi enviado ao paciente).' : 'Lembrete enviado pelo WhatsApp.');
      else req.avisar(`A Meta recusou o envio: ${r.erro}`, 'erro');
    } catch (e) { if (!(e instanceof u.ErroNegocio)) throw e; req.avisar(e.message, 'erro'); }
    res.redirect('/lembretes');
  });

  app.post('/lembretes/:id/tratado', gestao, async (req, res) => {
    try {
      (await lemb.marcarTratado(db, u.int(req.params.id), req.usuario));
      req.avisar('Resposta marcada como tratada.');
    } catch (e) { if (!(e instanceof u.ErroNegocio)) throw e; req.avisar(e.message, 'erro'); }
    const v = req.body.voltar;
    res.redirect(typeof v === 'string' && /^\/consultas\/\d+$/.test(v) ? v : '/lembretes');
  });

  app.post('/lembretes/:id/simular', gestao, async (req, res) => {
    if (cfg.ativo) throw new u.ErroNegocio('Simulação disponível só no modo de teste.', 403);
    try {
      (await lemb.simularResposta(db, u.int(req.params.id), req.body.tipo === 'confirmar' ? 'confirmar' : 'nao'));
      req.avisar('Resposta do paciente simulada.');
    } catch (e) { if (!(e instanceof u.ErroNegocio)) throw e; req.avisar(e.message, 'erro'); }
    res.redirect('/lembretes');
  });
}

module.exports = { webhook, privado };
