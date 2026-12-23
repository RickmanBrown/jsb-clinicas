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

function horariosDoDia(db, profissionalId, data) {
  const dia = u.paraDate(data).getDay();
  return db.prepare(
    'SELECT hora_inicio, hora_fim FROM horario_atendimento WHERE profissional_id = ? AND dia_semana = ? ORDER BY hora_inicio'
  ).all(profissionalId, dia);
}

function consultasDoDia(db, profissionalId, data) {
  return db.prepare(`
    SELECT c.*, p.nome AS paciente_nome, p.telefone AS paciente_telefone, e.nome AS especialidade_nome,
           g.convenio_nome, g.exige_autorizacao, g.numero_guia_operadora, g.cancelada AS guia_cancelada,
           m.status AS wpp_status, m.resposta AS wpp_resposta, m.tratado_em AS wpp_tratado
      FROM consulta c
      JOIN paciente p ON p.id = c.paciente_id
      LEFT JOIN especialidade e ON e.id = c.especialidade_id
      LEFT JOIN v_guia g ON g.consulta_id = c.id
      LEFT JOIN mensagem_whatsapp m ON m.id = (SELECT MAX(x.id) FROM mensagem_whatsapp x WHERE x.consulta_id = c.id AND x.consulta_inicio = c.inicio)
     WHERE c.profissional_id = ? AND c.inicio >= ? AND c.inicio < ?
     ORDER BY c.inicio`).all(profissionalId, `${data} 00:00`, `${u.somarDias(data, 1)} 00:00`);
}

// Grade do dia: horários livres e ocupados conforme a duração padrão do profissional.
function gradeDoDia(db, profissionalId, data) {
  const prof = db.prepare('SELECT duracao_consulta FROM profissional WHERE id = ?').get(profissionalId);
  if (!prof) return [];
  const consultas = consultasDoDia(db, profissionalId, data).filter((c) => !['cancelada', 'faltou'].includes(c.status));
  const agoraStr = u.agora();
  const grade = [];
  for (const h of horariosDoDia(db, profissionalId, data)) {
    for (let m = u.minutos(h.hora_inicio); m + prof.duracao_consulta <= u.minutos(h.hora_fim); m += prof.duracao_consulta) {
      const inicio = `${data} ${u.hhmm(m)}`;
      const fim = u.somarMinutos(inicio, prof.duracao_consulta);
      const ocupada = consultas.find((c) => c.inicio < fim && inicio < c.fim);
      grade.push({ hora: u.hhmm(m), inicio, livre: !ocupada && inicio >= agoraStr, passado: inicio < agoraStr, consulta: ocupada || null });
    }
  }
  return grade;
}

function validarHorario(db, { profissionalId, pacienteId, inicio, fim, ignorarId = 0 }) {
  const data = inicio.slice(0, 10);
  if (data !== fim.slice(0, 10)) throw new ErroNegocio('A consulta deve começar e terminar no mesmo dia.');
  if (inicio < u.agora()) throw new ErroNegocio('Não é possível agendar em data/hora que já passou.');

  const hi = inicio.slice(11), hf = fim.slice(11);
  const dentro = horariosDoDia(db, profissionalId, data).some((h) => h.hora_inicio <= hi && hf <= h.hora_fim);
  if (!dentro) throw new ErroNegocio('Horário fora do expediente do profissional neste dia.');

  const confProf = db.prepare(`
    SELECT c.inicio, p.nome FROM consulta c JOIN paciente p ON p.id = c.paciente_id
     WHERE c.profissional_id = ? AND c.id <> ? AND c.status NOT IN ${ATIVOS}
       AND c.inicio < ? AND ? < c.fim LIMIT 1`).get(profissionalId, ignorarId, fim, inicio);
  if (confProf) {
    throw new ErroNegocio(`Conflito de horário: o profissional já tem consulta às ${confProf.inicio.slice(11)} neste dia.`, 409);
  }

  const confPac = db.prepare(`
    SELECT c.inicio, pr.nome FROM consulta c JOIN profissional pr ON pr.id = c.profissional_id
     WHERE c.paciente_id = ? AND c.id <> ? AND c.status NOT IN ${ATIVOS}
       AND c.inicio < ? AND ? < c.fim LIMIT 1`).get(pacienteId, ignorarId, fim, inicio);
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

function agendar(db, dados, usuario) {
  const pacienteId = u.int(dados.paciente_id);
  const profissionalId = u.int(dados.profissional_id);
  if (!pacienteId || !db.prepare('SELECT 1 FROM paciente WHERE id = ?').get(pacienteId)) {
    throw new ErroNegocio('Selecione um paciente válido.');
  }
  const prof = db.prepare('SELECT * FROM profissional WHERE id = ? AND ativo = 1').get(profissionalId);
  if (!prof) throw new ErroNegocio('Selecione um profissional ativo.');
  if (usuario.perfil === 'profissional') throw new ErroNegocio('Agendamentos são feitos pela recepção.', 403);

  if (!u.dataValida(dados.data) || !u.horaValida(dados.hora)) throw new ErroNegocio('Informe data e hora válidas.');
  const duracao = u.int(dados.duracao) || prof.duracao_consulta;
  if (duracao < 5 || duracao > 480) throw new ErroNegocio('Duração deve estar entre 5 e 480 minutos.');

  const especs = db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?')
    .all(profissionalId).map((r) => r.especialidade_id);
  let especialidadeId = u.int(dados.especialidade_id) || especs[0] || null;
  if (especialidadeId && !especs.includes(especialidadeId)) {
    throw new ErroNegocio('O profissional não atende essa especialidade.');
  }

  const inicio = `${dados.data} ${dados.hora}`;
  const fim = u.somarMinutos(inicio, duracao);
  validarHorario(db, { profissionalId, pacienteId, inicio, fim });
  const convenioId = u.int(dados.convenio_id);
  // Convênio: valor vem da tabela do convênio; o paciente paga só a coparticipação.
  const prep = convenioId ? conv.prepararAtendimento(db, { pacienteId, profissionalId, especialidadeId, convenioId, data: dados.data }) : null;
  const valor = prep ? null : fin.lerMoeda(dados.valor); // particular: vazio = preço da tabela

  try {
    return transacao(db, () => {
      const r = db.prepare(`
        INSERT INTO consulta (paciente_id, profissional_id, especialidade_id, inicio, fim, observacao, criado_por)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(pacienteId, profissionalId, especialidadeId, inicio, fim, u.txt(dados.observacao, 500), usuario.id);
      const id = Number(r.lastInsertRowid);
      if (prep) {
        conv.criarGuia(db, id, prep, usuario, dados);
        if (prep.copart > 0) fin.criarCobranca(db, id, prep.copart, usuario);
      } else {
        fin.criarCobranca(db, id, valor, usuario);
      }
      return id;
    });
  } catch (e) {
    throw traduzirErroBanco(e);
  }
}

function remarcar(db, id, dados, usuario) {
  const c = db.prepare('SELECT * FROM consulta WHERE id = ?').get(id);
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  if (!['admin', 'recepcao'].includes(usuario.perfil)) throw new ErroNegocio('Sem permissão para remarcar.', 403);
  if (!['agendada', 'confirmada'].includes(c.status)) throw new ErroNegocio('Só é possível remarcar consultas agendadas ou confirmadas.');
  if (!u.dataValida(dados.data) || !u.horaValida(dados.hora)) throw new ErroNegocio('Informe data e hora válidas.');

  const duracao = (u.paraDate(c.fim) - u.paraDate(c.inicio)) / 60000;
  const inicio = `${dados.data} ${dados.hora}`;
  const fim = u.somarMinutos(inicio, duracao);
  validarHorario(db, { profissionalId: c.profissional_id, pacienteId: c.paciente_id, inicio, fim, ignorarId: c.id });
  const trocarCarteirinha = conv.conferirRemarcacao(db, id, dados.data);
  try {
    transacao(db, () => {
      db.prepare(`UPDATE consulta SET inicio = ?, fim = ?, status = 'agendada', atualizado_em = datetime('now','localtime') WHERE id = ?`)
        .run(inicio, fim, id);
      if (trocarCarteirinha) trocarCarteirinha();
    });
  } catch (e) {
    throw traduzirErroBanco(e);
  }
}

function mudarStatus(db, id, novo, usuario) {
  const c = db.prepare('SELECT * FROM consulta WHERE id = ?').get(id);
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  if (!proximosStatus(c, usuario).includes(novo)) {
    throw new ErroNegocio(`Não é possível passar de "${ROTULO_STATUS[c.status]}" para "${ROTULO_STATUS[novo] || novo}".`, 403);
  }
  transacao(db, () => {
    db.prepare(`UPDATE consulta SET status = ?, atualizado_em = datetime('now','localtime') WHERE id = ?`).run(novo, id);
    if (['cancelada', 'faltou'].includes(novo)) {
      fin.aoCancelarConsulta(db, id, novo);
      conv.aoCancelarConsulta(db, id);
    }
  });
}

module.exports = {
  ROTULO_STATUS, proximosStatus, gradeDoDia, consultasDoDia, horariosDoDia, agendar, remarcar, mudarStatus,
};
