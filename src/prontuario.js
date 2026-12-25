// Prontuário: acesso restrito ao profissional do paciente, versões imutáveis e log de acesso.
const u = require('./util');
const { transacao } = require('./db');
const { ErroNegocio } = u;

const CAMPOS_FIXOS = [
  ['queixa', 'Queixa principal'],
  ['historico', 'Histórico'],
  ['alergias', 'Alergias'],
  ['evolucao', 'Evolução'],
  ['conduta', 'Conduta'],
];

async function registrarLog(db, { usuario, pacienteId = null, prontuarioId = null, documentoId = null, acao, detalhe = null, ip = null }) {
  (await db.prepare('INSERT INTO log_acesso (usuario_id, paciente_id, prontuario_id, documento_id, acao, detalhe, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(usuario ? usuario.id : null, pacienteId, prontuarioId, documentoId, acao, detalhe, ip));
}

// "Seus pacientes": quem tem (ou teve) consulta não cancelada com o profissional.
async function podeAcessar(db, usuario, pacienteId) {
  if (!usuario || usuario.perfil !== 'profissional' || !usuario.profissional_id) return false;
  return !!(await db.prepare(`
    SELECT 1 FROM consulta WHERE paciente_id = ? AND profissional_id = ? AND status <> 'cancelada' LIMIT 1`)
    .get(pacienteId, usuario.profissional_id));
}

// Lança erro e registra a tentativa negada.
async function exigirAcesso(db, usuario, pacienteId, ip, prontuarioId = null) {
  if (!(await podeAcessar(db, usuario, pacienteId))) {
    (await registrarLog(db, { usuario, pacienteId, prontuarioId, acao: 'negado', ip }));
    throw new ErroNegocio('Acesso ao prontuário restrito ao profissional que atende o paciente.', 403);
  }
}

const SELECT_REGISTRO = `
  SELECT p.*, COALESCE(p.registro_id, p.id) AS grupo,
         pr.nome AS profissional_nome, pr.registro AS profissional_registro,
         e.nome AS especialidade_nome, us.nome AS autor_nome,
         c.inicio AS consulta_inicio,
         (SELECT COUNT(*) FROM prontuario q WHERE COALESCE(q.registro_id, q.id) = COALESCE(p.registro_id, p.id)) AS total_versoes
    FROM prontuario p
    JOIN profissional pr ON pr.id = p.profissional_id
    LEFT JOIN especialidade e ON e.id = p.especialidade_id
    LEFT JOIN usuario us ON us.id = p.criado_por
    LEFT JOIN consulta c ON c.id = p.consulta_id`;

// Versão mais recente de cada registro do paciente.
async function listarRegistros(db, pacienteId) {
  return (await db.prepare(`${SELECT_REGISTRO}
     WHERE p.paciente_id = ?
       AND p.versao = (SELECT MAX(q.versao) FROM prontuario q WHERE COALESCE(q.registro_id, q.id) = COALESCE(p.registro_id, p.id))
     ORDER BY grupo DESC`)
    .all(pacienteId));
}

async function obterVersao(db, id) {
  const r = (await db.prepare(`${SELECT_REGISTRO} WHERE p.id = ?`).get(id));
  if (!r) return null;
  r.respostas = (await db.prepare(`
    SELECT rf.*, cf.tipo FROM resposta_ficha rf JOIN campo_ficha cf ON cf.id = rf.campo_ficha_id
     WHERE rf.prontuario_id = ? ORDER BY cf.ordem, cf.id`).all(id));
  r.ultima = r.versao === (await db.prepare('SELECT MAX(versao) AS v FROM prontuario WHERE COALESCE(registro_id, id) = ?').get(r.grupo)).v;
  return r;
}

async function historico(db, grupo) {
  const versoes = await db.prepare(`${SELECT_REGISTRO} WHERE COALESCE(p.registro_id, p.id) = ? ORDER BY p.versao DESC`).all(grupo);
  for (const r of versoes) r.respostas = await db.prepare('SELECT * FROM resposta_ficha WHERE prontuario_id = ?').all(r.id);
  return versoes;
}

async function modeloAtivo(db, especialidadeId) {
  if (!especialidadeId) return null;
  const m = (await db.prepare('SELECT * FROM modelo_ficha WHERE especialidade_id = ? AND ativo = 1').get(especialidadeId));
  if (!m) return null;
  m.campos = (await db.prepare('SELECT * FROM campo_ficha WHERE modelo_ficha_id = ? AND ativo = 1 ORDER BY ordem, id').all(m.id));
  return m;
}

async function camposParaCorrecao(db, versao) {
  if (!versao.modelo_ficha_id) return [];
  return (await db.prepare(`
    SELECT * FROM campo_ficha WHERE modelo_ficha_id = ?
       AND (ativo = 1 OR id IN (SELECT campo_ficha_id FROM resposta_ficha WHERE prontuario_id = ?))
     ORDER BY ordem, id`).all(versao.modelo_ficha_id, versao.id));
}

function validarCampos(campos, dados) {
  const respostas = [];
  for (const c of campos) {
    let v = u.txt(dados[`campo_${c.id}`], 5000);
    if (v !== null) {
      if (c.tipo === 'numero') {
        const n = Number(v.replace(',', '.'));
        if (!Number.isFinite(n)) throw new ErroNegocio(`"${c.rotulo}" deve ser um número.`);
        v = String(n);
      } else if (c.tipo === 'data' && !u.dataValida(v)) {
        throw new ErroNegocio(`"${c.rotulo}" deve ser uma data válida.`);
      } else if (c.tipo === 'sim_nao' && !['sim', 'nao'].includes(v)) {
        throw new ErroNegocio(`"${c.rotulo}" deve ser Sim ou Não.`);
      } else if (c.tipo === 'selecao') {
        const ops = (c.opcoes || '').split(';').map((s) => s.trim()).filter(Boolean);
        if (!ops.includes(v)) throw new ErroNegocio(`Opção inválida em "${c.rotulo}".`);
      }
    }
    if (c.obrigatorio && v === null) throw new ErroNegocio(`Preencha o campo obrigatório "${c.rotulo}".`);
    respostas.push({ campo: c, valor: v });
  }
  return respostas;
}

function lerFixos(dados) {
  const f = {};
  for (const [k] of CAMPOS_FIXOS) f[k] = u.txt(dados[k], 20000);
  return f;
}

async function inserirVersao(db, base, fixos, respostas, usuario) {
  const r = (await db.prepare(`
    INSERT INTO prontuario (registro_id, versao, paciente_id, profissional_id, especialidade_id, consulta_id, modelo_ficha_id,
                            queixa, historico, alergias, evolucao, conduta, motivo_correcao, criado_por)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    base.registro_id, base.versao, base.paciente_id, base.profissional_id, base.especialidade_id, base.consulta_id,
    base.modelo_ficha_id, fixos.queixa, fixos.historico, fixos.alergias, fixos.evolucao, fixos.conduta,
    base.motivo_correcao, usuario.id));
  const id = Number(r.lastInsertRowid);
  const ins = db.prepare('INSERT INTO resposta_ficha (prontuario_id, campo_ficha_id, rotulo, valor) VALUES (?, ?, ?, ?)');
  for (const { campo, valor } of respostas) if (valor !== null) (await ins.run(id, campo.id, campo.rotulo, valor));
  return id;
}

async function criar(db, usuario, pacienteId, dados, ip) {
  (await exigirAcesso(db, usuario, pacienteId, ip));
  const profId = usuario.profissional_id;
  const especs = (await db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?')
    .all(profId)).map((r) => r.especialidade_id);

  let consultaId = u.int(dados.consulta_id);
  let especialidadeId = u.int(dados.especialidade_id);
  if (consultaId) {
    const c = (await db.prepare('SELECT * FROM consulta WHERE id = ? AND paciente_id = ? AND profissional_id = ?').get(consultaId, pacienteId, profId));
    if (!c) throw new ErroNegocio('Consulta inválida para este registro.');
    if (!['em_atendimento', 'finalizada'].includes(c.status)) {
      throw new ErroNegocio('Inicie o atendimento antes de registrar no prontuário.');
    }
    especialidadeId = especialidadeId || c.especialidade_id;
  } else {
    consultaId = null;
  }
  especialidadeId = especialidadeId || especs[0] || null;
  if (especialidadeId && !especs.includes(especialidadeId)) throw new ErroNegocio('Especialidade não vinculada ao profissional.');

  const fixos = lerFixos(dados);
  if (!Object.values(fixos).some(Boolean)) throw new ErroNegocio('Preencha ao menos um campo do prontuário.');
  const modelo = (await modeloAtivo(db, especialidadeId));
  const respostas = validarCampos(modelo ? modelo.campos : [], dados);

  return (await transacao(db, async () => {
    const id = (await inserirVersao(db, {
      registro_id: null, versao: 1, paciente_id: pacienteId, profissional_id: profId, especialidade_id: especialidadeId,
      consulta_id: consultaId, modelo_ficha_id: modelo ? modelo.id : null, motivo_correcao: null,
    }, fixos, respostas, usuario));
    (await registrarLog(db, { usuario, pacienteId, prontuarioId: id, acao: 'criar', ip }));
    return id;
  }));
}

async function corrigir(db, usuario, versaoId, dados, ip) {
  const atual = (await obterVersao(db, versaoId));
  if (!atual) throw new ErroNegocio('Registro não encontrado.', 404);
  (await exigirAcesso(db, usuario, atual.paciente_id, ip, atual.id));
  if (atual.profissional_id !== usuario.profissional_id) {
    throw new ErroNegocio('Somente o profissional autor pode corrigir este registro.', 403);
  }
  if (!atual.ultima) throw new ErroNegocio('Este registro já foi corrigido. Corrija a versão mais recente.', 409);
  const motivo = u.txt(dados.motivo_correcao, 500);
  if (!motivo) throw new ErroNegocio('Informe o motivo da correção.');

  const fixos = lerFixos(dados);
  if (!Object.values(fixos).some(Boolean)) throw new ErroNegocio('Preencha ao menos um campo do prontuário.');
  const respostas = validarCampos((await camposParaCorrecao(db, atual)), dados);

  return (await transacao(db, async () => {
    const id = (await inserirVersao(db, {
      registro_id: atual.grupo, versao: atual.versao + 1, paciente_id: atual.paciente_id,
      profissional_id: atual.profissional_id, especialidade_id: atual.especialidade_id, consulta_id: atual.consulta_id,
      modelo_ficha_id: atual.modelo_ficha_id, motivo_correcao: motivo,
    }, fixos, respostas, usuario));
    (await registrarLog(db, { usuario, pacienteId: atual.paciente_id, prontuarioId: id, acao: 'corrigir', detalhe: `versão ${atual.versao + 1}`, ip }));
    return id;
  }));
}

module.exports = {
  CAMPOS_FIXOS, registrarLog, podeAcessar, exigirAcesso, listarRegistros, obterVersao, historico,
  modeloAtivo, camposParaCorrecao, criar, corrigir,
};
