# Modo nuvem (Cloudflare): compartilhar sem abrir porta

No modo normal, o seu amigo se conecta no seu PC, e para isso a porta 8787 precisa
estar aberta no roteador. No **modo nuvem**:

- a página e a troca de mensagens de conexão ficam num **Worker da Cloudflare** (grátis);
- o **vídeo continua indo direto do seu PC** para o amigo (WebRTC, criptografado).
  A Cloudflare só apresenta um ao outro;
- não precisa abrir porta nem ligar UPnP, e funciona com CGNAT na maioria das casas.

O modo normal (`iniciar.bat`) continua funcionando igual. Você escolhe qual usar.

## O que você precisa

- O **Node.js** já instalado (o mesmo do modo normal).
- Uma **conta grátis na Cloudflare**: https://dash.cloudflare.com/sign-up
  Não precisa de domínio nem de cartão.

## Publicar (uma vez só)

1. Abra o **Prompt de Comando** na pasta do programa
   (na pasta, clique na barra de endereço, digite `cmd` e aperte Enter).
2. Entre na sua conta Cloudflare:
   ```
   npx wrangler login
   ```
   Abre o navegador. Clique em **Allow** (Permitir). Na primeira vez o `npx`
   pergunta se pode baixar o wrangler: digite `y`.
3. Publique:
   ```
   npm run nuvem:publicar
   ```
   Se pedir para escolher um subdomínio `workers.dev`, escreva um nome seu
   (por exemplo `joao-tela`). No fim aparece o endereço, algo como
   `https://compartilhamento-de-tela.joao-tela.workers.dev`.

Pronto. Guarde esse endereço.

## Usar

1. No seu PC, abra no **Chrome ou Edge**: `https://SEU-ENDERECO.workers.dev/host`
   (não precisa rodar o `iniciar.bat`).
2. Clique em **Escolher tela e começar**.
3. Copie o link de **Mande o link** e mande para o amigo. Ele abre e clica em **Entrar**.

O link do amigo **não muda** quando você recarrega a página, porque fica guardado
nesse navegador. Deixe a aba aberta enquanto compartilha.

Dica: salve `https://SEU-ENDERECO.workers.dev/host` nos favoritos. Não mande esse
endereço com o `#h=...` do final para ninguém: é a sua chave de anfitrião.

## Se não conectar: TURN (opcional)

Em algumas redes (empresa, faculdade, alguns 4G) a conexão direta não passa. Aí é
preciso um **TURN**, um servidor que repassa o vídeo. A Cloudflare tem um, com
**1.000 GB grátis por mês**:

1. No painel da Cloudflare, vá em **Realtime → TURN Server** e clique em **Create**.
2. Copie o **Turn Token ID** e o **API Token**.
3. No Prompt de Comando, dentro da pasta `cloudflare`:
   ```
   cd cloudflare
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_KEY_API_TOKEN
   ```
   Cole cada valor quando pedir. Não precisa publicar de novo.

Usa outro TURN? Em `wrangler.toml`, tire o `#` da linha `ICE_SERVERS = ...`,
coloque os seus dados e rode `npm run nuvem:publicar` de novo.

Com TURN, o vídeo passa pelo servidor TURN só quando a conexão direta falha. As
estatísticas mostram "via servidor TURN" quando isso acontece.

## Testar no próprio PC antes de publicar (opcional)

```
npm run nuvem:testar
```
Abre em `http://localhost:8790`. Para o modo nuvem funcionar nesse teste, abra pelo
IP da rede (por exemplo `http://192.168.0.10:8790/host`), não por `localhost`.

## Limites e custos

- Plano grátis da Cloudflare: sobra para uso pessoal (dezenas de sessões por dia).
- No **modo reserva** (imagens em vez de vídeo), as imagens passam pela Cloudflare e
  gastam a cota grátis mais rápido. Use só quando a conexão direta não funcionar mesmo.
- Até 4 pessoas por sala. Para mudar, altere `MAX_VIEWERS` em `wrangler.toml` e publique de novo.

## Tirar do ar

```
cd cloudflare
npx wrangler delete
```
