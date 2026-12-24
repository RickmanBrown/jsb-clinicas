# JSB Clínicas

Sistema web de gestão para clínicas de qualquer especialidade — primeira versão.

## Como rodar

Requer Node.js 22.13 ou superior (usa o SQLite embutido, `node:sqlite`; não precisa instalar banco).

```bash
npm install
npm start          # http://localhost:3000
npm test           # testes automatizados (banco em memória, só pacientes fictícios)
```

Na primeira execução o banco `dados/jsb.db` é criado com **dados de demonstração fictícios**:

| Perfil | E-mail | Senha |
|---|---|---|
| Administrador | admin@jsb.local | Admin@123 |
| Recepção | recepcao@jsb.local | Recepcao@123 |
| Profissional (Clínica Geral) | marina@jsb.local | Marina@123 |
| Profissional (Fisioterapia) | rafael@jsb.local | Rafael@123 |
| Profissional (Nutrição) | lucia@jsb.local | Lucia@123 |

Para começar com banco vazio de demonstração, apague a pasta `dados/`. Para produção use `SEED_DEMO=0` e crie
o primeiro administrador manualmente (ver abaixo).

### Variáveis de ambiente

| Variável | Padrão | Uso |
|---|---|---|
| `PORT` | 3000 | Porta HTTP |
| `DB_FILE` | `dados/jsb.db` | Arquivo do banco |
| `SESSION_SECRET` | gerado em `dados/.segredo-sessao` | Segredo do cookie de sessão |
| `SEED_DEMO` | ligado | `0` para não criar dados de demonstração |
| `COOKIE_SECURE` | desligado | `1` quando servido por HTTPS |
| `PUBLIC_URL` | endereço do acesso | Endereço público usado no QR dos documentos e no webhook do WhatsApp (ex.: `https://clinica.exemplo.com.br`) |
| `WHATSAPP_*`, `LEMBRETE_*` | modo de teste | Lembretes por WhatsApp (veja a seção abaixo) |
| `BACKUP_*` | ligado, 2h, `dados/backups` | Backup automático do banco (veja a seção abaixo) |

## Perfis

- **Administrador** — usuários, profissionais (com especialidades e horários), especialidades, modelos de ficha e log de acesso. Também vê agenda e pacientes. **Não** vê conteúdo de prontuário.
- **Recepção** — pacientes e agenda de todos os profissionais. Sem acesso ao prontuário.
- **Profissional de saúde** — própria agenda e prontuário dos seus pacientes (quem tem ou teve consulta não cancelada com ele).

## Regras implementadas

- **Sem conflito de horário**: a agenda recusa sobreposição para o mesmo profissional e para o mesmo paciente, horários fora do expediente e datas passadas. Um *trigger* no banco também bloqueia sobreposição do profissional, mesmo fora da aplicação. Consultas canceladas e faltas liberam o horário.
- **Status**: agendada → confirmada → em atendimento → finalizada; agendada/confirmada → cancelada ou faltou. "Faltou" só após o horário; "em atendimento" só no dia da consulta.
- **Prontuário imutável**: *triggers* impedem `UPDATE` e `DELETE` em `prontuario` e `resposta_ficha`. Correções criam nova linha (`registro_id` = 1ª versão, `versao` + 1, motivo obrigatório). Só o autor corrige, e só a versão mais recente.
- **Log de acesso**: toda visualização, criação, correção, consulta de histórico e tentativa negada gera linha em `log_acesso` (também imutável). O administrador consulta em *Log de acesso*.
- **Campos por especialidade**: cada especialidade tem até um modelo de ficha ativo. Campos não são apagados (só desativados) e cada resposta guarda o rótulo do momento do registro.
- **Alergias**: o prontuário mostra no topo todas as alergias distintas já registradas.

## Financeiro

Valores guardados em centavos (inteiros). Acesso: **administrador** vê tudo; **recepção** registra pagamentos e abre/fecha o caixa do dia;
**profissional** vê só o próprio repasse (*Meu repasse*).

- **Preços** (admin): tabela por profissional × especialidade, mais a regra de repasse de cada profissional (% do recebido ou R$ fixo por consulta).
- **Cobrança**: gerada ao agendar, com o preço da tabela ou o valor informado. Sem preço na tabela, a consulta fica sem cobrança e aparece em *Consultas sem cobrança*. Valor e desconto podem ser ajustados até o primeiro pagamento. Consulta cancelada ou com falta cancela a cobrança se ainda não houve pagamento (se houver, a tela avisa para avaliar o estorno).
- **Pagamento**: só com caixa aberto; dinheiro, Pix, débito ou crédito (com parcelas); aceita pagamento parcial; não aceita valor acima do saldo. Pagamentos nunca são alterados ou apagados: o **estorno** é um lançamento negativo, com motivo, no caixa atual. A recepção só estorna pagamentos do caixa atual; o administrador, de qualquer caixa. Consulta já repassada não pode ser estornada.
- **Caixa diário**: um caixa aberto por vez, com troco inicial. No fechamento, o dinheiro contado é comparado com o esperado (troco + dinheiro líquido); diferença exige observação. Caixa fechado não muda mais.
- **Despesas** (admin): pendente → paga ou cancelada; despesas baixadas não mudam e nada é apagado.
- **Repasses** (admin): por período, sobre consultas finalizadas e quitadas; no valor fixo, nunca passa do recebido. Ao registrar o repasse as consultas ficam marcadas e não entram de novo. O período deve terminar antes de hoje.
- **Resumo** (admin): por mês, em regime de caixa: recebido por forma e por profissional, despesas por categoria, repasses e resultado; mais a receber e despesas a vencer.

Tabelas: `preco`, `cobranca`, `pagamento`, `caixa`, `despesa`, `repasse` (e a visão `v_cobranca` com a situação calculada). Bancos criados na v1 recebem as colunas novas automaticamente.

## Convênios

Acesso: **administrador** cadastra convênios e fatura; **recepção** cadastra carteirinhas, agenda por convênio e registra autorizações;
**profissional** não vê dados de convênio.

- **Cadastro** (admin, menu *Convênios*): nome, registro ANS (6 dígitos), prazo de pagamento, se exige autorização e o código da clínica na operadora.
  Cada convênio tem **planos** (coparticipação: nenhuma, % ou R$ fixo), **valores por especialidade** (com tabela e código TUSS; padrão 22 / 10101012, consulta em consultório) e **profissionais credenciados**.
- **Dados da clínica** (admin): razão social, CNPJ e CNES (7 dígitos), usados no XML. Cada profissional tem conselho, número, UF e CBO para o TISS.
- **Carteirinha** (ficha do paciente): convênio e plano, número e validade; uma ativa por convênio. Desativar não muda consultas já agendadas.
- **Agendamento**: o campo *Atendimento* escolhe Particular ou um convênio do profissional. Por convênio, o sistema confere credenciamento, carteirinha ativa,
  validade na data da consulta e valor cadastrado; cria a **guia** e uma cobrança só da coparticipação (se houver), paga na recepção como as particulares.
  Cancelamento ou falta cancela a guia. Na **remarcação**, a carteirinha precisa estar ativa e válida na nova data; se foi renovada no mesmo plano, a guia passa a usar a nova; se o plano mudou, é preciso cancelar e agendar de novo.
- **Autorização**: número da guia da operadora, token do beneficiário (ou o motivo da ausência) e tipo de consulta, na tela da consulta ou em
  *Financeiro › Autorizações*. Se o convênio exige autorização, a guia só fica pronta para faturar com o número.
- **Faturamento em lotes** (admin, *Financeiro › Convênios*): guias de consultas finalizadas (e autorizadas) entram num lote de até 100 guias.
  O sistema lista o que falta para o TISS (CNES, CNPJ, dados do profissional…). Ao fechar, gera o **XML TISS 4.03.00** (lote de guias de consulta,
  ISO-8859-1, com hash MD5 no epílogo) para enviar no portal da operadora; depois, registre o protocolo. Lote enviado e suas guias não mudam mais.
- **Pagamento do lote**: valor pago por guia e data. A diferença vira **glosa**, com código da tabela TISS de glosas ou motivo.
- **Glosas** (admin): aberta → recurso (com justificativa) → revertida (valor recuperado e data) ou aceita (perda). Glosas não são apagadas.
- **Repasse**: a consulta por convênio entra no repasse quando o lote foi pago e não há glosa aberta ou em recurso; a base é o pago pelo convênio +
  glosa revertida + coparticipação paga.
- **Resumo**: soma o recebido de convênios (pela data do pagamento do lote e da reversão), guias a faturar ou receber, glosas pendentes e perdidas.

Tabelas: `clinica`, `convenio`, `plano`, `convenio_preco`, `profissional_convenio`, `carteirinha`, `guia`, `lote`, `glosa` (e a visão `v_guia`).
O XML é validado nos testes contra os schemas oficiais da ANS (pasta `test/tiss-xsd-4.03.00`). Antes do uso real, confirme com cada operadora
a versão TISS aceita, os códigos TUSS e se o portal pede assinatura digital.

## Receitas e documentos em PDF

Quem emite é o **profissional**, para os seus pacientes (a mesma regra do prontuário), na ficha do paciente, no prontuário ou na consulta:
**receita simples**, **receita de controle especial**, **atestado**, **declaração de comparecimento** e **pedido de exames**.

- O PDF (A4) sai com cabeçalho da clínica, dados do paciente, espaço para **assinatura e carimbo** e, no rodapé, um **QR e um código de verificação**.
  Quem recebe o papel confere em `/validar` (sem login), que mostra só tipo, data, profissional, clínica e as iniciais do paciente, além de "válido" ou "cancelado".
- **Receita de controle especial** (Portaria SVS/MS 344/98): duas vias (farmácia e paciente), identificação do emitente, endereço do paciente,
  quantidade obrigatória e quadros de comprador e fornecedor para preencher na farmácia; até 3 medicamentos. Exige endereço do paciente e da clínica.
  Notificações de receita A e B (talonário numerado da Vigilância Sanitária) não são geradas.
- **Atestado**: dias de afastamento e data de início; o CID só entra com a autorização do paciente marcada.
- **Favoritos**: medicamento, posologia e quantidade que o profissional usa sempre, inseridos na receita com um clique.
- O conteúdo é gravado no momento da emissão, com os dados do paciente, do profissional e da clínica daquele momento, e **não muda**. A reimpressão sai igual à original.
  Para corrigir, o autor **cancela** o documento (com motivo) e emite outro; o cancelado continua no histórico e o PDF sai marcado "CANCELADO".
- **Recepção**: vê a lista de documentos do paciente e **reimprime** o PDF, sem ver o conteúdo na tela. O **administrador** vê só que o documento existe.
- Emissão, visualização, impressão e cancelamento ficam no **log de acesso**.
- O registro do profissional no PDF vem do cadastro (conselho, número e UF; ou o campo "Registro profissional"). Endereço, cidade e telefone da clínica ficam em *Dados da clínica*.

Tabelas: `documento` (com trigger que impede alterar ou apagar) e `favorito`. Bibliotecas: pdfkit (PDF) e qrcode (QR).

## Lembretes por WhatsApp

Lembrete na véspera (24 h antes) pela API oficial do WhatsApp Business (Cloud API da Meta), com os botões **Confirmar presença** e **Não poderei ir**. Menu *Lembretes* (administrador e recepção).

- **Autorização (LGPD):** só recebe quem tem "autoriza lembretes por WhatsApp" marcado no cadastro, com data e usuário registrados. Responder **SAIR** retira a autorização automaticamente.
- **Conteúdo:** primeiro nome, clínica, dia, hora, profissional e endereço. Nada clínico nem especialidade.
- **Envio:** o servidor confere a cada 5 minutos, entre 8h e 20h, as consultas agendadas ou confirmadas que começam entre 2 h e 24 h depois. Consulta marcada em cima da hora recebe logo, se faltar pelo menos 2 h. Uma mensagem por horário de consulta; se falhar, tenta de novo até 3 vezes. A recepção pode enviar na hora pelo botão *Enviar agora*.
- **Respostas:** *Confirmar presença* muda a consulta para Confirmada. *Não poderei ir* e mensagens de texto vão para *Respostas a tratar* (com contador no menu): a recepção cancela ou remarca e marca como tratado. A consulta não é cancelada sozinha. Resposta a um lembrete de antes de uma remarcação não confirma o novo horário.
- **Modo de teste:** sem `WHATSAPP_TOKEN` e `WHATSAPP_PHONE_NUMBER_ID`, nada sai do servidor; os lembretes ficam como "simulados" e a tela permite simular a resposta do paciente.
- **Demonstração:** pacientes fictícios (observação "Paciente fictício…") nunca recebem mensagem real, mesmo com a API ligada, porque os celulares deles são inventados.

### Ativar o envio real

1. Em [Meta for Developers](https://developers.facebook.com/), crie um app Business com o produto WhatsApp e registre o número da clínica.
2. No WhatsApp Manager, crie o modelo `lembrete_consulta`, categoria **Utilidade**, idioma **Português (BR)**, com o texto abaixo e dois botões de **resposta rápida** ("Confirmar presença" e "Não poderei ir"). Aguarde a aprovação.

   > Olá, {{1}}! Lembramos da sua consulta na {{2}}: {{3}}, às {{4}}, com {{5}}. Endereço: {{6}}. Toque em um dos botões para nos avisar.

3. Em Webhooks, informe `https://SEU_ENDERECO/webhooks/whatsapp`, o mesmo token de `WHATSAPP_VERIFY_TOKEN` e assine o campo **messages**. Precisa ser público e com HTTPS.
4. Configure as variáveis e reinicie o servidor:

| Variável | Padrão | Uso |
|---|---|---|
| `WHATSAPP_TOKEN` | — | Token de acesso permanente (usuário do sistema) |
| `WHATSAPP_PHONE_NUMBER_ID` | — | ID do número de telefone |
| `WHATSAPP_APP_SECRET` | — | Chave secreta do app: confere a assinatura `X-Hub-Signature-256` do webhook (sem ela o webhook responde 503) |
| `WHATSAPP_VERIFY_TOKEN` | — | Token de verificação do webhook, escolhido por você |
| `WHATSAPP_TEMPLATE` / `WHATSAPP_TEMPLATE_IDIOMA` | `lembrete_consulta` / `pt_BR` | Nome e idioma do modelo |
| `WHATSAPP_API_VERSAO` | `v26.0` | Versão da Graph API |
| `LEMBRETE_ANTECEDENCIA_HORAS` / `LEMBRETE_MINIMO_HORAS` | 24 / 2 | Janela de envio |
| `LEMBRETE_HORA_INICIO` / `LEMBRETE_HORA_FIM` | 8 / 20 | Horário permitido para enviar |

A Meta cobra as mensagens de modelo conforme a tabela de preços dela. Os segredos ficam só nas variáveis de ambiente, nunca no banco nem na tela.

Tabelas: `mensagem_whatsapp` e `whatsapp_recebida` (evita processar duas vezes o mesmo aviso da Meta).

## Backup automático

Uma cópia por dia do banco, feita com o sistema em uso (API de backup do SQLite), compactada e criptografada com AES-256-GCM.
Logo depois de gravada, cada cópia é **testada**: o sistema descriptografa, abre o banco e confere a integridade. Cópia que não passa no teste é descartada e a falha fica registrada.
Menu *Backups* (só administrador): situação, cópias, "Fazer backup agora", testar e baixar. Baixar fica no log de acesso. O painel do administrador avisa se o último backup tem mais de 26 h ou se a última tentativa falhou.

- **Quando:** todo dia a partir de `BACKUP_HORA` (padrão 2h). Se o servidor estava desligado nesse horário, o backup sai logo ao ligar. Depois de uma falha, tenta de novo em 1 hora.
- **Retenção:** apaga cópias com mais de `BACKUP_RETER_DIAS` (padrão 30), mas guarda sempre as 7 mais recentes.
- **Chave:** `BACKUP_KEY` ou, se não houver, uma chave gerada em `dados/.chave-backup`. **Guarde a chave fora do servidor**: sem ela, nenhum backup pode ser restaurado.
- **Fora do servidor:** aponte `BACKUP_DIR` para um disco externo ou uma pasta sincronizada com a nuvem. Nesse caso, a chave não deve ficar na mesma pasta.
- `BACKUP=0` desliga o backup automático.

**Restaurar** (com o servidor parado):

```bash
npm run restaurar -- dados/backups/jsb-AAAA-MM-DD_HHMMSS.jsbbak --testar     # só confere
npm run restaurar -- dados/backups/jsb-AAAA-MM-DD_HHMMSS.jsbbak --confirmar  # restaura
```

O banco atual não é apagado: vira `jsb.db.antes-da-restauracao-...` na mesma pasta.

## Estrutura

```
server.js              ponto de entrada
src/db.js              esquema SQLite (tabelas, índices, triggers)
src/agenda.js          regras de agenda e status
src/prontuario.js      acesso, versões e log do prontuário
src/financeiro.js      cobranças, pagamentos, caixa e repasses
src/convenios.js       guias, autorizações, lotes e glosas
src/documentos.js      receitas, atestados e demais documentos (regras e verificação)
src/pdf.js             geração do PDF dos documentos
src/lembretes.js       lembretes por WhatsApp (envio, agendador e webhook)
src/backup.js          backup criptografado, teste, retenção e restauração
scripts/               restauração de backup pela linha de comando
src/tiss/              gerador do XML TISS e tabela de glosas
src/auth.js            login, sessão, perfis, CSRF
src/rotas/             rotas HTTP por área
src/seed.js            dados de demonstração fictícios
views/                 telas (EJS)
public/                CSS, JS e ícone
test/                  testes de ponta a ponta
```

Tabelas: `usuario`, `paciente`, `profissional`, `especialidade`, `profissional_especialidade`,
`horario_atendimento`, `consulta`, `prontuario`, `modelo_ficha`, `campo_ficha`, `resposta_ficha`, `log_acesso`
(e a auxiliar `sessao`, para sessões de login).

## Criar o primeiro administrador em produção

```bash
SEED_DEMO=0 node -e "const {abrir}=require('./src/db');const {hashSenha}=require('./src/auth');abrir(process.env.DB_FILE||'dados/jsb.db').prepare(\"INSERT INTO usuario (nome,email,senha_hash,perfil) VALUES (?,?,?,'admin')\").run('Administrador','SEU_EMAIL',hashSenha('SENHA_FORTE'))"
```

## Próximas etapas

Todas as fases planejadas estão prontas.

## Licença

Distribuído sob a licença MIT. Veja [LICENSE](LICENSE).
