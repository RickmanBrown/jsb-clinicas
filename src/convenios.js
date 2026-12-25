// Convênios: atendimento por carteirinha, guias, autorização, lotes TISS, recebimento e glosas. Valores em centavos.
const u = require('./util');
const { transacao } = require('./db');
const tiss = require('./tiss/xml');
const { ErroNegocio } = u;

const SITUACOES_GUIA = {
  aguardando: 'Aguardando atendimento', sem_autorizacao: 'Sem autorização', pronta: 'Pronta para faturar', em_lote: 'Em lote',
  enviada: 'Enviada', paga: 'Paga', glosa: 'Com glosa', cancelada: 'Cancelada',
};
const STATUS_GLOSA = { aberta: 'Aberta', recurso: 'Em recurso', aceita: 'Aceita', revertida: 'Revertida' };

function moedaLocal(c) {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format((c || 0) / 100);
}

function coparticipacao(plano, valor) {
  if (plano.copart_tipo === 'percentual') return Math.round((valor * plano.copart_valor) / 10000);
  if (plano.copart_tipo === 'fixo') return Math.min(plano.copart_valor, valor);
  return 0;
}

function descreverCopart(plano) {
  if (plano.copart_tipo === 'percentual') return `${(plano.copart_valor / 100).toLocaleString('pt-BR')}% do valor`;
  if (plano.copart_tipo === 'fixo') return `${moedaLocal(plano.copart_valor)} por consulta`;
  return 'Sem coparticipação';
}

// Convênios em que o profissional é credenciado, com o valor para a especialidade.
async function conveniosDoProfissional(db, profissionalId) {
  return (await db.prepare(`
    SELECT cv.id, cv.nome, cv.exige_autorizacao FROM convenio cv JOIN profissional_convenio pc ON pc.convenio_id = cv.id
     WHERE pc.profissional_id = ? AND cv.ativo = 1 ORDER BY cv.nome`).all(profissionalId));
}

async function carteirinhasDoPaciente(db, pacienteId, { todas = false } = {}) {
  return (await db.prepare(`
    SELECT ca.*, cv.nome AS convenio_nome, pl.nome AS plano_nome, pl.copart_tipo, pl.copart_valor
      FROM carteirinha ca JOIN convenio cv ON cv.id = ca.convenio_id JOIN plano pl ON pl.id = ca.plano_id
     WHERE ca.paciente_id = ? ${todas ? '' : 'AND ca.ativo = 1'} ORDER BY ca.ativo DESC, cv.nome`).all(pacienteId));
}

// Confere tudo o que o atendimento por convênio precisa e calcula valores.
async function prepararAtendimento(db, { pacienteId, profissionalId, especialidadeId, convenioId, data }) {
  const cv = (await db.prepare('SELECT * FROM convenio WHERE id = ? AND ativo = 1').get(convenioId));
  if (!cv) throw new ErroNegocio('Convênio inválido ou inativo.');
  if (!(await db.prepare('SELECT 1 FROM profissional_convenio WHERE profissional_id = ? AND convenio_id = ?').get(profissionalId, convenioId))) {
    throw new ErroNegocio(`O profissional não é credenciado pelo ${cv.nome}.`);
  }
  const ca = (await db.prepare(`SELECT ca.*, pl.copart_tipo, pl.copart_valor, pl.ativo AS plano_ativo FROM carteirinha ca JOIN plano pl ON pl.id = ca.plano_id
                          WHERE ca.paciente_id = ? AND ca.convenio_id = ? AND ca.ativo = 1`).get(pacienteId, convenioId));
  if (!ca) throw new ErroNegocio(`O paciente não tem carteirinha ativa do ${cv.nome}. Cadastre na ficha do paciente.`);
  if (ca.validade && ca.validade < data) throw new ErroNegocio(`A carteirinha do ${cv.nome} vence em ${u.formatarData(ca.validade)}, antes da consulta.`);
  if (!ca.plano_ativo) throw new ErroNegocio('O plano da carteirinha está inativo.');
  const preco = (await db.prepare('SELECT * FROM convenio_preco WHERE convenio_id = ? AND especialidade_id = ?').get(convenioId, especialidadeId));
  if (!preco) throw new ErroNegocio(`O ${cv.nome} não tem valor cadastrado para esta especialidade.`);
  const copart = coparticipacao(ca, preco.valor_centavos);
  return { cv, ca, preco, copart, valorConvenio: preco.valor_centavos - copart };
}

async function criarGuia(db, consultaId, prep, usuario, dados = {}) {
  const r = (await db.prepare(`
    INSERT INTO guia (consulta_id, convenio_id, plano_id, carteirinha_id, numero_carteira, valor_centavos, coparticipacao_centavos,
                      codigo_tabela, codigo_procedimento, tipo_consulta, numero_guia_operadora, criado_por)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    consultaId, prep.cv.id, prep.ca.plano_id, prep.ca.id, String(prep.ca.numero).replace(/\s/g, ''), prep.valorConvenio, prep.copart,
    prep.preco.codigo_tabela, prep.preco.codigo_procedimento, ['1', '2', '3', '4'].includes(dados.tipo_consulta) ? dados.tipo_consulta : '1',
    u.txt(dados.numero_guia_operadora, 20), usuario ? usuario.id : null));
  return Number(r.lastInsertRowid);
}

async function obterGuia(db, id) {
  return (await db.prepare(`SELECT v.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome, pl.nome AS plano_nome
                       FROM v_guia v JOIN paciente pa ON pa.id = v.paciente_id JOIN profissional pr ON pr.id = v.profissional_id
                       JOIN plano pl ON pl.id = v.plano_id WHERE v.id = ?`).get(id));
}

async function guiaDaConsulta(db, consultaId) {
  const r = (await db.prepare('SELECT id FROM guia WHERE consulta_id = ?').get(consultaId));
  return r ? (await obterGuia(db, r.id)) : null;
}

function guiaTravada(g) {
  return g.enviado_em !== null && g.enviado_em !== undefined;
}

// Número de autorização da operadora e token do beneficiário.
async function autorizar(db, guiaId, dados) {
  const g = (await obterGuia(db, guiaId));
  if (!g) throw new ErroNegocio('Guia não encontrada.', 404);
  if (g.cancelada) throw new ErroNegocio('Guia cancelada.');
  if (guiaTravada(g)) throw new ErroNegocio('A guia já foi enviada ao convênio e não pode ser alterada.');
  const ausencia = dados.ausencia_cod_validacao && tiss.AUSENCIA_COD_VALIDACAO[dados.ausencia_cod_validacao] ? dados.ausencia_cod_validacao : null;
  (await db.prepare('UPDATE guia SET numero_guia_operadora = ?, cod_validacao = ?, ausencia_cod_validacao = ?, tipo_consulta = ? WHERE id = ?')
    .run(u.txt(dados.numero_guia_operadora, 20), u.txt(dados.cod_validacao, 10), ausencia,
      ['1', '2', '3', '4'].includes(dados.tipo_consulta) ? dados.tipo_consulta : g.tipo_consulta, g.id));
}

// Remarcação de consulta por convênio: a carteirinha precisa continuar ativa e válida na nova data.
// Se o paciente renovou a carteirinha (novo cadastro do mesmo plano), a guia passa a usar a nova.
async function conferirRemarcacao(db, consultaId, data) {
  const g = (await guiaDaConsulta(db, consultaId));
  if (!g || g.cancelada) return null;
  if (guiaTravada(g)) throw new ErroNegocio('A guia desta consulta já foi enviada ao convênio: não é possível remarcar.');
  const cv = { nome: g.convenio_nome };
  const ca = (await db.prepare(`SELECT ca.*, pl.ativo AS plano_ativo FROM carteirinha ca JOIN plano pl ON pl.id = ca.plano_id
                          WHERE ca.paciente_id = ? AND ca.convenio_id = ? AND ca.ativo = 1`).get(g.paciente_id, g.convenio_id));
  if (!ca) throw new ErroNegocio(`O paciente não tem mais carteirinha ativa do ${cv.nome}. Atualize a carteirinha na ficha do paciente antes de remarcar.`);
  if (ca.validade && ca.validade < data) {
    throw new ErroNegocio(`A carteirinha do ${cv.nome} vence em ${u.formatarData(ca.validade)}, antes da nova data. Atualize a validade na ficha do paciente ou escolha uma data até o vencimento.`);
  }
  if (!ca.plano_ativo) throw new ErroNegocio('O plano da carteirinha está inativo.');
  if (ca.id !== g.carteirinha_id && ca.plano_id !== g.plano_id) {
    throw new ErroNegocio(`A carteirinha atual do ${cv.nome} é de outro plano, com outros valores. Cancele esta consulta e agende de novo.`);
  }
  if (ca.id === g.carteirinha_id) return null;
  return async () => (await db.prepare('UPDATE guia SET carteirinha_id = ?, numero_carteira = ? WHERE id = ?').run(ca.id, String(ca.numero).replace(/\s/g, ''), g.id));
}

// Consulta cancelada ou falta: a guia é cancelada (e sai do lote, se o lote ainda não foi enviado).
async function aoCancelarConsulta(db, consultaId) {
  const g = (await guiaDaConsulta(db, consultaId));
  if (g && !g.cancelada && !guiaTravada(g)) (await db.prepare('UPDATE guia SET cancelada = 1, lote_id = NULL WHERE id = ?').run(g.id));
}

// ---------- Lotes ----------
// Lote por convênio e unidade: cada unidade é um estabelecimento (CNPJ/CNES) no TISS.
async function criarLote(db, convenioId, usuario, unidadeId) {
  const cv = (await db.prepare('SELECT * FROM convenio WHERE id = ?').get(convenioId));
  if (!cv) throw new ErroNegocio('Convênio não encontrado.', 404);
  if (!unidadeId) throw new ErroNegocio('Selecione a unidade do lote.');
  return (await transacao(db, async () => {
    await db.prepare('SELECT id FROM convenio WHERE id = ? FOR UPDATE').get(convenioId); // numeração sem repetir
    const prontas = (await db.prepare("SELECT id FROM v_guia WHERE convenio_id = ? AND unidade_id = ? AND situacao = 'pronta' ORDER BY inicio LIMIT 100").all(convenioId, unidadeId));
    if (!prontas.length) throw new ErroNegocio(`Não há guias prontas para faturar no ${cv.nome} nesta unidade.`);
    const numero = ((await db.prepare('SELECT MAX(numero) AS n FROM lote WHERE convenio_id = ? AND unidade_id = ?').get(convenioId, unidadeId)).n || 0) + 1;
    const id = Number((await db.prepare('INSERT INTO lote (convenio_id, unidade_id, numero, criado_por) VALUES (?, ?, ?, ?)').run(convenioId, unidadeId, numero, usuario.id)).lastInsertRowid);
    const upd = db.prepare('UPDATE guia SET lote_id = ? WHERE id = ?');
    for (const g of prontas) (await upd.run(id, g.id));
    return id;
  }));
}

async function obterLote(db, id) {
  const l = (await db.prepare(`SELECT l.*, cv.nome AS convenio_nome, cv.registro_ans, cv.codigo_prestador, cv.prazo_pagamento_dias, un.nome AS unidade_nome,
                               (SELECT COUNT(*) FROM guia g WHERE g.lote_id = l.id) AS qtd,
                               (SELECT COALESCE(SUM(valor_centavos), 0) FROM guia g WHERE g.lote_id = l.id) AS valor_guias
                          FROM lote l JOIN convenio cv ON cv.id = l.convenio_id JOIN unidade un ON un.id = l.unidade_id WHERE l.id = ?`).get(id));
  if (!l) return null;
  l.guias = (await db.prepare(`SELECT v.*, pa.nome AS paciente_nome, pr.nome AS profissional_nome FROM v_guia v
                          JOIN paciente pa ON pa.id = v.paciente_id JOIN profissional pr ON pr.id = v.profissional_id
                         WHERE v.lote_id = ? ORDER BY v.inicio`).all(id));
  return l;
}

async function removerDoLote(db, guiaId) {
  const g = (await obterGuia(db, guiaId));
  if (!g || !g.lote_id) throw new ErroNegocio('Guia não está em lote.');
  if (guiaTravada(g)) throw new ErroNegocio('O lote já foi enviado.');
  (await db.prepare('UPDATE guia SET lote_id = NULL WHERE id = ?').run(g.id));
  return g.lote_id;
}

async function excluirLote(db, loteId) {
  const l = (await obterLote(db, loteId));
  if (!l) throw new ErroNegocio('Lote não encontrado.', 404);
  if (l.enviado_em) throw new ErroNegocio('Lote enviado não pode ser excluído.');
  (await transacao(db, async () => {
    (await db.prepare('UPDATE guia SET lote_id = NULL WHERE lote_id = ?').run(l.id));
    (await db.prepare('DELETE FROM lote WHERE id = ?').run(l.id));
  }));
}

// Lista o que falta para o lote poder gerar um XML TISS válido.
async function pendenciasTISS(db, l) {
  const p = [];
  const cli = (await db.prepare('SELECT * FROM unidade WHERE id = ?').get(l.unidade_id)) || {};
  const cnpj = String(cli.cnpj || '').replace(/[^0-9A-Z]/gi, '');
  if (!/^[A-Z0-9]{12}[0-9]{2}$/i.test(cnpj) && !l.codigo_prestador) p.push(`Informe o CNPJ da unidade ${l.unidade_nome} (cadastro da unidade) ou o código da clínica na operadora (cadastro do convênio).`);
  if (!/^\d{7}$/.test(cli.cnes || '')) p.push(`Informe o CNES da unidade ${l.unidade_nome} com 7 dígitos (cadastro da unidade).`);
  if (!/^\d{6}$/.test(l.registro_ans || '')) p.push('O registro ANS do convênio deve ter 6 dígitos.');
  const profs = new Map();
  for (const g of l.guias) profs.set(g.profissional_id, g.profissional_nome);
  for (const [id, nome] of profs) {
    const pr = (await db.prepare('SELECT * FROM profissional WHERE id = ?').get(id));
    const faltam = [];
    if (!tiss.CONSELHOS[pr.conselho_tiss]) faltam.push('conselho');
    if (!pr.numero_conselho) faltam.push('número no conselho');
    if (!Object.values(tiss.UFS).includes(pr.uf_conselho)) faltam.push('UF do conselho');
    if (!/^\d{6}$/.test(pr.cbos || '')) faltam.push('CBO');
    if (faltam.length) p.push(`${nome}: falta ${faltam.join(', ')} (cadastro do profissional).`);
  }
  if (!l.guias.length) p.push('O lote não tem guias.');
  return p;
}

async function montarXML(db, l, agora = new Date()) {
  const cli = (await db.prepare('SELECT * FROM unidade WHERE id = ?').get(l.unidade_id)) || {};
  const prestador = l.codigo_prestador ? { codigo: l.codigo_prestador } : { cnpj: cli.cnpj };
  const seq = (await db.prepare('SELECT sequencial_transacao FROM convenio WHERE id = ?').get(l.convenio_id)).sequencial_transacao + 1;
  const guias = [];
  for (const g of l.guias) {
    const pr = (await db.prepare('SELECT * FROM profissional WHERE id = ?').get(g.profissional_id));
    guias.push({
      registroANS: l.registro_ans, numeroGuiaPrestador: String(g.id), numeroGuiaOperadora: g.numero_guia_operadora,
      codValidacao: g.cod_validacao, ausenciaCodValidacao: g.ausencia_cod_validacao, numeroCarteira: g.numero_carteira,
      contratado: prestador, cnes: cli.cnes,
      profissional: { nome: pr.nome, conselho: pr.conselho_tiss, numero: pr.numero_conselho, uf: pr.uf_conselho, cbos: pr.cbos },
      dataAtendimento: g.inicio.slice(0, 10), tipoConsulta: g.tipo_consulta, codigoTabela: g.codigo_tabela,
      codigoProcedimento: g.codigo_procedimento, valorCentavos: g.valor_centavos,
    });
  }
  const data = u.dataISO(agora);
  const hora = `${u.agora(agora).slice(11)}:${String(agora.getSeconds()).padStart(2, '0')}`;
  return { seq, ...tiss.loteGuiasConsulta({ sequencialTransacao: String(seq), data, hora, prestador, registroANS: l.registro_ans, numeroLote: String(l.numero), guias }) };
}

async function enviarLote(db, loteId, usuario, dados = {}) {
  const l = (await obterLote(db, loteId));
  if (!l) throw new ErroNegocio('Lote não encontrado.', 404);
  if (l.enviado_em) throw new ErroNegocio('Este lote já foi enviado.');
  const pend = (await pendenciasTISS(db, l));
  if (pend.length) throw new ErroNegocio(`Antes de enviar: ${pend.join(' ')}`);
  return (await transacao(db, async () => {
    const r = (await montarXML(db, l));
    (await db.prepare('UPDATE convenio SET sequencial_transacao = ? WHERE id = ?').run(r.seq, l.convenio_id));
    (await db.prepare(`UPDATE lote SET enviado_em = agora(), enviado_por = ?, protocolo = ?, xml = ?, hash = ?, valor_total_centavos = ? WHERE id = ?`)
      .run(usuario.id, u.txt(dados.protocolo, 40), r.xml, r.hash, l.valor_guias, l.id));
    return r;
  }));
}

async function registrarProtocolo(db, loteId, protocolo) {
  (await db.prepare('UPDATE lote SET protocolo = ? WHERE id = ? AND enviado_em IS NOT NULL').run(u.txt(protocolo, 40), loteId));
}

// Pagamento do lote: valor pago por guia; a diferença vira glosa (com código TISS ou motivo).
async function receberLote(db, loteId, usuario, dados) {
  const l = (await obterLote(db, loteId));
  if (!l) throw new ErroNegocio('Lote não encontrado.', 404);
  if (!l.enviado_em) throw new ErroNegocio('Envie o lote antes de registrar o pagamento.');
  if (l.recebido_em) throw new ErroNegocio('O pagamento deste lote já foi registrado.');
  const data = dados.recebido_em;
  if (!u.dataValida(data) || data > u.dataISO()) throw new ErroNegocio('Informe a data do pagamento (não pode ser futura).');
  if (data < l.enviado_em.slice(0, 10)) throw new ErroNegocio('A data do pagamento não pode ser anterior ao envio do lote.');
  const fin = require('./financeiro');
  const itens = l.guias.map((g) => {
    const bruto = dados[`pago_${g.id}`];
    const pago = bruto === undefined || String(bruto).trim() === '' ? g.valor_centavos : fin.lerMoeda(bruto);
    if (pago < 0 || pago > g.valor_centavos) throw new ErroNegocio(`Guia ${g.id} (${g.paciente_nome}): valor pago deve ficar entre zero e ${moedaLocal(g.valor_centavos)}.`);
    const glosa = g.valor_centavos - pago;
    const codigo = u.txt(dados[`glosa_codigo_${g.id}`], 4);
    const motivo = u.txt(dados[`glosa_motivo_${g.id}`], 300);
    if (glosa > 0 && !codigo && !motivo) throw new ErroNegocio(`Guia ${g.id} (${g.paciente_nome}): informe o código ou o motivo da glosa de ${moedaLocal(glosa)}.`);
    if (codigo && !(codigo in tiss.GLOSAS)) throw new ErroNegocio(`Guia ${g.id}: código de glosa ${codigo} não existe na tabela TISS.`);
    return { g, pago, glosa, codigo, motivo };
  });
  (await transacao(db, async () => {
    const insG = db.prepare('INSERT INTO glosa (guia_id, valor_centavos, codigo, motivo, usuario_id) VALUES (?, ?, ?, ?, ?)');
    for (const i of itens) {
      (await db.prepare('UPDATE guia SET pago_centavos = ? WHERE id = ?').run(i.pago, i.g.id));
      if (i.glosa > 0) (await insG.run(i.g.id, i.glosa, i.codigo, i.motivo, usuario.id));
    }
    (await db.prepare('UPDATE lote SET recebido_em = ?, recebido_por = ?, valor_recebido_centavos = ? WHERE id = ?')
      .run(data, usuario.id, itens.reduce((s, i) => s + i.pago, 0), l.id));
  }));
}

// ---------- Glosas ----------
async function obterGlosa(db, id) {
  return (await db.prepare(`SELECT x.*, v.convenio_nome, v.inicio, v.valor_centavos AS valor_guia, v.lote_numero, v.lote_id, v.repasse_id,
                            pa.nome AS paciente_nome, pr.nome AS profissional_nome
                       FROM glosa x JOIN v_guia v ON v.id = x.guia_id JOIN paciente pa ON pa.id = v.paciente_id
                       JOIN profissional pr ON pr.id = v.profissional_id WHERE x.id = ?`).get(id));
}

async function recorrerGlosa(db, id, dados) {
  const x = (await obterGlosa(db, id));
  if (!x) throw new ErroNegocio('Glosa não encontrada.', 404);
  if (x.status !== 'aberta') throw new ErroNegocio('Só glosas abertas podem ir para recurso.');
  const texto = u.txt(dados.recurso_texto, 1000);
  if (!texto) throw new ErroNegocio('Escreva a justificativa do recurso.');
  (await db.prepare("UPDATE glosa SET status = 'recurso', recurso_texto = ?, recurso_em = agora() WHERE id = ?").run(texto, id));
}

async function resolverGlosa(db, id, dados) {
  const x = (await obterGlosa(db, id));
  if (!x) throw new ErroNegocio('Glosa não encontrada.', 404);
  if (!['aberta', 'recurso'].includes(x.status)) throw new ErroNegocio('Esta glosa já foi resolvida.');
  if (dados.resultado === 'aceita') {
    (await db.prepare("UPDATE glosa SET status = 'aceita', resolvido_em = hoje() WHERE id = ?").run(id));
    return;
  }
  if (dados.resultado !== 'revertida') throw new ErroNegocio('Escolha o resultado da glosa.');
  if (x.status !== 'recurso') throw new ErroNegocio('Registre o recurso antes de marcar a glosa como revertida.');
  const fin = require('./financeiro');
  const valor = fin.lerMoeda(dados.valor_revertido) ?? x.valor_centavos;
  if (valor <= 0 || valor > x.valor_centavos) throw new ErroNegocio(`O valor recuperado deve ficar entre R$ 0,01 e ${moedaLocal(x.valor_centavos)}.`);
  const data = dados.resolvido_em;
  if (!u.dataValida(data) || data > u.dataISO()) throw new ErroNegocio('Informe a data em que o valor foi recebido.');
  (await db.prepare("UPDATE glosa SET status = 'revertida', valor_revertido_centavos = ?, resolvido_em = ? WHERE id = ?").run(valor, data, id));
}

module.exports = {
  SITUACOES_GUIA, STATUS_GLOSA, coparticipacao, descreverCopart, conveniosDoProfissional, carteirinhasDoPaciente,
  prepararAtendimento, conferirRemarcacao, criarGuia, obterGuia, guiaDaConsulta, autorizar, aoCancelarConsulta, criarLote, obterLote, removerDoLote,
  excluirLote, pendenciasTISS, montarXML, enviarLote, registrarProtocolo, receberLote, obterGlosa, recorrerGlosa, resolverGlosa,
};
