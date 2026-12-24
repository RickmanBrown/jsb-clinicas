// Banco de dados SQLite (módulo nativo node:sqlite) e esquema da primeira versão.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const STATUS = ['agendada', 'confirmada', 'em_atendimento', 'finalizada', 'cancelada', 'faltou'];

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS especialidade (
  id          INTEGER PRIMARY KEY,
  nome        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  descricao   TEXT,
  ativo       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS profissional (
  id                 INTEGER PRIMARY KEY,
  nome               TEXT NOT NULL,
  registro           TEXT,            -- CRM, CRN, CREFITO, CRP...
  telefone           TEXT,
  email              TEXT,
  duracao_consulta   INTEGER NOT NULL DEFAULT 30 CHECK (duracao_consulta BETWEEN 5 AND 480),
  ativo              INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS profissional_especialidade (
  profissional_id   INTEGER NOT NULL REFERENCES profissional(id),
  especialidade_id  INTEGER NOT NULL REFERENCES especialidade(id),
  PRIMARY KEY (profissional_id, especialidade_id)
);

CREATE TABLE IF NOT EXISTS horario_atendimento (
  id               INTEGER PRIMARY KEY,
  profissional_id  INTEGER NOT NULL REFERENCES profissional(id),
  dia_semana       INTEGER NOT NULL CHECK (dia_semana BETWEEN 0 AND 6), -- 0 = domingo
  hora_inicio      TEXT NOT NULL,   -- HH:MM
  hora_fim         TEXT NOT NULL,
  CHECK (hora_inicio < hora_fim)
);

CREATE TABLE IF NOT EXISTS usuario (
  id               INTEGER PRIMARY KEY,
  nome             TEXT NOT NULL,
  email            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  senha_hash       TEXT NOT NULL,
  perfil           TEXT NOT NULL CHECK (perfil IN ('admin', 'recepcao', 'profissional')),
  profissional_id  INTEGER REFERENCES profissional(id),
  ativo            INTEGER NOT NULL DEFAULT 1,
  criado_em        TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  CHECK (perfil <> 'profissional' OR profissional_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS paciente (
  id               INTEGER PRIMARY KEY,
  nome             TEXT NOT NULL,
  cpf              TEXT UNIQUE,
  data_nascimento  TEXT,
  sexo             TEXT,
  telefone         TEXT,
  email            TEXT,
  endereco         TEXT,
  observacoes      TEXT,             -- observações administrativas (não clínicas)
  criado_em        TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS consulta (
  id                INTEGER PRIMARY KEY,
  paciente_id       INTEGER NOT NULL REFERENCES paciente(id),
  profissional_id   INTEGER NOT NULL REFERENCES profissional(id),
  especialidade_id  INTEGER REFERENCES especialidade(id),
  inicio            TEXT NOT NULL,   -- YYYY-MM-DD HH:MM
  fim               TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'agendada'
                    CHECK (status IN ('agendada','confirmada','em_atendimento','finalizada','cancelada','faltou')),
  observacao        TEXT,
  criado_por        INTEGER REFERENCES usuario(id),
  criado_em         TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  atualizado_em     TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  CHECK (inicio < fim)
);
CREATE INDEX IF NOT EXISTS ix_consulta_prof_inicio ON consulta (profissional_id, inicio);
CREATE INDEX IF NOT EXISTS ix_consulta_paciente ON consulta (paciente_id);

-- Garante no próprio banco que um profissional não tenha duas consultas
-- ativas sobrepostas (canceladas e faltas liberam o horário).
CREATE TRIGGER IF NOT EXISTS tg_consulta_conflito_ins
BEFORE INSERT ON consulta
WHEN NEW.status NOT IN ('cancelada','faltou') AND EXISTS (
  SELECT 1 FROM consulta c
   WHERE c.profissional_id = NEW.profissional_id
     AND c.status NOT IN ('cancelada','faltou')
     AND c.inicio < NEW.fim AND NEW.inicio < c.fim)
BEGIN
  SELECT RAISE(ABORT, 'CONFLITO_HORARIO');
END;

CREATE TRIGGER IF NOT EXISTS tg_consulta_conflito_upd
BEFORE UPDATE OF inicio, fim, profissional_id, status ON consulta
WHEN NEW.status NOT IN ('cancelada','faltou') AND EXISTS (
  SELECT 1 FROM consulta c
   WHERE c.id <> NEW.id
     AND c.profissional_id = NEW.profissional_id
     AND c.status NOT IN ('cancelada','faltou')
     AND c.inicio < NEW.fim AND NEW.inicio < c.fim)
BEGIN
  SELECT RAISE(ABORT, 'CONFLITO_HORARIO');
END;

CREATE TABLE IF NOT EXISTS modelo_ficha (
  id                INTEGER PRIMARY KEY,
  especialidade_id  INTEGER NOT NULL REFERENCES especialidade(id),
  nome              TEXT NOT NULL,
  ativo             INTEGER NOT NULL DEFAULT 1,
  criado_em         TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
-- No máximo um modelo ativo por especialidade.
CREATE UNIQUE INDEX IF NOT EXISTS ux_modelo_ativo ON modelo_ficha (especialidade_id) WHERE ativo = 1;

CREATE TABLE IF NOT EXISTS campo_ficha (
  id               INTEGER PRIMARY KEY,
  modelo_ficha_id  INTEGER NOT NULL REFERENCES modelo_ficha(id),
  rotulo           TEXT NOT NULL,
  tipo             TEXT NOT NULL CHECK (tipo IN ('texto','texto_longo','numero','data','sim_nao','selecao')),
  opcoes           TEXT,            -- para 'selecao': opções separadas por ;
  obrigatorio      INTEGER NOT NULL DEFAULT 0,
  ordem            INTEGER NOT NULL DEFAULT 0,
  ativo            INTEGER NOT NULL DEFAULT 1
);

-- Prontuário versionado: cada correção cria uma nova linha com o mesmo
-- registro_id e versao + 1. Linhas nunca são alteradas nem apagadas.
CREATE TABLE IF NOT EXISTS prontuario (
  id                INTEGER PRIMARY KEY,
  registro_id       INTEGER REFERENCES prontuario(id), -- NULL na 1ª versão; nas correções, id da 1ª versão
  versao            INTEGER NOT NULL DEFAULT 1,
  paciente_id       INTEGER NOT NULL REFERENCES paciente(id),
  profissional_id   INTEGER NOT NULL REFERENCES profissional(id),
  especialidade_id  INTEGER REFERENCES especialidade(id),
  consulta_id       INTEGER REFERENCES consulta(id),
  modelo_ficha_id   INTEGER REFERENCES modelo_ficha(id),
  queixa            TEXT,
  historico         TEXT,
  alergias          TEXT,
  evolucao          TEXT,
  conduta           TEXT,
  motivo_correcao   TEXT,
  criado_por        INTEGER NOT NULL REFERENCES usuario(id),
  criado_em         TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  UNIQUE (registro_id, versao)
);
CREATE INDEX IF NOT EXISTS ix_prontuario_paciente ON prontuario (paciente_id);

CREATE TRIGGER IF NOT EXISTS tg_prontuario_sem_update
BEFORE UPDATE ON prontuario
BEGIN
  SELECT RAISE(ABORT, 'PRONTUARIO_IMUTAVEL');
END;

CREATE TRIGGER IF NOT EXISTS tg_prontuario_sem_delete
BEFORE DELETE ON prontuario
BEGIN
  SELECT RAISE(ABORT, 'PRONTUARIO_IMUTAVEL');
END;

CREATE TABLE IF NOT EXISTS resposta_ficha (
  id              INTEGER PRIMARY KEY,
  prontuario_id   INTEGER NOT NULL REFERENCES prontuario(id),
  campo_ficha_id  INTEGER NOT NULL REFERENCES campo_ficha(id),
  rotulo          TEXT NOT NULL,     -- cópia do rótulo no momento do registro
  valor           TEXT,
  UNIQUE (prontuario_id, campo_ficha_id)
);

CREATE TRIGGER IF NOT EXISTS tg_resposta_sem_update
BEFORE UPDATE ON resposta_ficha
BEGIN
  SELECT RAISE(ABORT, 'PRONTUARIO_IMUTAVEL');
END;

CREATE TRIGGER IF NOT EXISTS tg_resposta_sem_delete
BEFORE DELETE ON resposta_ficha
BEGIN
  SELECT RAISE(ABORT, 'PRONTUARIO_IMUTAVEL');
END;

CREATE TABLE IF NOT EXISTS log_acesso (
  id              INTEGER PRIMARY KEY,
  usuario_id      INTEGER REFERENCES usuario(id),
  paciente_id     INTEGER REFERENCES paciente(id),
  prontuario_id   INTEGER REFERENCES prontuario(id),
  acao            TEXT NOT NULL,     -- visualizar, criar, corrigir, historico, negado
  detalhe         TEXT,
  ip              TEXT,
  data_hora       TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS ix_log_data ON log_acesso (data_hora);

CREATE TRIGGER IF NOT EXISTS tg_log_sem_update
BEFORE UPDATE ON log_acesso
BEGIN
  SELECT RAISE(ABORT, 'LOG_IMUTAVEL');
END;

CREATE TRIGGER IF NOT EXISTS tg_log_sem_delete
BEFORE DELETE ON log_acesso
BEGIN
  SELECT RAISE(ABORT, 'LOG_IMUTAVEL');
END;

-- ================= FINANCEIRO (valores sempre em centavos) =================

-- Tabela de preços por profissional e especialidade.
CREATE TABLE IF NOT EXISTS preco (
  profissional_id   INTEGER NOT NULL REFERENCES profissional(id),
  especialidade_id  INTEGER NOT NULL REFERENCES especialidade(id),
  valor_centavos    INTEGER NOT NULL CHECK (valor_centavos >= 0),
  PRIMARY KEY (profissional_id, especialidade_id)
);

CREATE TABLE IF NOT EXISTS repasse (
  id                INTEGER PRIMARY KEY,
  profissional_id   INTEGER NOT NULL REFERENCES profissional(id),
  de                TEXT NOT NULL,     -- período das consultas (YYYY-MM-DD)
  ate               TEXT NOT NULL,
  valor_centavos    INTEGER NOT NULL CHECK (valor_centavos >= 0),
  qtd_consultas     INTEGER NOT NULL,
  forma             TEXT,
  observacao        TEXT,
  usuario_id        INTEGER NOT NULL REFERENCES usuario(id),
  pago_em           TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TRIGGER IF NOT EXISTS tg_repasse_imutavel_upd BEFORE UPDATE ON repasse
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;
CREATE TRIGGER IF NOT EXISTS tg_repasse_imutavel_del BEFORE DELETE ON repasse
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;

-- Uma cobrança por consulta.
CREATE TABLE IF NOT EXISTS cobranca (
  id                    INTEGER PRIMARY KEY,
  consulta_id           INTEGER NOT NULL UNIQUE REFERENCES consulta(id),
  paciente_id           INTEGER NOT NULL REFERENCES paciente(id),
  profissional_id       INTEGER NOT NULL REFERENCES profissional(id),
  valor_centavos        INTEGER NOT NULL CHECK (valor_centavos >= 0),
  desconto_centavos     INTEGER NOT NULL DEFAULT 0 CHECK (desconto_centavos >= 0 AND desconto_centavos <= valor_centavos),
  cancelada             INTEGER NOT NULL DEFAULT 0,
  motivo_cancelamento   TEXT,
  repasse_id            INTEGER REFERENCES repasse(id),
  repasse_centavos      INTEGER,
  criado_por            INTEGER REFERENCES usuario(id),
  criado_em             TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS ix_cobranca_prof ON cobranca (profissional_id);

CREATE TRIGGER IF NOT EXISTS tg_cobranca_sem_delete BEFORE DELETE ON cobranca
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;

-- Caixa diário: no máximo um aberto; depois de fechado não muda mais.
CREATE TABLE IF NOT EXISTS caixa (
  id                      INTEGER PRIMARY KEY,
  aberto_por              INTEGER NOT NULL REFERENCES usuario(id),
  aberto_em               TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  saldo_inicial_centavos  INTEGER NOT NULL DEFAULT 0 CHECK (saldo_inicial_centavos >= 0),
  fechado_por             INTEGER REFERENCES usuario(id),
  fechado_em              TEXT,
  esperado_centavos       INTEGER,     -- dinheiro esperado na gaveta
  contado_centavos        INTEGER,     -- dinheiro contado no fechamento
  observacao              TEXT
);

CREATE TRIGGER IF NOT EXISTS tg_caixa_um_aberto BEFORE INSERT ON caixa
WHEN EXISTS (SELECT 1 FROM caixa WHERE fechado_em IS NULL)
BEGIN SELECT RAISE(ABORT, 'CAIXA_JA_ABERTO'); END;
CREATE TRIGGER IF NOT EXISTS tg_caixa_fechado_imutavel BEFORE UPDATE ON caixa
WHEN OLD.fechado_em IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;
CREATE TRIGGER IF NOT EXISTS tg_caixa_sem_delete BEFORE DELETE ON caixa
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;

-- Pagamentos nunca são alterados nem apagados: estorno é um lançamento negativo.
CREATE TABLE IF NOT EXISTS pagamento (
  id              INTEGER PRIMARY KEY,
  cobranca_id     INTEGER NOT NULL REFERENCES cobranca(id),
  caixa_id        INTEGER NOT NULL REFERENCES caixa(id),
  forma           TEXT NOT NULL CHECK (forma IN ('dinheiro','pix','debito','credito')),
  parcelas        INTEGER NOT NULL DEFAULT 1 CHECK (parcelas BETWEEN 1 AND 12),
  valor_centavos  INTEGER NOT NULL CHECK (valor_centavos <> 0),
  estorno_de      INTEGER UNIQUE REFERENCES pagamento(id),
  motivo          TEXT,
  usuario_id      INTEGER NOT NULL REFERENCES usuario(id),
  data_hora       TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  CHECK ((estorno_de IS NULL AND valor_centavos > 0) OR (estorno_de IS NOT NULL AND valor_centavos < 0))
);
CREATE INDEX IF NOT EXISTS ix_pagamento_cobranca ON pagamento (cobranca_id);
CREATE INDEX IF NOT EXISTS ix_pagamento_caixa ON pagamento (caixa_id);

CREATE TRIGGER IF NOT EXISTS tg_pagamento_caixa_aberto BEFORE INSERT ON pagamento
WHEN (SELECT fechado_em FROM caixa WHERE id = NEW.caixa_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'CAIXA_FECHADO'); END;
CREATE TRIGGER IF NOT EXISTS tg_pagamento_sem_update BEFORE UPDATE ON pagamento
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;
CREATE TRIGGER IF NOT EXISTS tg_pagamento_sem_delete BEFORE DELETE ON pagamento
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;

-- Situação calculada de cada cobrança.
CREATE VIEW IF NOT EXISTS v_cobranca AS
SELECT c.*,
       c.valor_centavos - c.desconto_centavos AS liquido_centavos,
       COALESCE((SELECT SUM(p.valor_centavos) FROM pagamento p WHERE p.cobranca_id = c.id), 0) AS pago_centavos,
       CASE
         WHEN c.cancelada = 1 THEN 'cancelada'
         WHEN COALESCE((SELECT SUM(p.valor_centavos) FROM pagamento p WHERE p.cobranca_id = c.id), 0) >= c.valor_centavos - c.desconto_centavos THEN 'paga'
         WHEN COALESCE((SELECT SUM(p.valor_centavos) FROM pagamento p WHERE p.cobranca_id = c.id), 0) > 0 THEN 'parcial'
         ELSE 'pendente'
       END AS situacao
  FROM cobranca c;

CREATE TABLE IF NOT EXISTS despesa (
  id              INTEGER PRIMARY KEY,
  descricao       TEXT NOT NULL,
  categoria       TEXT NOT NULL,
  valor_centavos  INTEGER NOT NULL CHECK (valor_centavos > 0),
  vencimento      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','paga','cancelada')),
  pago_em         TEXT,
  forma           TEXT,
  observacao      TEXT,
  criado_por      INTEGER REFERENCES usuario(id),
  baixado_por     INTEGER REFERENCES usuario(id),
  criado_em       TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE TRIGGER IF NOT EXISTS tg_despesa_sem_delete BEFORE DELETE ON despesa
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;
-- Despesa paga ou cancelada não muda mais.
CREATE TRIGGER IF NOT EXISTS tg_despesa_baixada BEFORE UPDATE ON despesa
WHEN OLD.status <> 'pendente'
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;

-- ================= CONVÊNIOS =================

-- Dados da clínica usados no TISS (linha única, id = 1).
CREATE TABLE IF NOT EXISTS clinica (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  razao_social  TEXT,
  cnpj          TEXT,
  cnes          TEXT
);

CREATE TABLE IF NOT EXISTS convenio (
  id                    INTEGER PRIMARY KEY,
  nome                  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  registro_ans          TEXT NOT NULL CHECK (length(registro_ans) = 6),
  codigo_prestador      TEXT,             -- código da clínica na operadora (se vazio, usa o CNPJ)
  exige_autorizacao     INTEGER NOT NULL DEFAULT 0,
  prazo_pagamento_dias  INTEGER NOT NULL DEFAULT 30,
  sequencial_transacao  INTEGER NOT NULL DEFAULT 0,
  ativo                 INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS plano (
  id            INTEGER PRIMARY KEY,
  convenio_id   INTEGER NOT NULL REFERENCES convenio(id),
  nome          TEXT NOT NULL,
  copart_tipo   TEXT NOT NULL DEFAULT 'nenhuma' CHECK (copart_tipo IN ('nenhuma','percentual','fixo')),
  copart_valor  INTEGER NOT NULL DEFAULT 0 CHECK (copart_valor >= 0), -- centésimos de % ou centavos
  ativo         INTEGER NOT NULL DEFAULT 1,
  UNIQUE (convenio_id, nome)
);

-- Valor pago pelo convênio por especialidade, com o código TUSS do procedimento.
CREATE TABLE IF NOT EXISTS convenio_preco (
  convenio_id          INTEGER NOT NULL REFERENCES convenio(id),
  especialidade_id     INTEGER NOT NULL REFERENCES especialidade(id),
  valor_centavos       INTEGER NOT NULL CHECK (valor_centavos > 0),
  codigo_tabela        TEXT NOT NULL DEFAULT '22',
  codigo_procedimento  TEXT NOT NULL DEFAULT '10101012',  -- TUSS: consulta em consultório
  PRIMARY KEY (convenio_id, especialidade_id)
);

-- Credenciamento: profissionais que atendem pelo convênio.
CREATE TABLE IF NOT EXISTS profissional_convenio (
  profissional_id  INTEGER NOT NULL REFERENCES profissional(id),
  convenio_id      INTEGER NOT NULL REFERENCES convenio(id),
  PRIMARY KEY (profissional_id, convenio_id)
);

CREATE TABLE IF NOT EXISTS carteirinha (
  id           INTEGER PRIMARY KEY,
  paciente_id  INTEGER NOT NULL REFERENCES paciente(id),
  convenio_id  INTEGER NOT NULL REFERENCES convenio(id),
  plano_id     INTEGER NOT NULL REFERENCES plano(id),
  numero       TEXT NOT NULL,
  validade     TEXT,
  ativo        INTEGER NOT NULL DEFAULT 1,
  criado_em    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  UNIQUE (convenio_id, numero)
);

CREATE TABLE IF NOT EXISTS lote (
  id                       INTEGER PRIMARY KEY,
  convenio_id              INTEGER NOT NULL REFERENCES convenio(id),
  numero                   INTEGER NOT NULL,
  criado_por               INTEGER REFERENCES usuario(id),
  criado_em                TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  enviado_em               TEXT,
  enviado_por              INTEGER REFERENCES usuario(id),
  protocolo                TEXT,
  xml                      BLOB,
  hash                     TEXT,
  valor_total_centavos     INTEGER,
  recebido_em              TEXT,
  recebido_por             INTEGER REFERENCES usuario(id),
  valor_recebido_centavos  INTEGER,
  UNIQUE (convenio_id, numero)
);
-- Lote enviado: só recebe o registro de protocolo e do pagamento; nada mais muda e não é apagado.
CREATE TRIGGER IF NOT EXISTS tg_lote_enviado BEFORE UPDATE OF convenio_id, numero, xml, hash, valor_total_centavos, enviado_em ON lote
WHEN OLD.enviado_em IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'LOTE_ENVIADO'); END;
CREATE TRIGGER IF NOT EXISTS tg_lote_recebido BEFORE UPDATE OF recebido_em, valor_recebido_centavos ON lote
WHEN OLD.recebido_em IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'LOTE_ENVIADO'); END;
CREATE TRIGGER IF NOT EXISTS tg_lote_sem_delete BEFORE DELETE ON lote
WHEN OLD.enviado_em IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'LOTE_ENVIADO'); END;

-- Guia de consulta: a parte da consulta faturada ao convênio (a coparticipação fica em cobranca).
CREATE TABLE IF NOT EXISTS guia (
  id                        INTEGER PRIMARY KEY,   -- também é o número da guia no prestador
  consulta_id               INTEGER NOT NULL UNIQUE REFERENCES consulta(id),
  convenio_id               INTEGER NOT NULL REFERENCES convenio(id),
  plano_id                  INTEGER NOT NULL REFERENCES plano(id),
  carteirinha_id            INTEGER NOT NULL REFERENCES carteirinha(id),
  numero_carteira           TEXT NOT NULL,
  valor_centavos            INTEGER NOT NULL CHECK (valor_centavos >= 0),
  coparticipacao_centavos   INTEGER NOT NULL DEFAULT 0,
  codigo_tabela             TEXT NOT NULL,
  codigo_procedimento       TEXT NOT NULL,
  tipo_consulta             TEXT NOT NULL DEFAULT '1',
  numero_guia_operadora     TEXT,      -- autorização dada pela operadora
  cod_validacao             TEXT,      -- token do beneficiário
  ausencia_cod_validacao    TEXT,
  cancelada                 INTEGER NOT NULL DEFAULT 0,
  lote_id                   INTEGER REFERENCES lote(id),
  pago_centavos             INTEGER,   -- valor pago pelo convênio (preenchido no recebimento do lote)
  repasse_id                INTEGER REFERENCES repasse(id),
  repasse_centavos          INTEGER,
  criado_por                INTEGER REFERENCES usuario(id),
  criado_em                 TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS ix_guia_lote ON guia (lote_id);
CREATE TRIGGER IF NOT EXISTS tg_guia_sem_delete BEFORE DELETE ON guia
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;
CREATE TRIGGER IF NOT EXISTS tg_guia_enviada BEFORE UPDATE OF valor_centavos, numero_carteira, numero_guia_operadora, cod_validacao,
  ausencia_cod_validacao, codigo_procedimento, cancelada, lote_id ON guia
WHEN OLD.lote_id IS NOT NULL AND (SELECT enviado_em FROM lote WHERE id = OLD.lote_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'LOTE_ENVIADO'); END;

CREATE TABLE IF NOT EXISTS glosa (
  id                        INTEGER PRIMARY KEY,
  guia_id                   INTEGER NOT NULL REFERENCES guia(id),
  valor_centavos            INTEGER NOT NULL CHECK (valor_centavos > 0),
  codigo                    TEXT,     -- tabela de glosas TISS
  motivo                    TEXT,
  status                    TEXT NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','recurso','aceita','revertida')),
  recurso_texto             TEXT,
  recurso_em                TEXT,
  resolvido_em              TEXT,
  valor_revertido_centavos  INTEGER NOT NULL DEFAULT 0,
  usuario_id                INTEGER REFERENCES usuario(id),
  criado_em                 TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE TRIGGER IF NOT EXISTS tg_glosa_sem_delete BEFORE DELETE ON glosa
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;
CREATE TRIGGER IF NOT EXISTS tg_glosa_resolvida BEFORE UPDATE ON glosa
WHEN OLD.status IN ('aceita','revertida')
BEGIN SELECT RAISE(ABORT, 'FINANCEIRO_IMUTAVEL'); END;

CREATE VIEW IF NOT EXISTS v_guia AS
SELECT g.*,
       c.inicio, c.status AS consulta_status, c.paciente_id, c.profissional_id, c.especialidade_id,
       cv.nome AS convenio_nome, cv.exige_autorizacao,
       l.numero AS lote_numero, l.enviado_em, l.recebido_em,
       COALESCE((SELECT SUM(valor_centavos) FROM glosa x WHERE x.guia_id = g.id), 0) AS glosado_centavos,
       COALESCE((SELECT SUM(valor_revertido_centavos) FROM glosa x WHERE x.guia_id = g.id), 0) AS revertido_centavos,
       COALESCE(g.pago_centavos, 0) + COALESCE((SELECT SUM(valor_revertido_centavos) FROM glosa x WHERE x.guia_id = g.id), 0) AS recebido_centavos,
       CASE
         WHEN g.cancelada = 1 THEN 'cancelada'
         WHEN l.recebido_em IS NOT NULL AND EXISTS (SELECT 1 FROM glosa x WHERE x.guia_id = g.id AND x.status IN ('aberta','recurso')) THEN 'glosa'
         WHEN l.recebido_em IS NOT NULL THEN 'paga'
         WHEN l.enviado_em IS NOT NULL THEN 'enviada'
         WHEN g.lote_id IS NOT NULL THEN 'em_lote'
         WHEN c.status <> 'finalizada' THEN 'aguardando'
         WHEN cv.exige_autorizacao = 1 AND g.numero_guia_operadora IS NULL THEN 'sem_autorizacao'
         ELSE 'pronta'
       END AS situacao
  FROM guia g JOIN consulta c ON c.id = g.consulta_id JOIN convenio cv ON cv.id = g.convenio_id
  LEFT JOIN lote l ON l.id = g.lote_id;

-- ---------- Documentos clínicos (receitas, atestados, declarações, pedidos de exame) ----------
-- O conteúdo (com os dados do paciente, do profissional e da clínica no momento da emissão) não muda:
-- erro de emissão se corrige cancelando o documento (com motivo) e emitindo outro.
CREATE TABLE IF NOT EXISTS documento (
  id                   INTEGER PRIMARY KEY,
  tipo                 TEXT NOT NULL CHECK (tipo IN ('receita_simples','receita_controle','atestado','declaracao','exames')),
  paciente_id          INTEGER NOT NULL REFERENCES paciente(id),
  profissional_id      INTEGER NOT NULL REFERENCES profissional(id),
  consulta_id          INTEGER REFERENCES consulta(id),
  usuario_id           INTEGER NOT NULL REFERENCES usuario(id),
  conteudo             TEXT NOT NULL,           -- JSON
  codigo               TEXT NOT NULL UNIQUE,    -- código de verificação (QR)
  criado_em            TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  cancelado_em         TEXT,
  cancelado_por        INTEGER REFERENCES usuario(id),
  motivo_cancelamento  TEXT
);
CREATE INDEX IF NOT EXISTS ix_documento_paciente ON documento (paciente_id, criado_em);
CREATE TRIGGER IF NOT EXISTS tg_documento_sem_delete BEFORE DELETE ON documento
BEGIN SELECT RAISE(ABORT, 'DOCUMENTO_IMUTAVEL'); END;
CREATE TRIGGER IF NOT EXISTS tg_documento_sem_update BEFORE UPDATE ON documento
WHEN OLD.cancelado_em IS NOT NULL OR NEW.cancelado_em IS NULL
  OR NEW.tipo IS NOT OLD.tipo OR NEW.paciente_id IS NOT OLD.paciente_id OR NEW.profissional_id IS NOT OLD.profissional_id
  OR NEW.consulta_id IS NOT OLD.consulta_id OR NEW.usuario_id IS NOT OLD.usuario_id OR NEW.conteudo IS NOT OLD.conteudo
  OR NEW.codigo IS NOT OLD.codigo OR NEW.criado_em IS NOT OLD.criado_em
BEGIN SELECT RAISE(ABORT, 'DOCUMENTO_IMUTAVEL'); END;

-- Medicamentos frequentes de cada profissional, para reaproveitar nas receitas.
CREATE TABLE IF NOT EXISTS favorito (
  id               INTEGER PRIMARY KEY,
  profissional_id  INTEGER NOT NULL REFERENCES profissional(id),
  medicamento      TEXT NOT NULL,
  posologia        TEXT NOT NULL,
  quantidade       TEXT,
  UNIQUE (profissional_id, medicamento, posologia)
);

-- ---------- Lembretes por WhatsApp (API oficial da Meta) ----------
-- Um lembrete por consulta e horário (remarcar gera outro); tentativas que falharam não bloqueiam o reenvio.
CREATE TABLE IF NOT EXISTS mensagem_whatsapp (
  id               INTEGER PRIMARY KEY,
  consulta_id      INTEGER NOT NULL REFERENCES consulta(id),
  paciente_id      INTEGER NOT NULL REFERENCES paciente(id),
  consulta_inicio  TEXT NOT NULL,
  telefone         TEXT NOT NULL,          -- formato internacional, só dígitos (5511999990000)
  status           TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','simulada','enviada','entregue','lida','falhou')),
  wamid            TEXT UNIQUE,            -- id da mensagem na Meta
  erro             TEXT,
  manual           INTEGER NOT NULL DEFAULT 0,
  usuario_id       INTEGER REFERENCES usuario(id),
  resposta         TEXT CHECK (resposta IN ('confirmou','nao_ira','texto')),
  resposta_texto   TEXT,
  respondido_em    TEXT,
  tratado_em       TEXT,
  tratado_por      INTEGER REFERENCES usuario(id),
  criado_em        TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  atualizado_em    TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_mensagem_consulta ON mensagem_whatsapp (consulta_id, consulta_inicio) WHERE status <> 'falhou';
CREATE INDEX IF NOT EXISTS ix_mensagem_pendente ON mensagem_whatsapp (resposta, tratado_em);

-- Mensagens recebidas já processadas (a Meta pode reenviar o mesmo aviso).
CREATE TABLE IF NOT EXISTS whatsapp_recebida (
  wamid        TEXT PRIMARY KEY,
  recebido_em  TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- Backups do banco (o arquivo criptografado fica na pasta de backups; aqui só o registro).
CREATE TABLE IF NOT EXISTS backup_registro (
  id           INTEGER PRIMARY KEY,
  arquivo      TEXT NOT NULL,
  tamanho      INTEGER,
  sha256       TEXT,
  status       TEXT NOT NULL CHECK (status IN ('ok','falhou')),
  erro         TEXT,
  motivo       TEXT NOT NULL CHECK (motivo IN ('automatico','manual')),
  usuario_id   INTEGER REFERENCES usuario(id),
  pacientes    INTEGER,
  consultas    INTEGER,
  prontuarios  INTEGER,
  duracao_ms   INTEGER,
  removido_em  TEXT,
  criado_em    TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- Tabela auxiliar para sessões de login (não faz parte do modelo de negócio).
CREATE TABLE IF NOT EXISTS sessao (
  sid     TEXT PRIMARY KEY,
  dados   TEXT NOT NULL,
  expira  INTEGER NOT NULL
);
`;

function abrir(arquivo) {
  if (arquivo !== ':memory:') fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const db = new DatabaseSync(arquivo);
  if (arquivo !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrar(db);
  return db;
}

// Colunas acrescentadas depois da 1ª versão (bancos já existentes recebem via ALTER TABLE).
function migrar(db) {
  const colunas = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const prof = colunas('profissional');
  if (!prof.includes('repasse_tipo')) {
    db.exec("ALTER TABLE profissional ADD COLUMN repasse_tipo TEXT NOT NULL DEFAULT 'percentual' CHECK (repasse_tipo IN ('percentual','fixo'))");
  }
  if (!prof.includes('repasse_valor')) {
    // percentual: centésimos de % (5000 = 50%); fixo: centavos por consulta.
    db.exec('ALTER TABLE profissional ADD COLUMN repasse_valor INTEGER NOT NULL DEFAULT 0 CHECK (repasse_valor >= 0)');
  }
  // Documentos: endereço da clínica no cabeçalho e vínculo do log com o documento acessado.
  const cli = colunas('clinica');
  for (const col of ['endereco', 'cidade', 'telefone']) if (!cli.includes(col)) db.exec(`ALTER TABLE clinica ADD COLUMN ${col} TEXT`);
  if (!colunas('log_acesso').includes('documento_id')) db.exec('ALTER TABLE log_acesso ADD COLUMN documento_id INTEGER REFERENCES documento(id)');
  // Autorização do paciente para lembretes por WhatsApp (LGPD).
  const pac = colunas('paciente');
  for (const [col, def] of [['whatsapp_autorizado', 'INTEGER NOT NULL DEFAULT 0'], ['whatsapp_autorizado_em', 'TEXT'], ['whatsapp_autorizado_por', 'INTEGER'], ['whatsapp_revogado_em', 'TEXT']]) {
    if (!pac.includes(col)) db.exec(`ALTER TABLE paciente ADD COLUMN ${col} ${def}`);
  }
  // Dados do profissional exigidos na guia TISS.
  for (const [col, def] of [['conselho_tiss', 'TEXT'], ['numero_conselho', 'TEXT'], ['uf_conselho', 'TEXT'], ['cbos', 'TEXT']]) {
    if (!prof.includes(col)) db.exec(`ALTER TABLE profissional ADD COLUMN ${col} ${def}`);
  }
}

// Executa fn dentro de uma transação.
function transacao(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { abrir, transacao, STATUS };
