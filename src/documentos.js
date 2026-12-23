// Documentos clínicos em PDF: receitas (simples e de controle especial), atestados, declarações e pedidos de exame.
// Quem emite é o profissional, para os seus pacientes. O conteúdo é gravado uma vez, com os dados do paciente,
// do profissional e da clínica daquele momento, e não muda: corrige-se cancelando e emitindo outro.
const crypto = require('node:crypto');
const u = require('./util');
const pront = require('./prontuario');
const tiss = require('./tiss/xml');
const { transacao } = require('./db');
const { ErroNegocio } = u;

const TIPOS = {
  receita_simples: 'Receita simples',
  receita_controle: 'Receita de controle especial',
  atestado: 'Atestado',
  declaracao: 'Declaração de comparecimento',
  exames: 'Pedido de exames',
};
const MAX_ITENS = 10;
const MAX_CONTROLE = 3; // as duas vias do modelo da Portaria 344/98 precisam caber numa página cada

// Código de verificação: 12 caracteres sem os ambíguos (0/O, 1/I), em grupos de 4.
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function novoCodigo() {
  const b = crypto.randomBytes(12);
  const s = Array.from(b, (x) => ALFABETO[x % 32]).join('');
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
function normalizarCodigo(v) {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 12 ? `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}` : null;
}

function registroProfissional(p) {
  const sigla = tiss.CONSELHOS[p.conselho_tiss];
  const uf = Object.entries(tiss.UFS).find(([, c]) => c === p.uf_conselho);
  if (sigla && sigla !== 'Outros' && p.numero_conselho) return `${sigla} ${p.numero_conselho}${uf ? `/${uf[0]}` : ''}`;
  return p.registro || '';
}

const lista = (v) => [].concat(v === undefined ? [] : v).map((x) => String(x ?? ''));

function lerItens(b, { exigeQuantidade, max = MAX_ITENS }) {
  const meds = lista(b.medicamento), pos = lista(b.posologia), qtd = lista(b.quantidade), fav = lista(b.favoritar_idx);
  const itens = [];
  meds.forEach((m, i) => {
    const medicamento = u.txt(m, 200);
    const posologia = u.txt(pos[i], 500);
    const quantidade = u.txt(qtd[i], 100);
    if (!medicamento && !posologia && !quantidade) return;
    if (!medicamento) throw new ErroNegocio(`Item ${itens.length + 1}: informe o medicamento.`);
    if (!posologia) throw new ErroNegocio(`${medicamento}: informe a posologia (como usar).`);
    if (exigeQuantidade && medicamento.length > 100) throw new ErroNegocio('Na receita de controle especial o nome do medicamento tem no máximo 100 caracteres.');
    if (exigeQuantidade && posologia.length > 200) throw new ErroNegocio(`${medicamento}: na receita de controle especial a posologia tem no máximo 200 caracteres.`);
    if (exigeQuantidade && !quantidade) throw new ErroNegocio(`${medicamento}: na receita de controle especial a quantidade é obrigatória.`);
    itens.push({ medicamento, posologia, quantidade, favoritar: fav.includes(String(i)) });
  });
  if (!itens.length) throw new ErroNegocio('Informe ao menos um medicamento.');
  if (itens.length > max) throw new ErroNegocio(`No máximo ${max} medicamentos por receita${max < MAX_ITENS ? ' de controle especial' : ''}.`);
  return itens;
}

// Lê e valida o formulário de cada tipo. Devolve o conteúdo próprio do documento.
function lerConteudo(tipo, b, consulta) {
  switch (tipo) {
    case 'receita_simples':
    case 'receita_controle': {
      const itens = lerItens(b, { exigeQuantidade: tipo === 'receita_controle', max: tipo === 'receita_controle' ? MAX_CONTROLE : MAX_ITENS });
      const orientacoes = u.txt(b.orientacoes, 1000);
      if (tipo === 'receita_controle' && orientacoes && orientacoes.length > 200) throw new ErroNegocio('Na receita de controle especial as orientações têm no máximo 200 caracteres.');
      return { itens, orientacoes };
    }
    case 'atestado': {
      const dias = u.int(b.dias);
      if (!dias || dias < 1 || dias > 365) throw new ErroNegocio('Informe os dias de afastamento (1 a 365).');
      const inicio = b.inicio || u.dataISO();
      if (!u.dataValida(inicio)) throw new ErroNegocio('Data de início inválida.');
      const cid = u.txt(b.cid, 10);
      if (cid && !/^[A-Za-z]\d{2}(\.?\d{1,2})?$/.test(cid)) throw new ErroNegocio('CID inválido. Use o formato A00 ou A00.0.');
      if (cid && b.cid_autorizado !== '1') throw new ErroNegocio('O CID só pode constar no atestado com autorização expressa do paciente. Marque a autorização ou deixe o CID em branco.');
      return { dias, inicio, cid: cid ? cid.toUpperCase() : null, observacao: u.txt(b.observacao, 500) };
    }
    case 'declaracao': {
      const data = b.data || (consulta ? consulta.inicio.slice(0, 10) : u.dataISO());
      const hi = b.hora_inicio || (consulta ? consulta.inicio.slice(11) : '');
      const hf = b.hora_fim || (consulta ? consulta.fim.slice(11) : '');
      if (!u.dataValida(data)) throw new ErroNegocio('Data inválida.');
      if (data > u.dataISO()) throw new ErroNegocio('A declaração de comparecimento não pode ter data futura.');
      if (!u.horaValida(hi) || !u.horaValida(hf) || hi >= hf) throw new ErroNegocio('Informe o horário de chegada e de saída.');
      return { data, hora_inicio: hi, hora_fim: hf, acompanhante: u.txt(b.acompanhante, 150), observacao: u.txt(b.observacao, 500) };
    }
    case 'exames': {
      const exames = String(b.exames || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.slice(0, 200));
      if (!exames.length) throw new ErroNegocio('Informe ao menos um exame (um por linha).');
      if (exames.length > 30) throw new ErroNegocio('No máximo 30 exames por pedido.');
      return { exames, indicacao: u.txt(b.indicacao, 500) };
    }
    default:
      throw new ErroNegocio('Tipo de documento inválido.');
  }
}

function emitir(db, usuario, pacienteId, tipo, b, ip) {
  if (!TIPOS[tipo]) throw new ErroNegocio('Tipo de documento inválido.');
  pront.exigirAcesso(db, usuario, pacienteId, ip);
  const pac = db.prepare('SELECT * FROM paciente WHERE id = ?').get(pacienteId);
  const prof = db.prepare('SELECT * FROM profissional WHERE id = ?').get(usuario.profissional_id);
  const cli = db.prepare('SELECT * FROM clinica WHERE id = 1').get() || {};
  let consulta = null;
  const cid = u.int(b.consulta_id);
  if (cid) {
    consulta = db.prepare("SELECT * FROM consulta WHERE id = ? AND paciente_id = ? AND profissional_id = ? AND status NOT IN ('cancelada','faltou')")
      .get(cid, pacienteId, prof.id);
    if (!consulta) throw new ErroNegocio('Consulta inválida para este documento.');
  }
  const conteudo = lerConteudo(tipo, b, consulta);
  const registro = registroProfissional(prof);
  if (!registro) throw new ErroNegocio('Seu cadastro não tem registro profissional (conselho e número). Peça ao administrador para completar.');
  if (tipo === 'receita_controle') {
    if (!pac.endereco) throw new ErroNegocio('A receita de controle especial exige o endereço do paciente. Peça à recepção para completar o cadastro.');
    if (!cli.endereco) throw new ErroNegocio('A receita de controle especial exige o endereço da clínica (emitente). Peça ao administrador para completar em Dados da clínica.');
  }
  const doc = {
    ...conteudo,
    itens: conteudo.itens ? conteudo.itens.map(({ favoritar, ...i }) => i) : undefined,
    paciente: { nome: pac.nome, cpf: pac.cpf, data_nascimento: pac.data_nascimento, endereco: pac.endereco },
    profissional: { nome: prof.nome, registro },
    clinica: { nome: cli.razao_social || 'JSB Clínicas', cnpj: cli.cnpj, endereco: cli.endereco, cidade: cli.cidade, telefone: cli.telefone },
  };
  return transacao(db, () => {
    let codigo;
    do codigo = novoCodigo(); while (db.prepare('SELECT 1 FROM documento WHERE codigo = ?').get(codigo));
    const id = Number(db.prepare(`INSERT INTO documento (tipo, paciente_id, profissional_id, consulta_id, usuario_id, conteudo, codigo)
                                  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tipo, pac.id, prof.id, consulta ? consulta.id : null, usuario.id, JSON.stringify(doc), codigo).lastInsertRowid);
    for (const i of conteudo.itens || []) {
      if (i.favoritar) {
        db.prepare('INSERT INTO favorito (profissional_id, medicamento, posologia, quantidade) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET quantidade = excluded.quantidade')
          .run(prof.id, i.medicamento, i.posologia, i.quantidade);
      }
    }
    pront.registrarLog(db, { usuario, pacienteId: pac.id, documentoId: id, acao: 'documento_emitir', detalhe: TIPOS[tipo], ip });
    return id;
  });
}

function obter(db, id) {
  const d = db.prepare(`SELECT d.*, pr.nome AS profissional_nome, us.nome AS cancelado_por_nome FROM documento d
                          JOIN profissional pr ON pr.id = d.profissional_id LEFT JOIN usuario us ON us.id = d.cancelado_por WHERE d.id = ?`).get(id);
  if (!d) return null;
  return { ...d, dados: JSON.parse(d.conteudo) };
}

// Quem pode abrir o documento: o profissional que atende o paciente (como no prontuário) e a recepção, só para reimprimir.
// O administrador vê que o documento existe, mas não o conteúdo.
function podeAbrir(db, usuario, d) {
  if (usuario.perfil === 'recepcao') return true;
  if (usuario.perfil === 'profissional') return pront.podeAcessar(db, usuario, d.paciente_id);
  return false;
}

function exigirAbrir(db, usuario, d, ip) {
  if (!podeAbrir(db, usuario, d)) {
    pront.registrarLog(db, { usuario, pacienteId: d.paciente_id, documentoId: d.id, acao: 'negado', detalhe: TIPOS[d.tipo], ip });
    throw new ErroNegocio('Acesso a documentos clínicos restrito ao profissional que atende o paciente e à recepção (reimpressão).', 403);
  }
}

function listarDoPaciente(db, pacienteId) {
  return db.prepare(`SELECT d.id, d.tipo, d.codigo, d.criado_em, d.cancelado_em, d.profissional_id, d.consulta_id, pr.nome AS profissional_nome
                       FROM documento d JOIN profissional pr ON pr.id = d.profissional_id WHERE d.paciente_id = ? ORDER BY d.id DESC`).all(pacienteId);
}

function cancelar(db, usuario, id, motivo, ip) {
  const d = obter(db, id);
  if (!d) throw new ErroNegocio('Documento não encontrado.', 404);
  if (usuario.perfil !== 'profissional' || usuario.profissional_id !== d.profissional_id) throw new ErroNegocio('Só quem emitiu o documento pode cancelá-lo.', 403);
  if (d.cancelado_em) throw new ErroNegocio('Este documento já está cancelado.');
  const m = u.txt(motivo, 300);
  if (!m) throw new ErroNegocio('Informe o motivo do cancelamento.');
  transacao(db, () => {
    db.prepare("UPDATE documento SET cancelado_em = datetime('now','localtime'), cancelado_por = ?, motivo_cancelamento = ? WHERE id = ?").run(usuario.id, m, d.id);
    pront.registrarLog(db, { usuario, pacienteId: d.paciente_id, documentoId: d.id, acao: 'documento_cancelar', detalhe: TIPOS[d.tipo], ip });
  });
}

// Verificação pública pelo código do QR: mostra só o mínimo para conferir a autenticidade (LGPD).
function iniciais(nome) {
  const conectivos = ['de', 'da', 'do', 'das', 'dos', 'e'];
  return String(nome || '').split(/\s+/).filter((p) => p && !conectivos.includes(p.toLowerCase())).map((p) => `${p[0].toUpperCase()}.`).join(' ');
}
function verificar(db, codigoBruto) {
  const codigo = normalizarCodigo(codigoBruto);
  if (!codigo) return null;
  const d = db.prepare('SELECT * FROM documento WHERE codigo = ?').get(codigo);
  if (!d) return null;
  const dados = JSON.parse(d.conteudo);
  return {
    codigo, tipo: TIPOS[d.tipo], emitido_em: d.criado_em, cancelado_em: d.cancelado_em,
    profissional: dados.profissional, clinica: dados.clinica.nome, paciente: iniciais(dados.paciente.nome),
  };
}

// Favoritos do profissional.
function favoritos(db, profissionalId) {
  return db.prepare('SELECT * FROM favorito WHERE profissional_id = ? ORDER BY medicamento, posologia').all(profissionalId);
}

module.exports = {
  TIPOS, MAX_ITENS, MAX_CONTROLE, novoCodigo, normalizarCodigo, registroProfissional, lerConteudo, emitir, obter, podeAbrir, exigirAbrir,
  listarDoPaciente, cancelar, verificar, iniciais, favoritos,
};
