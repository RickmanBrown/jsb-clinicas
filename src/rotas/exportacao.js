// Exportação dos dados da empresa: só o administrador. Baixar uma exportação fica no log de acesso (o arquivo contém os prontuários, criptografados).
const u = require('../util');
const exp = require('../exportacao');
const { exigirPerfil } = require('../auth');
const { registrarLog } = require('../prontuario');

module.exports = (app, db, cfg) => {
  const admin = exigirPerfil('admin');
  const doArquivo = (req) => {
    if (!cfg) throw new u.ErroNegocio('Exportação não configurada neste servidor.', 404);
    const f = exp.caminho(cfg, req.usuario.empresa_id, req.params.arquivo);
    if (!f) throw new u.ErroNegocio('Exportação não encontrada.', 404);
    return f;
  };

  app.get('/backups', admin, (req, res) => res.redirect('/exportacoes'));

  app.get('/exportacoes', admin, async (req, res) => {
    const empresaId = req.usuario.empresa_id;
    const registros = await db.prepare(`SELECT r.*, us.nome AS usuario_nome FROM exportacao_registro r LEFT JOIN usuario us ON us.id = r.usuario_id
                                   ORDER BY r.id DESC LIMIT 200`).all();
    const porArquivo = Object.fromEntries(registros.filter((r) => r.status === 'ok').map((r) => [r.arquivo, r]));
    const lista = cfg ? exp.arquivos(cfg, empresaId).map((f) => ({ ...f, reg: porArquivo[f.arquivo] || null })) : [];
    res.render('exportacoes', {
      titulo: 'Exportação de dados', ativo: 'exportacoes', cfg, lista, falhas: registros.filter((r) => r.status === 'falhou').slice(0, 5),
      sit: cfg ? await exp.situacao(db, cfg, empresaId) : null, MINIMO: exp.MINIMO_GUARDADO,
    });
  });

  app.post('/exportacoes', admin, async (req, res) => {
    if (!cfg) throw new u.ErroNegocio('Exportação não configurada neste servidor.', 404);
    try {
      const r = await exp.exportar(db, cfg, req.usuario.empresa_id, { motivo: 'manual', usuario: req.usuario });
      req.avisar(`Exportação criada e testada: ${r.arquivo} (${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário).`);
    } catch (e) {
      req.avisar(e instanceof u.ErroNegocio ? e.message : `A exportação falhou: ${e.message}`, 'erro');
    }
    res.redirect('/exportacoes');
  });

  app.post('/exportacoes/:arquivo/testar', admin, async (req, res) => {
    const f = doArquivo(req);
    try {
      const r = exp.testarArquivo(f, cfg.chave, req.usuario.empresa_id);
      req.avisar(`Exportação ${req.params.arquivo} testada: abre com a chave atual e está completa (${r.pacientes} pacientes, ${r.consultas} consultas, ${r.prontuarios} registros de prontuário).`);
    } catch (e) {
      req.avisar(`A exportação ${req.params.arquivo} não passou no teste: ${e.message}`, 'erro');
    }
    res.redirect('/exportacoes');
  });

  app.get('/exportacoes/:arquivo/baixar', admin, async (req, res) => {
    const f = doArquivo(req);
    await registrarLog(db, { usuario: req.usuario, acao: 'exportacao_baixar', detalhe: req.params.arquivo, ip: req.ip });
    res.set('Cache-Control', 'no-store');
    res.download(f, req.params.arquivo);
  });
};
