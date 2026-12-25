// Modelos de ficha por especialidade: campos extras do prontuário (administrador).
const u = require('../util');
const { exigirPerfil } = require('../auth');
const { transacao } = require('../db');

const TIPOS = {
  texto: 'Texto curto', texto_longo: 'Texto longo', numero: 'Número', data: 'Data', sim_nao: 'Sim / Não', selecao: 'Lista de opções',
};

function lerCampo(b) {
  const rotulo = u.txt(b.rotulo, 120);
  if (!rotulo) throw new u.ErroNegocio('Informe o nome do campo.');
  if (!TIPOS[b.tipo]) throw new u.ErroNegocio('Selecione o tipo do campo.');
  let opcoes = null;
  if (b.tipo === 'selecao') {
    const ops = String(b.opcoes || '').split(';').map((s) => s.trim()).filter(Boolean);
    if (ops.length < 2) throw new u.ErroNegocio('Uma lista precisa de pelo menos duas opções, separadas por ponto e vírgula.');
    opcoes = ops.join('; ');
  }
  return { rotulo, tipo: b.tipo, opcoes, obrigatorio: b.obrigatorio === '1' ? 1 : 0, ordem: u.int(b.ordem) || 0 };
}

module.exports = (app, db) => {
  const admin = exigirPerfil('admin');

  app.get('/modelos', admin, async (req, res) => {
    const modelos = (await db.prepare(`
      SELECT m.*, e.nome AS especialidade_nome,
             (SELECT COUNT(*) FROM campo_ficha c WHERE c.modelo_ficha_id = m.id AND c.ativo = 1) AS campos,
             (SELECT COUNT(*) FROM prontuario p WHERE p.modelo_ficha_id = m.id) AS usos
        FROM modelo_ficha m JOIN especialidade e ON e.id = m.especialidade_id
       ORDER BY e.nome, m.ativo DESC, m.id DESC`).all());
    const especialidades = (await db.prepare('SELECT id, nome FROM especialidade WHERE ativo = 1 ORDER BY nome').all());
    res.render('modelos/lista', { titulo: 'Modelos de ficha', ativo: 'modelos', modelos, especialidades });
  });

  app.post('/modelos', admin, async (req, res) => {
    try {
      const espId = u.int(req.body.especialidade_id);
      const nome = u.txt(req.body.nome, 120);
      if (!espId || !(await db.prepare('SELECT 1 FROM especialidade WHERE id = ?').get(espId))) throw new u.ErroNegocio('Selecione a especialidade.');
      if (!nome) throw new u.ErroNegocio('Informe o nome do modelo.');
      const jaAtivo = (await db.prepare('SELECT 1 FROM modelo_ficha WHERE especialidade_id = ? AND ativo = 1').get(espId));
      const r = (await db.prepare('INSERT INTO modelo_ficha (especialidade_id, nome, ativo) VALUES (?, ?, ?)').run(espId, nome, jaAtivo ? 0 : 1));
      req.avisar(jaAtivo
        ? 'Modelo criado como rascunho. Ative-o quando estiver pronto: ele substituirá o modelo atual da especialidade.'
        : 'Modelo criado e ativo. Adicione os campos.');
      res.redirect(`/modelos/${r.lastInsertRowid}`);
    } catch (e) {
      req.voltar(e, '/modelos');
    }
  });

  async function carregar(id) {
    const m = (await db.prepare(`SELECT m.*, e.nome AS especialidade_nome FROM modelo_ficha m JOIN especialidade e ON e.id = m.especialidade_id WHERE m.id = ?`).get(id));
    if (!m) throw new u.ErroNegocio('Modelo não encontrado.', 404);
    return m;
  }

  app.get('/modelos/:id', admin, async (req, res) => {
    const m = (await carregar(u.int(req.params.id)));
    const campos = (await db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM resposta_ficha r WHERE r.campo_ficha_id = c.id) AS usos
        FROM campo_ficha c WHERE c.modelo_ficha_id = ? ORDER BY c.ativo DESC, c.ordem, c.id`).all(m.id));
    res.render('modelos/form', { titulo: m.nome, ativo: 'modelos', m, campos, TIPOS, editar: u.int(req.query.campo) });
  });

  app.post('/modelos/:id', admin, async (req, res) => {
    const m = (await carregar(u.int(req.params.id)));
    const nome = u.txt(req.body.nome, 120);
    if (nome) (await db.prepare('UPDATE modelo_ficha SET nome = ? WHERE id = ?').run(nome, m.id));
    req.avisar('Modelo atualizado.');
    res.redirect(`/modelos/${m.id}`);
  });

  app.post('/modelos/:id/ativar', admin, async (req, res) => {
    const m = (await carregar(u.int(req.params.id)));
    (await transacao(db, async () => {
      (await db.prepare('UPDATE modelo_ficha SET ativo = 0 WHERE especialidade_id = ? AND id <> ?').run(m.especialidade_id, m.id));
      (await db.prepare('UPDATE modelo_ficha SET ativo = 1 WHERE id = ?').run(m.id));
    }));
    req.avisar(`"${m.nome}" agora é o modelo ativo de ${m.especialidade_nome}. Registros antigos mantêm o modelo com que foram feitos.`);
    res.redirect(`/modelos/${m.id}`);
  });

  app.post('/modelos/:id/desativar', admin, async (req, res) => {
    const m = (await carregar(u.int(req.params.id)));
    (await db.prepare('UPDATE modelo_ficha SET ativo = 0 WHERE id = ?').run(m.id));
    req.avisar(`Modelo desativado. Novos registros de ${m.especialidade_nome} terão só a parte fixa.`);
    res.redirect(`/modelos/${m.id}`);
  });

  app.post('/modelos/:id/campos', admin, async (req, res) => {
    const m = (await carregar(u.int(req.params.id)));
    try {
      const c = lerCampo(req.body);
      if (!c.ordem) c.ordem = ((await db.prepare('SELECT MAX(ordem) AS o FROM campo_ficha WHERE modelo_ficha_id = ?').get(m.id)).o || 0) + 10;
      (await db.prepare('INSERT INTO campo_ficha (modelo_ficha_id, rotulo, tipo, opcoes, obrigatorio, ordem) VALUES (?, ?, ?, ?, ?, ?)')
        .run(m.id, c.rotulo, c.tipo, c.opcoes, c.obrigatorio, c.ordem));
      req.avisar(`Campo "${c.rotulo}" adicionado.`);
      res.redirect(`/modelos/${m.id}`);
    } catch (e) {
      req.voltar(e, `/modelos/${m.id}`);
    }
  });

  app.post('/modelos/:id/campos/:cid', admin, async (req, res) => {
    const m = (await carregar(u.int(req.params.id)));
    const campo = (await db.prepare('SELECT * FROM campo_ficha WHERE id = ? AND modelo_ficha_id = ?').get(u.int(req.params.cid), m.id));
    if (!campo) throw new u.ErroNegocio('Campo não encontrado.', 404);
    try {
      if (req.body.acao === 'alternar') {
        (await db.prepare('UPDATE campo_ficha SET ativo = 1 - ativo WHERE id = ?').run(campo.id));
        req.avisar(campo.ativo ? `Campo "${campo.rotulo}" desativado. Respostas antigas foram mantidas.` : `Campo "${campo.rotulo}" reativado.`);
      } else {
        const c = lerCampo(req.body);
        const usado = (await db.prepare('SELECT 1 FROM resposta_ficha WHERE campo_ficha_id = ? LIMIT 1').get(campo.id));
        if (usado && c.tipo !== campo.tipo) {
          throw new u.ErroNegocio('Este campo já tem respostas e não pode mudar de tipo. Desative-o e crie um novo.');
        }
        (await db.prepare('UPDATE campo_ficha SET rotulo = ?, tipo = ?, opcoes = ?, obrigatorio = ?, ordem = ? WHERE id = ?')
          .run(c.rotulo, c.tipo, c.opcoes, c.obrigatorio, c.ordem || campo.ordem, campo.id));
        req.avisar('Campo atualizado.');
      }
      res.redirect(`/modelos/${m.id}`);
    } catch (e) {
      req.voltar(e, `/modelos/${m.id}?campo=${campo.id}`);
    }
  });
};
