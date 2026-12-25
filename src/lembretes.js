// Lembretes de consulta por WhatsApp (API oficial da Meta, WhatsApp Business Cloud API).
// Só para pacientes com autorização registrada. A mensagem não leva especialidade nem nada clínico:
// nome, data, hora, profissional e endereço. Sem a conta da Meta configurada, funciona em modo de teste (simulado).
const crypto = require('node:crypto');
const u = require('./util');
const { transacao, comEmpresa } = require('./db');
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
async function parametros(db, consulta) {
  const cli = (await db.prepare(`SELECT un.*, e.nome AS empresa_nome FROM unidade un JOIN empresa e ON e.id = un.empresa_id WHERE un.id = ?`).get(consulta.unidade_id)) || {};
  const dia = u.DIAS[u.paraDate(consulta.inicio.slice(0, 10)).getDay()].toLowerCase();
  return [
    primeiroNome(consulta.paciente_nome),
    cli.razao_social || cli.empresa_nome || 'JSB Clínicas',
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
    id = Number((await db.prepare(`INSERT INTO mensagem_whatsapp (consulta_id, paciente_id, consulta_inicio, telefone, manual, usuario_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.paciente_id, c.inicio, telefone, manual ? 1 : 0, usuario ? usuario.id : null)).lastInsertRowid);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new ErroNegocio('O lembrete desta consulta já foi enviado.');
    throw e;
  }
  try {
    const r = await enviar({ telefone, params: (await parametros(db, c)), mensagemId: id });
    (await db.prepare("UPDATE mensagem_whatsapp SET status = ?, wamid = ?, atualizado_em = agora() WHERE id = ?")
      .run(r.simulado ? 'simulada' : 'enviada', r.wamid, id));
    return { id, ok: true, simulado: r.simulado };
  } catch (e) {
    (await db.prepare("UPDATE mensagem_whatsapp SET status = 'falhou', erro = ?, atualizado_em = agora() WHERE id = ?").run(String(e.message).slice(0, 300), id));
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
  const lista = (await db.prepare(`${SELECT_CONSULTA}
     WHERE c.status IN ('agendada','confirmada') AND c.inicio > ? AND c.inicio <= ? AND pa.whatsapp_autorizado = 1
       AND NOT EXISTS (SELECT 1 FROM mensagem_whatsapp m WHERE m.consulta_id = c.id AND m.consulta_inicio = c.inicio AND m.status <> 'falhou')
       AND (SELECT COUNT(*) FROM mensagem_whatsapp m WHERE m.consulta_id = c.id AND m.consulta_inicio = c.inicio) < 3
     ORDER BY c.inicio`).all(de, ate));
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
  const c = (await db.prepare(`${SELECT_CONSULTA} WHERE c.id = ?`).get(consultaId));
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  const imp = impedimento(c, u.agora(), cfg);
  if (imp) throw new ErroNegocio(imp);
  return (await enviarUma(db, c, { cfg, enviar, usuario, manual: true }));
}

// ---------- Webhook (avisos da Meta) ----------
function assinaturaValida(appSecret, corpoBruto, cabecalho) {
  if (!appSecret || !cabecalho || !String(cabecalho).startsWith('sha256=')) return false;
  const esperado = crypto.createHmac('sha256', appSecret).update(corpoBruto).digest('hex');
  const recebido = String(cabecalho).slice(7);
  return recebido.length === esperado.length && crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

async function aplicarStatus(db, st) {
  const novo = { sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'falhou' }[st.status];
  if (!novo || !st.id) return;
  const m = (await db.prepare('SELECT * FROM mensagem_whatsapp WHERE wamid = ?').get(st.id));
  if (!m) return;
  if (novo === 'falhou') {
    const e = (st.errors || [])[0] || {};
    (await db.prepare("UPDATE mensagem_whatsapp SET status = 'falhou', erro = ?, atualizado_em = agora() WHERE id = ?")
      .run(`${e.code || ''} ${e.title || e.message || 'Falha na entrega'}`.trim().slice(0, 300), m.id));
  } else if ((ORDEM[novo] ?? 0) > (ORDEM[m.status] ?? 0) && m.status !== 'falhou') {
    (await db.prepare("UPDATE mensagem_whatsapp SET status = ?, atualizado_em = agora() WHERE id = ?").run(novo, m.id));
  }
}

// Paciente(s) com este celular: para "SAIR" e para achar a conversa de uma resposta em texto.
async function pacientesDoCelular(db, telefone) {
  return (await db.prepare("SELECT id, telefone FROM paciente WHERE telefone IS NOT NULL AND telefone <> ''").all())
    .filter((p) => celularWhatsApp(p.telefone) === telefone).map((p) => p.id);
}

// O aviso da Meta não diz de qual empresa é: descobre pela mensagem enviada e trata dentro dela.
const empresaDaMensagem = async (db, id, wamid, telefone) =>
  (await comEmpresa(null, () => db.prepare('SELECT whatsapp_empresa(?::bigint, ?::text, ?::text) AS e').get(id, wamid, telefone))).e;

async function aplicarMensagem(db, msg, agoraStr) {
  if (!msg.id) return;
  const nova = await comEmpresa(null, () => db.prepare('INSERT INTO whatsapp_recebida (wamid) VALUES (?) ON CONFLICT (wamid) DO NOTHING').run(msg.id));
  if (!nova.changes) return; // aviso repetido
  const from = numeroRecebido(msg.from);
  let payload = null;
  if (msg.type === 'button' && msg.button) payload = msg.button.payload;
  if (msg.type === 'interactive' && msg.interactive && msg.interactive.button_reply) payload = msg.interactive.button_reply.id;
  const b = /^([CN]):(\d+)$/.exec(String(payload || ''));
  if (b) {
    const emp = await empresaDaMensagem(db, Number(b[2]), null, null);
    if (!emp) return;
    await comEmpresa(emp, () => transacao(db, async () => {
      const m = await db.prepare('SELECT * FROM mensagem_whatsapp WHERE id = ? FOR UPDATE').get(Number(b[2]));
      if (!m || m.telefone !== from) return; // botão de outra conversa: ignora
      const c = await db.prepare('SELECT * FROM consulta WHERE id = ?').get(m.consulta_id);
      // Resposta a um lembrete antigo (consulta remarcada depois) não muda a agenda: fica para a recepção ver.
      const atual = c && c.inicio === m.consulta_inicio && c.inicio > agoraStr;
      if (b[1] === 'C') {
        await db.prepare("UPDATE mensagem_whatsapp SET resposta = 'confirmou', respondido_em = ?, tratado_em = ? WHERE id = ?")
          .run(agoraStr, atual ? agoraStr : null, m.id);
        if (atual && c.status === 'agendada') {
          await db.prepare("UPDATE consulta SET status = 'confirmada', atualizado_em = agora() WHERE id = ?").run(c.id);
        }
      } else {
        await db.prepare("UPDATE mensagem_whatsapp SET resposta = 'nao_ira', respondido_em = ?, tratado_em = NULL WHERE id = ?").run(agoraStr, m.id);
      }
    }));
    return;
  }
  if (msg.type === 'text' && msg.text) {
    const texto = String(msg.text.body || '').slice(0, 500);
    if (PALAVRAS_SAIR.test(texto)) {
      // Vale em todas as clínicas que mandaram lembrete para este número.
      const empresas = await comEmpresa(null, () => db.prepare('SELECT empresa_id FROM whatsapp_empresas_do_telefone(?)').all(from));
      for (const { empresa_id: emp } of empresas) {
        await comEmpresa(emp, async () => {
          for (const p of await pacientesDoCelular(db, from)) {
            await db.prepare('UPDATE paciente SET whatsapp_autorizado = 0, whatsapp_revogado_em = agora() WHERE id = ?').run(p);
          }
        });
      }
      return;
    }
    const emp = await empresaDaMensagem(db, null, null, from);
    if (!emp) return;
    await comEmpresa(emp, async () => {
      const m = await db.prepare(`SELECT * FROM mensagem_whatsapp WHERE telefone = ? AND status <> 'falhou'
          AND criado_em >= to_char(localtimestamp - interval '7 days', 'YYYY-MM-DD HH24:MI:SS') ORDER BY id DESC LIMIT 1`).get(from);
      if (m && m.resposta !== 'nao_ira') {
        await db.prepare("UPDATE mensagem_whatsapp SET resposta = 'texto', resposta_texto = ?, respondido_em = ?, tratado_em = NULL WHERE id = ?").run(texto, agoraStr, m.id);
      }
    });
  }
}
async function processarWebhook(db, corpo, agora = new Date()) {
  const agoraStr = u.agora(agora);
  for (const entry of (corpo && corpo.entry) || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      for (const st of v.statuses || []) {
        const emp = st.id ? await empresaDaMensagem(db, null, st.id, null) : null;
        if (emp) await comEmpresa(emp, () => aplicarStatus(db, st));
      }
      for (const msg of v.messages || []) await aplicarMensagem(db, msg, agoraStr);
    }
  }
}
async function simularResposta(db, mensagemId, tipo) {
  const m = (await db.prepare('SELECT * FROM mensagem_whatsapp WHERE id = ?').get(mensagemId));
  if (!m || m.status !== 'simulada') throw new ErroNegocio('Só é possível simular resposta para lembretes do modo de teste.');
  const msg = { id: `simulado-in-${crypto.randomBytes(6).toString('hex')}`, from: m.telefone, type: 'button', button: { payload: `${tipo === 'confirmar' ? 'C' : 'N'}:${m.id}`, text: tipo === 'confirmar' ? BOTOES[0] : BOTOES[1] } };
  (await processarWebhook(db, { entry: [{ changes: [{ value: { messages: [msg] } }] }] }));
}

async function marcarTratado(db, mensagemId, usuario) {
  const r = (await db.prepare("UPDATE mensagem_whatsapp SET tratado_em = agora(), tratado_por = ? WHERE id = ? AND resposta IS NOT NULL AND tratado_em IS NULL")
    .run(usuario.id, mensagemId));
  if (!r.changes) throw new ErroNegocio('Esta resposta já foi tratada.');
}

const pendentes = async (db) => (await db.prepare("SELECT COUNT(*) AS n FROM mensagem_whatsapp WHERE resposta IN ('nao_ira','texto') AND tratado_em IS NULL").get()).n;

// Agendador simples dentro do servidor: roda a cada 5 minutos.
function iniciarAgendador(db, cfg, { intervaloMs = 5 * 60e3, log = console } = {}) {
  const enviar = criarEnviador(cfg);
  let rodando = false;
  const rodada = async () => {
    if (rodando) return;
    rodando = true;
    try {
      const empresas = await comEmpresa(null, () => db.prepare('SELECT id FROM empresas_ativas()').all());
      for (const { id } of empresas) {
        try {
          const r = await comEmpresa(id, () => processar(db, { cfg, enviar }));
          if (r.enviadas || r.falhas) log.log(`Lembretes WhatsApp${cfg.ativo ? '' : ' (modo de teste)'}, empresa ${id}: ${r.enviadas} enviados, ${r.falhas} falhas.`);
        } catch (e) { log.error(`Lembretes WhatsApp, empresa ${id}:`, e); }
      }
    } catch (e) { log.error('Lembretes WhatsApp:', e); } finally { rodando = false; }
  };
  setTimeout(rodada, 10e3).unref();
  return setInterval(rodada, intervaloMs).unref();
}

module.exports = {
  STATUS, RESPOSTAS, MODELO, BOTOES, configDoAmbiente, celularWhatsApp, numeroRecebido, parametros, textoModelo, criarEnviador, impedimento,
  processar, enviarManual, assinaturaValida, processarWebhook, simularResposta, marcarTratado, pendentes, iniciarAgendador,
};
