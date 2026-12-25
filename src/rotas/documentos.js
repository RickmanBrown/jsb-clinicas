// Documentos clínicos: emissão pelo profissional, reimpressão pela recepção e verificação pública pelo QR.
const u = require('../util');
const docs = require('../documentos');
const pront = require('../prontuario');
const { gerarPDF } = require('../pdf');
const { exigirPerfil } = require('../auth');

const baseURL = (req) => (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
const urlVerificacao = (req, codigo) => `${baseURL(req)}/validar/${codigo}`;

// Verificação pública (sem login): registrada antes da exigência de login.
function publico(app, db) {
  app.get('/validar', (req, res) => {
    const codigo = req.query.codigo;
    if (codigo) return res.redirect(`/validar/${encodeURIComponent(String(codigo).trim())}`);
    res.render('validar', { titulo: 'Verificar documento', r: null, codigo: '', buscou: false });
  });
  app.get('/validar/:codigo', async (req, res) => {
    const r = (await docs.verificar(db, req.params.codigo));
    res.status(r ? 200 : 404).render('validar', { titulo: 'Verificar documento', r, codigo: req.params.codigo, buscou: true });
  });
}

function privado(app, db) {
  const prof = exigirPerfil('profissional');
  const abrir = exigirPerfil('profissional', 'recepcao');

  app.use(['/documentos', '/pacientes/:id/documentos'], (req, res, next) => {
    res.locals.TIPOS_DOC = docs.TIPOS;
    next();
  });

  async function paciente(req) {
    const p = (await db.prepare('SELECT * FROM paciente WHERE id = ?').get(u.int(req.params.id)));
    if (!p) throw new u.ErroNegocio('Paciente não encontrado.', 404);
    (await pront.exigirAcesso(db, req.usuario, p.id, req.ip));
    return p;
  }

  app.get('/pacientes/:id/documentos', prof, async (req, res) => {
    const p = (await paciente(req));
    res.render('documentos/lista', { titulo: `Documentos · ${p.nome}`, ativo: 'pacientes', p, documentos: (await docs.listarDoPaciente(db, p.id)), meuProf: req.usuario.profissional_id });
  });

  app.get('/pacientes/:id/documentos/novo', prof, async (req, res) => {
    const p = (await paciente(req));
    const tipo = docs.TIPOS[req.query.tipo] ? req.query.tipo : 'receita_simples';
    const consultas = (await db.prepare(`SELECT id, inicio, fim, status FROM consulta WHERE paciente_id = ? AND profissional_id = ? AND status NOT IN ('cancelada','faltou')
                                   ORDER BY inicio DESC LIMIT 20`).all(p.id, req.usuario.profissional_id));
    const consultaSel = u.int((res.locals.form || {}).consulta_id) || u.int(req.query.consulta)
      || (consultas.find((c) => c.inicio.slice(0, 10) === u.dataISO()) || {}).id || null;
    const consulta = consultas.find((c) => c.id === consultaSel) || null;
    res.render('documentos/form', {
      titulo: docs.TIPOS[tipo], ativo: 'pacientes', p, tipo, consultas, consulta, hoje: u.dataISO(), MAX: tipo === 'receita_controle' ? docs.MAX_CONTROLE : docs.MAX_ITENS,
      favoritos: tipo.startsWith('receita') ? (await docs.favoritos(db, req.usuario.profissional_id)) : [],
      clinica: await docs.dadosDaUnidade(db, consulta ? (await db.prepare('SELECT unidade_id FROM consulta WHERE id = ?').get(consulta.id)).unidade_id : req.unidade && req.unidade.id),
    });
  });

  app.post('/pacientes/:id/documentos', prof, async (req, res) => {
    const pid = u.int(req.params.id);
    const tipo = docs.TIPOS[req.body.tipo] ? req.body.tipo : 'receita_simples';
    try {
      const id = (await docs.emitir(db, req.usuario, pid, tipo, req.body, req.ip, req.unidade && req.unidade.id));
      req.avisar(`${docs.TIPOS[tipo]} emitido(a). Baixe o PDF para imprimir e assinar.`);
      res.redirect(`/documentos/${id}`);
    } catch (e) {
      if (e.status === 403) throw e;
      req.voltar(e, `/pacientes/${pid}/documentos/novo?tipo=${tipo}`);
    }
  });

  // ---------- Favoritos (antes de /documentos/:id) ----------
  app.get('/documentos/favoritos', prof, async (req, res) => {
    res.render('documentos/favoritos', { titulo: 'Medicamentos favoritos', ativo: 'pacientes', favoritos: (await docs.favoritos(db, req.usuario.profissional_id)) });
  });
  app.post('/documentos/favoritos', prof, async (req, res) => {
    try {
      const m = u.txt(req.body.medicamento, 200), p = u.txt(req.body.posologia, 500);
      if (!m || !p) throw new u.ErroNegocio('Informe medicamento e posologia.');
      (await db.prepare('INSERT INTO favorito (profissional_id, medicamento, posologia, quantidade) VALUES (?, ?, ?, ?) ON CONFLICT (profissional_id, medicamento, posologia) DO UPDATE SET quantidade = excluded.quantidade')
        .run(req.usuario.profissional_id, m, p, u.txt(req.body.quantidade, 100)));
      req.avisar('Favorito salvo.');
      res.redirect('/documentos/favoritos');
    } catch (e) { req.voltar(e, '/documentos/favoritos'); }
  });
  app.post('/documentos/favoritos/:id/remover', prof, async (req, res) => {
    (await db.prepare('DELETE FROM favorito WHERE id = ? AND profissional_id = ?').run(u.int(req.params.id), req.usuario.profissional_id));
    req.avisar('Favorito removido.');
    res.redirect('/documentos/favoritos');
  });

  async function carregar(req) {
    const d = (await docs.obter(db, u.int(req.params.id)));
    if (!d) throw new u.ErroNegocio('Documento não encontrado.', 404);
    (await docs.exigirAbrir(db, req.usuario, d, req.ip));
    return d;
  }

  app.get('/documentos/:id', abrir, async (req, res) => {
    const d = (await carregar(req));
    const ehProf = req.usuario.perfil === 'profissional';
    // A recepção vê só a identificação do documento; o conteúdo clínico aparece ao profissional (e no PDF, ao reimprimir).
    if (ehProf) (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: d.paciente_id, documentoId: d.id, acao: 'documento_ver', detalhe: docs.TIPOS[d.tipo], ip: req.ip }));
    const pac = (await db.prepare('SELECT id, nome FROM paciente WHERE id = ?').get(d.paciente_id));
    res.render('documentos/ver', { titulo: docs.TIPOS[d.tipo], ativo: 'pacientes', d, pac, ehProf, autor: ehProf && req.usuario.profissional_id === d.profissional_id,
      url: urlVerificacao(req, d.codigo) });
  });

  app.get('/documentos/:id/pdf', abrir, async (req, res) => {
    const d = (await carregar(req));
    (await pront.registrarLog(db, { usuario: req.usuario, pacienteId: d.paciente_id, documentoId: d.id, acao: 'documento_imprimir', detalhe: docs.TIPOS[d.tipo], ip: req.ip }));
    const pdf = await gerarPDF(d, urlVerificacao(req, d.codigo));
    const nome = `${d.tipo.replace('_', '-')}-${d.codigo}.pdf`;
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${nome}"`, 'Cache-Control': 'no-store' });
    res.send(pdf);
  });

  app.post('/documentos/:id/cancelar', prof, async (req, res) => {
    const d = (await carregar(req));
    try {
      (await docs.cancelar(db, req.usuario, d.id, req.body.motivo, req.ip));
      req.avisar('Documento cancelado. Ele continua no histórico e a verificação pelo QR passa a mostrar "cancelado".');
    } catch (e) { if (!(e instanceof u.ErroNegocio)) throw e; req.avisar(e.message, 'erro'); }
    res.redirect(`/documentos/${d.id}`);
  });
}

module.exports = { publico, privado };
