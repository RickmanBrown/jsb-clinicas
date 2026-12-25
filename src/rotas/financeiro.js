// Financeiro: recebimentos e caixa (admin e recepção); preços, despesas, repasses e resumo (admin);
// "Meu repasse" (profissional).
const u = require('../util');
const fin = require('../financeiro');
const { exigirPerfil } = require('../auth');
const { transacao } = require('../db');

const mesValido = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '');

function periodoPadrao() {
  const ontem = u.somarDias(u.dataISO(), -1);
  return { de: `${ontem.slice(0, 7)}-01`, ate: ontem };
}

module.exports = (app, db) => {
  const gestao = exigirPerfil('admin', 'recepcao');
  const admin = exigirPerfil('admin');

  app.use('/financeiro', (req, res, next) => {
    res.locals.moeda = fin.moeda;
    res.locals.FORMAS = fin.FORMAS;
    res.locals.SITUACOES = fin.SITUACOES;
    res.locals.ativo = 'financeiro';
    next();
  });

  // ---------- Recebimentos ----------
  app.get('/financeiro', gestao, async (req, res) => {
    const hoje = u.dataISO();
    const q = u.txt(req.query.q, 100);
    const params = [`${u.somarDias(hoje, 1)} 00:00`];
    let filtro = '';
    if (q) { filtro = 'AND pa.nome ILIKE ?'; params.push(u.like(q)); }
    const abertas = (await db.prepare(`
      SELECT v.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome, c.inicio, c.status AS consulta_status
        FROM v_cobranca v JOIN consulta c ON c.id = v.consulta_id
        JOIN paciente pa ON pa.id = v.paciente_id JOIN profissional pr ON pr.id = v.profissional_id
       WHERE v.situacao IN ('pendente','parcial') AND c.inicio < ? ${filtro}
       ORDER BY c.inicio DESC LIMIT 200`).all(...params));
    // Consultas de hoje ou já realizadas sem cobrança (ex.: profissional sem preço na tabela).
    const semCobranca = (await db.prepare(`
      SELECT c.id, c.inicio, pa.nome AS paciente_nome, pr.nome AS profissional_nome
        FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id JOIN profissional pr ON pr.id = c.profissional_id
       WHERE c.status NOT IN ('cancelada','faltou') AND c.inicio < ? AND c.inicio >= ?
         AND NOT EXISTS (SELECT 1 FROM cobranca cb WHERE cb.consulta_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM guia gu WHERE gu.consulta_id = c.id AND gu.cancelada = 0)
       ORDER BY c.inicio DESC LIMIT 50`).all(`${u.somarDias(hoje, 1)} 00:00`, `${u.somarDias(hoje, -30)} 00:00`));
    const cx = (await fin.caixaAberto(db, req.unidade && req.unidade.id));
    res.render('financeiro/recebimentos', {
      titulo: 'Recebimentos', aba: 'recebimentos', abertas, semCobranca, q: q || '', hoje,
      caixa: cx ? (await fin.resumoCaixa(db, cx.id)) : null,
      totalAberto: abertas.reduce((s, c) => s + c.liquido_centavos - c.pago_centavos, 0),
    });
  });

  async function cobranca(req) {
    const c = (await fin.obterCobranca(db, u.int(req.params.id)));
    if (!c) throw new u.ErroNegocio('Cobrança não encontrada.', 404);
    return c;
  }

  app.get('/financeiro/cobrancas/:id', gestao, async (req, res) => {
    const c = (await cobranca(req));
    const cx = (await fin.caixaAberto(db, req.unidade && req.unidade.id));
    res.render('financeiro/cobranca', {
      titulo: `Cobrança · ${c.paciente_nome}`, aba: 'recebimentos', c, caixa: cx,
      pagamentos: (await fin.pagamentosDaCobranca(db, c.id)), saldo: c.liquido_centavos - c.pago_centavos,
    });
  });

  app.post('/financeiro/cobrancas/:id/receber', gestao, async (req, res) => {
    const c = (await cobranca(req));
    try {
      (await fin.receber(db, req.usuario, c.id, req.body, req.unidade && req.unidade.id));
      req.avisar('Pagamento registrado.');
      res.redirect(`/financeiro/cobrancas/${c.id}`);
    } catch (e) { req.voltar(e, `/financeiro/cobrancas/${c.id}`); }
  });

  app.post('/financeiro/cobrancas/:id/ajustar', gestao, async (req, res) => {
    const c = (await cobranca(req));
    try {
      (await fin.ajustarCobranca(db, c.id, req.body));
      req.avisar('Valor da cobrança atualizado.');
      res.redirect(`/financeiro/cobrancas/${c.id}`);
    } catch (e) { req.voltar(e, `/financeiro/cobrancas/${c.id}`); }
  });

  app.post('/financeiro/pagamentos/:id/estornar', gestao, async (req, res) => {
    const p = (await db.prepare('SELECT cobranca_id FROM pagamento WHERE id = ?').get(u.int(req.params.id)));
    if (!p) throw new u.ErroNegocio('Pagamento não encontrado.', 404);
    try {
      (await fin.estornar(db, req.usuario, u.int(req.params.id), req.body, req.unidade && req.unidade.id));
      req.avisar('Estorno registrado no caixa atual.');
      res.redirect(`/financeiro/cobrancas/${p.cobranca_id}`);
    } catch (e) { req.voltar(e, `/financeiro/cobrancas/${p.cobranca_id}`); }
  });

  app.post('/financeiro/consultas/:id/cobranca', gestao, async (req, res) => {
    const cid = u.int(req.params.id);
    try {
      const valor = fin.lerMoeda(req.body.valor);
      if (valor === null) throw new u.ErroNegocio('Informe o valor da consulta.');
      const id = (await fin.criarCobranca(db, cid, valor, req.usuario));
      req.avisar('Cobrança gerada.');
      res.redirect(`/financeiro/cobrancas/${id}`);
    } catch (e) { req.voltar(e, `/consultas/${cid}`); }
  });

  // ---------- Caixa ----------
  app.get('/financeiro/caixa', gestao, async (req, res) => {
    const cx = (await fin.caixaAberto(db, req.unidade && req.unidade.id));
    const historico = req.usuario.perfil === 'admin'
      ? (await db.prepare(`SELECT cx.*, a.nome AS aberto_por_nome, f.nome AS fechado_por_nome,
                           (SELECT COALESCE(SUM(valor_centavos), 0) FROM pagamento p WHERE p.caixa_id = cx.id) AS total
                      FROM caixa cx JOIN usuario a ON a.id = cx.aberto_por LEFT JOIN usuario f ON f.id = cx.fechado_por
                     WHERE cx.fechado_em IS NOT NULL AND cx.unidade_id = ? ORDER BY cx.id DESC LIMIT 30`).all(req.unidade && req.unidade.id))
      : [];
    const ultimo = (await db.prepare('SELECT * FROM caixa WHERE fechado_em IS NOT NULL AND unidade_id = ? ORDER BY id DESC LIMIT 1').get(req.unidade && req.unidade.id));
    res.render('financeiro/caixa', { titulo: 'Caixa', aba: 'caixa', r: cx ? (await fin.resumoCaixa(db, cx.id)) : null, historico, ultimo, verHistorico: false });
  });

  app.get('/financeiro/caixa/:id', admin, async (req, res) => {
    const r = (await fin.resumoCaixa(db, u.int(req.params.id)));
    if (!r) throw new u.ErroNegocio('Caixa não encontrado.', 404);
    res.render('financeiro/caixa', { titulo: `Caixa #${r.id}`, aba: 'caixa', r, historico: [], ultimo: null, verHistorico: true });
  });

  app.post('/financeiro/caixa/abrir', gestao, async (req, res) => {
    try {
      (await fin.abrirCaixa(db, req.usuario, req.body, req.unidade && req.unidade.id));
      req.avisar('Caixa aberto.');
      res.redirect('/financeiro/caixa');
    } catch (e) { req.voltar(e, '/financeiro/caixa'); }
  });

  app.post('/financeiro/caixa/fechar', gestao, async (req, res) => {
    try {
      const r = (await fin.fecharCaixa(db, req.usuario, req.body, req.unidade && req.unidade.id));
      req.avisar(r.diferenca === 0 ? 'Caixa fechado sem diferenças.' : `Caixa fechado com diferença de ${fin.moeda(r.diferenca)} (registrada).`);
      res.redirect(req.usuario.perfil === 'admin' ? `/financeiro/caixa/${r.id}` : '/financeiro/caixa');
    } catch (e) { req.voltar(e, '/financeiro/caixa'); }
  });

  // ---------- Preços e regras de repasse ----------
  app.get('/financeiro/precos', admin, async (req, res) => {
    const profissionais = (await db.prepare('SELECT * FROM profissional WHERE ativo = 1 ORDER BY nome').all());
    for (const p of profissionais) {
      p.especialidades = (await db.prepare(`
        SELECT e.id, e.nome, pc.valor_centavos FROM profissional_especialidade pe JOIN especialidade e ON e.id = pe.especialidade_id
          LEFT JOIN preco pc ON pc.profissional_id = pe.profissional_id AND pc.especialidade_id = e.id
         WHERE pe.profissional_id = ? ORDER BY e.nome`).all(p.id));
    }
    res.render('financeiro/precos', { titulo: 'Preços e repasses', aba: 'precos', profissionais });
  });

  app.post('/financeiro/precos', admin, async (req, res) => {
    try {
      const b = req.body;
      (await transacao(db, async () => {
        for (const p of (await db.prepare('SELECT id FROM profissional WHERE ativo = 1').all())) {
          for (const { especialidade_id: e } of (await db.prepare('SELECT especialidade_id FROM profissional_especialidade WHERE profissional_id = ?').all(p.id))) {
            const v = fin.lerMoeda(b[`preco_${p.id}_${e}`]);
            if (v === null) (await db.prepare('DELETE FROM preco WHERE profissional_id = ? AND especialidade_id = ?').run(p.id, e));
            else (await db.prepare('INSERT INTO preco (profissional_id, especialidade_id, valor_centavos) VALUES (?, ?, ?) ON CONFLICT (profissional_id, especialidade_id) DO UPDATE SET valor_centavos = excluded.valor_centavos').run(p.id, e, v));
          }
          const tipo = b[`repasse_tipo_${p.id}`] === 'fixo' ? 'fixo' : 'percentual';
          const valor = tipo === 'fixo' ? (fin.lerMoeda(b[`repasse_valor_${p.id}`]) || 0) : fin.lerPercentual(b[`repasse_valor_${p.id}`]);
          (await db.prepare('UPDATE profissional SET repasse_tipo = ?, repasse_valor = ? WHERE id = ?').run(tipo, valor, p.id));
        }
      }));
      req.avisar('Preços e regras de repasse salvos. Valem para novos agendamentos e repasses ainda não pagos.');
      res.redirect('/financeiro/precos');
    } catch (e) { req.voltar(e, '/financeiro/precos'); }
  });

  // ---------- Despesas ----------
  app.get('/financeiro/despesas', admin, async (req, res) => {
    const mes = mesValido(req.query.mes) ? req.query.mes : u.dataISO().slice(0, 7);
    const status = ['pendente', 'paga', 'cancelada'].includes(req.query.status) ? req.query.status : '';
    const despesas = (await db.prepare(`
      SELECT * FROM despesa WHERE unidade_id = ? AND (vencimento LIKE ? OR (status = 'pendente' AND vencimento < ? AND ? = ''))
         ${status ? 'AND status = ?' : ''} ORDER BY status = 'pendente' DESC, vencimento`)
      .all(req.unidade && req.unidade.id, `${mes}%`, `${mes}-01`, status, ...(status ? [status] : [])));
    const editar = despesas.find((d) => d.id === u.int(req.query.editar) && d.status === 'pendente') || null;
    const soma = (st) => despesas.filter((d) => d.status === st).reduce((s, d) => s + d.valor_centavos, 0);
    res.render('financeiro/despesas', {
      titulo: 'Despesas', aba: 'despesas', despesas, mes, status, editar, hoje: u.dataISO(), CATEGORIAS: fin.CATEGORIAS,
      totalPendente: soma('pendente'), totalPago: soma('paga'),
    });
  });

  function lerDespesa(b) {
    const d = {
      descricao: u.txt(b.descricao, 200), categoria: fin.CATEGORIAS.includes(b.categoria) ? b.categoria : null,
      valor: fin.lerMoeda(b.valor), vencimento: b.vencimento, observacao: u.txt(b.observacao, 500),
    };
    if (!d.descricao) throw new u.ErroNegocio('Informe a descrição da despesa.');
    if (!d.categoria) throw new u.ErroNegocio('Selecione a categoria.');
    if (!d.valor || d.valor <= 0) throw new u.ErroNegocio('Informe um valor maior que zero.');
    if (!u.dataValida(d.vencimento)) throw new u.ErroNegocio('Informe a data de vencimento.');
    return d;
  }

  app.post('/financeiro/despesas', admin, async (req, res) => {
    const id = u.int(req.body.id);
    const volta = `/financeiro/despesas?mes=${(req.body.vencimento || '').slice(0, 7)}`;
    try {
      const d = lerDespesa(req.body);
      if (id) {
        const r = (await db.prepare("UPDATE despesa SET descricao = ?, categoria = ?, valor_centavos = ?, vencimento = ?, observacao = ? WHERE id = ? AND unidade_id = ? AND status = 'pendente'")
          .run(d.descricao, d.categoria, d.valor, d.vencimento, d.observacao, id, req.unidade && req.unidade.id));
        if (!r.changes) throw new u.ErroNegocio('Só despesas pendentes podem ser editadas.');
      } else {
        const jaPaga = req.body.ja_paga === '1';
        if (jaPaga && d.vencimento > u.dataISO()) throw new u.ErroNegocio('Despesa marcada como paga não pode ter data futura.');
        (await db.prepare(`INSERT INTO despesa (unidade_id, descricao, categoria, valor_centavos, vencimento, observacao, criado_por, status, pago_em, forma, baixado_por)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(req.unidade && req.unidade.id, d.descricao, d.categoria, d.valor, d.vencimento, d.observacao, req.usuario.id,
            jaPaga ? 'paga' : 'pendente', jaPaga ? d.vencimento : null, jaPaga ? u.txt(req.body.forma, 50) : null, jaPaga ? req.usuario.id : null));
      }
      req.avisar(id ? 'Despesa atualizada.' : 'Despesa lançada.');
      res.redirect(mesValido(volta.slice(-7)) ? volta : '/financeiro/despesas');
    } catch (e) { req.voltar(e, id ? `/financeiro/despesas?editar=${id}` : '/financeiro/despesas'); }
  });

  app.post('/financeiro/despesas/:id/pagar', admin, async (req, res) => {
    const id = u.int(req.params.id);
    const pagoEm = u.dataValida(req.body.pago_em) ? req.body.pago_em : u.dataISO();
    if (pagoEm > u.dataISO()) {
      req.avisar('A data de pagamento não pode ser futura.', 'erro');
    } else {
      const r = (await db.prepare("UPDATE despesa SET status = 'paga', pago_em = ?, forma = ?, baixado_por = ? WHERE id = ? AND status = 'pendente' AND unidade_id = ?")
        .run(pagoEm, u.txt(req.body.forma, 50), req.usuario.id, id, req.unidade && req.unidade.id));
      req.avisar(r.changes ? 'Pagamento da despesa registrado.' : 'Despesa já baixada.', r.changes ? 'ok' : 'erro');
    }
    res.redirect(`/financeiro/despesas?mes=${pagoEm.slice(0, 7)}`);
  });

  app.post('/financeiro/despesas/:id/cancelar', admin, async (req, res) => {
    const r = (await db.prepare("UPDATE despesa SET status = 'cancelada', baixado_por = ?, observacao = COALESCE(observacao || ' · ', '') || 'Cancelada' WHERE id = ? AND status = 'pendente' AND unidade_id = ?")
      .run(req.usuario.id, u.int(req.params.id), req.unidade && req.unidade.id));
    req.avisar(r.changes ? 'Despesa cancelada.' : 'Despesa já baixada.', r.changes ? 'ok' : 'erro');
    res.redirect('/financeiro/despesas');
  });

  // ---------- Repasses ----------
  function periodo(q) {
    const p = periodoPadrao();
    const de = u.dataValida(q.de) ? q.de : p.de;
    const ate = u.dataValida(q.ate) ? q.ate : p.ate;
    return { de, ate };
  }

  app.get('/financeiro/repasses', admin, async (req, res) => {
    const { de, ate } = periodo(req.query);
    const linhas = await Promise.all((await db.prepare('SELECT id FROM profissional WHERE ativo = 1 ORDER BY nome').all())
      .map((p) => itens(p.id, de, ate)));
    const historico = (await db.prepare(`SELECT r.*, p.nome AS profissional_nome, us.nome AS usuario_nome FROM repasse r
                                   JOIN profissional p ON p.id = r.profissional_id JOIN usuario us ON us.id = r.usuario_id
                                  ORDER BY r.id DESC LIMIT 50`).all());
    res.render('financeiro/repasses', { titulo: 'Repasses', aba: 'repasses', de, ate, linhas, historico, hoje: u.dataISO(), descrever: fin.descreverRepasse });
  });

  async function itens(profId, de, ate) {
    const r = (await fin.itensARepassar(db, profId, de, ate));
    return { ...r, descricao: fin.descreverRepasse(r.prof) };
  }

  app.get('/financeiro/repasses/profissional/:id', admin, async (req, res) => {
    const { de, ate } = periodo(req.query);
    const r = (await itens(u.int(req.params.id), de, ate));
    if (!r.prof) throw new u.ErroNegocio('Profissional não encontrado.', 404);
    res.render('financeiro/repasse-prof', { titulo: `Repasse · ${r.prof.nome}`, aba: 'repasses', de, ate, r, hoje: u.dataISO() });
  });

  app.post('/financeiro/repasses', admin, async (req, res) => {
    const pid = u.int(req.body.profissional_id);
    try {
      const id = (await fin.registrarRepasse(db, req.usuario, pid, req.body));
      req.avisar('Repasse registrado. As consultas incluídas não entram em repasses futuros.');
      res.redirect(`/financeiro/repasses/${id}`);
    } catch (e) { req.voltar(e, `/financeiro/repasses/profissional/${pid}?de=${req.body.de}&ate=${req.body.ate}`); }
  });

  async function verRepasse(id, req) {
    const r = (await db.prepare(`SELECT r.*, p.nome AS profissional_nome, us.nome AS usuario_nome FROM repasse r
                           JOIN profissional p ON p.id = r.profissional_id JOIN usuario us ON us.id = r.usuario_id WHERE r.id = ?`).get(id));
    if (!r) throw new u.ErroNegocio('Repasse não encontrado.', 404);
    if (req.usuario.perfil === 'profissional' && r.profissional_id !== req.usuario.profissional_id) throw new u.ErroNegocio('Repasse de outro profissional.', 403);
    r.itens = (await fin.itensDoRepasse(db, r.id));
    return r;
  }

  app.get('/financeiro/repasses/:id', exigirPerfil('admin', 'profissional'), async (req, res) => {
    const r = (await verRepasse(u.int(req.params.id), req));
    res.render('financeiro/repasse-ver', { titulo: `Repasse #${r.id}`, aba: req.usuario.perfil === 'admin' ? 'repasses' : '', r, ativo: req.usuario.perfil === 'admin' ? 'financeiro' : 'meu-repasse' });
  });

  app.get('/financeiro/meu-repasse', exigirPerfil('profissional'), async (req, res) => {
    const pid = req.usuario.profissional_id;
    const pendente = (await itens(pid, '2000-01-01', u.somarDias(u.dataISO(), -1)));
    const aguardando = (await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(v.liquido_centavos - v.pago_centavos), 0) AS aberto
                                     FROM v_cobranca v JOIN consulta c ON c.id = v.consulta_id
                                    WHERE v.profissional_id = ? AND v.situacao IN ('pendente','parcial') AND c.status = 'finalizada'`).get(pid));
    const historico = (await db.prepare('SELECT * FROM repasse WHERE profissional_id = ? ORDER BY id DESC LIMIT 24').all(pid));
    res.render('financeiro/meu-repasse', { titulo: 'Meu repasse', ativo: 'meu-repasse', aba: '', pendente, aguardando, historico });
  });

  // ---------- Resumo do mês ----------
  app.get('/financeiro/resumo', admin, async (req, res) => {
    const mes = mesValido(req.query.mes) ? req.query.mes : u.dataISO().slice(0, 7);
    const ini = `${mes}-01 00:00`;
    const proxMes = u.somarDias(`${mes}-28`, 7).slice(0, 7);
    const fim = `${proxMes}-01 00:00`;

    const porForma = (await db.prepare(`SELECT forma, SUM(valor_centavos) AS total FROM pagamento WHERE data_hora >= ? AND data_hora < ? GROUP BY forma`).all(ini, fim));
    const estornos = (await db.prepare('SELECT COALESCE(SUM(valor_centavos), 0) AS t FROM pagamento WHERE valor_centavos < 0 AND data_hora >= ? AND data_hora < ?').get(ini, fim)).t;
    const receitaBalcao = porForma.reduce((s, f) => s + f.total, 0);
    // Convênios: pagamento dos lotes (pela data informada) e glosas revertidas (pela data do recebimento).
    const porConvenio = (await db.prepare(`
      SELECT cv.nome, SUM(t.valor) AS total FROM (
        SELECT l.convenio_id, l.valor_recebido_centavos AS valor FROM lote l WHERE l.recebido_em >= ? AND l.recebido_em < ?
        UNION ALL
        SELECT g.convenio_id, x.valor_revertido_centavos FROM glosa x JOIN guia g ON g.id = x.guia_id
         WHERE x.status = 'revertida' AND x.resolvido_em >= ? AND x.resolvido_em < ?
      ) t JOIN convenio cv ON cv.id = t.convenio_id GROUP BY cv.id ORDER BY total DESC`).all(`${mes}-01`, `${proxMes}-01`, `${mes}-01`, `${proxMes}-01`));
    const receitaConvenios = porConvenio.reduce((s, c) => s + c.total, 0);
    const receita = receitaBalcao + receitaConvenios;
    const glosasPerdidas = (await db.prepare(`SELECT COALESCE(SUM(valor_centavos - valor_revertido_centavos), 0) AS t FROM glosa
                                        WHERE status IN ('aceita','revertida') AND resolvido_em >= ? AND resolvido_em < ?`).get(`${mes}-01`, `${proxMes}-01`)).t;
    const glosasPendentes = (await db.prepare("SELECT COALESCE(SUM(valor_centavos), 0) AS t, COUNT(*) AS n FROM glosa WHERE status IN ('aberta','recurso')").get());
    const aReceberConv = (await db.prepare("SELECT COALESCE(SUM(valor_centavos), 0) AS t, COUNT(*) AS n FROM v_guia WHERE situacao IN ('pronta','em_lote','enviada','sem_autorizacao')").get());
    const porProf = (await db.prepare(`
      SELECT pr.nome, SUM(p.valor_centavos) AS total, COUNT(DISTINCT p.cobranca_id) AS consultas
        FROM pagamento p JOIN cobranca c ON c.id = p.cobranca_id JOIN profissional pr ON pr.id = c.profissional_id
       WHERE p.data_hora >= ? AND p.data_hora < ? GROUP BY pr.id ORDER BY total DESC`).all(ini, fim));
    // Rede inteira, com recebido no balcão e despesas abertos por unidade.
    const porUnidade = await db.prepare(`
      SELECT un.nome,
             (SELECT COALESCE(SUM(p.valor_centavos), 0) FROM pagamento p JOIN caixa cx ON cx.id = p.caixa_id
               WHERE cx.unidade_id = un.id AND p.data_hora >= ? AND p.data_hora < ?) AS recebido,
             (SELECT COALESCE(SUM(d.valor_centavos), 0) FROM despesa d WHERE d.unidade_id = un.id AND d.status = 'paga' AND d.pago_em >= ? AND d.pago_em < ?) AS despesas
        FROM unidade un ORDER BY un.nome`).all(ini, fim, `${mes}-01`, `${proxMes}-01`);
    const despesasCat = (await db.prepare(`SELECT categoria, SUM(valor_centavos) AS total FROM despesa WHERE status = 'paga' AND pago_em >= ? AND pago_em < ?
                                     GROUP BY categoria ORDER BY total DESC`).all(`${mes}-01`, `${proxMes}-01`));
    const despesas = despesasCat.reduce((s, d) => s + d.total, 0);
    const repasses = (await db.prepare('SELECT COALESCE(SUM(valor_centavos), 0) AS t FROM repasse WHERE pago_em >= ? AND pago_em < ?').get(ini, fim)).t;
    const descontos = (await db.prepare(`SELECT COALESCE(SUM(cb.desconto_centavos), 0) AS t FROM cobranca cb JOIN consulta c ON c.id = cb.consulta_id
                                   WHERE cb.cancelada = 0 AND c.inicio >= ? AND c.inicio < ?`).get(ini, fim)).t;
    const aReceber = (await db.prepare(`SELECT COALESCE(SUM(v.liquido_centavos - v.pago_centavos), 0) AS t, COUNT(*) AS n FROM v_cobranca v
                                   JOIN consulta c ON c.id = v.consulta_id WHERE v.situacao IN ('pendente','parcial') AND c.inicio < ?`).get(`${u.somarDias(u.dataISO(), 1)} 00:00`));
    const aPagar = (await db.prepare("SELECT COALESCE(SUM(valor_centavos), 0) AS t, COUNT(*) AS n FROM despesa WHERE status = 'pendente' AND vencimento <= ?").get(u.somarDias(u.dataISO(), 7)));

    res.render('financeiro/resumo', {
      titulo: 'Resumo financeiro', aba: 'resumo', mes, porForma, estornos, receita, receitaBalcao, receitaConvenios, porConvenio,
      glosasPerdidas, glosasPendentes, aReceberConv, porProf, porUnidade, despesasCat, despesas, repasses,
      descontos, aReceber, aPagar, resultado: receita - despesas - repasses,
      mesAnterior: u.somarDias(`${mes}-01`, -1).slice(0, 7), mesSeguinte: proxMes,
    });
  });
};
