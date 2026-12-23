// Geração do lote de guias de consulta no Padrão TISS 4.03.00 (ANS), conforme tissV4_03_00.xsd / tissGuiasV4_03_00.xsd.
// A mensagem é montada como árvore, serializada em ISO-8859-1 e o epílogo leva o hash MD5 da
// concatenação do conteúdo de todos os campos da mensagem (sem o próprio hash), como define o padrão.
const crypto = require('node:crypto');

const VERSAO_TISS = '4.03.00';
const NS = 'http://www.ans.gov.br/padroes/tiss/schemas';

// Domínios usados (tissSimpleTypesV4_03_00.xsd).
const CONSELHOS = {
  '01': 'CRESS', '02': 'COREN', '03': 'CRF', '04': 'CRFA', '05': 'CREFITO', '06': 'CRM', '07': 'CRN', '08': 'CRO',
  '09': 'CRP', '10': 'Outros', '11': 'CRBio', '12': 'CRBM', '13': 'CREF', '14': 'CRMV', '15': 'CRTR',
};
// dm_UF usa o código IBGE da unidade da federação.
const UFS = {
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17', MA: '21', PI: '22', CE: '23', RN: '24', PB: '25',
  PE: '26', AL: '27', SE: '28', BA: '29', MG: '31', ES: '32', RJ: '33', SP: '35', PR: '41', SC: '42', RS: '43', MS: '50',
  MT: '51', GO: '52', DF: '53',
};
const TIPOS_CONSULTA = { 1: 'Primeira', 2: 'Seguimento', 3: 'Pré-natal', 4: 'Por encaminhamento' };
const AUSENCIA_COD_VALIDACAO = {
  '01': 'Beneficiário internado', '02': 'Urgência/emergência', '03': 'Instabilidade de sistemas',
  '04': 'Beneficiário se negou a informar o token', '05': 'Coleta domiciliar', '06': 'Material enviado por terceiros',
  '07': 'Beneficiário não possui celular',
};
// Alguns CBO comuns em clínicas (dm_CBOS aceita a lista completa da CBO 2002).
const CBOS_COMUNS = {
  225125: 'Médico clínico', 225170: 'Médico generalista', 223605: 'Fisioterapeuta geral', 223710: 'Nutricionista',
  251510: 'Psicólogo clínico', 223810: 'Fonoaudiólogo', 225120: 'Médico cardiologista', 225250: 'Médico ginecologista e obstetra',
  225124: 'Médico pediatra', 225135: 'Médico dermatologista',
};
const GLOSAS = require('./glosas-4.03.00.json');

// Nó: [nome, filhos | texto]. Filhos nulos/indefinidos são omitidos (campos opcionais).
const no = (nome, conteudo) => [nome, conteudo];

function limparTexto(s, max) {
  // Mantém só o que existe em ISO-8859-1 e remove quebras de linha.
  let t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?').trim();
  if (max) t = t.slice(0, max);
  return t;
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function serializar(n, valores, nivel = 0) {
  const [nome, c] = n;
  const pad = '  '.repeat(nivel);
  if (Array.isArray(c)) {
    const filhos = c.filter(Boolean).map((f) => serializar(f, valores, nivel + 1)).join('\n');
    return `${pad}<ans:${nome}>\n${filhos}\n${pad}</ans:${nome}>`;
  }
  const v = String(c);
  valores.push(v);
  return `${pad}<ans:${nome}>${esc(v)}</ans:${nome}>`;
}

const reais = (centavos) => (centavos / 100).toFixed(2);

// Identificação do contratado: código na operadora, ou CNPJ, ou CPF.
function identificacao(ident, nomes) {
  if (ident.codigo) return no(nomes.codigo, limparTexto(ident.codigo, 14));
  if (ident.cnpj) return no(nomes.cnpj, String(ident.cnpj).replace(/[^0-9A-Z]/gi, '').toUpperCase());
  if (ident.cpf) return no(nomes.cpf, String(ident.cpf).replace(/\D/g, ''));
  throw new Error('Identificação do prestador ausente');
}

function guiaConsulta(g) {
  return no('guiaConsulta', [
    no('cabecalhoConsulta', [no('registroANS', g.registroANS), no('numeroGuiaPrestador', limparTexto(g.numeroGuiaPrestador, 20))]),
    g.numeroGuiaOperadora ? no('numeroGuiaOperadora', limparTexto(g.numeroGuiaOperadora, 20)) : null,
    !g.codValidacao && g.ausenciaCodValidacao ? no('ausenciaCodValidacao', g.ausenciaCodValidacao) : null,
    g.codValidacao ? no('codValidacao', limparTexto(g.codValidacao, 10)) : null,
    no('dadosBeneficiario', [no('numeroCarteira', limparTexto(g.numeroCarteira, 20)), no('atendimentoRN', g.atendimentoRN ? 'S' : 'N')]),
    no('contratadoExecutante', [
      identificacao(g.contratado, { codigo: 'codigoPrestadorNaOperadora', cnpj: 'cnpjContratado', cpf: 'cpfContratado' }),
      no('CNES', limparTexto(g.cnes, 7)),
    ]),
    no('profissionalExecutante', [
      g.profissional.nome ? no('nomeProfissional', limparTexto(g.profissional.nome, 70)) : null,
      no('conselhoProfissional', g.profissional.conselho),
      no('numeroConselhoProfissional', limparTexto(g.profissional.numero, 15)),
      no('UF', g.profissional.uf),
      no('CBOS', String(g.profissional.cbos)),
    ]),
    no('indicacaoAcidente', g.indicacaoAcidente || '9'),
    no('dadosAtendimento', [
      no('regimeAtendimento', g.regimeAtendimento || '01'),
      no('dataAtendimento', g.dataAtendimento),
      no('tipoConsulta', String(g.tipoConsulta || 1)),
      no('procedimento', [
        no('codigoTabela', g.codigoTabela || '22'),
        no('codigoProcedimento', limparTexto(g.codigoProcedimento, 10)),
        no('valorProcedimento', reais(g.valorCentavos)),
      ]),
    ]),
    g.observacao ? no('observacao', limparTexto(g.observacao, 500)) : null,
  ]);
}

/**
 * Monta a mensagem ENVIO_LOTE_GUIAS com guias de consulta.
 * @returns {{ xml: Buffer, texto: string, hash: string }} xml em ISO-8859-1.
 */
function loteGuiasConsulta({ sequencialTransacao, data, hora, prestador, registroANS, numeroLote, guias }) {
  if (!guias.length || guias.length > 100) throw new Error('Um lote TISS deve ter de 1 a 100 guias');
  const cabecalho = no('cabecalho', [
    no('identificacaoTransacao', [
      no('tipoTransacao', 'ENVIO_LOTE_GUIAS'),
      no('sequencialTransacao', limparTexto(sequencialTransacao, 12)),
      no('dataRegistroTransacao', data),
      no('horaRegistroTransacao', hora),
    ]),
    no('origem', [no('identificacaoPrestador', [identificacao(prestador, { codigo: 'codigoPrestadorNaOperadora', cnpj: 'CNPJ', cpf: 'CPF' })])]),
    no('destino', [no('registroANS', registroANS)]),
    no('Padrao', VERSAO_TISS),
  ]);
  const corpo = no('prestadorParaOperadora', [
    no('loteGuias', [no('numeroLote', limparTexto(numeroLote, 12)), no('guiasTISS', guias.map(guiaConsulta))]),
  ]);

  const valores = [];
  const partes = [serializar(cabecalho, valores, 1), serializar(corpo, valores, 1)];
  const hash = crypto.createHash('md5').update(Buffer.from(valores.join(''), 'latin1')).digest('hex');
  const texto = `<?xml version="1.0" encoding="ISO-8859-1"?>
<ans:mensagemTISS xmlns:ans="${NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${NS} tissV${VERSAO_TISS.replace(/\./g, '_')}.xsd">
${partes.join('\n')}
  <ans:epilogo>
    <ans:hash>${hash}</ans:hash>
  </ans:epilogo>
</ans:mensagemTISS>
`;
  return { xml: Buffer.from(texto, 'latin1'), texto, hash };
}

module.exports = { VERSAO_TISS, CONSELHOS, UFS, TIPOS_CONSULTA, AUSENCIA_COD_VALIDACAO, CBOS_COMUNS, GLOSAS, loteGuiasConsulta, limparTexto };
