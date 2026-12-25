// Pequenos comportamentos de interface (sem dependências).
document.addEventListener('DOMContentLoaded', () => {
  // Selects com data-auto enviam o formulário ao mudar.
  document.querySelectorAll('select[data-auto]').forEach((s) => s.addEventListener('change', () => s.form.submit()));

  // Botões com data-confirma pedem confirmação antes de enviar.
  document.querySelectorAll('[data-confirma]').forEach((b) => b.addEventListener('click', (e) => {
    if (!window.confirm(b.dataset.confirma)) e.preventDefault();
  }));

  // Troca de unidade no menu lateral.
  document.querySelectorAll('select[data-envia-ao-mudar]').forEach((s) => s.addEventListener('change', () => s.form.submit()));

  // Vínculo com profissional só aparece para o perfil "profissional".
  const perfil = document.getElementById('perfil');
  const vinc = document.getElementById('vinculo-prof');
  const unRec = document.getElementById('unidades-recepcao');
  if (perfil && unRec) {
    const verUn = () => { unRec.hidden = perfil.value !== 'recepcao'; };
    perfil.addEventListener('change', verUn);
    verUn();
  }
  if (perfil && vinc) {
    const ver = () => { vinc.hidden = perfil.value !== 'profissional'; };
    perfil.addEventListener('change', ver);
    ver();
  }

  // Campo de opções só para o tipo "lista de opções".
  document.querySelectorAll('select[data-tipo-campo]').forEach((s) => {
    const alvo = s.form.querySelector('.opcoes-campo');
    if (!alvo) return;
    const ver = () => { alvo.hidden = s.value !== 'selecao'; };
    s.addEventListener('change', ver);
    ver();
  });

  // Filtro rápido do select de pacientes na agenda.
  const busca = document.getElementById('busca-paciente');
  const sel = document.getElementById('paciente_id');
  if (busca && sel) {
    const todas = Array.from(sel.options).map((o) => ({ v: o.value, t: o.text, s: o.selected }));
    busca.addEventListener('input', () => {
      const q = busca.value.trim().toLowerCase();
      const atual = sel.value;
      sel.innerHTML = '';
      for (const o of todas) {
        if (!o.v || o.t.toLowerCase().includes(q)) {
          const op = new Option(o.t, o.v, false, o.v === atual);
          sel.add(op);
        }
      }
      if (q && sel.options.length === 2) sel.selectedIndex = 1;
    });
  }

  // Agendamento: campos de convênio x particular conforme o tipo de atendimento.
  document.querySelectorAll('select[data-alterna="convenio"]').forEach((sel) => {
    const form = sel.form;
    const ver = () => {
      const conv = sel.value !== '';
      form.querySelectorAll('.so-convenio').forEach((el) => { el.hidden = !conv; });
      form.querySelectorAll('.so-particular').forEach((el) => { el.hidden = conv; });
    };
    sel.addEventListener('change', ver);
    ver();
  });

  // Receitas: mostrar mais linhas de medicamento e inserir favoritos na primeira linha vazia.
  const itens = document.querySelector('[data-itens]');
  if (itens) {
    const linhas = () => Array.from(itens.querySelectorAll('.item-receita'));
    const vazia = (l) => !l.querySelector('[name="medicamento"]').value && !l.querySelector('[name="posologia"]').value;
    const botao = document.querySelector('[data-add-item]');
    const atualizar = () => { if (botao) botao.hidden = !linhas().some((l) => l.hidden); };
    const mostrarProxima = () => {
      const l = linhas().find((x) => x.hidden);
      if (l) { l.hidden = false; atualizar(); }
      return l;
    };
    if (botao) botao.addEventListener('click', () => { const l = mostrarProxima(); if (l) l.querySelector('input').focus(); });
    const fav = document.querySelector('[data-favoritos]');
    if (fav) {
      fav.addEventListener('change', () => {
        const op = fav.selectedOptions[0];
        if (!op || !op.dataset.m) return;
        const l = linhas().find((x) => !x.hidden && vazia(x)) || mostrarProxima();
        if (l) {
          l.querySelector('[name="medicamento"]').value = op.dataset.m;
          l.querySelector('[name="posologia"]').value = op.dataset.p;
          l.querySelector('[name="quantidade"]').value = op.dataset.q || '';
        }
        fav.selectedIndex = 0;
      });
    }
    atualizar();
  }
});
