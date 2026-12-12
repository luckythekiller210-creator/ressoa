# Ressoa

App de conversa com **canais de texto**, **mensagens diretas (DM)**, **salas de voz**, **chamadas privadas** e **compartilhamento de tela**, com **foto ou GIF de perfil**, **supressão de ruído**, **temas (skins)** e **mods** plugáveis.

Versões prontas: `Ressoa-Setup.exe` (instalador do app para Windows), `Ressoa-Desktop-Windows.zip` (o mesmo app sem instalar) e `Ressoa-Windows.zip` (servidor que abre no navegador). Para colocar online, veja [HOSPEDAR.md](HOSPEDAR.md). O código do app de desktop fica em `desktop/`.

## Como rodar

Precisa do [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
cd ressoa
npm install
npm start
```

Abra **http://localhost:3000** no navegador (Chrome, Edge ou Firefox). Para testar sozinho, abra duas abas ou uma aba anônima.

### Usar com amigos

O navegador só libera microfone e captura de tela em `localhost` ou em **HTTPS**. Então, para outras pessoas entrarem:

- **Mais fácil:** rode um túnel HTTPS, por exemplo `npx cloudflared tunnel --url http://localhost:3000` (ou ngrok), e mande o link `https://...` gerado.
- **Com certificado próprio:** `SSL_CERT=cert.pem SSL_KEY=key.pem npm start`.
- Outra porta: `PORT=8080 npm start`.

A voz e a tela vão direto entre os participantes (WebRTC P2P). Em redes muito restritas pode ser preciso um servidor TURN; dá pra configurar no topo de `public/voice.js`. A malha P2P funciona bem para grupos pequenos (até uns 6 a 8 por sala).

## Como usar

**Início e servidores:** na coluna da esquerda, o primeiro botão é o **Início** (suas DMs e a página Pessoas). Abaixo ficam os **servidores**. O botão **＋** cria um servidor novo ou entra em um com **código de convite**. O dono do servidor cria, renomeia e apaga canais, troca nome, cor e ícone, gera um novo convite, passa a posse ou apaga o servidor (menu ▾ no nome do servidor). Todo mundo entra automaticamente no servidor principal "Ressoa".

**Transmissões:** quem está compartilhando a tela aparece com **AO VIVO** na sala de voz. Clique no AO VIVO (ou na pessoa) para assistir. Dá para **Ocultar** a transmissão e voltar depois clicando de novo na sala ou em "📺 Ver transmissão".


- Clique num canal `#` para conversar. Aceita `**negrito**`, `*itálico*`, `` `código` `` e links.
- Clique numa sala 🔊 para entrar na voz. Embaixo aparecem os botões: microfone, ensurdecer, **compartilhar tela** e sair.
- Clique numa tela compartilhada para ampliar; o botão ⛶ coloca em tela cheia.
- Clique em alguém na lista de membros (ou na foto numa mensagem) para abrir uma **DM**. Na DM, o botão **📞 Ligar** faz uma chamada privada, e dá pra compartilhar a tela nela também.
- Clique em alguém dentro de uma sala de voz para ajustar o **volume daquela pessoa**.
- ⚙️ abre as configurações:
  - **Perfil**: nome, cor e foto (PNG, JPG, WEBP ou GIF animado até 4 MB).
  - **Aparência**: temas e skins.
  - **Mods**: liga e desliga mods.
  - **Áudio**: microfone, saída, volumes, supressão de ruído (Forte com IA RNNoise, Padrão do navegador ou Desligada), cancelamento de eco, ganho automático, sensibilidade com medidor e teste "ouvir meu microfone".
- Digite `/ajuda` para ver os comandos.

## Contas e dados salvos

Cada pessoa cria uma conta com **usuário e senha** (senha guardada com hash scrypt). Tudo fica salvo no servidor e volta em qualquer aparelho: foto ou GIF de perfil, nome, cor, **bio**, mensagens dos canais, **DMs**, o que já foi lido e as preferências (tema, skins, mods e áudio).

- Os dados ficam em `data/ressoa.db` (SQLite) e as fotos em `data/avatars/`. No app de desktop: menu **Ressoa → Abrir pasta de dados**.
- O servidor faz **backup automático** por dia em `data/backups/` (guarda os 7 últimos).
- Em ⚙️ → Perfil dá pra trocar a senha (desconecta os outros aparelhos), **baixar seus dados** em JSON e sair da conta.
- Contas da versão anterior são importadas sozinhas; na primeira vez o app pede para criar usuário e senha.

## Temas (skins)

Cada tema é um JSON em `themes/` (aparece para todo mundo) ou importado em ⚙️ → Aparência (fica só no seu navegador).

```json
{
  "id": "meu-tema",
  "name": "Meu Tema",
  "author": "Você",
  "version": "1.0.0",
  "vars": {
    "--bg-app": "#101010", "--bg-sidebar": "#181818", "--bg-chat": "#202020",
    "--bg-input": "#2a2a2a", "--bg-hover": "#303030", "--bg-active": "#3a3a3a",
    "--text": "#ffffff", "--text-muted": "#999999",
    "--accent": "#ff8800", "--accent-2": "#00ccff", "--accent-text": "#000000",
    "--danger": "#ff4455", "--success": "#44dd88", "--border": "#333333",
    "--radius": "10px", "--font": "system-ui, sans-serif"
  },
  "css": ".brand span { letter-spacing: 3px; }"
}
```

`css` é opcional e permite mudar qualquer coisa da interface (veja `themes/neon.json`). Em ⚙️ dá pra ajustar as cores e **exportar** o resultado como uma nova skin.

## Mods

Cada mod é uma pasta em `mods/` com um `mod.json` e um script:

```
mods/meu-mod/mod.json   { "id": "meu-mod", "name": "Meu mod", "version": "1.0.0", "description": "...", "main": "index.js" }
mods/meu-mod/index.js
```

```js
Ressoa.registerMod({
  id: 'meu-mod',
  name: 'Meu mod',
  setup(api) {
    api.addCommand('oi', 'manda um oi', args => `Oi ${args}!`);        // /oi fulano
    api.addMessageTransform((html, msg) => html.replace('kkk', '😂'));  // muda como as mensagens aparecem
    api.addStyle('.msg-author { text-decoration: underline; }');       // CSS próprio
    api.addToolbarButton({ label: '⭐', title: 'Exemplo', onClick: () => api.notify('clicou!') });
    api.on('message', msg => console.log('nova mensagem', msg));
  },
});
```

**API disponível:** `on(evento, fn)`, `addCommand(nome, descrição, fn)`, `addMessageTransform(fn)`, `addStyle(css)`, `addToolbarButton({label, title, onClick})`, `registerTheme(manifesto)`, `setTheme(id)`, `sendMessage(texto)`, `notify(texto)`, `getUser()`, `getChannel()`.

**Eventos:** `ready`, `message`, `message-rendered` (msg, elemento), `channel`, `presence`, `voice-join`, `voice-leave`, `theme`.

Os mods podem ser ligados e desligados em ⚙️ → Mods. Exemplos incluídos: `comandos-extras` (/dado, /moeda, /shrug, /limpar, botão 🎨) e `emoji-rapido` (:fogo: → 🔥, destaque de @menções).

> Mods rodam com acesso total à página. Instale só mods em que você confia.

## Estrutura

```
server.js        servidor HTTP + WebSocket (chat, presença, sinalização WebRTC)
public/          interface (index.html, style.css, app.js, voice.js, theming.js)
themes/          skins em JSON
mods/            mods
data/            mensagens, DMs, perfis e fotos (criado automaticamente)
desktop/         app de desktop (Electron): npm install && npm run dist:win (gera o .zip e o instalador; precisa do makensis)
deploy/          docker-compose com HTTPS automático e TURN opcional
```

Para mudar os canais, edite a lista `channels` no topo de `server.js`.

## Créditos

Supressão de ruído forte: [RNNoise](https://github.com/xiph/rnnoise) via [@sapphi-red/web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor) (licenças em `public/vendor/nsup/`).
