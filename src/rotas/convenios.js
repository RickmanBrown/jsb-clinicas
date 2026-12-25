// Convênios: cadastro (admin), carteirinhas e autorizações (recepção e admin), faturamento TISS e glosas (admin).
const u = require('../util');
const fin = require('../financeiro');
const conv = require('../convenios');
const tiss = require('../tiss/xml');
const { exigirPerfil } = require('../auth');
const { transacao } = require('../db');

module.exports = (app, db) => {
  const gestao = exigirPerfil('admin', 'recepcao');
  const admin = exigirPerfil('admin');

  app.use(['/convenios', '/financeiro'], (req, res, next) => {
    Object.assign(res.locals, {
      moeda: fin.moeda, SITUACOES_GUIA: conv.SITUACOES_GUIA, STATUS_GLOSA: conv.STATUS_GLOSA, descreverCopart: conv.descreverCopart,
    });
    next();
  });

  // ---------- Cadastro de convênios ----------
  app.get('/convenios', admin, async (req, res) => {
    const convenios = (await db.prepare(`
      SELECT cv.*, (SELECT COUNT(*) FROM plano p WHERE p.convenio_id = cv.id AND p.ativo = 1) AS planos,
             (SELECT COUNT(*) FROM profissional_convenio pc WHERE pc.convenio_id = cv.id) AS credenciados,
             (SELECT COUNT(*) FROM carteirinha ca WHERE ca.convenio_id = cv.id AND ca.ativo = 1) AS carteirinhas
        FROM convenio cv ORDER BY cv.ativo DESC, cv.nome`).all());
    res.render('convenios/lista', { titulo: 'Convênios', ativo: 'convenios', convenios });
  });

  function lerConvenio(b) {
    const c = {
      nome: u.txt(b.nome, 100), registro_ans: String(b.registro_ans || '').replace(/\D/g, ''),
      codigo_prestador: u.txt(b.codigo_prestador, 14), exige_autorizacao: b.exige_autorizacao === '1' ? 1 : 0,
      prazo: u.int(b.prazo_pagamento_dias) ?? 30,
    };
    if (!c.nome) throw new u.ErroNegocio('Informe o nome do convênio.');
    if (!/^\d{6}$/.test(c.registro_ans)) throw new u.ErroNegocio('O registro ANS da operadora tem 6 dígitos.');
    if (c.prazo < 0 || c.prazo > 365) throw new u.ErroNegocio('Prazo de pagamento inválido.');
    return c;
  }

  app.post('/convenios', admin, async (req, res) => {
    const id = u.int(req.body.id);
    try {
      const c = lerConvenio(req.body);
      let novo = id;
      try {
        if (id) {
          (await db.prepare('UPDATE convenio SET nome = ?, registro_ans = ?, codigo_prestador = ?, exige_autorizacao = ?, prazo_pagamento_dias = ?, ativo = ? WHERE id = ?')
            .run(c.nome, c.registro_ans, c.codigo_prestador, c.exige_autorizacao, c.prazo, req.body.ativo === '1' ? 1 : 0, id));
        } else {
          novo = Number((await db.prepare('INSERT INTO convenio (nome, registro_ans, codigo_prestador, exige_autorizacao, prazo_pagamento_dias) VALUES (?, ?, ?, ?, ?)')
            .run(c.nome, c.registro_ans, c.codigo_prestador, c.exige_autorizacao, c.prazo)).lastInsertRowid);
        }
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new u.ErroNegocio('Já existe convênio com este nome.');
        throw e;
      }
      req.avisar(id ? 'Convênio atualizado.' : 'Convênio cadastrado. Agora cadastre planos, valores e profissionais credenciados.');
      res.redirect(`/convenios/${novo}`);
    } catch (e) { req.voltar(e, id ? `/convenios/${id}` : '/convenios'); }
  });

  async function carregarConvenio(id) {
    const cv = (await db.prepare('SELECT * FROM convenio WHERE id = ?').get(id));
    if (!cv) throw new u.ErroNegocio('Convênio não encontrado.', 404);
    return cv;
  }

  app.get('/convenios/:id', admin, async (req, res) => {
    const cv = (await carregarConvenio(u.int(req.params.id)));
    const planos = (await db.prepare('SELECT * FROM plano WHERE convenio_id = ? ORDER BY ativo DESC, nome').all(cv.id));
    const precos = (await db.prepare(`SELECT e.id, e.nome, cp.valor_centavos, cp.codigo_tabela, cp.codigo_procedimento FROM especialidade e
                                LEFT JOIN convenio_preco cp ON cp.especialidade_id = e.id AND cp.convenio_id = ?
                               WHERE e.ativo = 1 OR cp.valor_centavos IS NOT NULL ORDER BY e.nome`).all(cv.id));
    const profissionais = (await db.prepare(`SELECT p.id, p.nome, EXISTS (SELECT 1 FROM profissional_convenio pc WHERE pc.profissional_id = p.id AND pc.convenio_id = ?) AS credenciado
                                        FROM profissional p WHERE p.ativo = 1 ORDER BY p.nome`).all(cv.id));
    res.render('convenios/form', { titulo: cv.nome, ativo: 'convenios', cv, planos, precos, profissionais, editarPlano: u.int(req.query.plano) });
  });

  app.post('/convenios/:id/planos', admin, async (req, res) => {
    const cv = (await carregarConvenio(u.int(req.params.id)));
    const pid = u.int(req.body.plano_id);
    try {
      const nome = u.txt(req.body.nome, 80);
      if (!nome) throw new u.ErroNegocio('Informe o nome do plano.');
      const tipo = ['nenhuma', 'percentual', 'fixo'].includes(req.body.copart_tipo) ? req.body.copart_tipo : 'nenhuma';
      const valor = tipo === 'percentual' ? fin.lerPercentual(req.body.copart_valor) : tipo === 'fixo' ? (fin.lerMoeda(req.body.copart_valor) || 0) : 0;
      if (tipo !== 'nenhuma' && !valor) throw new u.ErroNegocio('Informe o valor da coparticipação.');
      try {
        if (pid) {
          (await db.prepare('UPDATE plano SET nome = ?, copart_tipo = ?, copart_valor = ?, ativo = ? WHERE id = ? AND convenio_id = ?')
            .run(nome, tipo, valor, req.body.ativo === '1' ? 1 : 0, pid, cv.id));
        } else {
          (await db.prepare('INSERT INTO plano (convenio_id, nome, copart_tipo, copart_valor) VALUES (?, ?, ?, ?)').run(cv.id, nome, tipo, valor));
        }
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new u.ErroNegocio('Já existe plano com este nome neste convênio.');
        throw e;
      }
      req.avisar(pid ? 'Plano atualizado. Vale para novos agendamentos.' : 'Plano cadastrado.');
      res.redirect(`/convenios/${cv.id}#planos`);
    } catch (e) { req.voltar(e, `/convenios/${cv.id}${pid ? `?plano=${pid}` : ''}#planos`); }
  });

  app.post('/convenios/:id/precos', admin, async (req, res) => {
    const cv = (await carregarConvenio(u.int(req.params.id)));
    try {
      (await transacao(db, async () => {
        for (const e of (await db.prepare('SELECT id, nome FROM especialidade').all())) {
          if (!(`valor_${e.id}` in req.body)) continue;
          const v = fin.lerMoeda(req.body[`valor_${e.id}`]);
          if (v === null || v === 0) {
            (await db.prepare('DELETE FROM convenio_preco WHERE convenio_id = ? AND especialidade_id = ?').run(cv.id, e.id));
            continue;
          }
          const tab = String(req.body[`tabela_${e.id}`] || '22');
          const proc = String(req.body[`proc_${e.id}`] || '').replace(/\s/g, '');
          if (!['18', '19', '20', '22', '90', '98', '00'].includes(tab)) throw new u.ErroNegocio(`${e.nome}: tabela TISS inválida.`);
          if (!/^[0-9A-Za-z]{1,10}$/.test(proc)) throw new u.ErroNegocio(`${e.nome}: informe o código do procedimento (até 10 caracteres).`);
          (await db.prepare(`INSERT INTO convenio_preco (convenio_id, especialidade_id, valor_centavos, codigo_tabela, codigo_procedimento) VALUES (?, ?, ?, ?, ?)
                      ON CONFLICT (convenio_id, especialidade_id) DO UPDATE SET valor_centavos = excluded.valor_centavos, codigo_tabela = excluded.codigo_tabela, codigo_procedimento = excluded.codigo_procedimento`)
            .run(cv.id, e.id, v, tab, proc));
        }
      }));
      req.avisar('Valores do convênio salvos. Valem para novos agendamentos.');
      res.redirect(`/convenios/${cv.id}#valores`);
    } catch (e) { req.voltar(e, `/convenios/${cv.id}#valores`); }
  });

  app.post('/convenios/:id/credenciados', admin, async (req, res) => {
    const cv = (await carregarConvenio(u.int(req.params.id)));
    const ids = new Set([].concat(req.body.profissionais || []).map(u.int).filter(Boolean));
    (await transacao(db, async () => {
      (await db.prepare('DELETE FROM profissional_convenio WHERE convenio_id = ?').run(cv.id));
      for (const p of ids) (await db.prepare('INSERT INTO profissional_convenio (profissional_id, convenio_id) VALUES (?, ?)').run(p, cv.id));
    }));
    req.avisar('Credenciamento atualizado. Consultas já agendadas não mudam.');
    res.redirect(`/convenios/${cv.id}#credenciados`);
  });

  // Os dados da clínica agora ficam em cada unidade.
  app.get('/clinica', admin, (req, res) => res.redirect('/unidades'));

  // ---------- Carteirinhas ----------
  app.post('/pacientes/:id/carteirinhas', gestao, async (req, res) => {
    const pid = u.int(req.params.id);
    if (!(await db.prepare('SELECT 1 FROM paciente WHERE id = ?').get(pid))) throw new u.ErroNegocio('Paciente não encontrado.', 404);
    try {
      const plano = (await db.prepare('SELECT * FROM plano WHERE id = ? AND ativo = 1').get(u.int(req.body.plano_id)));
      if (!plano) throw new u.ErroNegocio('Selecione o convênio e plano.');
      const numero = String(req.body.numero || '').replace(/\s/g, '');
      if (!numero || numero.length > 20) throw new u.ErroNegocio('Informe o número da carteirinha (até 20 caracteres).');
      const validade = u.txt(req.body.validade, 10);
      if (validade && !u.dataValida(validade)) throw new u.ErroNegocio('Validade inválida.');
      if ((await db.prepare('SELECT 1 FROM carteirinha WHERE paciente_id = ? AND convenio_id = ? AND ativo = 1').get(pid, plano.convenio_id))) {
        throw new u.ErroNegocio('O paciente já tem carteirinha ativa deste convênio. Desative a anterior para cadastrar outra.');
      }
      try {
        (await db.prepare('INSERT INTO carteirinha (paciente_id, convenio_id, plano_id, numero, validade) VALUES (?, ?, ?, ?, ?)')
          .run(pid, plano.convenio_id, plano.id, numero, validade));
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new u.ErroNegocio('Este número de carteirinha já está cadastrado para outro paciente.');
        throw e;
      }
      req.avisar('Carteirinha cadastrada.');
      res.redirect(`/pacientes/${pid}#convenios`);
    } catch (e) { req.voltar(e, `/pacientes/${pid}#convenios`); }
  });

  app.post('/carteirinhas/:id/desativar', gestao, async (req, res) => {
    const ca = (await db.prepare('SELECT * FROM carteirinha WHERE id = ?').get(u.int(req.params.id)));
    if (!ca) throw new u.ErroNegocio('Carteirinha não encontrada.', 404);
    (await db.prepare('UPDATE carteirinha SET ativo = 0 WHERE id = ?').run(ca.id));
    req.avisar('Carteirinha desativada. Consultas já agendadas mantêm o convênio.');
    res.redirect(`/pacientes/${ca.paciente_id}#convenios`);
  });

  // ---------- Autorização da guia ----------
  app.post('/guias/:id/autorizar', gestao, async (req, res) => {
    const g = (await conv.obterGuia(db, u.int(req.params.id)));
    if (!g) throw new u.ErroNegocio('Guia não encontrada.', 404);
    const volta = typeof req.body.voltar === 'string' && /^\/[a-z]/i.test(req.body.voltar) ? req.body.voltar : `/consultas/${g.consulta_id}`;
    try {
      (await conv.autorizar(db, g.id, req.body));
      req.avisar('Autorização registrada na guia.');
      res.redirect(volta);
    } catch (e) { req.voltar(e, volta); }
  });

  app.get('/financeiro/autorizacoes', gestao, async (req, res) => {
    const guias = (await db.prepare(`
      SELECT v.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome FROM v_guia v
        JOIN paciente pa ON pa.id = v.paciente_id JOIN profissional pr ON pr.id = v.profissional_id
       WHERE v.exige_autorizacao = 1 AND v.numero_guia_operadora IS NULL AND v.situacao IN ('aguardando','sem_autorizacao')
         AND v.consulta_status NOT IN ('cancelada','faltou')
       ORDER BY v.inicio LIMIT 200`).all());
    res.render('convenios/autorizacoes', { titulo: 'Autorizações pendentes', ativo: 'financeiro', aba: 'autorizacoes', guias, hoje: u.dataISO(), TIPOS: tiss.TIPOS_CONSULTA, AUSENCIA: tiss.AUSENCIA_COD_VALIDACAO });
  });

  // ---------- Faturamento ----------
  app.get('/financeiro/convenios', admin, async (req, res) => {
    const resumo = (await db.prepare(`
      SELECT cv.id, cv.nome, cv.exige_autorizacao,
             COUNT(*) FILTER (WHERE v.situacao = 'pronta') AS prontas, SUM(CASE WHEN v.situacao = 'pronta' THEN v.valor_centavos ELSE 0 END) AS valor_prontas,
             COUNT(*) FILTER (WHERE v.situacao = 'sem_autorizacao') AS sem_autorizacao,
             COUNT(*) FILTER (WHERE v.situacao IN ('em_lote','enviada')) AS faturando,
             SUM(CASE WHEN v.situacao = 'enviada' THEN v.valor_centavos ELSE 0 END) AS a_receber,
             COUNT(*) FILTER (WHERE v.situacao = 'glosa') AS com_glosa
        FROM convenio cv LEFT JOIN v_guia v ON v.convenio_id = cv.id AND v.unidade_id = ?
       GROUP BY cv.id ORDER BY cv.nome`).all(req.unidade && req.unidade.id));
    const lotes = (await db.prepare(`
      SELECT l.*, cv.nome AS convenio_nome, un.nome AS unidade_nome, cv.prazo_pagamento_dias, (SELECT COUNT(*) FROM guia g WHERE g.lote_id = l.id) AS qtd,
             (SELECT COALESCE(SUM(valor_centavos), 0) FROM guia g WHERE g.lote_id = l.id) AS valor_guias,
             (SELECT COALESCE(SUM(x.valor_centavos), 0) FROM glosa x JOIN guia g ON g.id = x.guia_id WHERE g.lote_id = l.id) AS glosado
        FROM lote l JOIN convenio cv ON cv.id = l.convenio_id JOIN unidade un ON un.id = l.unidade_id WHERE l.unidade_id = ? ORDER BY l.id DESC LIMIT 60`).all(req.unidade && req.unidade.id));
    res.render('convenios/faturamento', { titulo: 'Faturamento de convênios', ativo: 'financeiro', aba: 'convenios', resumo, lotes, hoje: u.dataISO(), somarDias: u.somarDias });
  });

  app.post('/financeiro/convenios/:id/lotes', admin, async (req, res) => {
    try {
      const id = (await conv.criarLote(db, u.int(req.params.id), req.usuario, req.unidade && req.unidade.id));
      req.avisar('Lote criado com as guias prontas (até 100 por lote). Confira e envie.');
      res.redirect(`/financeiro/lotes/${id}`);
    } catch (e) { req.voltar(e, '/financeiro/convenios'); }
  });

  async function lote(req) {
    const l = (await conv.obterLote(db, u.int(req.params.id)));
    if (!l) throw new u.ErroNegocio('Lote não encontrado.', 404);
    return l;
  }

  app.get('/financeiro/lotes/:id', admin, async (req, res) => {
    const l = (await lote(req));
    const glosas = (await db.prepare('SELECT x.* FROM glosa x JOIN guia g ON g.id = x.guia_id WHERE g.lote_id = ?').all(l.id));
    res.render('convenios/lote', {
      titulo: `Lote ${l.numero} · ${l.convenio_nome}`, ativo: 'financeiro', aba: 'convenios', l, glosas, hoje: u.dataISO(),
      pendencias: l.enviado_em ? [] : (await conv.pendenciasTISS(db, l)), GLOSAS: tiss.GLOSAS, VERSAO: tiss.VERSAO_TISS,
    });
  });

  app.post('/financeiro/lotes/:id/enviar', admin, async (req, res) => {
    const l = (await lote(req));
    try {
      (await conv.enviarLote(db, l.id, req.usuario, req.body));
      req.avisar(`Lote fechado e XML TISS ${tiss.VERSAO_TISS} gerado. Baixe o arquivo e envie no portal do convênio.`);
      res.redirect(`/financeiro/lotes/${l.id}`);
    } catch (e) { req.voltar(e, `/financeiro/lotes/${l.id}`); }
  });

  app.get('/financeiro/lotes/:id/tiss.xml', admin, async (req, res) => {
    const l = (await lote(req));
    if (!l.xml) throw new u.ErroNegocio('O XML é gerado ao enviar o lote.');
    const nome = `lote-${l.numero}-${l.convenio_nome.normalize('NFD').replace(/[^\w]+/g, '-').toLowerCase()}.xml`;
    res.set({ 'Content-Type': 'application/xml; charset=ISO-8859-1', 'Content-Disposition': `attachment; filename="${nome}"` });
    res.send(Buffer.from(l.xml));
  });

  app.post('/financeiro/lotes/:id/protocolo', admin, async (req, res) => {
    const l = (await lote(req));
    (await conv.registrarProtocolo(db, l.id, req.body.protocolo));
    req.avisar('Protocolo registrado.');
    res.redirect(`/financeiro/lotes/${l.id}`);
  });

  app.post('/financeiro/lotes/:id/receber', admin, async (req, res) => {
    const l = (await lote(req));
    try {
      (await conv.receberLote(db, l.id, req.usuario, req.body));
      req.avisar('Pagamento do lote registrado. Diferenças foram registradas como glosas.');
      res.redirect(`/financeiro/lotes/${l.id}`);
    } catch (e) { req.voltar(e, `/financeiro/lotes/${l.id}`); }
  });

  app.post('/financeiro/lotes/:id/excluir', admin, async (req, res) => {
    const l = (await lote(req));
    try {
      (await conv.excluirLote(db, l.id));
      req.avisar('Lote excluído. As guias voltaram para "prontas para faturar".');
      res.redirect('/financeiro/convenios');
    } catch (e) { req.voltar(e, `/financeiro/lotes/${l.id}`); }
  });

  app.post('/financeiro/guias/:id/remover-lote', admin, async (req, res) => {
    try {
      const loteId = (await conv.removerDoLote(db, u.int(req.params.id)));
      req.avisar('Guia retirada do lote.');
      res.redirect(`/financeiro/lotes/${loteId}`);
    } catch (e) { req.voltar(e, '/financeiro/convenios'); }
  });

  // ---------- Glosas ----------
  app.get('/financeiro/glosas', admin, async (req, res) => {
    const status = conv.STATUS_GLOSA[req.query.status] ? req.query.status : '';
    const glosas = (await db.prepare(`
      SELECT x.*, v.convenio_nome, v.inicio, v.lote_numero, v.lote_id, pa.nome AS paciente_nome, pr.nome AS profissional_nome
        FROM glosa x JOIN v_guia v ON v.id = x.guia_id JOIN paciente pa ON pa.id = v.paciente_id JOIN profissional pr ON pr.id = v.profissional_id
       WHERE (? = '' AND x.status IN ('aberta','recurso')) OR x.status = ?
       ORDER BY x.id DESC LIMIT 200`).all(status, status));
    res.render('convenios/glosas', { titulo: 'Glosas', ativo: 'financeiro', aba: 'glosas', glosas, status, GLOSAS: tiss.GLOSAS, hoje: u.dataISO() });
  });

  app.post('/financeiro/glosas/:id/recorrer', admin, async (req, res) => {
    try {
      (await conv.recorrerGlosa(db, u.int(req.params.id), req.body));
      req.avisar('Recurso registrado. Envie a justificativa no portal do convênio.');
    } catch (e) { if (!(e instanceof u.ErroNegocio)) throw e; req.avisar(e.message, 'erro'); }
    res.redirect('/financeiro/glosas');
  });

  app.post('/financeiro/glosas/:id/resolver', admin, async (req, res) => {
    try {
      (await conv.resolverGlosa(db, u.int(req.params.id), req.body));
      req.avisar(req.body.resultado === 'aceita' ? 'Glosa aceita: o valor fica como perda.' : 'Glosa revertida: valor recuperado registrado.');
    } catch (e) { if (!(e instanceof u.ErroNegocio)) throw e; req.avisar(e.message, 'erro'); }
    res.redirect(`/financeiro/glosas${req.body.filtro ? `?status=${encodeURIComponent(req.body.filtro)}` : ''}`);
  });
};
