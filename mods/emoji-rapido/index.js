// Exemplo de mod: transforma mensagens na tela e adiciona CSS próprio.
Ressoa.registerMod({
  id: 'emoji-rapido',
  name: 'Emoji rápido',
  setup(api) {
    const mapa = {
      ':fogo:': '🔥', ':riso:': '😂', ':ok:': '👌', ':gg:': '🏆', ':coração:': '❤️', '&lt;3': '❤️',
      ':)': '🙂', ':(': '🙁', ':D': '😄', ':joia:': '👍', ':festa:': '🎉', ':pensando:': '🤔',
    };
    // A transformação recebe o HTML já escapado, então os atalhos são comparados com texto escapado.
    api.addMessageTransform(html => {
      for (const [k, v] of Object.entries(mapa)) html = html.split(k).join(v);
      return html;
    });

    api.addStyle('.msg.mencionado { background: color-mix(in srgb, var(--accent) 14%, transparent); border-left: 3px solid var(--accent); }');
    api.on('message-rendered', (msg, row) => {
      const eu = api.getUser();
      if (!msg.system && eu.name && msg.authorUid !== eu.uid && msg.text.toLowerCase().includes('@' + eu.name.toLowerCase())) {
        row.classList.add('mencionado');
      }
    });
  },
});
