// Painel: consultas do dia, faltas e próximos atendimentos.
const u = require('../util');

module.exports = (app, db, cfgBackup = null) => {
  app.get('/', (req, res) => {
    const us = req.usuario;
    const hoje = u.dataISO();
    const amanha = u.somarDias(hoje, 1);
    const ha30 = u.somarDias(hoje, -30);
    const agora = u.agora();

    // Profissional vê só a própria agenda.
    const filtro = us.perfil === 'profissional' ? 'AND c.profissional_id = ?' : '';
    const p = us.perfil === 'profissional' ? [us.profissional_id] : [];

    const base = `
      SELECT c.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome, e.nome AS especialidade_nome
        FROM consulta c
        JOIN paciente pa ON pa.id = c.paciente_id
        JOIN profissional pr ON pr.id = c.profissional_id
        LEFT JOIN especialidade e ON e.id = c.especialidade_id`;

    const doDia = db.prepare(`${base} WHERE c.inicio >= ? AND c.inicio < ? ${filtro} ORDER BY c.inicio, pr.nome`)
      .all(`${hoje} 00:00`, `${amanha} 00:00`, ...p);

    const contagem = Object.fromEntries(Object.keys(app.locals.ROTULO_STATUS).map((s) => [s, 0]));
    for (const c of doDia) contagem[c.status]++;

    const proximos = db.prepare(`${base}
       WHERE c.inicio >= ? AND c.status IN ('agendada','confirmada') ${filtro}
       ORDER BY c.inicio LIMIT 10`).all(agora, ...p);

    const faltas = db.prepare(`${base}
       WHERE c.status = 'faltou' AND c.inicio >= ? AND c.inicio < ? ${filtro}
       ORDER BY c.inicio DESC LIMIT 8`).all(`${ha30} 00:00`, `${amanha} 00:00`, ...p);

    const periodo = db.prepare(`
      SELECT SUM(c.status = 'faltou') AS faltas,
             SUM(c.status IN ('finalizada','faltou','em_atendimento')) AS realizadas_ou_faltas
        FROM consulta c WHERE c.inicio >= ? AND c.inicio < ? ${filtro}`).get(`${ha30} 00:00`, `${amanha} 00:00`, ...p);
    const taxaFalta = periodo.realizadas_ou_faltas ? Math.round((100 * periodo.faltas) / periodo.realizadas_ou_faltas) : 0;

    const recebidoHoje = us.perfil === 'profissional' ? null
      : db.prepare('SELECT COALESCE(SUM(valor_centavos), 0) AS t FROM pagamento WHERE data_hora >= ? AND data_hora < ?').get(`${hoje} 00:00`, `${amanha} 00:00`).t;
    res.render('painel', { recebidoHoje,
      titulo: 'Painel', ativo: 'painel', hoje, doDia, contagem, proximos, faltas,
      faltas30: periodo.faltas || 0, taxaFalta, agora,
      backup: us.perfil === 'admin' && cfgBackup ? require('../backup').situacao(db, cfgBackup) : null,
    });
  });
};
