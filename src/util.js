// Utilitários de data/hora (horário local do servidor) e validação.

const pad = (n) => String(n).padStart(2, '0');

function dataISO(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function agora(d = new Date()) {
  return `${dataISO(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function paraDate(dataHora) {
  const [data, hora = '00:00'] = dataHora.split(' ');
  const [a, m, d] = data.split('-').map(Number);
  const [h, mi] = hora.split(':').map(Number);
  return new Date(a, m - 1, d, h, mi);
}

function somarMinutos(dataHora, minutos) {
  const d = paraDate(dataHora);
  d.setMinutes(d.getMinutes() + minutos);
  return agora(d);
}

function somarDias(data, dias) {
  const d = paraDate(data);
  d.setDate(d.getDate() + dias);
  return dataISO(d);
}

function minutos(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function hhmm(min) {
  return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
}

const reData = /^\d{4}-\d{2}-\d{2}$/;
const reHora = /^([01]\d|2[0-3]):[0-5]\d$/;

function dataValida(s) {
  if (!reData.test(s || '')) return false;
  const d = paraDate(s);
  return dataISO(d) === s;
}

function horaValida(s) {
  return reHora.test(s || '');
}

const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

function formatarData(s) {
  if (!s) return '';
  const [data, hora] = s.split(' ');
  const [a, m, d] = data.split('-');
  return hora ? `${d}/${m}/${a} ${hora.slice(0, 5)}` : `${d}/${m}/${a}`;
}

function idade(dataNasc) {
  if (!dataValida(dataNasc)) return null;
  const n = paraDate(dataNasc);
  const h = new Date();
  let i = h.getFullYear() - n.getFullYear();
  if (h.getMonth() < n.getMonth() || (h.getMonth() === n.getMonth() && h.getDate() < n.getDate())) i--;
  return i;
}

// Texto opcional: string aparada ou null.
function txt(v, max = 5000) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
}

function int(v) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

class ErroNegocio extends Error {
  constructor(msg, status = 400) {
    super(msg);
    this.status = status;
  }
}

// Busca por trecho (ILIKE), com %, _ e \ do texto tratados como caracteres comuns.
const like = (q) => `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

module.exports = { like,
  dataISO, agora, paraDate, somarMinutos, somarDias, minutos, hhmm,
  dataValida, horaValida, DIAS, formatarData, idade, txt, int, ErroNegocio,
};
