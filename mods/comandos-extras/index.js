// Exemplo de mod: comandos de chat e botão na barra superior.
Ressoa.registerMod({
  id: 'comandos-extras',
  name: 'Comandos extras',
  setup(api) {
    api.addCommand('shrug', 'envia ¯\\_(ツ)_/¯ junto do texto', args => `${args} ¯\\_(ツ)_/¯`.trim());
    api.addCommand('dado', 'rola um dado (ex.: /dado 20)', args => {
      const lados = Math.max(2, parseInt(args) || 6);
      return `🎲 rolou um d${lados}: **${1 + Math.floor(Math.random() * lados)}**`;
    });
    api.addCommand('moeda', 'cara ou coroa', () => `🪙 deu **${Math.random() < .5 ? 'cara' : 'coroa'}**`);
    api.addCommand('limpar', 'limpa a tela (só para você)', () => { document.getElementById('messages').innerHTML = ''; });

    api.addToolbarButton({
      label: '🎨', title: 'Tema aleatório',
      onClick() {
        const outros = Ressoa.themes.filter(t => t.id !== Ressoa.currentTheme?.id);
        if (outros.length) api.setTheme(outros[Math.floor(Math.random() * outros.length)].id);
      },
    });

    api.on('ready', user => api.notify(`Olá, ${user.name}! Digite /ajuda para ver os comandos.`));
  },
});
