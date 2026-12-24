// Backups do banco: só o administrador. Baixar um backup fica no log de acesso (o arquivo contém todos os prontuários, criptografados).
const path = require('node:path');
const u = require('../util');
const bk = require('../backup');
const { exigirPerfil } = require('../auth');
const { registrarLog } = require('../prontuario');

module.exports = (app, db, cfg) => {
  const admin = exigirPerfil('admin');
  const doArquivo = (nome) => {
    if (!cfg) throw new u.ErroNegocio('Backup não configurado neste servidor.', 404);
    const f = bk.arquivos(cfg).find((x) => x.arquivo === nome); // só nomes que estão na pasta (nada de caminhos)
    if (!f) throw new u.ErroNegocio('Backup não encontrado.', 404);
    return path.join(cfg.dir, f.arquivo);
  };

  app.get('/backups', admin, (req, res) => {
    const registros = db.prepare(`SELECT b.*, us.nome AS usuario_nome FROM backup_registro b LEFT JOIN usuario us ON us.id = b.usuario_id
                                   ORDER BY b.id DESC LIMIT 200`).all();
    const porArquivo = Object.fromEntries(registros.filter((r) => r.status === 'ok').map((r) => [r.arquivo, r]));
    const lista = cfg ? bk.arquivos(cfg).map((f) => ({ ...f, reg: porArquivo[f.arquivo] || null })) : [];
    res.render('backups', {
      titulo: 'Backups', ativo: 'backups', cfg, lista, falhas: registros.filter((r) => r.status === 'falhou').slice(0, 5),
      sit: cfg ? bk.situacao(db, cfg) : null, MINIMO: bk.MINIMO_GUARDADO,
    });
  });

  app.post('/backups', admin, async (req, res) => {
    if (!cfg) throw new u.ErroNegocio('Backup não configurado neste servidor.', 404);
    try {
      const r = await bk.fazerBackup(db, cfg, { motivo: 'manual', usuario: req.usuario });
      req.avisar(`Backup criado e testado: ${r.arquivo} (${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário).`);
    } catch (e) {
      req.avisar(e instanceof u.ErroNegocio ? e.message : `O backup falhou: ${e.message}`, 'erro');
    }
    res.redirect('/backups');
  });

  app.post('/backups/:arquivo/testar', admin, (req, res) => {
    const f = doArquivo(req.params.arquivo);
    try {
      const r = bk.testarArquivo(f, cfg.chave);
      req.avisar(`Backup ${req.params.arquivo} testado: abre com a chave atual e está íntegro (${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário).`);
    } catch (e) {
      req.avisar(`O backup ${req.params.arquivo} não passou no teste: ${e.message}`, 'erro');
    }
    res.redirect('/backups');
  });

  app.get('/backups/:arquivo/baixar', admin, (req, res) => {
    const f = doArquivo(req.params.arquivo);
    registrarLog(db, { usuario: req.usuario, acao: 'backup_baixar', detalhe: req.params.arquivo, ip: req.ip });
    res.set('Cache-Control', 'no-store');
    res.download(f, req.params.arquivo);
  });
};
