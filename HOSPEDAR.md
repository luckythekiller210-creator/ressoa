# Hospedar o Ressoa online

Com o servidor online, seus amigos entram por um link `https://...` (no navegador ou pelo app de desktop, em **Ressoa → Conectar a outro servidor…**), sem túnel e sem seu PC ligado.

O servidor guarda mensagens, DMs, perfis e fotos na pasta definida em `DATA_DIR` (no Docker, o volume `/data`).

## Opção 0: Seu próprio PC (mais fácil)

No app de desktop, clique no botão **🌐** (ao lado da engrenagem) e em **Gerar link**. O Ressoa baixa o `cloudflared` oficial da Cloudflare na primeira vez e cria um link `https://....trycloudflare.com`. Mande o link para seus amigos.

- Funciona enquanto o Ressoa estiver aberto no seu PC.
- O link muda cada vez que você gera de novo. Para um link fixo, é preciso uma conta grátis na Cloudflare com um domínio (Cloudflare Tunnel com nome).

## Opção 1: VPS com Docker

Funciona em qualquer VPS Linux: Oracle Cloud (tem plano grátis para sempre), Hetzner, DigitalOcean, Contabo, Magalu Cloud etc.

1. Crie a VPS (Ubuntu) e instale o Docker: `curl -fsSL https://get.docker.com | sh`
2. Aponte um domínio para o IP da VPS. Sem domínio, dá pra usar um grátis do [DuckDNS](https://www.duckdns.org).
3. Libere as portas **80** e **443** no firewall da VPS (e 3478 + 49160-49200/udp se for usar TURN).
4. Envie a pasta `ressoa` para a VPS e rode:
   ```bash
   cd ressoa/deploy
   cp .env.exemplo .env   # edite DOMAIN e SERVER_PASSWORD
   docker compose up -d
   ```
5. Pronto: abra `https://SEU-DOMINIO`. O HTTPS é automático (Caddy).

Para chamadas em redes muito fechadas (4G de algumas operadoras, Wi-Fi de empresa), ligue o TURN: preencha `TURN_*` no `.env` e rode `docker compose --profile turn up -d`.

## Opção 2: Render.com (grátis, mais simples, com limites)

1. Coloque o projeto num repositório do GitHub.
2. No [Render](https://render.com): **New → Blueprint** e escolha o repositório (ele lê o `render.yaml`).
3. A senha do servidor é gerada sozinha: veja em **Environment → SERVER_PASSWORD**.

Limites do plano grátis: o servidor "dorme" depois de 15 minutos sem uso (demora uns 30 s para acordar) e o disco é apagado a cada novo deploy ou reinício, então o histórico e as fotos se perdem. Para guardar, use um plano pago com disco em `/data`.

## Opção 3: Node direto

Em qualquer máquina com Node 18+: `npm install && SERVER_PASSWORD=minhasenha npm start`, atrás de um proxy com HTTPS (Caddy, Nginx) ou de um túnel (`cloudflared`).

## Variáveis de ambiente

| Variável | Para quê |
|---|---|
| `PORT` | porta (padrão 3000) |
| `DATA_DIR` | onde salvar dados (padrão `./data`) |
| `SERVER_PASSWORD` | senha para entrar no servidor (vazio = aberto) |
| `TURN_URL`, `TURN_USER`, `TURN_PASS` | servidor TURN |
| `SSL_CERT`, `SSL_KEY` | HTTPS direto, sem proxy |
