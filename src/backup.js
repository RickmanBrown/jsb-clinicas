// Backup automático do banco: cópia consistente (API de backup do SQLite), compactada, criptografada
// (AES-256-GCM, chave derivada por scrypt) e testada logo depois de gravada (descriptografa e confere a integridade).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const sqlite = require('node:sqlite');
const u = require('./util');

const MAGICO = Buffer.from('JSBBKP1\n');            // identifica o formato do arquivo
const EXT = '.jsbbak';
const NOME = /^jsb-(\d{4}-\d{2}-\d{2})_(\d{6})\.jsbbak$/;
const MINIMO_GUARDADO = 7;                           // nunca apaga as 7 cópias mais recentes, mesmo antigas

// dirDados: pasta do banco (a chave gerada e a pasta padrão dos backups ficam nela).
function configDoAmbiente(dirDados, env = process.env) {
  const cfg = {
    dir: path.resolve(env.BACKUP_DIR || path.join(dirDados, 'backups')),
    hora: Number.isInteger(Number(env.BACKUP_HORA)) && env.BACKUP_HORA !== undefined && env.BACKUP_HORA !== '' ? Number(env.BACKUP_HORA) : 2,
    reterDias: Number(env.BACKUP_RETER_DIAS) > 0 ? Number(env.BACKUP_RETER_DIAS) : 30,
    ativo: env.BACKUP !== '0',
    chave: env.BACKUP_KEY || '',
    origemChave: env.BACKUP_KEY ? 'ambiente' : 'arquivo',
    arquivoChave: path.join(dirDados, '.chave-backup'),
  };
  if (!cfg.chave) {
    // Sem BACKUP_KEY: gera uma chave local na primeira vez. Ela precisa ser guardada também fora do servidor.
    if (!fs.existsSync(cfg.arquivoChave)) {
      fs.mkdirSync(dirDados, { recursive: true });
      fs.writeFileSync(cfg.arquivoChave, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    }
    cfg.chave = fs.readFileSync(cfg.arquivoChave, 'utf8').trim();
  }
  return cfg;
}

function criptografar(dados, chave) {
  const sal = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const k = crypto.scryptSync(chave, sal, 32);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(MAGICO);
  const corpo = Buffer.concat([c.update(zlib.gzipSync(dados)), c.final()]);
  return Buffer.concat([MAGICO, sal, iv, c.getAuthTag(), corpo]);
}

function descriptografar(buf, chave) {
  if (buf.length < MAGICO.length + 44 || !buf.subarray(0, MAGICO.length).equals(MAGICO)) throw new Error('Arquivo não é um backup do JSB Clínicas.');
  let p = MAGICO.length;
  const sal = buf.subarray(p, p += 16), iv = buf.subarray(p, p += 12), tag = buf.subarray(p, p += 16);
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(chave, sal, 32), iv);
  d.setAAD(MAGICO);
  d.setAuthTag(tag);
  try {
    return zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(p)), d.final()]));
  } catch {
    throw new Error('Não foi possível abrir o backup: chave errada ou arquivo corrompido.');
  }
}

// Abre uma cópia do banco e confere integridade e conteúdo. Devolve um resumo.
function conferirBanco(arquivo) {
  const db = new sqlite.DatabaseSync(arquivo, { readOnly: true });
  try {
    const r = db.prepare('PRAGMA integrity_check').get();
    const ok = r && Object.values(r)[0];
    if (ok !== 'ok') throw new Error(`Banco com problema de integridade: ${ok}`);
    const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    return { pacientes: n('paciente'), consultas: n('consulta'), prontuarios: n('prontuario') };
  } finally {
    db.close();
  }
}

const tmp = (dir, rotulo) => path.join(dir, `.tmp-${rotulo}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`);
const apagar = (f) => { for (const x of [f, `${f}-wal`, `${f}-shm`, `${f}-journal`]) fs.rmSync(x, { force: true }); };

// Testa um arquivo de backup: descriptografa para um arquivo temporário e confere o banco.
function testarArquivo(arquivo, chave, dirTemp = path.dirname(arquivo)) {
  const t = tmp(dirTemp, 'teste');
  try {
    fs.writeFileSync(t, descriptografar(fs.readFileSync(arquivo), chave), { mode: 0o600 });
    return conferirBanco(t);
  } finally {
    apagar(t);
  }
}

function nomeArquivo(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `jsb-${u.dataISO(d)}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${EXT}`;
}

let emAndamento = null; // um backup por vez neste processo

async function fazerBackup(db, cfg, { motivo = 'automatico', usuario = null, agora = new Date() } = {}) {
  if (emAndamento) throw new u.ErroNegocio('Já há um backup em andamento. Aguarde terminar.');
  const inicio = Date.now();
  emAndamento = (async () => {
    let nome = nomeArquivo(agora);
    if (fs.existsSync(path.join(cfg.dir, nome)) && fs.statSync(cfg.dir).isDirectory()) nome = nome.replace(EXT, `-${crypto.randomBytes(2).toString('hex')}${EXT}`);
    const final = path.join(cfg.dir, nome);
    const copia = tmp(cfg.dir, 'copia');
    try {
      fs.mkdirSync(cfg.dir, { recursive: true });
      await sqlite.backup(db, copia);                    // cópia consistente, mesmo com o sistema em uso
      conferirBanco(copia);
      const cifrado = criptografar(fs.readFileSync(copia), cfg.chave);
      fs.writeFileSync(`${final}.parcial`, cifrado, { mode: 0o600 });
      fs.renameSync(`${final}.parcial`, final);
      const resumo = testarArquivo(final, cfg.chave);    // restauração testada: o arquivo gravado abre e está íntegro
      const sha = crypto.createHash('sha256').update(cifrado).digest('hex');
      const id = Number(db.prepare(`INSERT INTO backup_registro (arquivo, tamanho, sha256, status, motivo, usuario_id, pacientes, consultas, prontuarios, duracao_ms)
                                    VALUES (?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?)`)
        .run(nome, cifrado.length, sha, motivo, usuario ? usuario.id : null, resumo.pacientes, resumo.consultas, resumo.prontuarios, Date.now() - inicio).lastInsertRowid);
      limpar(db, cfg, agora);
      return { id, arquivo: nome, tamanho: cifrado.length, ...resumo };
    } catch (e) {
      try { fs.rmSync(`${final}.parcial`, { force: true }); if (fs.existsSync(final)) fs.rmSync(final, { force: true }); } catch { /* pasta inválida */ } // arquivo que não passou no teste não fica como backup
      db.prepare("INSERT INTO backup_registro (arquivo, status, erro, motivo, usuario_id, duracao_ms) VALUES (?, 'falhou', ?, ?, ?, ?)")
        .run(nome, String(e.message).slice(0, 300), motivo, usuario ? usuario.id : null, Date.now() - inicio);
      throw e;
    } finally {
      try { apagar(copia); } catch { /* pasta inválida */ }
    }
  })();
  try { return await emAndamento; } finally { emAndamento = null; }
}

// Arquivos de backup na pasta, do mais novo para o mais antigo.
function arquivos(cfg) {
  if (!fs.existsSync(cfg.dir)) return [];
  return fs.readdirSync(cfg.dir).filter((f) => NOME.test(f.replace(/-[0-9a-f]{4}\.jsbbak$/, EXT)))
    .map((f) => ({ arquivo: f, tamanho: fs.statSync(path.join(cfg.dir, f)).size, data: f.slice(4, 14) }))
    .sort((a, b) => (a.arquivo < b.arquivo ? 1 : -1));
}

// Retenção: apaga cópias com mais de reterDias dias, mas mantém sempre as MINIMO_GUARDADO mais recentes.
function limpar(db, cfg, agora = new Date()) {
  const limite = u.somarDias(u.dataISO(agora), -cfg.reterDias);
  const removidos = [];
  arquivos(cfg).forEach((f, i) => {
    if (i >= MINIMO_GUARDADO && f.data < limite) {
      fs.rmSync(path.join(cfg.dir, f.arquivo), { force: true });
      removidos.push(f.arquivo);
    }
  });
  if (removidos.length) {
    const upd = db.prepare("UPDATE backup_registro SET removido_em = datetime('now','localtime') WHERE arquivo = ? AND removido_em IS NULL");
    for (const f of removidos) upd.run(f);
  }
  // Sobras de execuções interrompidas.
  if (fs.existsSync(cfg.dir)) {
    for (const f of fs.readdirSync(cfg.dir)) {
      if (/^\.tmp-|\.parcial$/.test(f) && Date.now() - fs.statSync(path.join(cfg.dir, f)).mtimeMs > 3600e3) fs.rmSync(path.join(cfg.dir, f), { force: true });
    }
  }
  return removidos;
}

const ultimo = (db, status = 'ok') => db.prepare('SELECT * FROM backup_registro WHERE status = ? ORDER BY id DESC LIMIT 1').get(status) || null;

// Precisa de backup automático agora? Uma vez por dia, a partir da hora configurada (ou logo, se o servidor estava desligado nessa hora).
function precisaBackup(db, cfg, agora = new Date()) {
  if (!cfg.ativo || agora.getHours() < cfg.hora) return false;
  const u0 = ultimo(db);
  if (u0 && u0.criado_em.slice(0, 10) === u.dataISO(agora)) return false;
  // Depois de uma falha, espera 1 hora antes de tentar de novo.
  const f = ultimo(db, 'falhou');
  if (f && (!u0 || f.id > u0.id) && u.paraDate(f.criado_em.slice(0, 16)).getTime() > agora.getTime() - 3600e3) return false;
  return true;
}

// Situação para a tela e o painel: 'ok', 'atrasado' (mais de 26 h sem cópia boa) ou 'nunca'.
function situacao(db, cfg, agora = new Date()) {
  const u0 = ultimo(db);
  const falha = ultimo(db, 'falhou');
  const ultimaFalhou = !!(falha && (!u0 || falha.id > u0.id));
  if (!u0) return { estado: 'nunca', ultimo: null, ultimaFalhou, falha, horas: null, ativo: cfg.ativo };
  const horas = (agora.getTime() - u.paraDate(u0.criado_em.slice(0, 16)).getTime()) / 3600e3;
  return { estado: horas > 26 ? 'atrasado' : 'ok', ultimo: u0, ultimaFalhou, falha, horas, ativo: cfg.ativo };
}

function iniciarAgendador(db, cfg, { intervaloMs = 15 * 60e3, log = console } = {}) {
  if (!cfg.ativo) return null;
  const rodada = async () => {
    if (emAndamento || !precisaBackup(db, cfg)) return;
    try {
      const r = await fazerBackup(db, cfg);
      log.log(`Backup criado: ${r.arquivo}`);
    } catch (e) {
      log.error(`Backup falhou: ${e.message}`);
    }
  };
  setTimeout(rodada, 20e3).unref();
  const t = setInterval(rodada, intervaloMs);
  t.unref();
  return t;
}

// Restauração (usada pelo script scripts/restaurar-backup.js, com o servidor parado).
function restaurar(arquivoBackup, destino, chave) {
  const dir = path.dirname(path.resolve(destino));
  const novo = tmp(dir, 'restaurar');
  fs.writeFileSync(novo, descriptografar(fs.readFileSync(arquivoBackup), chave), { mode: 0o600 });
  try {
    const resumo = conferirBanco(novo);
    let anterior = null;
    if (fs.existsSync(destino)) {
      anterior = `${destino}.antes-da-restauracao-${nomeArquivo().slice(4, 21)}`;
      fs.renameSync(destino, anterior);
      for (const s of ['-wal', '-shm']) if (fs.existsSync(destino + s)) fs.renameSync(destino + s, anterior + s);
    }
    fs.renameSync(novo, destino);
    return { ...resumo, anterior };
  } catch (e) {
    apagar(novo);
    throw e;
  }
}

module.exports = {
  EXT, MINIMO_GUARDADO, configDoAmbiente, criptografar, descriptografar, conferirBanco, testarArquivo, fazerBackup, arquivos, limpar,
  ultimo, precisaBackup, situacao, iniciarAgendador, restaurar, nomeArquivo,
};
