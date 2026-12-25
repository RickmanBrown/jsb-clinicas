// Painel: consultas do dia, faltas e próximos atendimentos.
const u = require('../util');

module.exports = (app, db, cfgBackup = null) => {
  app.get('/', async (req, res) => {
    const us = req.usuario;
    const hoje = u.dataISO();
    const amanha = u.somarDias(hoje, 1);
    const ha30 = u.somarDias(hoje, -30);
    const agora = u.agora();

    // Profissional vê só a própria agenda (em todas as unidades); recepção e administrador, a unidade escolhida.
    const ehProf = us.perfil === 'profissional';
    const unidadeId = req.unidade ? req.unidade.id : null;
    const filtro = ehProf ? 'AND c.profissional_id = ?' : 'AND c.unidade_id = ?';
    const p = ehProf ? [us.profissional_id] : [unidadeId];

    const base = `
      SELECT c.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome, e.nome AS especialidade_nome, un.nome AS unidade_nome
        FROM consulta c
        JOIN unidade un ON un.id = c.unidade_id
        JOIN paciente pa ON pa.id = c.paciente_id
        JOIN profissional pr ON pr.id = c.profissional_id
        LEFT JOIN especialidade e ON e.id = c.especialidade_id`;

    const doDia = (await db.prepare(`${base} WHERE c.inicio >= ? AND c.inicio < ? ${filtro} ORDER BY c.inicio, pr.nome`)
      .all(`${hoje} 00:00`, `${amanha} 00:00`, ...p));

    const contagem = Object.fromEntries(Object.keys(app.locals.ROTULO_STATUS).map((s) => [s, 0]));
    for (const c of doDia) contagem[c.status]++;

    const proximos = (await db.prepare(`${base}
       WHERE c.inicio >= ? AND c.status IN ('agendada','confirmada') ${filtro}
       ORDER BY c.inicio LIMIT 10`).all(agora, ...p));

    const faltas = (await db.prepare(`${base}
       WHERE c.status = 'faltou' AND c.inicio >= ? AND c.inicio < ? ${filtro}
       ORDER BY c.inicio DESC LIMIT 8`).all(`${ha30} 00:00`, `${amanha} 00:00`, ...p));

    const periodo = (await db.prepare(`
      SELECT COUNT(*) FILTER (WHERE c.status = 'faltou') AS faltas,
             COUNT(*) FILTER (WHERE c.status IN ('finalizada','faltou','em_atendimento')) AS realizadas_ou_faltas
        FROM consulta c WHERE c.inicio >= ? AND c.inicio < ? ${filtro}`).get(`${ha30} 00:00`, `${amanha} 00:00`, ...p));
    const taxaFalta = periodo.realizadas_ou_faltas ? Math.round((100 * Number(periodo.faltas)) / Number(periodo.realizadas_ou_faltas)) : 0;

    const recebidoHoje = us.perfil === 'profissional' ? null
      : (await db.prepare(`SELECT COALESCE(SUM(p.valor_centavos), 0) AS t FROM pagamento p JOIN caixa cx ON cx.id = p.caixa_id
                           WHERE cx.unidade_id = ? AND p.data_hora >= ? AND p.data_hora < ?`).get(unidadeId, `${hoje} 00:00`, `${amanha} 00:00`)).t;
    res.render('painel', { recebidoHoje,
      titulo: 'Painel', ativo: 'painel', hoje, doDia, contagem, proximos, faltas,
      faltas30: periodo.faltas || 0, taxaFalta, agora,
      backup: us.perfil === 'admin' && cfgBackup ? (await require('../exportacao').situacao(db, cfgBackup, us.empresa_id)) : null,
    });
  });
};
