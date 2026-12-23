// Gera o PDF de um documento clínico a partir do conteúdo gravado (a reimpressão sai igual à original).
// A4, fontes padrão do PDF (Helvetica, com acentuação do português), QR de verificação no rodapé.
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const u = require('./util');

const VERDE = '#173F31';
const CLARO = '#9EDDB5';
const CINZA = '#5C6662';
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const M = 50; // margem lateral
const L = 595.28 - 2 * M; // largura útil

const dataExtenso = (iso) => `${Number(iso.slice(8, 10))} de ${MESES[Number(iso.slice(5, 7)) - 1]} de ${iso.slice(0, 4)}`;
const dataBR = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');

// Mesmo desenho do logo do sistema (views/partials/logo.ejs): letras JSB e cruz em traço fino.
const LOGO_CRUZ = 'M15 8h10v11h11v10H25v11H15V29H4V19h11z';
const LOGO_LETRAS = 'M53 8h10M60 8v24a7 7 0 0 1-14 0M90 13c-4-6-17-6-17 2 0 8 17 7 17 16 0 10-15 10-18 4M100 8v32M100 8h10a7.5 7.5 0 0 1 0 15h-10M110 23h1a8.5 8.5 0 0 1 0 17h-11';
function logo(doc, x, y) {
  const s = 0.62; // viewBox 124 × 48 → ~77 × 30 pt
  doc.save().translate(x, y - 4).scale(s).lineWidth(1.6).lineCap('round').lineJoin('round');
  doc.path(LOGO_CRUZ).strokeColor('#3E8E63').stroke();
  doc.path(LOGO_LETRAS).strokeColor(VERDE).stroke();
  doc.restore();
  doc.font('Helvetica').fontSize(7).fillColor(CINZA).text('CLÍNICAS', x + 82, y + 9, { characterSpacing: 2, lineBreak: false });
}

const LIMITE = 842 - 108; // acima do rodapé
// Se o próximo bloco não cabe, continua na página seguinte (com o cabeçalho).
function garantir(doc, d, altura) {
  if (doc.y + altura <= LIMITE) return;
  doc.addPage();
  cabecalho(doc, d);
  doc.font('Helvetica').fontSize(9).fillColor(CINZA).text('(continuação)', M, doc.y, { width: L, align: 'center' });
  doc.moveDown(1);
}

function cabecalho(doc, d) {
  logo(doc, M, 42);
  const c = d.clinica;
  const linhas = [c.endereco, c.cidade, [c.telefone, c.cnpj ? `CNPJ ${formatarCNPJ(c.cnpj)}` : null].filter(Boolean).join(' · ')].filter(Boolean);
  doc.font('Helvetica-Bold').fontSize(10).fillColor(VERDE).text(c.nome, M + 160, 42, { width: L - 160, align: 'right' });
  doc.font('Helvetica').fontSize(8.5).fillColor(CINZA);
  for (const l of linhas) doc.text(l, M + 160, doc.y + 1, { width: L - 160, align: 'right' });
  const y = Math.max(doc.y, 72) + 10;
  doc.moveTo(M, y).lineTo(M + L, y).lineWidth(1.5).strokeColor(CLARO).stroke();
  doc.y = y + 16;
}

function formatarCNPJ(c) {
  const s = String(c);
  return s.length === 14 ? `${s.slice(0, 2)}.${s.slice(2, 5)}.${s.slice(5, 8)}/${s.slice(8, 12)}-${s.slice(12)}` : s;
}

function titulo(doc, texto, sub) {
  doc.font('Helvetica-Bold').fontSize(15).fillColor(VERDE).text(texto, M, doc.y, { width: L, align: 'center' });
  if (sub) doc.font('Helvetica').fontSize(9).fillColor(CINZA).text(sub, M, doc.y + 2, { width: L, align: 'center' });
  doc.moveDown(1.2);
}

function campo(doc, rotulo, valor, opts = {}) {
  doc.font('Helvetica-Bold').fontSize(10).fillColor(VERDE).text(`${rotulo}: `, M, doc.y, { continued: true, width: L, ...opts });
  doc.font('Helvetica').fillColor('#1E2522').text(valor || '—');
}

function blocoPaciente(doc, d, { endereco = false } = {}) {
  const p = d.paciente;
  campo(doc, 'Paciente', p.nome);
  const extra = [p.data_nascimento ? `Nascimento: ${dataBR(p.data_nascimento)}` : null, p.cpf ? `CPF: ${p.cpf}` : null].filter(Boolean).join('    ');
  if (extra) doc.font('Helvetica').fontSize(9.5).fillColor(CINZA).text(extra, M, doc.y + 1, { width: L });
  if (endereco) campo(doc, 'Endereço', p.endereco);
  doc.moveDown(1);
}

// e = escala das fontes (a receita de controle reduz um pouco para as duas vias caberem no modelo); pagina = pode continuar em outra página.
function alturaItens(doc, d, e = 1) {
  let h = 0;
  d.itens.forEach((i, n) => {
    h += doc.font('Helvetica-Bold').fontSize(11 * e).heightOfString(`${n + 1}. ${i.medicamento}`, { width: L - 120 })
      + doc.font('Helvetica').fontSize(10.5 * e).heightOfString(i.posologia, { width: L - 14 }) + 16 * e;
  });
  if (d.orientacoes) h += doc.font('Helvetica').fontSize(10 * e).heightOfString(d.orientacoes, { width: L }) + 26 * e;
  return h;
}

function itensReceita(doc, d, { e = 1, pagina = true } = {}) {
  d.itens.forEach((i, n) => {
    const nome = `${n + 1}. ${i.medicamento}`;
    if (pagina) {
      garantir(doc, d, doc.font('Helvetica-Bold').fontSize(11 * e).heightOfString(nome, { width: L - 120 })
        + doc.font('Helvetica').fontSize(10.5 * e).heightOfString(i.posologia, { width: L - 14 }) + 16 * e);
    }
    const y = doc.y;
    doc.font('Helvetica-Bold').fontSize(11 * e).fillColor('#1E2522').text(nome, M, y, { width: L - 120 });
    const yNome = doc.y;
    let yQtd = y;
    if (i.quantidade) {
      doc.font('Helvetica').fontSize(10 * e).fillColor(CINZA).text(i.quantidade, M + L - 115, y + 1, { width: 115, align: 'right' });
      yQtd = doc.y;
    }
    doc.font('Helvetica').fontSize(10.5 * e).fillColor('#1E2522').text(i.posologia, M + 14, Math.max(yNome, yQtd) + 2 * e, { width: L - 14 });
    doc.y += 10 * e;
  });
  if (d.orientacoes) {
    if (pagina) garantir(doc, d, doc.font('Helvetica').fontSize(10 * e).heightOfString(d.orientacoes, { width: L }) + 26 * e);
    doc.y += 5 * e;
    doc.font('Helvetica-Bold').fontSize(10 * e).fillColor(VERDE).text('Orientações', M, doc.y, { width: L });
    doc.font('Helvetica').fontSize(10 * e).fillColor('#1E2522').text(d.orientacoes, M, doc.y + 2, { width: L });
  }
}

const ALTURA_ASSINATURA = 96;
// yFixo: posição exata (receita de controle, que não muda de página).
function assinatura(doc, d, emitidoEm, yMin, { yFixo = null } = {}) {
  let y = yFixo ?? Math.max(doc.y + 30, yMin);
  if (yFixo === null && y + ALTURA_ASSINATURA > LIMITE) {
    garantir(doc, d, 1000);
    y = doc.y + 30;
  }
  const local = d.clinica.cidade ? `${d.clinica.cidade.split('/')[0].trim()}, ` : '';
  doc.font('Helvetica').fontSize(10).fillColor('#1E2522').text(`${local}${dataExtenso(emitidoEm.slice(0, 10))}.`, M, y, { width: L, align: 'center' });
  const ly = y + 46;
  doc.moveTo(M + L / 2 - 120, ly).lineTo(M + L / 2 + 120, ly).lineWidth(0.7).strokeColor('#1E2522').stroke();
  doc.font('Helvetica-Bold').fontSize(10).text(d.profissional.nome, M, ly + 5, { width: L, align: 'center' });
  doc.font('Helvetica').fontSize(9).fillColor(CINZA).text(d.profissional.registro || '', M, doc.y + 1, { width: L, align: 'center' });
  doc.text('Assinatura e carimbo', M, doc.y + 1, { width: L, align: 'center' });
}

function rodape(doc, { codigo, url, emitidoEm, qr, cancelado }) {
  const y = 842 - 100;
  doc.moveTo(M, y).lineTo(M + L, y).lineWidth(0.6).strokeColor('#D5DBD8').stroke();
  doc.image(qr, M + L - 62, y + 10, { width: 62 });
  doc.font('Helvetica').fontSize(8).fillColor(CINZA)
    .text(`Documento emitido pelo sistema JSB Clínicas em ${dataBR(emitidoEm.slice(0, 10))} às ${emitidoEm.slice(11, 16)}.`, M, y + 12, { width: L - 80 })
    .text('Confira a autenticidade lendo o QR ou acessando:', M, doc.y + 2, { width: L - 80 })
    .font('Helvetica-Bold').fillColor(VERDE).text(url, M, doc.y + 1, { width: L - 80 })
    .font('Helvetica').fillColor(CINZA).text('Código de verificação: ', M, doc.y + 2, { continued: true, width: L - 80 })
    .font('Helvetica-Bold').fillColor(VERDE).text(codigo);
  if (cancelado) {
    doc.save().rotate(-35, { origin: [297, 421] }).font('Helvetica-Bold').fontSize(72).fillColor('#B3261E').opacity(0.18)
      .text('CANCELADO', 0, 380, { width: 595, align: 'center' }).restore();
  }
}

function caixa(doc, x, y, w, h, rotulo) {
  doc.rect(x, y, w, h).lineWidth(0.7).strokeColor('#8A9590').stroke();
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(VERDE).text(rotulo, x + 8, y + 7, { width: w - 16 });
}

function linhasEmBranco(doc, x, y, w, rotulos) {
  let yy = y;
  for (const r of rotulos) {
    doc.font('Helvetica').fontSize(8.5).fillColor(CINZA).text(r, x, yy, { width: w, lineBreak: false });
    const tx = x + doc.widthOfString(r) + 4;
    doc.moveTo(tx, yy + 9).lineTo(x + w, yy + 9).lineWidth(0.5).strokeColor('#B8C0BC').stroke();
    yy += 18;
  }
}

function paginaControle(doc, d, via, emitidoEm) {
  cabecalho(doc, d);
  titulo(doc, 'RECEITUÁRIO DE CONTROLE ESPECIAL', via);
  // Identificação do emitente.
  const y0 = doc.y;
  caixa(doc, M, y0, L, 70, 'IDENTIFICAÇÃO DO EMITENTE');
  doc.font('Helvetica').fontSize(9.5).fillColor('#1E2522')
    .text(`Nome: ${d.profissional.nome}    ${d.profissional.registro}`, M + 8, y0 + 22, { width: L - 16 })
    .text(`Endereço: ${d.clinica.endereco || ''}`, M + 8, doc.y + 2, { width: L - 16 })
    .text(`Cidade: ${d.clinica.cidade || ''}    Telefone: ${d.clinica.telefone || ''}`, M + 8, doc.y + 2, { width: L - 16 });
  doc.y = y0 + 84;
  blocoPaciente(doc, d, { endereco: true });
  doc.font('Helvetica-Bold').fontSize(10).fillColor(VERDE).text('Prescrição', M, doc.y, { width: L });
  doc.moveDown(0.5);
  // Comprador e fornecedor ficam no pé da página: a prescrição e a assinatura precisam caber acima deles.
  const yb = 842 - 100 - 128;
  const disponivel = yb - 12 - ALTURA_ASSINATURA - 16 - doc.y;
  const e = [1, 0.92, 0.85, 0.78, 0.72].find((x) => alturaItens(doc, d, x) <= disponivel) || 0.72;
  itensReceita(doc, d, { e, pagina: false });
  assinatura(doc, d, emitidoEm, 0, { yFixo: Math.min(Math.max(doc.y + 24, 470), yb - 12 - ALTURA_ASSINATURA) });
  const w = (L - 12) / 2;
  caixa(doc, M, yb, w, 118, 'IDENTIFICAÇÃO DO COMPRADOR');
  linhasEmBranco(doc, M + 8, yb + 24, w - 16, ['Nome:', 'Ident.:', 'Órgão emissor:', 'Endereço:', 'Cidade / UF:']);
  caixa(doc, M + w + 12, yb, w, 118, 'IDENTIFICAÇÃO DO FORNECEDOR');
  doc.moveTo(M + w + 24, yb + 82).lineTo(M + 2 * w, yb + 82).lineWidth(0.5).strokeColor('#B8C0BC').stroke();
  doc.font('Helvetica').fontSize(8).fillColor(CINZA).text('Assinatura do farmacêutico', M + w + 12, yb + 86, { width: w, align: 'center' });
  doc.text('Data: ____/____/______', M + w + 12, yb + 100, { width: w, align: 'center' });
}

function corpo(doc, tipo, d, emitidoEm) {
  switch (tipo) {
    case 'receita_simples':
      titulo(doc, 'RECEITUÁRIO');
      blocoPaciente(doc, d);
      itensReceita(doc, d);
      assinatura(doc, d, emitidoEm, 560);
      break;
    case 'atestado': {
      titulo(doc, 'ATESTADO');
      const fim = u.somarDias(d.inicio, d.dias - 1);
      const periodo = d.dias === 1 ? `no dia ${dataBR(d.inicio)}` : `de ${dataBR(d.inicio)} a ${dataBR(fim)}`;
      let txt = `Atesto, para os devidos fins, que ${d.paciente.nome} esteve sob meus cuidados profissionais e necessita de ` +
        `${d.dias} (${porExtenso(d.dias)}) dia${d.dias > 1 ? 's' : ''} de afastamento de suas atividades, ${periodo}.`;
      if (d.cid) txt += ` CID: ${d.cid} (informado com autorização do paciente).`;
      doc.font('Helvetica').fontSize(11.5).fillColor('#1E2522').text(txt, M, doc.y + 10, { width: L, align: 'justify', lineGap: 5 });
      if (d.observacao) doc.moveDown(1).fontSize(10.5).text(d.observacao, { width: L, lineGap: 3 });
      assinatura(doc, d, emitidoEm, 520);
      break;
    }
    case 'declaracao': {
      titulo(doc, 'DECLARAÇÃO DE COMPARECIMENTO');
      let txt = `Declaro, para os devidos fins, que ${d.paciente.nome} compareceu a atendimento nesta clínica no dia ` +
        `${dataBR(d.data)}, das ${d.hora_inicio} às ${d.hora_fim}.`;
      if (d.acompanhante) txt += ` Esteve acompanhado(a) por ${d.acompanhante}.`;
      doc.font('Helvetica').fontSize(11.5).fillColor('#1E2522').text(txt, M, doc.y + 10, { width: L, align: 'justify', lineGap: 5 });
      if (d.observacao) doc.moveDown(1).fontSize(10.5).text(d.observacao, { width: L, lineGap: 3 });
      assinatura(doc, d, emitidoEm, 520);
      break;
    }
    case 'exames':
      titulo(doc, 'SOLICITAÇÃO DE EXAMES');
      blocoPaciente(doc, d);
      d.exames.forEach((e) => {
        garantir(doc, d, 20);
        doc.font('Helvetica').fontSize(11).fillColor('#1E2522').text(`•  ${e}`, M + 6, doc.y, { width: L - 6, lineGap: 4 });
      });
      if (d.indicacao) {
        garantir(doc, d, doc.font('Helvetica').fontSize(10).heightOfString(`Indicação clínica: ${d.indicacao}`, { width: L }) + 16);
        doc.moveDown(0.8);
        campo(doc, 'Indicação clínica', d.indicacao);
      }
      assinatura(doc, d, emitidoEm, 560);
      break;
    default:
      throw new Error(`tipo ${tipo}`);
  }
}

const UNID = ['zero', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze',
  'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const DEZ = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const CEM = ['', 'cento', 'duzentos', 'trezentos'];
function porExtenso(n) {
  if (n < 20) return UNID[n];
  if (n < 100) return DEZ[Math.floor(n / 10)] + (n % 10 ? ` e ${UNID[n % 10]}` : '');
  if (n === 100) return 'cem';
  return CEM[Math.floor(n / 100)] + (n % 100 ? ` e ${porExtenso(n % 100)}` : '');
}

// documento: linha da tabela documento (tipo, codigo, criado_em, cancelado_em) com dados = conteúdo já lido do JSON.
async function gerarPDF(documento, urlVerificacao, { compress = true } = {}) {
  const qr = await QRCode.toBuffer(urlVerificacao, { type: 'png', margin: 0, width: 240, errorCorrectionLevel: 'M', color: { dark: VERDE } });
  const doc = new PDFDocument({
    size: 'A4', margins: { top: 40, bottom: 10, left: M, right: M }, bufferPages: true, compress,
    info: { Title: `${documento.tipo} ${documento.codigo}`, Author: documento.dados.profissional.nome, Creator: 'JSB Clínicas' },
  });
  const partes = [];
  doc.on('data', (c) => partes.push(c));
  const fim = new Promise((ok) => doc.on('end', () => ok(Buffer.concat(partes))));
  const d = documento.dados;
  if (documento.tipo === 'receita_controle') {
    paginaControle(doc, d, '1ª via – retenção da farmácia', documento.criado_em);
    doc.addPage();
    paginaControle(doc, d, '2ª via – orientação ao paciente', documento.criado_em);
  } else {
    cabecalho(doc, d);
    corpo(doc, documento.tipo, d, documento.criado_em);
  }
  const { start, count } = doc.bufferedPageRange();
  for (let i = start; i < start + count; i++) {
    doc.switchToPage(i);
    rodape(doc, { codigo: documento.codigo, url: urlVerificacao, emitidoEm: documento.criado_em, qr, cancelado: !!documento.cancelado_em });
  }
  doc.end();
  return fim;
}

module.exports = { gerarPDF, porExtenso, dataExtenso };
