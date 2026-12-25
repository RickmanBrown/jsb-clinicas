// Verificação em duas etapas: código de 6 dígitos de aplicativo autenticador (TOTP, RFC 6238: SHA-1, 30 s),
// compatível com Google Authenticator, Microsoft Authenticator e similares. Sem biblioteca externa.
// O segredo de cada usuário fica criptografado no banco (AES-256-GCM, chave MFA_KEY ou derivada do segredo da sessão).
const crypto = require('node:crypto');

const PASSO = 30;          // segundos por código
const JANELA = 1;          // aceita o código anterior e o seguinte (relógio do celular um pouco fora)
const DIGITOS = 6;
const EMISSOR = 'JSB Clínicas';
const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

let chave = null;
function configurar(segredo) {
  chave = crypto.scryptSync(String(process.env.MFA_KEY || segredo || ''), 'jsb-mfa-v1', 32);
}
const exigirChave = () => { if (!chave) throw new Error('Verificação em duas etapas não configurada.'); return chave; };

function base32(buf) {
  let bits = 0, valor = 0, saida = '';
  for (const b of buf) {
    valor = (valor << 8) | b; bits += 8;
    while (bits >= 5) { saida += ALFABETO[(valor >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) saida += ALFABETO[(valor << (5 - bits)) & 31];
  return saida;
}
function deBase32(txt) {
  let bits = 0, valor = 0;
  const saida = [];
  for (const ch of String(txt).toUpperCase().replace(/[\s=-]/g, '')) {
    const i = ALFABETO.indexOf(ch);
    if (i < 0) throw new Error('Segredo inválido.');
    valor = (valor << 5) | i; bits += 5;
    if (bits >= 8) { saida.push((valor >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(saida);
}

const novoSegredo = () => base32(crypto.randomBytes(20));

function codigo(segredo, passo) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(passo));
  const h = crypto.createHmac('sha1', deBase32(segredo)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITOS).padStart(DIGITOS, '0');
}
const passoAtual = (agora = Date.now()) => Math.floor(agora / 1000 / PASSO);

// Devolve o passo aceito (para não aceitar o mesmo código duas vezes) ou null.
function verificar(segredo, digitado, ultimoPasso = 0, agora = Date.now()) {
  const c = String(digitado || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const p = passoAtual(agora);
  for (let d = -JANELA; d <= JANELA; d++) {
    const passo = p + d;
    if (passo <= Number(ultimoPasso || 0)) continue;
    const esperado = codigo(segredo, passo);
    if (crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(c))) return passo;
  }
  return null;
}

function uri(segredo, email) {
  const rotulo = encodeURIComponent(`${EMISSOR}:${email}`);
  return `otpauth://totp/${rotulo}?secret=${segredo}&issuer=${encodeURIComponent(EMISSOR)}&algorithm=SHA1&digits=${DIGITOS}&period=${PASSO}`;
}

function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', exigirChave(), iv);
  const corpo = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), corpo]).toString('base64')}`;
}
function decifrar(guardado) {
  if (!String(guardado).startsWith('v1:')) throw new Error('Segredo em formato desconhecido.');
  const b = Buffer.from(String(guardado).slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', exigirChave(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// Códigos de recuperação (celular perdido): 8 códigos de uso único, mostrados uma só vez; o banco guarda só o hash.
const hashRecuperacao = (c) => crypto.createHash('sha256').update(String(c).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
function novosCodigosRecuperacao(n = 8) {
  return Array.from({ length: n }, () => {
    const t = base32(crypto.randomBytes(5)).slice(0, 8);
    return `${t.slice(0, 4)}-${t.slice(4)}`;
  });
}

// Perfis que precisam da verificação quando a empresa a exige (acessam prontuário ou administram).
const PERFIS_OBRIGATORIOS = ['admin', 'profissional'];
const obrigatorio = (usuario) => !!usuario && !!usuario.empresa_mfa_obrigatorio && PERFIS_OBRIGATORIOS.includes(usuario.perfil);

module.exports = {
  configurar, novoSegredo, codigo, passoAtual, verificar, uri, cifrar, decifrar, base32, deBase32,
  hashRecuperacao, novosCodigosRecuperacao, obrigatorio, PERFIS_OBRIGATORIOS, PASSO,
};
