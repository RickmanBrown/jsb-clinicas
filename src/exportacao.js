// Exportação dos dados de uma empresa: todas as tabelas dela num JSON, compactado, criptografado
// (AES-256-GCM, chave derivada por scrypt) e testado logo depois de gravado.
// O backup do banco inteiro fica com o PostgreSQL (provedor gerenciado ou pg_dump); esta exportação serve para
// a clínica levar os próprios dados e para recuperar uma empresa sem mexer nas outras.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const u = require('./util');
const { comEmpresa, TABELAS_EMPRESA } = require('./db');

const MAGICO = Buffer.from('JSBEXP1\n');            // identifica o formato do arquivo
const EXT = '.jsbexp';
const NOME = /^jsb-e(\d+)-(\d{4}-\d{2}-\d{2})_(\d{6})(-[0-9a-f]{4})?\.jsbexp$/;
const MINIMO_GUARDADO = 7;                           // nunca apaga as 7 cópias mais recentes da empresa, mesmo antigas
const FORMATO = 1;

// dirDados: pasta local do servidor (a chave gerada e a pasta padrão das exportações ficam nela).
function configDoAmbiente(dirDados, env = process.env) {
  const chaveAmbiente = env.EXPORT_KEY || env.BACKUP_KEY || '';
  const cfg = {
    dir: path.resolve(env.EXPORT_DIR || path.join(dirDados, 'exportacoes')),
    hora: env.EXPORT_HORA !== undefined && env.EXPORT_HORA !== '' && Number.isInteger(Number(env.EXPORT_HORA)) ? Number(env.EXPORT_HORA) : 2,
    reterDias: Number(env.EXPORT_RETER_DIAS) > 0 ? Number(env.EXPORT_RETER_DIAS) : 30,
    ativo: env.EXPORT !== '0',
    chave: chaveAmbiente,
    origemChave: chaveAmbiente ? 'ambiente' : 'arquivo',
    arquivoChave: path.join(dirDados, '.chave-exportacao'),
  };
  if (!cfg.chave) {
    // Sem EXPORT_KEY: gera uma chave local na primeira vez. Ela precisa ser guardada também fora do servidor.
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
  const c = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(chave, sal, 32), iv);
  c.setAAD(MAGICO);
  const corpo = Buffer.concat([c.update(zlib.gzipSync(dados)), c.final()]);
  return Buffer.concat([MAGICO, sal, iv, c.getAuthTag(), corpo]);
}

function descriptografar(buf, chave) {
  if (buf.length < MAGICO.length + 44 || !buf.subarray(0, MAGICO.length).equals(MAGICO)) throw new Error('Arquivo não é uma exportação do JSB Clínicas.');
  let p = MAGICO.length;
  const sal = buf.subarray(p, p += 16), iv = buf.subarray(p, p += 12), tag = buf.subarray(p, p += 16);
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(chave, sal, 32), iv);
  d.setAAD(MAGICO);
  d.setAuthTag(tag);
  try {
    return zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(p)), d.final()]));
  } catch {
    throw new Error('Não foi possível abrir a exportação: chave errada ou arquivo corrompido.');
  }
}

// Campos binários (ex.: XML do lote TISS) vão em base64.
const paraJSON = (k, v) => (v && v.type === 'Buffer' && Array.isArray(v.data) ? { $base64: Buffer.from(v.data).toString('base64') } : v);

// Lê todas as tabelas da empresa numa só fotografia (transação somente leitura, REPEATABLE READ).
async function lerEmpresa(db, empresaId) {
  const c = await db.conectar(empresaId);
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const empresa = (await c.query('SELECT * FROM empresa WHERE id = $1', [empresaId])).rows[0];
    if (!empresa) throw new u.ErroNegocio('Empresa não encontrada.', 404);
    const versao = (await c.query('SELECT MAX(versao) AS v FROM schema_versao')).rows[0].v;
    const tabelas = {};
    for (const t of TABELAS_EMPRESA) {
      // A política de isolamento já limita às linhas da empresa; o filtro explícito é uma segunda garantia.
      tabelas[t] = (await c.query(`SELECT * FROM ${t} WHERE empresa_id = $1`, [empresaId])).rows;
    }
    await c.query('COMMIT');
    return { formato: FORMATO, versao_schema: versao, gerado_em: u.agora(), empresa, tabelas };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const contar = (dados) => ({
  pacientes: dados.tabelas.paciente.length, consultas: dados.tabelas.consulta.length, prontuarios: dados.tabelas.prontuario.length,
});

// Abre o arquivo e confere formato, empresa e conteúdo. Devolve um resumo.
function testarArquivo(arquivo, chave, empresaId = null) {
  const dados = JSON.parse(descriptografar(fs.readFileSync(arquivo), chave).toString('utf8'));
  if (dados.formato !== FORMATO || !dados.empresa || !dados.tabelas) throw new Error('Conteúdo da exportação em formato desconhecido.');
  if (empresaId && Number(dados.empresa.id) !== Number(empresaId)) throw new Error('Esta exportação é de outra empresa.');
  for (const t of TABELAS_EMPRESA) {
    if (!Array.isArray(dados.tabelas[t])) throw new Error(`Exportação incompleta: falta a tabela ${t}.`);
    if (dados.tabelas[t].some((r) => Number(r.empresa_id) !== Number(dados.empresa.id))) throw new Error(`Exportação com dados de outra empresa na tabela ${t}.`);
  }
  return { empresa: dados.empresa.nome, gerado_em: dados.gerado_em, ...contar(dados) };
}

const pastaEmpresa = (cfg, empresaId) => path.join(cfg.dir, `empresa-${Number(empresaId)}`);

function nomeArquivo(empresaId, d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `jsb-e${Number(empresaId)}-${u.dataISO(d)}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${EXT}`;
}

const emAndamento = new Set(); // uma exportação por empresa por vez neste processo

async function exportar(db, cfg, empresaId, { motivo = 'automatico', usuario = null, agora = new Date() } = {}) {
  if (emAndamento.has(empresaId)) throw new u.ErroNegocio('Já há uma exportação em andamento. Aguarde terminar.');
  emAndamento.add(empresaId);
  const inicio = Date.now();
  const dir = pastaEmpresa(cfg, empresaId);
  let nome = nomeArquivo(empresaId, agora);
  if (fs.existsSync(path.join(dir, nome))) nome = nome.replace(EXT, `-${crypto.randomBytes(2).toString('hex')}${EXT}`);
  const final = path.join(dir, nome);
  const registrar = (sql, ...p) => comEmpresa(empresaId, () => db.prepare(sql).run(...p));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dados = await lerEmpresa(db, empresaId);
    const cifrado = criptografar(Buffer.from(JSON.stringify(dados, paraJSON)), cfg.chave);
    fs.writeFileSync(`${final}.parcial`, cifrado, { mode: 0o600 });
    fs.renameSync(`${final}.parcial`, final);
    const resumo = testarArquivo(final, cfg.chave, empresaId); // o arquivo gravado abre e confere
    const sha = crypto.createHash('sha256').update(cifrado).digest('hex');
    const id = Number((await registrar(`INSERT INTO exportacao_registro (arquivo, tamanho, sha256, status, motivo, usuario_id, pacientes, consultas, prontuarios, duracao_ms)
                                      VALUES (?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?)`,
    nome, cifrado.length, sha, motivo, usuario ? usuario.id : null, resumo.pacientes, resumo.consultas, resumo.prontuarios, Date.now() - inicio)).lastInsertRowid);
    await limpar(db, cfg, empresaId, agora);
    return { id, arquivo: nome, tamanho: cifrado.length, ...resumo };
  } catch (e) {
    try { fs.rmSync(`${final}.parcial`, { force: true }); fs.rmSync(final, { force: true }); } catch { /* pasta inválida */ }
    await registrar("INSERT INTO exportacao_registro (arquivo, status, erro, motivo, usuario_id, duracao_ms) VALUES (?, 'falhou', ?, ?, ?, ?)",
      nome, String(e.message).slice(0, 300), motivo, usuario ? usuario.id : null, Date.now() - inicio).catch(() => {});
    throw e;
  } finally {
    emAndamento.delete(empresaId);
  }
}

// Arquivos da empresa, do mais novo para o mais antigo.
function arquivos(cfg, empresaId) {
  const dir = pastaEmpresa(cfg, empresaId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map((f) => ({ f, m: NOME.exec(f) }))
    .filter(({ m }) => m && Number(m[1]) === Number(empresaId))
    .map(({ f, m }) => ({ arquivo: f, tamanho: fs.statSync(path.join(dir, f)).size, data: m[2] }))
    .sort((a, b) => (a.arquivo < b.arquivo ? 1 : -1));
}

const caminho = (cfg, empresaId, nome) => {
  const f = arquivos(cfg, empresaId).find((x) => x.arquivo === nome); // só nomes que estão na pasta da empresa (nada de caminhos)
  return f ? path.join(pastaEmpresa(cfg, empresaId), f.arquivo) : null;
};

// Retenção: apaga cópias com mais de reterDias dias, mas mantém sempre as MINIMO_GUARDADO mais recentes.
async function limpar(db, cfg, empresaId, agora = new Date()) {
  const limite = u.somarDias(u.dataISO(agora), -cfg.reterDias);
  const dir = pastaEmpresa(cfg, empresaId);
  const removidos = [];
  for (const [i, f] of arquivos(cfg, empresaId).entries()) {
    if (i >= MINIMO_GUARDADO && f.data < limite) {
      fs.rmSync(path.join(dir, f.arquivo), { force: true });
      removidos.push(f.arquivo);
    }
  }
  await comEmpresa(empresaId, async () => {
    for (const f of removidos) await db.prepare('UPDATE exportacao_registro SET removido_em = agora() WHERE arquivo = ? AND removido_em IS NULL').run(f);
  });
  if (fs.existsSync(dir)) { // sobras de execuções interrompidas
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.parcial') && Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 3600e3) fs.rmSync(path.join(dir, f), { force: true });
    }
  }
  return removidos;
}

const ultimo = async (db, empresaId, status = 'ok') => (await comEmpresa(empresaId,
  () => db.prepare('SELECT * FROM exportacao_registro WHERE status = ? ORDER BY id DESC LIMIT 1').get(status))) || null;

// Precisa exportar agora? Uma vez por dia, a partir da hora configurada (ou logo, se o servidor estava desligado nessa hora).
async function precisaExportar(db, cfg, empresaId, agora = new Date()) {
  if (!cfg.ativo || agora.getHours() < cfg.hora) return false;
  const ok = await ultimo(db, empresaId);
  if (ok && ok.criado_em.slice(0, 10) === u.dataISO(agora)) return false;
  // Depois de uma falha, espera 1 hora antes de tentar de novo.
  const f = await ultimo(db, empresaId, 'falhou');
  if (f && (!ok || f.id > ok.id) && u.paraDate(f.criado_em.slice(0, 16)).getTime() > agora.getTime() - 3600e3) return false;
  return true;
}

// Situação para a tela e o painel: 'ok', 'atrasado' (mais de 26 h sem cópia boa) ou 'nunca'.
async function situacao(db, cfg, empresaId, agora = new Date()) {
  const ok = await ultimo(db, empresaId);
  const falha = await ultimo(db, empresaId, 'falhou');
  const ultimaFalhou = !!(falha && (!ok || falha.id > ok.id));
  if (!ok) return { estado: 'nunca', ultimo: null, ultimaFalhou, falha, horas: null, ativo: cfg.ativo };
  const horas = (agora.getTime() - u.paraDate(ok.criado_em.slice(0, 16)).getTime()) / 3600e3;
  return { estado: horas > 26 ? 'atrasado' : 'ok', ultimo: ok, ultimaFalhou, falha, horas, ativo: cfg.ativo };
}

// ---------- Restauração de uma empresa (linha de comando, conexão de administrador) ----------
// Troca todos os dados da empresa pelos do arquivo, numa só transação. As outras empresas não são tocadas.
// As travas de imutabilidade (prontuário, financeiro, log) ficam suspensas só durante a transação, e só para esta operação.
const deJSON = (v) => (v && typeof v === 'object' && typeof v.$base64 === 'string' ? Buffer.from(v.$base64, 'base64') : v);

// Ordem das tabelas pelas chaves estrangeiras (quem é referenciado vem antes), lida do próprio banco.
async function ordemPorDependencia(c) {
  const deps = new Map(TABELAS_EMPRESA.map((t) => [t, new Set()]));
  const r = await c.query(`SELECT cl.relname AS tabela, ref.relname AS referencia FROM pg_constraint co
      JOIN pg_class cl ON cl.oid = co.conrelid JOIN pg_class ref ON ref.oid = co.confrelid
     WHERE co.contype = 'f' AND cl.relnamespace = 'public'::regnamespace`);
  for (const { tabela, referencia } of r.rows) {
    if (deps.has(tabela) && deps.has(referencia) && tabela !== referencia) deps.get(tabela).add(referencia);
  }
  const ordem = [], feito = new Set(), visitando = new Set();
  const visitar = (t) => {
    if (feito.has(t)) return;
    if (visitando.has(t)) throw new Error(`Dependência circular entre tabelas (${t}).`);
    visitando.add(t);
    for (const d of deps.get(t)) visitar(d);
    visitando.delete(t);
    feito.add(t);
    ordem.push(t);
  };
  for (const t of TABELAS_EMPRESA) visitar(t);
  return ordem;
}

async function restaurarEmpresa(adminUrl, arquivo, chave, { empresaId = null } = {}) {
  const pg = require('pg');
  const dados = JSON.parse(descriptografar(fs.readFileSync(arquivo), chave).toString('utf8'));
  const resumo = testarArquivo(arquivo, chave, empresaId);
  const id = Number(dados.empresa.id);
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    const versao = (await c.query('SELECT MAX(versao) AS v FROM schema_versao')).rows[0].v;
    if (Number(versao) !== Number(dados.versao_schema)) {
      throw new Error(`A exportação é da versão ${dados.versao_schema} do banco e o banco está na versão ${versao}. Restaure num banco da mesma versão.`);
    }
    const ordem = await ordemPorDependencia(c);
    await c.query('BEGIN');
    for (const t of TABELAS_EMPRESA) await c.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
    for (const t of [...ordem].reverse()) await c.query(`DELETE FROM ${t} WHERE empresa_id = $1`, [id]);
    const e = dados.empresa;
    await c.query(`INSERT INTO empresa (id, nome, cnpj, ativo, criado_em) VALUES ($1, $2, $3, $4, $5)
                   ON CONFLICT (id) DO UPDATE SET nome = excluded.nome, cnpj = excluded.cnpj, ativo = excluded.ativo`, [id, e.nome, e.cnpj, e.ativo, e.criado_em]);
    for (const t of ordem) {
      const linhas = [...dados.tabelas[t]].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0)); // versões anteriores primeiro
      for (const l of linhas) {
        const cols = Object.keys(l);
        await c.query(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((k) => deJSON(l[k])));
      }
      // Banco novo (recuperação de desastre): o contador de ids passa dos ids restaurados.
      if (linhas.length && 'id' in linhas[0]) {
        await c.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), GREATEST((SELECT MAX(id) FROM ${t}), (SELECT last_value FROM ${t}_id_seq)))`);
      }
    }
    await c.query("SELECT setval(pg_get_serial_sequence('empresa', 'id'), GREATEST((SELECT MAX(id) FROM empresa), (SELECT last_value FROM empresa_id_seq)))");
    for (const t of TABELAS_EMPRESA) await c.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
    await c.query('COMMIT');
    return { ...resumo, empresaId: id };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
}

// Percorre as empresas ativas e exporta as que ainda não têm cópia do dia.
function iniciarAgendador(db, cfg, { intervaloMs = 15 * 60e3, log = console } = {}) {
  if (!cfg.ativo) return null;
  let rodando = false;
  const rodada = async () => {
    if (rodando) return;
    rodando = true;
    try {
      const empresas = await comEmpresa(null, () => db.prepare('SELECT id FROM empresas_ativas()').all());
      for (const { id } of empresas) {
        if (!(await precisaExportar(db, cfg, id))) continue;
        try {
          const r = await exportar(db, cfg, id);
          log.log(`Exportação criada: ${r.arquivo}`);
        } catch (e) { log.error(`Exportação da empresa ${id} falhou: ${e.message}`); }
      }
    } catch (e) {
      log.error(`Exportações: ${e.message}`);
    } finally { rodando = false; }
  };
  setTimeout(rodada, 20e3).unref();
  const t = setInterval(rodada, intervaloMs);
  t.unref();
  return t;
}

module.exports = {
  EXT, MINIMO_GUARDADO, configDoAmbiente, criptografar, descriptografar, lerEmpresa, testarArquivo, exportar, arquivos, caminho, limpar,
  ultimo, precisaExportar, situacao, iniciarAgendador, nomeArquivo, pastaEmpresa, restaurarEmpresa,
};
