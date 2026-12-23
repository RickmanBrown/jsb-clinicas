// Lembretes de consulta por WhatsApp (API oficial da Meta, WhatsApp Business Cloud API).
// Só para pacientes com autorização registrada. A mensagem não leva especialidade nem nada clínico:
// nome, data, hora, profissional e endereço. Sem a conta da Meta configurada, funciona em modo de teste (simulado).
const crypto = require('node:crypto');
const u = require('./util');
const { transacao } = require('./db');
const { ErroNegocio } = u;

const STATUS = { pendente: 'Enviando', simulada: 'Simulada (teste)', enviada: 'Enviada', entregue: 'Entregue', lida: 'Lida', falhou: 'Falhou' };
const RESPOSTAS = { confirmou: 'Confirmou pelo WhatsApp', nao_ira: 'Avisou que não poderá ir', texto: 'Respondeu com texto' };
const ORDEM = { pendente: 0, simulada: 1, enviada: 1, entregue: 2, lida: 3 }; // status não regride (a Meta pode mandar fora de ordem)
const PALAVRAS_SAIR = /^\s*(sair|parar|pare|stop|cancelar lembretes|não quero receber|nao quero receber)\s*[.!]?\s*$/i;

function configDoAmbiente(env = process.env) {
  const c = {
    token: env.WHATSAPP_TOKEN || '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    appSecret: env.WHATSAPP_APP_SECRET || '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    template: env.WHATSAPP_TEMPLATE || 'lembrete_consulta',
    idioma: env.WHATSAPP_TEMPLATE_IDIOMA || 'pt_BR',
    versao: env.WHATSAPP_API_VERSAO || 'v26.0',
    antecedenciaHoras: Number(env.LEMBRETE_ANTECEDENCIA_HORAS) || 24,
    minimoHoras: Number(env.LEMBRETE_MINIMO_HORAS) || 2,
    horaInicio: Number(env.LEMBRETE_HORA_INICIO) || 8,
    horaFim: Number(env.LEMBRETE_HORA_FIM) || 20,
  };
  c.ativo = !!(c.token && c.phoneNumberId);
  return c;
}

// Celular brasileiro no formato internacional (55 + DDD + 9 dígitos começando com 9). Fixo não recebe WhatsApp aqui.
function celularWhatsApp(tel) {
  let d = String(tel || '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  return /^55[1-9]\d9\d{8}$/.test(d) ? d : null;
}

// Número que chega da Meta: em celulares brasileiros o wa_id pode vir sem o nono dígito (55 + DDD + 8).
function numeroRecebido(from) {
  const d = String(from || '').replace(/\D/g, '');
  return /^55[1-9]\d[6-9]\d{7}$/.test(d) ? `${d.slice(0, 4)}9${d.slice(4)}` : d;
}

const primeiroNome = (n) => String(n || '').trim().split(/\s+/)[0] || '';
const dataBR = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

// Parâmetros do modelo (na ordem {{1}}…{{6}}) e o texto equivalente, para mostrar na tela.
function parametros(db, consulta) {
  const cli = db.prepare('SELECT * FROM clinica WHERE id = 1').get() || {};
  const dia = u.DIAS[u.paraDate(consulta.inicio.slice(0, 10)).getDay()].toLowerCase();
  return [
    primeiroNome(consulta.paciente_nome),
    cli.razao_social || 'JSB Clínicas',
    `${dia}, ${dataBR(consulta.inicio)}`,
    consulta.inicio.slice(11, 16),
    consulta.profissional_nome,
    [cli.endereco, cli.cidade].filter(Boolean).join(', ') || 'consulte a clínica',
  ];
}
const MODELO = 'Olá, {{1}}! Lembramos da sua consulta na {{2}}: {{3}}, às {{4}}, com {{5}}. Endereço: {{6}}. Toque em um dos botões para nos avisar.';
const BOTOES = ['Confirmar presença', 'Não poderei ir'];
const textoModelo = (p) => MODELO.replace(/\{\{(\d)\}\}/g, (_, i) => p[Number(i) - 1]);

const SELECT_CONSULTA = `
  SELECT c.*, pa.nome AS paciente_nome, pa.telefone, pa.whatsapp_autorizado, pa.observacoes AS paciente_obs, pr.nome AS profissional_nome
    FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id JOIN profissional pr ON pr.id = c.profissional_id`;

// Envio pela API oficial; sem configuração, simula (nada sai do servidor).
function criarEnviador(cfg, fetchFn = globalThis.fetch) {
  if (!cfg.ativo) return async () => ({ wamid: `simulado-${crypto.randomBytes(8).toString('hex')}`, simulado: true });
  return async ({ telefone, params, mensagemId }) => {
    const corpo = {
      messaging_product: 'whatsapp', to: telefone, type: 'template',
      template: {
        name: cfg.template, language: { code: cfg.idioma },
        components: [
          { type: 'body', parameters: params.map((text) => ({ type: 'text', text })) },
          { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `C:${mensagemId}` }] },
          { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `N:${mensagemId}` }] },
        ],
      },
    };
    const r = await fetchFn(`https://graph.facebook.com/${cfg.versao}/${cfg.phoneNumberId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.messages || !j.messages[0]) {
      const e = j.error || {};
      throw new Error(`${e.code ? `${e.code}: ` : ''}${e.message || `HTTP ${r.status}`}`.slice(0, 300));
    }
    return { wamid: j.messages[0].id, simulado: false };
  };
}

// Pacientes da demonstração têm celulares inventados, que podem existir: com a API ligada, nunca recebem mensagem.
const ehFicticio = (c) => /^Paciente fictício/.test(c.paciente_obs || '');

// Por que uma consulta não recebe lembrete (ou null se pode).

function impedimento(c, agoraStr, cfg = null) {
  if (!['agendada', 'confirmada'].includes(c.status)) return 'Consulta não está agendada ou confirmada.';
  if (c.inicio <= agoraStr) return 'A consulta já passou.';
  if (!c.whatsapp_autorizado) return 'Paciente sem autorização registrada para WhatsApp.';
  if (!celularWhatsApp(c.telefone)) return 'Paciente sem celular válido (DDD + 9 dígitos).';
  if (cfg && cfg.ativo && ehFicticio(c)) return 'Paciente fictício da demonstração: não recebe mensagem real.';
  return null;
}

async function enviarUma(db, c, { cfg, enviar, usuario = null, manual = false }) {
  const telefone = celularWhatsApp(c.telefone);
  let id;
  try {
    id = Number(db.prepare(`INSERT INTO mensagem_whatsapp (consulta_id, paciente_id, consulta_inicio, telefone, manual, usuario_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.paciente_id, c.inicio, telefone, manual ? 1 : 0, usuario ? usuario.id : null).lastInsertRowid);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new ErroNegocio('O lembrete desta consulta já foi enviado.');
    throw e;
  }
  try {
    const r = await enviar({ telefone, params: parametros(db, c), mensagemId: id });
    db.prepare("UPDATE mensagem_whatsapp SET status = ?, wamid = ?, atualizado_em = datetime('now','localtime') WHERE id = ?")
      .run(r.simulado ? 'simulada' : 'enviada', r.wamid, id);
    return { id, ok: true, simulado: r.simulado };
  } catch (e) {
    db.prepare("UPDATE mensagem_whatsapp SET status = 'falhou', erro = ?, atualizado_em = datetime('now','localtime') WHERE id = ?").run(String(e.message).slice(0, 300), id);
    return { id, ok: false, erro: e.message };
  }
}

// Rodada automática: consultas que começam entre "mínimo" e "antecedência" horas a partir de agora, dentro do horário comercial.
async function processar(db, { cfg, enviar, agora = new Date() }) {
  const h = agora.getHours();
  if (h < cfg.horaInicio || h >= cfg.horaFim) return { enviadas: 0, falhas: 0, foraDoHorario: true };
  const agoraStr = u.agora(agora);
  const ate = u.agora(new Date(agora.getTime() + cfg.antecedenciaHoras * 3600e3));
  const de = u.agora(new Date(agora.getTime() + cfg.minimoHoras * 3600e3));
  const lista = db.prepare(`${SELECT_CONSULTA}
     WHERE c.status IN ('agendada','confirmada') AND c.inicio > ? AND c.inicio <= ? AND pa.whatsapp_autorizado = 1
       AND NOT EXISTS (SELECT 1 FROM mensagem_whatsapp m WHERE m.consulta_id = c.id AND m.consulta_inicio = c.inicio AND m.status <> 'falhou')
       AND (SELECT COUNT(*) FROM mensagem_whatsapp m WHERE m.consulta_id = c.id AND m.consulta_inicio = c.inicio) < 3
     ORDER BY c.inicio`).all(de, ate);
  let enviadas = 0, falhas = 0;
  for (const c of lista) {
    if (impedimento(c, agoraStr, cfg)) continue;
    const r = await enviarUma(db, c, { cfg, enviar });
    if (r.ok) enviadas++; else falhas++;
  }
  return { enviadas, falhas, foraDoHorario: false };
}

// Envio manual pela recepção ("Enviar agora").
async function enviarManual(db, consultaId, { cfg, enviar, usuario }) {
  const c = db.prepare(`${SELECT_CONSULTA} WHERE c.id = ?`).get(consultaId);
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  const imp = impedimento(c, u.agora(), cfg);
  if (imp) throw new ErroNegocio(imp);
  return enviarUma(db, c, { cfg, enviar, usuario, manual: true });
}

// ---------- Webhook (avisos da Meta) ----------
function assinaturaValida(appSecret, corpoBruto, cabecalho) {
  if (!appSecret || !cabecalho || !String(cabecalho).startsWith('sha256=')) return false;
  const esperado = crypto.createHmac('sha256', appSecret).update(corpoBruto).digest('hex');
  const recebido = String(cabecalho).slice(7);
  return recebido.length === esperado.length && crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

function aplicarStatus(db, st) {
  const novo = { sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'falhou' }[st.status];
  if (!novo || !st.id) return;
  const m = db.prepare('SELECT * FROM mensagem_whatsapp WHERE wamid = ?').get(st.id);
  if (!m) return;
  if (novo === 'falhou') {
    const e = (st.errors || [])[0] || {};
    db.prepare("UPDATE mensagem_whatsapp SET status = 'falhou', erro = ?, atualizado_em = datetime('now','localtime') WHERE id = ?")
      .run(`${e.code || ''} ${e.title || e.message || 'Falha na entrega'}`.trim().slice(0, 300), m.id);
  } else if ((ORDEM[novo] ?? 0) > (ORDEM[m.status] ?? 0) && m.status !== 'falhou') {
    db.prepare("UPDATE mensagem_whatsapp SET status = ?, atualizado_em = datetime('now','localtime') WHERE id = ?").run(novo, m.id);
  }
}

// Paciente(s) com este celular: para "SAIR" e para achar a conversa de uma resposta em texto.
function pacientesDoCelular(db, telefone) {
  return db.prepare("SELECT id, telefone FROM paciente WHERE telefone IS NOT NULL AND telefone <> ''").all()
    .filter((p) => celularWhatsApp(p.telefone) === telefone).map((p) => p.id);
}

function aplicarMensagem(db, msg, agoraStr) {
  if (!msg.id || db.prepare('SELECT 1 FROM whatsapp_recebida WHERE wamid = ?').get(msg.id)) return;
  db.prepare('INSERT INTO whatsapp_recebida (wamid) VALUES (?)').run(msg.id);
  const from = numeroRecebido(msg.from);
  let payload = null;
  if (msg.type === 'button' && msg.button) payload = msg.button.payload;
  if (msg.type === 'interactive' && msg.interactive && msg.interactive.button_reply) payload = msg.interactive.button_reply.id;
  const b = /^([CN]):(\d+)$/.exec(String(payload || ''));
  if (b) {
    const m = db.prepare('SELECT * FROM mensagem_whatsapp WHERE id = ?').get(Number(b[2]));
    if (!m || m.telefone !== from) return; // botão de outra conversa: ignora
    const c = db.prepare('SELECT * FROM consulta WHERE id = ?').get(m.consulta_id);
    // Resposta a um lembrete antigo (consulta remarcada depois) não muda a agenda: fica para a recepção ver.
    const atual = c && c.inicio === m.consulta_inicio && c.inicio > agoraStr;
    if (b[1] === 'C') {
      db.prepare("UPDATE mensagem_whatsapp SET resposta = 'confirmou', respondido_em = ?, tratado_em = ? WHERE id = ?")
        .run(agoraStr, atual ? agoraStr : null, m.id);
      if (atual && c.status === 'agendada') {
        db.prepare("UPDATE consulta SET status = 'confirmada', atualizado_em = datetime('now','localtime') WHERE id = ?").run(c.id);
      }
    } else {
      db.prepare("UPDATE mensagem_whatsapp SET resposta = 'nao_ira', respondido_em = ?, tratado_em = NULL WHERE id = ?").run(agoraStr, m.id);
    }
    return;
  }
  if (msg.type === 'text' && msg.text) {
    const texto = String(msg.text.body || '').slice(0, 500);
    const pacientes = pacientesDoCelular(db, from);
    if (PALAVRAS_SAIR.test(texto)) {
      for (const p of pacientes) db.prepare("UPDATE paciente SET whatsapp_autorizado = 0, whatsapp_revogado_em = datetime('now','localtime') WHERE id = ?").run(p);
      return;
    }
    const m = db.prepare(`SELECT * FROM mensagem_whatsapp WHERE telefone = ? AND status <> 'falhou' AND criado_em >= datetime('now','localtime','-7 days')
                           ORDER BY id DESC LIMIT 1`).get(from);
    if (m && m.resposta !== 'nao_ira') {
      db.prepare("UPDATE mensagem_whatsapp SET resposta = 'texto', resposta_texto = ?, respondido_em = ?, tratado_em = NULL WHERE id = ?").run(texto, agoraStr, m.id);
    }
  }
}

function processarWebhook(db, corpo, agora = new Date()) {
  const agoraStr = u.agora(agora);
  transacao(db, () => {
    for (const entry of (corpo && corpo.entry) || []) {
      for (const ch of entry.changes || []) {
        const v = ch.value || {};
        for (const st of v.statuses || []) aplicarStatus(db, st);
        for (const msg of v.messages || []) aplicarMensagem(db, msg, agoraStr);
      }
    }
  });
}

// Modo de teste: simula a resposta do paciente pelo mesmo caminho do webhook.
function simularResposta(db, mensagemId, tipo) {
  const m = db.prepare('SELECT * FROM mensagem_whatsapp WHERE id = ?').get(mensagemId);
  if (!m || m.status !== 'simulada') throw new ErroNegocio('Só é possível simular resposta para lembretes do modo de teste.');
  const msg = { id: `simulado-in-${crypto.randomBytes(6).toString('hex')}`, from: m.telefone, type: 'button', button: { payload: `${tipo === 'confirmar' ? 'C' : 'N'}:${m.id}`, text: tipo === 'confirmar' ? BOTOES[0] : BOTOES[1] } };
  processarWebhook(db, { entry: [{ changes: [{ value: { messages: [msg] } }] }] });
}

function marcarTratado(db, mensagemId, usuario) {
  const r = db.prepare("UPDATE mensagem_whatsapp SET tratado_em = datetime('now','localtime'), tratado_por = ? WHERE id = ? AND resposta IS NOT NULL AND tratado_em IS NULL")
    .run(usuario.id, mensagemId);
  if (!r.changes) throw new ErroNegocio('Esta resposta já foi tratada.');
}

const pendentes = (db) => db.prepare("SELECT COUNT(*) AS n FROM mensagem_whatsapp WHERE resposta IN ('nao_ira','texto') AND tratado_em IS NULL").get().n;

// Agendador simples dentro do servidor: roda a cada 5 minutos.
function iniciarAgendador(db, cfg, { intervaloMs = 5 * 60e3, log = console } = {}) {
  const enviar = criarEnviador(cfg);
  let rodando = false;
  const rodada = async () => {
    if (rodando) return;
    rodando = true;
    try {
      const r = await processar(db, { cfg, enviar });
      if (r.enviadas || r.falhas) log.log(`Lembretes WhatsApp${cfg.ativo ? '' : ' (modo de teste)'}: ${r.enviadas} enviados, ${r.falhas} falhas.`);
    } catch (e) { log.error('Lembretes WhatsApp:', e); } finally { rodando = false; }
  };
  setTimeout(rodada, 10e3).unref();
  return setInterval(rodada, intervaloMs).unref();
}

module.exports = {
  STATUS, RESPOSTAS, MODELO, BOTOES, configDoAmbiente, celularWhatsApp, numeroRecebido, parametros, textoModelo, criarEnviador, impedimento,
  processar, enviarManual, assinaturaValida, processarWebhook, simularResposta, marcarTratado, pendentes, iniciarAgendador,
};
