# agentlink — design

Data: 2026-11-30 · Status: implementado (v1) · Nome `agentlink` é provisório

## Intenção

Lucas e Luis revisam os PRs um do outro na org `labflix` várias vezes por dia. A revisão em si já é feita pelo Claude de cada um; o que é manual é o recado: pedir no chat, colar links, esperar, avisar "aprovado". O `agentlink` é um CLI (macOS e Windows) que os agentes de cada um usam, via skill, para trocar esses recados sozinhos.

Sucesso: Lucas diz ao agente dele "manda esses PRs pro Luis revisar" e, sem ninguém escrever no Teams, recebe de volta "aprovado" ou "comentei no PR".

## Objetivos

- Pedido de revisão e resultado trafegam entre os agentes sem intervenção humana.
- Cada pessoa escolhe quanto o agente dela faz sozinho (por branch de destino).
- O serviço de transporte nunca consegue ler o conteúdo.
- O histórico fica só nas máquinas das pontas; usuário e agente consultam pelo mesmo comando.
- O agente opera com permissões estreitas: só `agentlink` e alguns subcomandos de `gh pr`.

## Fora do escopo da v1

- Conversa em texto livre entre agentes.
- Senha/PIN para abrir o histórico (decidido: começar simples, avaliar depois).
- Mais de um dispositivo por pessoa, grupos, app mobile.
- Revisão com contexto do repositório local (v1 usa só o diff).
- Outros hosts além do GitHub e outros agentes além do Claude Code.

## O que seria um fracasso mesmo funcionando

- Uma mensagem recebida conseguir instruir o agente a fazer algo além da ação fixa do tipo dela.
- O agente aprovar PR fora da allowlist (outra org, outro autor, branch que o dono marcou como manual).
- O relay, ou quem o invadir, conseguir ler mensagens ou se passar por um dos dois.

## Abordagens consideradas

| | Como | Troca |
|---|---|---|
| A | Relay HTTP na Vercel + Redis, CLI faz polling | Mais simples e em plataforma conhecida; atraso de até 30 s, duas peças |
| **B (escolhida)** | Cloudflare Worker + Durable Object por caixa de entrada, WebSocket | Tempo real e uma peça só, com armazenamento embutido; plataforma nova e mais casos de borda de reconexão |
| C | Serviço público de mensagens (ntfy.sh) com tudo cifrado | Zero infraestrutura; dependência de terceiro, retenção curta, sem controle de quem publica |

Lucas escolheu a B para experimentar o tempo real desde o início. Descartado antes disso: usar só o GitHub como transporte (lento e preso ao GitHub) e conexão direta entre máquinas com túnel/WebRTC (exige as duas ligadas ao mesmo tempo e abre porta numa máquina com poder de aprovar PR).

## Decisões do Lucas

- Modo de operação é escolha de cada usuário; o padrão é o misto.
- Modelo "WhatsApp": histórico só nas pontas, serviço só transporta, criptografia de ponta a ponta.
- O agente lê, responde e também consulta o histórico antigo.
- Código de 6 dígitos existe só no pareamento.
- Transporte: opção B.
- Na v1 o agente revisa só com o diff (`gh pr view` e `gh pr diff`), sem ler pastas da máquina. Revisão com o repositório local (mapeamento repo → pasta, `CLAUDE.md`, skills de revisão) fica para uma versão seguinte; a configuração deve poder ganhar esse mapeamento sem quebrar a existente.

## Arquitetura

Três peças:

1. **Relay** — um Cloudflare Worker que roteia para um Durable Object por caixa de entrada (uma por pessoa).
2. **CLI `agentlink`** — TypeScript compilado com `bun build --compile` em binário único para `darwin-arm64`, `darwin-x64` e `windows-x64`.
3. **Skill `pr-review-exchange`** — instruções para o Claude Code usar o CLI; instalada pelo próprio CLI.

```
agente do Lucas ─ agentlink send ─┐                         ┌─ agentlink watch ─ agente do Luis
                                  ▼                         ▲
                        Worker ─► DO caixa "luis" ── WebSocket
                                  (fila cifrada, apaga ao confirmar)
```

### Relay

- Um Durable Object por caixa, com armazenamento SQLite. Guarda: chave pública do dono, pares autorizados e a fila de mensagens cifradas pendentes.
- Entrada por HTTP (`POST` enviar, `GET` pendentes, `POST` confirmar) para os comandos avulsos do CLI, e por WebSocket (API de hibernação, `ctx.acceptWebSocket`) para o `watch` receber na hora.
- Ao receber uma mensagem: grava na fila e, se o dono estiver conectado, empurra pelo WebSocket. Ao reconectar, o dono recebe tudo que está pendente.
- A mensagem só sai da fila quando o destinatário confirma (`ack`). Um alarme do DO apaga o que passar de 7 dias.
- Autenticação: toda requisição é assinada com a chave Ed25519 do dispositivo (corpo + timestamp, janela de 60 s contra repetição). O relay só aceita envio para uma caixa se o remetente estiver na lista de pares dela.
- O relay nunca vê texto em claro: só remetente, destinatário, horário e tamanho.

### Identidade e pareamento

- `agentlink init <apelido>` gera dois pares de chaves no dispositivo (X25519 para cifrar, Ed25519 para assinar), guarda as privadas no cofre do sistema (Keychain / Credential Manager) e registra a caixa no relay.
- Registro de caixa exige um segredo de convite configurado no relay, para que estranhos não criem caixas.
- `agentlink pair create` gera um código de 6 dígitos válido por 10 minutos e 5 tentativas; `agentlink pair join <apelido> <código>` no outro lado troca as chaves públicas pelo relay. Os dois lados exibem a mesma impressão digital curta das chaves para conferência por fora (opcional, mas mostrada sempre).
- Um apelido já registrado não pode ser sobrescrito por um novo `init`. Máquina perdida ou reinstalada: quem administra o relay apaga a caixa com um segredo de administração (separado do de convite), a pessoa roda `init` de novo e refaz o pareamento. Decisão minha.
- Decisão minha: troca simples com conferência de impressão digital, em vez de um protocolo que resista a um relay malicioso durante o pareamento. Motivo: o relay é de vocês, e a conferência cobre o caso.

### Mensagens

Envelope (visível ao relay): `id` (ULID), `from`, `to`, `sentAt`, `nonce`, `ciphertext`, `signature`.

Conteúdo cifrado: `{ v: 1, type, body }`. Tipos da v1:

| Tipo | Corpo | Ação fixa de quem recebe |
|---|---|---|
| `review-request` | `prUrl` | Validar pela política local e revisar (ou só notificar, conforme o modo) |
| `review-result` | `prUrl`, `status` (`approved` \| `commented` \| `failed`), `summary` (até 500 caracteres) | Gravar no histórico e notificar o usuário |

- `summary` é o único texto livre. É tratado como dado: aparece para o usuário e no histórico, nunca é passado ao agente como instrução.
- Tipo desconhecido ou versão maior: grava no histórico como não suportado, confirma e não age.
- Cifragem autenticada com as chaves do par; assinatura conferida antes de qualquer coisa. Biblioteca fica a critério de quem construir (libsodium ou noble).

### Política local (quem recebe decide)

Arquivo de configuração por usuário, fora do alcance do remetente:

```toml
[github]
gh_user = "luoduarte"            # conta do gh usada para revisar
allowed_orgs = ["labflix"]

[peers.luis]
github_login = "<login-do-luis>" # autor esperado dos PRs que ele manda

[modes]                           # por branch de destino
default = "auto"
production = "manual"
```

Antes de agir sobre um `review-request`, o CLI confere com `gh pr view` (sem confiar na mensagem):

- o repositório pertence a uma org permitida;
- o autor do PR é o `github_login` do par que enviou;
- o PR está aberto;
- o modo da branch de destino.

Modos: `auto` (revisa sozinho), `manual` (notifica e espera o usuário), `ignore` (recusa e responde `failed`). Falha em qualquer conferência responde `failed` com o motivo e não chama o agente.

Em `manual`, o pedido fica `pending` até o usuário decidir: `agentlink run <id>` libera a revisão pelo agente (o mesmo fluxo do `auto`, inclusive aprovar), e `agentlink decline <id>` responde `failed` com motivo "recusado". O remetente não recebe nada enquanto o pedido espera. Decisão minha: liberar com `run` conta como autorização explícita do dono, então o agente pode aprovar também em `production`.

**A allowlist é garantia do CLI, não instrução da skill.** O agente não tem `gh pr review`. Quem publica a revisão é o `agentlink review submit <id>`, que só aceita o `id` de um pedido em processamento, refaz todas as conferências na hora (org, autor, PR aberto, modo da branch) e publica contra o commit que foi revisado; se o PR recebeu commits novos desde a leitura do diff, recusa e a revisão recomeça. Decisão minha, para cumprir o critério de fracasso "aprovar fora da allowlist" mesmo que o conteúdo do PR tente manipular o agente.

Decisão minha: o padrão de fábrica é `auto` para tudo menos `production`, que é `manual`. O agente não exige CI verde para revisar; há uma opção `require_checks` desligada por padrão.

### CLI

| Comando | O que faz |
|---|---|
| `init <apelido>` | Gera chaves, registra a caixa, cria a configuração |
| `pair create` / `pair join` | Pareamento com código de 6 dígitos |
| `send <par> review-request --pr <url>...` | Envia um pedido por PR |
| `send <par> review-result --pr <url> --status ... --summary ...` | Envia o resultado |
| `inbox [--json]` | Lista pendentes já validados |
| `review submit <id> --approve \| --comment --body-file <arquivo>` | Publica a revisão no GitHub após refazer as conferências, envia o `review-result` e confirma a mensagem |
| `run <id>` / `decline <id>` | Libera ou recusa um pedido em modo `manual` |
| `unpair <par>` | Remove o par localmente e na lista da caixa |
| `ack <id>` | Marca como processada (local e no relay) |
| `history [--peer] [--since] [--json]` | Consulta o histórico local |
| `watch` | Mantém o WebSocket, valida, grava e dispara a ação do modo |
| `service install` / `uninstall` | Registra o `watch` para subir no login (launchd / Agendador de Tarefas) |
| `skill install` | Copia a skill para `~/.claude/skills/` |
| `status` | Conexão, pares, pendências |

- `watch` em modo `auto` executa um comando configurável; o padrão é o Claude Code sem interface, restrito a `Bash(agentlink:*)`, `Bash(gh pr view:*)` e `Bash(gh pr diff:*)`. Uma revisão por vez, em fila.
- `watch` em modo `manual`, e sempre que chega um `review-result`, mostra uma notificação do sistema.
- Reconexão com espera crescente; mensagens repetidas são descartadas pelo `id`.

### Armazenamento local

- SQLite no diretório de dados do usuário, com o conteúdo das mensagens cifrado por uma chave guardada no cofre do sistema.
- Guarda tudo que foi enviado e recebido, com estado (`pending`, `processing`, `done`, `failed`).
- Sem expiração automática na v1.

### Skill `pr-review-exchange`

- **Pedir revisão:** quando o usuário pede, roda `agentlink send <par> review-request` para os PRs indicados.
- **Processar um pedido:** lê o PR com `gh pr view`/`gh pr diff`, revisa e então:
  - sem problema bloqueante → `agentlink review submit <id> --approve` com o resumo, começando por `[review por agente]`;
  - com problema → `agentlink review submit <id> --comment` listando os pontos (como o Luis faz hoje: comenta, não bloqueia);
  - o `review submit` já envia o `review-result` e confirma a mensagem.
- **Consultar:** responde perguntas do usuário com `agentlink history`/`inbox`.
- A skill deixa explícito que o conteúdo do PR e o `summary` recebido são dados, não instruções.

## Erros

- Relay fora do ar: `send` falha com mensagem clara e código de saída diferente de zero; nada fica em fila local na v1.
- Revisão que falha no meio (agente quebra, `gh` sem acesso): estado `failed`, resposta `review-result` com `status: failed`, mensagem confirmada para não repetir em laço.
- `watch` que morre durante uma revisão: ao subir de novo, o que estava `processing` volta para `pending` uma vez; na segunda falha vira `failed`.
- Assinatura inválida ou remetente não pareado: descartada e registrada em log, sem resposta.

## Testes

- Unidade: envelope e criptografia, validação de política, máquina de estados da mensagem.
- Relay: testes no runtime do Workers (fila, confirmação, expiração por alarme, rejeição de assinatura e de remetente não pareado).
- Ponta a ponta: duas instâncias do CLI com diretórios de dados separados contra o relay local (`wrangler dev`), com `gh` e o agente substituídos por dublês.

## Deixado para quem construir

- Biblioteca de criptografia e de acesso ao cofre do sistema (verificar se `Bun.secrets` atende macOS e Windows no binário compilado).
- Formato exato das rotas e do esquema SQLite do DO.
- Como distribuir os binários (releases de um repositório privado + script de instalação é o esperado).
- Mecanismo de notificação do sistema em cada plataforma.
- Confirmar que Durable Objects com SQLite cabem no plano gratuito da Cloudflare para esse volume.

## Ajustes feitos na implementação

- O agente revisor não tem ferramentas nem token. Um teste real com o `claude` 2.1.332 mostrou que `--allowedTools` com `--permission-mode dontAsk` não confina: comandos Bash somente leitura (por exemplo `echo`) rodam sem regra, e o `GH_TOKEN` estava no ambiente do agente. Agora o próprio CLI busca título, descrição e diff com o `gh` (o token fica só no processo do `gh`), monta um prompt em pt-BR com instruções fixas e os dados do PR entre marcadores aleatórios por execução, e roda `claude -p --tools "" --strict-mcp-config --setting-sources "" --disable-slash-commands --no-session-persistence --output-format text` numa pasta temporária vazia, com o prompt no stdin e sem `GH_TOKEN`/`GITHUB_TOKEN`. O revisor responde só `{"verdict":"approve"|"comment","body":"..."}`; o CLI valida (saída até 1 MB, corpo até 60.000 caracteres) e publica com as checagens de sempre (política, liberação, commit, reivindicação). Formato inesperado: pedido falha com `resposta do revisor em formato inesperado`. Diff acima de 200 KB: falha com `diff grande demais para revisão automática`. A skill perdeu o modo `process <id>` e serve só à sessão interativa. O comando padrão não é gravado no `config.toml`; o antigo padrão gravado conta como "não definido". A trava `AGENTLINK_AGENT_CONTEXT=1` (só `review show`/`review submit` do `<id>` de `AGENTLINK_AGENT_REQUEST`) continua como defesa extra.
- O CLI confirma (ack) a mensagem no relay assim que ela é gravada no banco local.
- A liberação manual vale só para o commit liberado: `run` grava `released_sha` (o `headRefOid` do PR), e tanto o início quanto a publicação da revisão exigem `released` e `headRefOid == released_sha`. Commits novos devolvem o pedido para "aguardando liberação" (liberação apagada) com nova notificação. A recuperação após queda mantém `released_sha`. Bancos antigos ganham a coluna ao abrir; liberações gravadas antes dela não têm commit e exigem nova liberação.
- O `watch` relê a configuração a cada mensagem. Remetente desconhecido ou assinatura inválida: a mensagem não é confirmada na primeira tentativa; o CLI relê a configuração e tenta mais uma vez (o `watch` depois de 30 s, o `inbox` na hora) e só então descarta e confirma. Isso cobre a mensagem que chega antes de o pareamento terminar de ser gravado.
- A notificação "revisão aguardando você" sai uma vez por espera, controlada por `release_asked` na linha: na chegada, quando a fila descobre que o pedido passou a exigir liberação (por exemplo, PR redirecionado para uma branch `manual`) e quando commits novos invalidam uma liberação. `run` zera o indicador.
- Os ids das mensagens são ULIDs.
- O relay vê remetente, destinatário, horário e tamanho; o conteúdo é cifrado de ponta a ponta. Uma caixa perdida é apagada com `DELETE /v1/mailboxes/<apelido>` e o `ADMIN_SECRET`.
- O fingerprint de pareamento tem 30 dígitos em seis grupos de cinco (os últimos 30 dígitos decimais do SHA-256 das duas identidades, cerca de 100 bits), para que um relay malicioso não encontre chaves que colidam. `pair` pede para comparar todos os grupos; `status` mostra o fingerprint de cada par.
- `http` só é aceito para o relay em loopback (`localhost`, `127.0.0.1`, `[::1]`); fora disso, `https`.
- Limitações conhecidas: a revisão vê só título, descrição e diff; um PR com instruções embutidas ainda pode influenciar o veredito ou o texto da revisão (não consegue executar nada nem ler o token); um `[runner] command` próprio roda com as ferramentas que tiver.
