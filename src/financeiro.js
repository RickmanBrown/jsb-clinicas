// Regras do financeiro: cobranças, pagamentos, caixa diário e repasses. Valores em centavos.
const u = require('./util');
const { transacao } = require('./db');
const { ErroNegocio } = u;

const FORMAS = { dinheiro: 'Dinheiro', pix: 'Pix', debito: 'Cartão de débito', credito: 'Cartão de crédito' };
const SITUACOES = { pendente: 'Pendente', parcial: 'Parcial', paga: 'Paga', cancelada: 'Cancelada' };
const CATEGORIAS = ['Aluguel', 'Contas (água, luz, internet)', 'Materiais e insumos', 'Salários e encargos', 'Impostos e taxas', 'Serviços', 'Manutenção', 'Outros'];

const fmtBRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const moeda = (c) => fmtBRL.format((c || 0) / 100);

// Aceita "250", "250,5", "1.250,00", "1250.00". Retorna centavos ou null se vazio.
function lerMoeda(v) {
  if (v === undefined || v === null) return null;
  let s = String(v).trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (s === '') return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new ErroNegocio(`Valor inválido: "${v}". Use o formato 250,00.`);
  return Math.round(Number(s) * 100);
}

// Percentual "50" ou "37,5" → centésimos de % (5000, 3750).
function lerPercentual(v) {
  const s = String(v ?? '').trim().replace(',', '.');
  if (s === '') return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new ErroNegocio('Percentual de repasse deve estar entre 0 e 100.');
  return Math.round(n * 100);
}

async function precoTabela(db, profissionalId, especialidadeId) {
  if (!especialidadeId) return null;
  const r = (await db.prepare('SELECT valor_centavos FROM preco WHERE profissional_id = ? AND especialidade_id = ?').get(profissionalId, especialidadeId));
  return r ? r.valor_centavos : null;
}

async function obterCobranca(db, id) {
  return (await db.prepare(`
    SELECT v.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome, c.inicio, c.status AS consulta_status,
           e.nome AS especialidade_nome
      FROM v_cobranca v JOIN consulta c ON c.id = v.consulta_id
      JOIN paciente pa ON pa.id = v.paciente_id JOIN profissional pr ON pr.id = v.profissional_id
      LEFT JOIN especialidade e ON e.id = c.especialidade_id
     WHERE v.id = ?`).get(id));
}

async function cobrancaDaConsulta(db, consultaId) {
  const r = (await db.prepare('SELECT id FROM cobranca WHERE consulta_id = ?').get(consultaId));
  return r ? (await obterCobranca(db, r.id)) : null;
}

// Cria a cobrança de uma consulta. valor null = preço da tabela; sem preço na tabela, não cria.
async function criarCobranca(db, consultaId, valor, usuario) {
  const c = (await db.prepare('SELECT * FROM consulta WHERE id = ?').get(consultaId));
  if (!c) throw new ErroNegocio('Consulta não encontrada.', 404);
  if ((await db.prepare('SELECT 1 FROM cobranca WHERE consulta_id = ?').get(consultaId))) throw new ErroNegocio('Esta consulta já tem cobrança.');
  if (['cancelada', 'faltou'].includes(c.status)) throw new ErroNegocio('Consulta cancelada ou com falta não gera cobrança.');
  const guia = (await db.prepare('SELECT coparticipacao_centavos FROM guia WHERE consulta_id = ? AND cancelada = 0').get(consultaId));
  const v = valor ?? (guia ? (guia.coparticipacao_centavos || null) : (await precoTabela(db, c.profissional_id, c.especialidade_id)));
  if (v === null) return null;
  const r = (await db.prepare('INSERT INTO cobranca (consulta_id, paciente_id, profissional_id, valor_centavos, criado_por) VALUES (?, ?, ?, ?, ?)')
    .run(c.id, c.paciente_id, c.profissional_id, v, usuario ? usuario.id : null));
  return Number(r.lastInsertRowid);
}

// Consulta cancelada ou falta: cancela a cobrança se ainda não houve pagamento.
async function aoCancelarConsulta(db, consultaId, status) {
  const cob = (await cobrancaDaConsulta(db, consultaId));
  if (cob && !cob.cancelada && cob.pago_centavos === 0) {
    (await db.prepare('UPDATE cobranca SET cancelada = 1, motivo_cancelamento = ? WHERE id = ?')
      .run(status === 'faltou' ? 'Paciente faltou' : 'Consulta cancelada', cob.id));
  }
}

async function ajustarCobranca(db, id, dados) {
  const cob = (await obterCobranca(db, id));
  if (!cob) throw new ErroNegocio('Cobrança não encontrada.', 404);
  if (cob.cancelada) throw new ErroNegocio('Cobrança cancelada não pode ser alterada.');
  if (cob.pago_centavos !== 0) throw new ErroNegocio('Já há pagamento nesta cobrança. Estorne antes de alterar o valor.');
  const valor = lerMoeda(dados.valor);
  const desconto = lerMoeda(dados.desconto) || 0;
  if (valor === null) throw new ErroNegocio('Informe o valor da consulta.');
  if (desconto > valor) throw new ErroNegocio('O desconto não pode ser maior que o valor.');
  (await db.prepare('UPDATE cobranca SET valor_centavos = ?, desconto_centavos = ? WHERE id = ?').run(valor, desconto, id));
}

// ---------- Caixa (um por unidade) ----------
async function caixaAberto(db, unidadeId) {
  if (!unidadeId) return null;
  return (await db.prepare(`SELECT cx.*, us.nome AS aberto_por_nome FROM caixa cx JOIN usuario us ON us.id = cx.aberto_por
                            WHERE cx.fechado_em IS NULL AND cx.unidade_id = ?`).get(unidadeId)) || null;
}

async function abrirCaixa(db, usuario, dados, unidadeId) {
  if (!unidadeId) throw new ErroNegocio('Selecione a unidade do caixa.');
  if ((await caixaAberto(db, unidadeId))) throw new ErroNegocio('Já existe um caixa aberto nesta unidade.');
  const saldo = lerMoeda(dados.saldo_inicial) || 0;
  try {
    return Number((await db.prepare('INSERT INTO caixa (unidade_id, aberto_por, saldo_inicial_centavos) VALUES (?, ?, ?)').run(unidadeId, usuario.id, saldo)).lastInsertRowid);
  } catch (e) {
    if (String(e.message).includes('CAIXA_JA_ABERTO')) throw new ErroNegocio('Já existe um caixa aberto nesta unidade.');
    throw e;
  }
}

async function resumoCaixa(db, caixaId) {
  const cx = (await db.prepare(`SELECT cx.*, a.nome AS aberto_por_nome, f.nome AS fechado_por_nome FROM caixa cx
                          JOIN usuario a ON a.id = cx.aberto_por LEFT JOIN usuario f ON f.id = cx.fechado_por WHERE cx.id = ?`).get(caixaId));
  if (!cx) return null;
  const porForma = Object.fromEntries(Object.keys(FORMAS).map((f) => [f, { entradas: 0, estornos: 0, liquido: 0 }]));
  for (const r of (await db.prepare(`SELECT forma, SUM(CASE WHEN valor_centavos > 0 THEN valor_centavos ELSE 0 END) AS ent,
                                     SUM(CASE WHEN valor_centavos < 0 THEN valor_centavos ELSE 0 END) AS est
                                FROM pagamento WHERE caixa_id = ? GROUP BY forma`).all(caixaId))) {
    porForma[r.forma] = { entradas: r.ent, estornos: r.est, liquido: r.ent + r.est };
  }
  const total = Object.values(porForma).reduce((s, f) => s + f.liquido, 0);
  const esperadoDinheiro = cx.saldo_inicial_centavos + porForma.dinheiro.liquido;
  const lancamentos = (await db.prepare(`
    SELECT p.*, pa.nome AS paciente_nome, us.nome AS usuario_nome, c.consulta_id
      FROM pagamento p JOIN cobranca c ON c.id = p.cobranca_id JOIN paciente pa ON pa.id = c.paciente_id
      JOIN usuario us ON us.id = p.usuario_id WHERE p.caixa_id = ? ORDER BY p.id DESC`).all(caixaId));
  return { ...cx, porForma, total, esperadoDinheiro, lancamentos };
}

async function fecharCaixa(db, usuario, dados, unidadeId) {
  const cx = (await caixaAberto(db, unidadeId));
  if (!cx) throw new ErroNegocio('Não há caixa aberto.');
  const contado = lerMoeda(dados.contado);
  if (contado === null) throw new ErroNegocio('Informe o valor em dinheiro contado na gaveta.');
  const r = (await resumoCaixa(db, cx.id));
  const diferenca = contado - r.esperadoDinheiro;
  const obs = u.txt(dados.observacao, 500);
  if (diferenca !== 0 && !obs) throw new ErroNegocio(`Diferença de ${moeda(diferenca)} entre o contado e o esperado. Explique na observação para fechar.`);
  (await db.prepare(`UPDATE caixa SET fechado_por = ?, fechado_em = agora(), esperado_centavos = ?, contado_centavos = ?, observacao = ?
               WHERE id = ?`).run(usuario.id, r.esperadoDinheiro, contado, obs, cx.id));
  return { id: cx.id, diferenca };
}

// ---------- Pagamentos ----------
// O pagamento entra no caixa aberto da unidade de quem recebe.
async function receber(db, usuario, cobrancaId, dados, unidadeId) {
  return transacao(db, () => receberNaTransacao(db, usuario, cobrancaId, dados, unidadeId));
}
async function receberNaTransacao(db, usuario, cobrancaId, dados, unidadeId) {
  // Trava a cobrança: dois recebimentos ao mesmo tempo não passam do saldo.
  if (!(await db.prepare('SELECT id FROM cobranca WHERE id = ? FOR UPDATE').get(cobrancaId))) throw new ErroNegocio('Cobrança não encontrada.', 404);
  const cob = (await obterCobranca(db, cobrancaId));
  if (cob.cancelada) throw new ErroNegocio('Cobrança cancelada.');
  const cx = (await caixaAberto(db, unidadeId));
  if (!cx) throw new ErroNegocio('Abra o caixa desta unidade antes de registrar pagamentos.');
  if (!FORMAS[dados.forma]) throw new ErroNegocio('Selecione a forma de pagamento.');
  const saldo = cob.liquido_centavos - cob.pago_centavos;
  if (saldo <= 0) throw new ErroNegocio('Esta cobrança já está quitada.');
  const valor = lerMoeda(dados.valor) ?? saldo;
  if (valor <= 0) throw new ErroNegocio('O valor recebido deve ser maior que zero.');
  if (valor > saldo) throw new ErroNegocio(`Valor maior que o saldo em aberto (${moeda(saldo)}). Para troco em dinheiro, registre só o valor devido.`);
  const parcelas = dados.forma === 'credito' ? Math.min(Math.max(u.int(dados.parcelas) || 1, 1), 12) : 1;
  return Number((await db.prepare('INSERT INTO pagamento (cobranca_id, caixa_id, forma, parcelas, valor_centavos, usuario_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(cob.id, cx.id, dados.forma, parcelas, valor, usuario.id)).lastInsertRowid);
}

async function estornar(db, usuario, pagamentoId, dados, unidadeId) {
  const p = (await db.prepare('SELECT * FROM pagamento WHERE id = ?').get(pagamentoId));
  if (!p) throw new ErroNegocio('Pagamento não encontrado.', 404);
  if (p.estorno_de) throw new ErroNegocio('Um estorno não pode ser estornado.');
  if ((await db.prepare('SELECT 1 FROM pagamento WHERE estorno_de = ?').get(p.id))) throw new ErroNegocio('Este pagamento já foi estornado.');
  const cx = (await caixaAberto(db, unidadeId));
  if (!cx) throw new ErroNegocio('Abra o caixa desta unidade para registrar o estorno.');
  // Recepção só estorna pagamentos do caixa atual; administrador estorna qualquer um.
  if (usuario.perfil !== 'admin' && p.caixa_id !== cx.id) throw new ErroNegocio('Só o administrador pode estornar pagamentos de caixas já fechados.', 403);
  const cob = (await db.prepare('SELECT repasse_id FROM cobranca WHERE id = ?').get(p.cobranca_id));
  if (cob.repasse_id) throw new ErroNegocio('O repasse desta consulta já foi pago ao profissional. Não é possível estornar.');
  const motivo = u.txt(dados.motivo, 300);
  if (!motivo) throw new ErroNegocio('Informe o motivo do estorno.');
  return Number((await db.prepare('INSERT INTO pagamento (cobranca_id, caixa_id, forma, parcelas, valor_centavos, estorno_de, motivo, usuario_id) VALUES (?, ?, ?, 1, ?, ?, ?, ?)')
    .run(p.cobranca_id, cx.id, p.forma, -p.valor_centavos, p.id, motivo, usuario.id)).lastInsertRowid);
}

async function pagamentosDaCobranca(db, cobrancaId) {
  return (await db.prepare(`SELECT p.*, us.nome AS usuario_nome, (SELECT e.id FROM pagamento e WHERE e.estorno_de = p.id) AS estornado_por,
                            cx.fechado_em AS caixa_fechado_em
                       FROM pagamento p JOIN usuario us ON us.id = p.usuario_id JOIN caixa cx ON cx.id = p.caixa_id
                      WHERE p.cobranca_id = ? ORDER BY p.id`).all(cobrancaId));
}

// ---------- Repasse ----------
function valorRepasse(prof, recebido) {
  if (prof.repasse_tipo === 'fixo') return Math.min(prof.repasse_valor, recebido);
  return Math.round((recebido * prof.repasse_valor) / 10000);
}

// Consultas finalizadas, quitadas e ainda não repassadas no período.
// Particular: cobrança paga. Convênio: lote pago pelo convênio, sem glosa pendente, e coparticipação (se houver) paga.
// O recebido de uma consulta de convênio soma o que o convênio pagou (com glosas revertidas) e a coparticipação.
async function itensARepassar(db, profissionalId, de, ate) {
  const prof = (await db.prepare('SELECT * FROM profissional WHERE id = ?').get(profissionalId));
  const itens = (await db.prepare(`
    SELECT c.id AS consulta_id, c.inicio, pa.nome AS paciente_nome,
           v.id AS cobranca_id, v.situacao AS cob_situacao, COALESCE(v.pago_centavos, 0) AS cob_pago,
           g.id AS guia_id, g.situacao AS guia_situacao, COALESCE(g.recebido_centavos, 0) AS guia_recebido, g.convenio_nome
      FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id
      LEFT JOIN v_cobranca v ON v.consulta_id = c.id AND v.cancelada = 0
      LEFT JOIN v_guia g ON g.consulta_id = c.id AND g.cancelada = 0
     WHERE c.profissional_id = ? AND c.status = 'finalizada' AND c.inicio >= ? AND c.inicio < ?
       AND (v.id IS NOT NULL OR g.id IS NOT NULL)
       AND (v.id IS NULL OR (v.situacao = 'paga' AND v.repasse_id IS NULL))
       AND (g.id IS NULL OR (g.situacao = 'paga' AND g.repasse_id IS NULL))
     ORDER BY c.inicio`).all(profissionalId, `${de} 00:00`, `${u.somarDias(ate, 1)} 00:00`))
    .map((i) => {
      const pago = i.cob_pago + i.guia_recebido;
      return { ...i, pago_centavos: pago, repasse: valorRepasse(prof, pago) };
    });
  return { prof, itens, total: itens.reduce((s, i) => s + i.repasse, 0), recebido: itens.reduce((s, i) => s + i.pago_centavos, 0) };
}

async function registrarRepasse(db, usuario, profissionalId, dados) {
  const { de, ate } = dados;
  if (!u.dataValida(de) || !u.dataValida(ate) || de > ate) throw new ErroNegocio('Período inválido.');
  if (ate >= u.dataISO()) throw new ErroNegocio('O período do repasse deve terminar antes de hoje.');
  return (await transacao(db, async () => {
    const { prof, itens, total } = (await itensARepassar(db, profissionalId, de, ate));
    if (!prof) throw new ErroNegocio('Profissional não encontrado.', 404);
    if (!itens.length) throw new ErroNegocio('Não há consultas a repassar neste período.');
    const id = Number((await db.prepare('INSERT INTO repasse (profissional_id, de, ate, valor_centavos, qtd_consultas, forma, observacao, usuario_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(prof.id, de, ate, total, itens.length, u.txt(dados.forma, 50), u.txt(dados.observacao, 300), usuario.id)).lastInsertRowid);
    const updC = db.prepare('UPDATE cobranca SET repasse_id = ?, repasse_centavos = ? WHERE id = ? AND repasse_id IS NULL');
    const updG = db.prepare('UPDATE guia SET repasse_id = ?, repasse_centavos = ? WHERE id = ? AND repasse_id IS NULL');
    for (const i of itens) {
      // O valor do repasse fica registrado uma vez só: na guia (convênio) ou na cobrança (particular).
      if (i.guia_id) {
        (await updG.run(id, i.repasse, i.guia_id));
        if (i.cobranca_id) (await updC.run(id, 0, i.cobranca_id));
      } else {
        (await updC.run(id, i.repasse, i.cobranca_id));
      }
    }
    return id;
  }));
}

// Consultas incluídas num repasse já pago.
async function itensDoRepasse(db, repasseId) {
  return (await db.prepare(`
    SELECT c.inicio, pa.nome AS paciente_nome, g.convenio_nome,
           COALESCE(v.pago_centavos, 0) + COALESCE(g.recebido_centavos, 0) AS pago_centavos,
           COALESCE(g.repasse_centavos, 0) + COALESCE(v.repasse_centavos, 0) AS repasse_centavos
      FROM consulta c JOIN paciente pa ON pa.id = c.paciente_id
      LEFT JOIN v_cobranca v ON v.consulta_id = c.id AND v.repasse_id = ?
      LEFT JOIN v_guia g ON g.consulta_id = c.id AND g.repasse_id = ?
     WHERE v.id IS NOT NULL OR g.id IS NOT NULL ORDER BY c.inicio`).all(repasseId, repasseId));
}

function descreverRepasse(prof) {
  if (prof.repasse_tipo === 'fixo') return `${moeda(prof.repasse_valor)} por consulta`;
  return `${(prof.repasse_valor / 100).toLocaleString('pt-BR')}% do recebido`;
}

module.exports = {
  FORMAS, SITUACOES, CATEGORIAS, moeda, lerMoeda, lerPercentual, precoTabela, obterCobranca, cobrancaDaConsulta,
  criarCobranca, aoCancelarConsulta, ajustarCobranca, caixaAberto, abrirCaixa, resumoCaixa, fecharCaixa,
  receber, estornar, pagamentosDaCobranca, valorRepasse, itensARepassar, registrarRepasse, itensDoRepasse, descreverRepasse,
};
