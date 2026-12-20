# Vitra

Compartilhe a tela do seu PC com amigos pela internet, com pouco atraso.
O seu PC é o servidor: não existe servidor de terceiros no meio do vídeo.

- **Você (anfitrião):** roda um programa pequeno no PC e escolhe a tela no Chrome ou Edge.
- **Seu amigo:** abre um link no navegador (PC, celular, TV). Não instala nada.

## Jeito fácil: Vitra.exe

1. Baixe o **Vitra.exe** em [Releases](https://github.com/IsmarWolf/wolfs-vitra/releases/latest) e dê dois cliques.
   Não precisa instalar Node nem nada.
2. A página abre no navegador. Clique em **Escolher tela e começar**.
3. Copie o link de **Mande o link** e cole no chat. O amigo clica e já vê a sua tela.

O link é criado na hora por um **túnel da Cloudflare** que sai do seu próprio PC
(`https://….trycloudflare.com`). Não precisa de conta, não precisa abrir porta no
roteador e funciona com CGNAT. Cada pessoa que usa o Vitra tem o seu próprio túnel.
Na primeira vez o Vitra baixa o `cloudflared` (programa oficial da Cloudflare) para
`%LOCALAPPDATA%\Vitra`.

- O link muda cada vez que você abre o Vitra: mande o novo.
- Deixe a janela preta aberta enquanto compartilha. Fechar ela encerra o Vitra.
- Na primeira vez o Windows pode dizer "O Windows protegeu o computador", porque o
  exe não é assinado: clique em **Mais informações → Executar assim mesmo**.
- Sem túnel (só rede local, porta ou UPnP): `Vitra.exe --no-tunnel`.
- Para gerar o exe: `node build/build-exe.js` (Node 25.5+), sai em `dist/Vitra.exe`.

## Chrome, Edge ou Firefox?

Os três compartilham a tela. Diferenças medidas neste PC (1080p com movimento):

| | Chrome / Edge | Firefox |
|---|---|---|
| FPS máximo | 144 (se o monitor tiver) | 60 (limite do encoder do Firefox) |
| Qualidade (bitrate) | até o que você escolher | ~5 Mbps (o Firefox segura sozinho) |
| Codec no "Automático" | H.264 pela placa de vídeo | VP8 (o H.264 do Firefox é lento: 9-11 FPS) |
| Som do PC | vai junto com a tela (marque "Compartilhar áudio do sistema") | o Vitra.exe pega o som do PC sozinho (Windows 10 2004+); sem ele, use uma entrada de áudio ("Mixagem estéreo", cabo virtual ou microfone) |

## Sons que o amigo não ouve (Discord, por exemplo)

Na página de quem compartilha, o cartão **Sons que o amigo não ouve** lista os
programas que estão tocando som agora. Marque o Discord e o seu amigo para de ouvir
a própria voz de volta; o resto do som do PC continua indo. A escolha fica guardada
no `config.json` e vale também para quando o programa abrir depois. Dá para marcar
e desmarcar com a transmissão no ar.

- Funciona no **Windows 10 versão 2004 (2020) ou mais novo**, com o Vitra.exe ou o
  `iniciar.bat` (o servidor roda o `native/vitra-audio.exe`, que usa o recurso do
  Windows de capturar o som "de todos menos um programa"). Não precisa de
  Mixagem estéreo nem de cabo virtual.
- Com programas marcados, o som não vem mais do navegador, vem do Vitra. Por isso
  vale para qualquer tela escolhida, no Chrome, Edge e Firefox.
- **Abas do navegador:** para o Windows, todas as abas de um navegador são o mesmo
  programa. Não dá para ignorar uma aba sozinha: marcar o Chrome tira o som de todas
  as abas dele. Para o Discord, use o aplicativo de desktop. Para esconder uma aba,
  compartilhe só a aba que quer mostrar com "Compartilhar áudio da aba".
- Com 2 ou mais programas marcados, o Vitra captura "só os outros" que estão
  tocando, e um programa que começa a tocar depois entra em até ~3 segundos.

Para recompilar o `vitra-audio.exe` depois de mexer em `native/vitra-audio.cpp`:
`npm run som:compilar` (precisa do MinGW-w64; no Linux `g++-mingw-w64-x86-64`).

**Modo reserva:** só entra quando a conexão direta com um amigo falha 2 vezes seguidas.
A imagem passa pelo seu PC (menos FPS, sem som). Os dois lados veem o motivo, e o amigo
pode tentar a conexão direta de novo pelo botão "Conexão direta".

## Como funciona

```
 Seu PC                                             PC do amigo
 ┌──────────────────────────┐                      ┌──────────────┐
 │ Chrome/Edge (página)     │ ── vídeo WebRTC ──▶  │ navegador    │
 │  captura + codifica      │    direto, P2P       │              │
 │ node server.js           │ ◀── link + sinais ─▶ │              │
 │  página e sinais         │    (porta 8787 TCP)  └──────────────┘
 └──────────────────────────┘
```

- A captura e a compressão do vídeo são feitas pelo próprio Chrome/Edge, que usa a
  placa de vídeo quando pode. Por isso o programa é leve.
- O vídeo vai **direto** do seu PC para cada amigo (WebRTC, criptografado).
- O `server.js` só entrega a página e troca as mensagens de conexão. Não usa
  nenhuma biblioteca externa. Abrir a porta no roteador sozinho (UPnP) é opcional e
  vem **desligado**: ligue em **Qualidade → Ajustes avançados** se quiser.
- **Sem abrir porta nenhuma:** existe o **modo nuvem**, em que a página e os sinais
  ficam num Worker grátis da Cloudflare e o vídeo continua indo direto do seu PC.
  Passo a passo em [cloudflare/LEIA-ME-CLOUDFLARE.md](cloudflare/LEIA-ME-CLOUDFLARE.md).

## Instalar e iniciar (Windows)

1. Instale o **Node.js** (versão LTS) em https://nodejs.org, se ainda não tiver.
2. Extraia o zip numa pasta, por exemplo `C:\Users\voce\compartilhamento-de-tela`.
3. Dê dois cliques em **`iniciar.bat`**.
4. Se o Windows perguntar sobre o Firewall para o Node.js, clique em **Permitir**
   (marque "Redes privadas"; se a sua rede estiver como pública, marque as duas).
5. A página do anfitrião abre sozinha no navegador. Se não abrir, copie o link
   `http://localhost:8787/host#h=...` que aparece na janela preta.
6. Clique em **Escolher tela e começar** e escolha a tela inteira, uma janela ou uma aba.
   Para mandar som, marque "Compartilhar o som do PC" em **Qualidade → Ajustes avançados**
   **antes**, e depois marque "Compartilhar áudio do sistema" na janela do Chrome/Edge.

Deixe a janela preta e a aba do anfitrião abertas enquanto compartilha. A aba pode
ficar em segundo plano.

## Convidar um amigo pela internet

Na página do anfitrião, copie o link em **Mande o link** e mande para o seu amigo
(WhatsApp, Discord...). Ele abre, clica em **Entrar** e pronto. Quando ele entra,
aparece um aviso embaixo da página e o nome dele em "Quem está assistindo".

O link tem uma chave que muda toda vez que você inicia o programa. Link antigo
não funciona mais.

### Se o link não abrir para o seu amigo

O link só funciona se o roteador deixar a conexão chegar no seu PC.

1. **Teste você mesmo pelo celular no 4G/5G** (Wi-Fi desligado). Dentro da sua
   casa, muitos roteadores não abrem o próprio IP público, então o teste no Wi-Fi
   não vale.
2. **Abrir a porta:** ligue o UPnP em Ajustes avançados ou, se a página disser que
   o roteador não respondeu, entre no roteador e crie um redirecionamento de porta: **TCP 8787 → IP do seu PC, porta 8787**.
   (O IP do PC aparece em "Na mesma casa (mesmo Wi-Fi)".)
3. **CGNAT:** se a página avisar CGNAT, a sua operadora não deixa abrir portas.
   Use o **código de convite** (abaixo). Também dá para pedir à operadora um IP
   público (algumas chamam de "IP fixo" ou "sair do CGNAT").

### Código de convite (sem abrir porta)

Funciona mesmo com CGNAT, porque não precisa que ninguém "entre" no seu PC:

1. Na página do anfitrião, abra "A porta não abre? Usar código de convite".
2. Mande para o amigo o arquivo **assistir.html** (link nessa mesma seção). Só uma vez.
3. Clique em **Criar convite** e mande o código `TELA1-...` para ele.
4. Ele abre o `assistir.html`, cola o código e clica em **Gerar resposta**.
5. Ele te manda o código `RESP1-...`. Cole em "Resposta do amigo" e clique em **Conectar**.

Um código serve para uma pessoa e uma conexão. Para outra pessoa, crie outro.

## Mesma casa (celular, TV, outro PC)

Use o link de "Mesma casa (rede local)" na página do anfitrião. Ele não precisa
de porta aberta.

## Ajustes

Todos podem mudar durante a transmissão. Os que valem na hora: FPS, resolução,
qualidade e prioridade. Codec reconecta todo mundo em 1–2 segundos. Som e cursor
valem quando você escolhe a tela de novo ("Trocar tela ou janela").

| Ajuste | O que faz |
| --- | --- |
| Predefinições | Jogos (60 FPS, fluidez), Texto e código (nitidez), Filmes (com som), Internet fraca |
| FPS | 5 a 144 quadros por segundo |
| Resolução máxima | Original, 4K, 1440p, 1080p, 720p, 540p, 360p |
| Qualidade (bitrate) | 0 = automático, ou até 30 Mbps. A página mostra quanto de upload precisa |
| Prioridade | Fluidez (mantém FPS), Nitidez (mantém resolução), Equilíbrio |
| Codec | Automático, H.264 (leve, usa a placa de vídeo), VP8, VP9 (bom para texto), AV1 |
| Cursor | Sempre, só quando mexe, esconder (o suporte depende do navegador) |
| Som | Som do PC (Chrome/Edge no Windows, ao compartilhar a tela inteira ou uma aba) |

Lembre: cada amigo recebe uma cópia do vídeo. Com 3 amigos a 6 Mbps, você precisa
de uns 18 Mbps de **upload**.

## Atraso

O vídeo não passa pelo servidor, então o atraso é basicamente:
captura + codificação (~1 quadro) + metade do ping + buffer do navegador + decodificação.
Na rede local isso costuma ficar abaixo de 100 ms; pela internet, some o ping
(ex.: São Paulo ↔ outra capital, 20–40 ms). O visualizador pede ao navegador o
menor buffer possível.

No canto de cima da tela do amigo aparece o atraso estimado, em verde (até 120 ms),
amarelo (até 250 ms) ou vermelho. Apertando **S** (ou no botão Estatísticas) ele vê
FPS, Mbps, ping, buffer, decodificação e se a conexão é direta. Você vê o resumo de
cada amigo na lista "Quem está assistindo".

## Telas

**Anfitrião (seu PC):** antes de começar, um painel grande com um botão só. Depois,
a prévia com o selo AO VIVO, o link para copiar, a situação da sua rede (porta aberta,
CGNAT etc.) e a lista de quem assiste. Em **Qualidade** você escolhe uma predefinição
(Jogos, Texto e código, Filmes e vídeos, Internet fraca) e vê quanto do seu upload
ela usa; o resto fica em **Ajustes avançados**. Avisos aparecem embaixo da página, sem
janelas de alerta.

**Amigo (PC ou celular):** a imagem ocupa a tela toda, com uma barra de controles
embaixo que some sozinha. No celular, um toque mostra ou esconde a barra e dois
toques entram em tela cheia (e o celular gira para deitado). A tela do celular não
apaga enquanto a imagem está passando. Atalhos no PC: **F** tela cheia, **S**
estatísticas, **M** som, **Esc** fecha as estatísticas.

## Modo reserva

Se a conexão direta não funcionar em 12 segundos (redes muito restritas), o
amigo passa a receber imagens JPEG pelo seu PC, pela mesma porta 8787. Funciona
em quase qualquer rede, mas usa mais internet, tem menos FPS e não tem som.
Ajuste em "Modo reserva" na página do anfitrião. O amigo pode tentar a conexão
direta de novo pelo botão **Conexão direta** na barra de controles.

## Segurança

- O link tem uma chave aleatória de 10 caracteres, nova a cada início.
- Depois de 8 tentativas com chave errada, aquele IP fica bloqueado por 10 minutos.
- No máximo 4 pessoas por padrão (`--max-viewers`). Você pode remover alguém pela lista.
- A página do anfitrião e as informações só abrem no próprio PC, com uma segunda
  chave. Ninguém de fora consegue virar anfitrião.
- O vídeo e o som são criptografados pelo WebRTC. A página e as mensagens de
  conexão usam `http://` simples (sem cadeado). Quem estiver no caminho da rede
  poderia ver o link com a chave, mas não o vídeo de uma conexão direta. O modo
  reserva **não** é criptografado.
- Quando você fecha o programa (Ctrl+C ou fechando a janela), ele tenta fechar a
  porta no roteador.

## Serviços de terceiros

Só um, e opcional: um servidor **STUN** (padrão: `stun.l.google.com:19302`, do Google).
Ele só informa ao seu PC e ao do amigo qual é o IP público de cada um, para a
conexão direta. Nenhum vídeo passa por ele.

- Trocar: `node server.js --stun stun:outro.servidor:3478` ou edite `config.json`.
- Desligar: `--no-stun` (aí só funciona na rede local ou com porta aberta + modo reserva).
- Redes muito difíceis (os dois lados com NAT restrito, como 4G): dá para
  adicionar um servidor **TURN** seu ou contratado em `iceServers` no `config.json`:

```json
{ "iceServers": [
  { "urls": "stun:stun.l.google.com:19302" },
  { "urls": "turn:seu.servidor:3478", "username": "usuario", "credential": "senha" }
] }
```

Nesse caso o vídeo passa pelo TURN, e as estatísticas mostram "via servidor TURN".

## Opções

Copie `config.exemplo.json` para `config.json` para fixar opções, ou use a linha de comando:

```
node server.js [--port 8787] [--key minhachave] [--max-viewers 4]
               [--upnp] [--no-open] [--stun stun:host:porta] [--no-stun]
```

- `--upnp` (ou `"upnp": true` no config.json) já liga o UPnP ao iniciar.
- TURN para redes muito fechadas: coloque o servidor em `iceServers` do config.json,
  por exemplo `{ "urls": "turn:host:3478", "username": "u", "credential": "s" }`.
- `key` fixa: o link não muda entre inícios (use pelo menos 10 caracteres).
- `iniciar.bat` aceita as mesmas opções: `iniciar.bat --port 9000`.

## Testes

```
npm test
```

58 testes, sem dependências (precisa do Node.js 22 ou mais novo para rodar os testes). O que eles cobrem:

- Servidor: páginas, bloqueio da página do anfitrião para quem é de fora, chave
  errada, bloqueio após tentativas, limite de pessoas, troca de mensagens,
  remoção, avisos quando o anfitrião sai ou para.
- WebSocket próprio: mensagens fragmentadas, ping, mensagens de 2 MB.
- UPnP contra um roteador simulado (abrir porta, ler IP, fechar porta, roteadores
  que só aceitam porta permanente) e STUN contra um servidor simulado.
- Ajustes → parâmetros do Chrome (FPS, bitrate, redução de resolução, codec).
- Códigos de convite (ida e volta, tamanho, códigos quebrados).
- Atraso do modo reserva: o servidor repassa um quadro em ~1,5 ms (mediana) e um
  amigo lento pula quadros em vez de atrasar os outros.
- As páginas reais (anfitrião e amigo) rodando num navegador simulado contra o
  servidor real: link, mudança de FPS e codec ao vivo, modo reserva, código de
  convite, link errado, painel inicial, predefinições, avisos sem janelas de alerta
  e erros mostrados ao lado do campo.
- Sons que o amigo não ouve: nomes de programa aceitos, escolha do modo de captura
  (excluir um programa, "só os outros", som inteiro), troca ao vivo, falhas do
  ajudante, rotas /api/audio só para o anfitrião, e a página marcando o Discord,
  pegando o som do Vitra e voltando para o som do navegador (com um vitra-audio
  falso, porque o de verdade só roda no Windows).

**Não testado de verdade:** o `vitra-audio.exe` no Windows (ele só foi compilado
aqui, sem rodar), captura de tela no Windows, vídeo WebRTC real entre
dois navegadores, UPnP num roteador de verdade, conexão pela internet com CGNAT,
som e a aparência das telas (não havia navegador aqui para tirar uma foto delas). O WebRTC nos testes é simulado, então o primeiro teste real vai ser no seu PC.
