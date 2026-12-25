// Regras de agenda: horários de atendimento, conflitos e mudança de status.
const u = require('./util');
const fin = require('./financeiro');
const conv = require('./convenios');
const { transacao } = require('./db');
const { ErroNegocio } = u;

const ROTULO_STATUS = {
  agendada: 'Agendada',
  confirmada: 'Confirmada',
  em_atendimento: 'Em atendimento',
  finalizada: 'Finalizada',
  cancelada: 'Cancelada',
  faltou: 'Faltou',
};

// Transições permitidas e quais perfis podem fazê-las.
const TRANSICOES = {
  agendada: ['confirmada', 'em_atendimento', 'cancelada', 'faltou'],
  confirmada: ['em_atendimento', 'cancelada', 'faltou'],
  em_atendimento: ['finalizada'],
  finalizada: [],
  cancelada: [],
  faltou: [],
};

const PERFIS_POR_STATUS = {
  confirmada: ['admin', 'recepcao'],
  cancelada: ['admin', 'recepcao'],
  em_atendimento: ['admin', 'recepcao', 'profissional'],
  faltou: ['admin', 'recepcao', 'profissional'],
  finalizada: ['admin', 'profissional'],
};

const ATIVOS = "('cancelada','faltou')"; // status que NÃO ocupam horário

function proximosStatus(consulta, usuario) {
  if (usuario.perfil === 'profissional' && consulta.profissional_id !== usuario.profissional_id) return [];
  return (TRANSICOES[consulta.status] || []).filter((s) => {
    if (!PERFIS_POR_STATUS[s].includes(usuario.perfil)) return false;
    if (s === 'faltou' && consulta.inicio > u.agora()) return false; // só depois do horário
    if (s === 'em_atendimento' && consulta.inicio.slice(0, 10) !== u.dataISO()) return false; // só no dia
    return true;
  });
}

// Expediente do profissional no dia (numa unidade, ou em todas se unidadeId não for informado).
async function horariosDoDia(db, profissionalId, data, unidadeId = null) {
  const dia = u.paraDate(data).getDay();
  return db.prepare(`SELECT hora_inicio, hora_fim, unidade_id FROM horario_atendimento
                      WHERE profissional_id = ? AND dia_semana = ? AND (?::bigint IS NULL OR unidade_id = ?) ORDER BY hora_inicio`)
    .all(profissionalId, dia, unidadeId, unidadeId);
}

// Consultas do profissional no dia (de uma unidade, ou de todas).
async function consultasDoDia(db, profissionalId, data, unidadeId = null) {
  return (await db.prepare(`
    SELECT c.*, p.nome AS paciente_nome, p.telefone AS paciente_telefone, e.nome AS especialidade_nome, un.nome AS unidade_nome,
           g.convenio_nome, g.exige_autorizacao, g.numero_guia_operadora, g.cancelada AS guia_cancelada,
           m.status AS wpp_status, m.resposta AS wpp_resposta, m.tratado_em AS wpp_tratado
      FROM consulta c
      JOIN paciente p ON p.id = c.paciente_id
      JOIN unidade un ON un.id = c.unidade_id
      LEFT JOIN especialidade e ON e.id = c.especialidade_id
      LEFT JOIN v_guia g ON g.consulta_id = c.id
      LEFT JOIN mensagem_whatsapp m ON m.id = (SELECT MAX(x.id) FROM mensagem_whatsapp x WHERE x.consulta_id = c.id AND x.consulta_inicio = c.inicio)
     WHERE c.profissional_id = ? AND c.inicio >= ? AND c.inicio < ? AND (?::bigint IS NULL OR c.unidade_id = ?)
     ORDER BY c.inicio`).all(profissionalId, `${data} 00:00`, `${u.somarDias(data, 1)} 00:00`, unidadeId, unidadeId));
}

// Grade do dia na unidade: horários livres e ocupados conforme a duração padrão do profissional.
// Consulta do profissional em outra unidade também ocupa o horário (é a mesma pessoa).
async function gradeDoDia(db, profissionalId, data, unidadeId = null) {
  const prof = (await db.prepare('SELECT duracao_consulta FROM profissional WHERE id = ?').get(profissionalId));
  if (!prof) return [];
  const consultas = (await consultasDoDia(db, profissionalId, data)).filter((c) => !['cancelada', 'faltou'].includes(c.status));
  const agoraStr = u.agora();
  const grade = [];
  for (const h of (await horariosDoDia(db, profissionalId, data, unidadeId))) {
    for (let m = u.minutos(h.hora_inicio); m + prof.duracao_consulta <= u.minutos(h.hora_fim); m += prof.duracao_consulta) {
      const inicio = `${data} ${u.hhmm(m)}`;
      const fim = u.somarMinutos(inicio, prof.duracao_consulta);
      const ocupada = consultas.find((c) => c.inicio < fim && inicio < c.fim);
      grade.push({ hora: u.hhmm(m), inicio, livre: !ocupada && inicio >= agoraStr, passado: inicio < agoraStr, consulta: ocupada || null,
        outraUnidade: !!(ocupada && unidadeId && ocupada.unidade_id !== unidadeId) });
    }
  }
  return grade;
}

async function validarHorario(db, { profissionalId, pacienteId, unidadeId, inicio, fim, ignorarId = 0 }) {
  const data = inicio.slice(0, 10);
  if (data !== fim.slice(0, 10)) throw new ErroNegocio('A consulta deve começar e terminar no mesmo dia.');
  if (inicio < u.agora()) throw new ErroNegocio('Não é possível agendar em data/hora que já passou.');

  const hi = inicio.slice(11), hf = fim.slice(11);
  const dentro = (await horariosDoDia(db, profissionalId, data, unidadeId)).some((h) => h.hora_inicio <= hi && hf <= h.hora_fim);
  if (!dentro) throw new ErroNegocio('Horário fora do expediente do profissional nesta unidade neste dia.');

  const confProf = (await db.prepare(`
    SELECT c.inicio, p.nome, un.nome AS unidade_nome FROM consulta c JOIN paciente p ON p.id = c.paciente_id JOIN unidade un ON un.id = c.unidade_id
     WHERE c.profissional_id = ? AND c.id <> ? AND c.status NOT IN ${ATIVOS}
       AND c.inicio < ? AND ? < c.fim LIMIT 1`).get(profissionalId, ignorarId, fim, inicio));
  if (confProf) {
    throw new ErroNegocio(`Conflito de horário: o profissional já tem consulta às ${confProf.inicio.slice(11)} neste dia (unidade ${confProf.unidade_nome}).`, 409);
  }

  const confPac = (await db.prepare(`
    SELECT c.inicio, pr.nome FROM consulta c JOIN profissional pr ON pr.id = c.profissional_id
     WHERE c.paciente_id = ? AND c.id <> ? AND c.status NOT IN ${ATIVOS}
       AND c.inicio < ? AND ? < c.fim LIMIT 1`).get(pacienteId, ignorarId, fim, inicio));
  if (confPac) {
    throw new ErroNegocio(`Conflito de horário: o paciente já tem consulta com ${confPac.nome} às ${confPac.inicio.slice(11)}.`, 409);
  }
}

function traduzirErroBanco(e) {
  if (String(e.message).includes('CONFLITO_HORARIO')) {
    return new ErroNegocio('Conflito de horário: este horário acabou de ser ocupado.', 409);
  }
  return e;
}

// unidadeId: unidade em que a consulta acontece (a unidade de trabalho de quem agenda).
async function agendar(db, dados, usuario, unidadeId) {
  const pacienteId = u.int(dados.paciente_id);
  const profissionalId = u.int(dados.profissional_id);
  if (!pacienteId || !(await db.prepare('SELECT 1 FROM paciente WHERE id = ?').get(pacienteId))) {
    throw new ErroNegocio('Selecione um paciente válido.');
  }
  const prof = (await db.prepare('SELECT * FROM profissional WHERE id = ? AND ativo = 1').get(profissionalId));
  if (!prof) throw new ErroNegocio('Selecione um profissional ativo.');
  if (usuario.perfil === 'profissional') throw new ErroNegocio('Agendamentos são feitos pela recepção.', 403);
  if (!unidadeId || !(await db.prepare('SELECT 1 FROM unidade WHERE id = ? AND ativo = 1').get(unidadeId))) throw new ErroNegocio('Selecione a unidade da consulta.');

  if (!u.dataValida(dados.data) || !u.horaValida(dados.hora)) throw new ErroNegocio('Informe data e hora válidas.');
  const duracao = u.int(dados.duracao) || prof.duracao_consulta;
  if (duracao < 5 || duracao > 480) throw new ErroNegocio('Duração deve estar entre 5 e 480 minutos.');

  const especs = (await db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?')
    .all(profissionalId)).map((r) => r.especialidade_id);
  let especialidadeId = u.int(dados.especialidade_id) || especs[0] || null;
  if (especialidadeId && !especs.includes(especialidadeId)) {
    throw new ErroNegocio('O profissional não atende essa especialidade.');
  }

  const inicio = `${dados.data} ${dados.hora}`;
  const fim = u.somarMinutos(inicio, duracao);
  (await validarHorario(db, { profissionalId, pacienteId, unidadeId, inicio, fim }));
  const convenioId = u.int(dados.convenio_id);
  // Convênio: valor vem da tabela do convênio; o paciente paga só a coparticipação.
  const prep = convenioId ? (await conv.prepararAtendimento(db, { pacienteId, profissionalId, especialidadeId, convenioId, data: dados.data })) : null;
  const valor = prep ? null : fin.lerMoeda(dados.valor); // particular: vazio = preço da tabela

  try {
    return (await transacao(db, async () => {
      const r = (await db.prepare(`
        INSERT INTO consulta (unidade_id, paciente_id, profissional_id, especialidade_id, inicio, fim, observacao, criado_por)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(unidadeId, pacienteId, profissionalId, especialidadeId, inicio, fim, u.txt(dados.observacao, 500), usuario.id));
      const id = Number(r.lastInsertRowid);
      if (prep) {
        (await conv.criarGuia(db, id, prep, usuario, dados));
        if (prep.copart > 0) (await fin.criarCobranca(db, id, prep.copart, usuario));
      } else {
        (await fin.criarCobranca(db, id, valor, usuario));
      }
      return id;
    }));
  } catch (e) {
    throw traduzirErroBanco(e);
  }
}

async function remarcar(db, id, dados, usuario) {
  const c = (await db.prepare('SELECT * FROM consulta WHERE id = ?').get(id));
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  if (!['admin', 'recepcao'].includes(usuario.perfil)) throw new ErroNegocio('Sem permissão para remarcar.', 403);
  if (!['agendada', 'confirmada'].includes(c.status)) throw new ErroNegocio('Só é possível remarcar consultas agendadas ou confirmadas.');
  if (!u.dataValida(dados.data) || !u.horaValida(dados.hora)) throw new ErroNegocio('Informe data e hora válidas.');

  const duracao = (u.paraDate(c.fim) - u.paraDate(c.inicio)) / 60000;
  const inicio = `${dados.data} ${dados.hora}`;
  const fim = u.somarMinutos(inicio, duracao);
  (await validarHorario(db, { profissionalId: c.profissional_id, pacienteId: c.paciente_id, unidadeId: c.unidade_id, inicio, fim, ignorarId: c.id }));
  const trocarCarteirinha = (await conv.conferirRemarcacao(db, id, dados.data));
  try {
    (await transacao(db, async () => {
      (await db.prepare(`UPDATE consulta SET inicio = ?, fim = ?, status = 'agendada', atualizado_em = agora() WHERE id = ?`)
        .run(inicio, fim, id));
      if (trocarCarteirinha) await trocarCarteirinha();
    }));
  } catch (e) {
    throw traduzirErroBanco(e);
  }
}

async function mudarStatus(db, id, novo, usuario) {
  const c = (await db.prepare('SELECT * FROM consulta WHERE id = ?').get(id));
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  if (!proximosStatus(c, usuario).includes(novo)) {
    throw new ErroNegocio(`Não é possível passar de "${ROTULO_STATUS[c.status]}" para "${ROTULO_STATUS[novo] || novo}".`, 403);
  }
  (await transacao(db, async () => {
    (await db.prepare(`UPDATE consulta SET status = ?, atualizado_em = agora() WHERE id = ?`).run(novo, id));
    if (['cancelada', 'faltou'].includes(novo)) {
      (await fin.aoCancelarConsulta(db, id, novo));
      (await conv.aoCancelarConsulta(db, id));
    }
  }));
}

module.exports = {
  ROTULO_STATUS, proximosStatus, gradeDoDia, consultasDoDia, horariosDoDia, agendar, remarcar, mudarStatus,
};
