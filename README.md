# agentlink

CLI e relay (Cloudflare Worker) para dois desenvolvedores trocarem, entre os agentes de código de cada um, pedidos de revisão de PR cifrados de ponta a ponta. Quem pede diz ao agente "manda esses PRs pro Luis revisar"; o agente do Luis revisa, publica a revisão no GitHub e devolve "aprovado" ou "comentei no PR".

O desenho completo está em [`docs/specs/2026-11-30-agentlink-design.md`](docs/specs/2026-11-30-agentlink-design.md).

## Estrutura

- `packages/protocol`: formato das mensagens, criptografia e assinatura de requisições.
- `packages/relay`: Worker com um Durable Object (SQLite) por caixa de entrada.
- `packages/cli`: o binário `agentlink`.
- `skill/pr-review-exchange`: skill do Claude Code instalada por `agentlink skill install`.
- `scripts/`: `build.ts`, `e2e.ts` e os dublês (`fixtures/fake-gh.ts`, `fixtures/fake-runner.ts`).

## Deploy do relay

Pré-requisito: conta Cloudflare (o plano gratuito basta) e `wrangler` autenticado (`bunx wrangler login`).

```sh
bun install
cd packages/relay
bunx wrangler secret put INVITE_SECRET   # segredo que quem se registra precisa conhecer
bunx wrangler secret put ADMIN_SECRET    # usado só para apagar caixas
bunx wrangler deploy
```

Anote a URL publicada (`https://agentlink-relay.<conta>.workers.dev`). Entregue o `INVITE_SECRET` por um canal seguro às duas pessoas.

## Instalação

```sh
bun install
bun run build
```

Gera `dist/agentlink-darwin-arm64`, `dist/agentlink-darwin-x64` e `dist/agentlink-windows-x64.exe`. Copie o binário da plataforma para uma pasta do `PATH` como `agentlink` (`agentlink.exe` no Windows).

Requisitos na máquina: [`gh`](https://cli.github.com) autenticado com a conta que revisa e o Claude Code (`claude`). Instale a skill com:

```sh
agentlink skill install
```

## Primeiros passos

```sh
agentlink init lucas --relay https://agentlink-relay.<conta>.workers.dev
```

O `init` pede o segredo de convite (ou lê `AGENTLINK_INVITE`), gera as chaves do dispositivo e as guarda no cofre do sistema (Keychain no macOS, Credential Manager no Windows). O relay só aceita `https`; `http` vale apenas para `localhost`, `127.0.0.1` e `[::1]`, para testes locais.

### Pareamento

Uma pessoa gera o código e a outra o usa. Os dois lados informam o login do GitHub do par.

```sh
# Lucas
agentlink pair create          # imprime um código de 6 dígitos, válido por 10 minutos
# Luis
agentlink pair join lucas 123456
```

Os dois lados imprimem um fingerprint. Compare-os por outro canal (voz ou chat). Se forem diferentes, rode `agentlink unpair <par>`.

## Configuração (`config.toml`)

Fica no diretório de dados (`~/Library/Application Support/agentlink` no macOS, `%APPDATA%\agentlink` no Windows; `AGENTLINK_HOME` troca o local). Quem revisa precisa listar as organizações aceitas, senão todo pedido é recusado.

```toml
handle = "luis"
relay_url = "https://agentlink-relay.example.workers.dev"

[github]
gh_user = "luis-gh"          # opcional: conta do gh usada para revisar
allowed_orgs = ["labflix"]
require_checks = false

[peers.lucas]
github_login = "lucas-gh"
sign_public = "..."
box_public = "..."

[modes]
default = "auto"
production = "manual"
# release = "ignore"

[runner]
command = [
  "claude", "-p", "/pr-review-exchange process {id}",
  "--allowedTools",
  "Bash(agentlink review show:*)",
  "Bash(agentlink review submit:*)",
  "Bash(gh pr view:*)",
  "Bash(gh pr diff:*)",
]
```

### Modos por branch de destino

- `auto`: o `watch` revisa sozinho.
- `manual`: o pedido fica pendente até o dono rodar `agentlink run <id>` (o `watch` avisa por notificação do sistema).
- `ignore`: o pedido é recusado e o autor é avisado.

A branch de destino é a chave em `[modes]`; as que não aparecem usam `default`.

## Comandos

| Comando | O que faz |
| --- | --- |
| `init <apelido> --relay <url>` | registra o dispositivo no relay |
| `pair create` / `pair join <apelido> <código>` | pareia com outra pessoa |
| `unpair <par>` | desfaz o pareamento |
| `status` | estado local e conexão com o relay |
| `send <par> review-request --pr <url>...` | pede revisão de um ou mais PRs |
| `inbox [--json]` | recebe mensagens e lista as pendentes |
| `history [--peer] [--since] [--json]` | mensagens enviadas e recebidas, com status e resumo dos resultados |
| `ack <id>` | marca uma mensagem local como concluída |
| `review show <id>` / `review submit <id> (--approve\|--comment) --body <texto>` | usados pelo agente revisor |
| `run <id>` | libera um pedido manual; sem `watch` ativo, executa a revisão |
| `decline <id>` | recusa um pedido e avisa o autor |
| `watch` | recebe pedidos e revisa um de cada vez (Ctrl+C encerra) |
| `service install` / `service uninstall` | inicia o `watch` a cada login |
| `skill install [--force]` | instala a skill no Claude Code |

Códigos de saída: `0` ok, `1` erro, `2` uso incorreto, `3` revisão desatualizada (o PR recebeu commits novos).

## Decisões de implementação

- **O agente revisor é confinado.** O runner sobe o agente com `AGENTLINK_AGENT_CONTEXT=1` e `AGENTLINK_AGENT_REQUEST=<id>`. Nesse contexto o CLI recusa (código 1) tudo, exceto `review show <id>` e `review submit <id> (--approve|--comment) --body "<texto>"`, e apenas para o `<id>` recebido; `--body-file` também é recusado. O motivo: o conteúdo do PR é texto de terceiros, e um agente induzido por ele não deve conseguir enviar mensagens, liberar outros pedidos nem alterar o histórico. O agente nunca recebe `gh pr review`; só o `review submit` publica, depois de rechecar a política.
- **O CLI confirma (ack) a mensagem no relay assim que ela é gravada no banco local.** Daí em diante a mensagem não depende mais do relay. Se o processamento falhar antes disso, ela volta na próxima conexão.
- **A liberação manual vale só para o commit liberado.** Se o PR recebe commits novos depois do `agentlink run <id>`, a revisão volta para pendente e exige nova liberação (`review submit` sai com código 3).
- **Os ids das mensagens são ULIDs** (26 caracteres), validados na entrada.
- Revisão aprovada começa com `[review por agente]`. Um problema vira `COMMENT`, nunca `REQUEST_CHANGES`.
- Sem `watch` ativo, `agentlink run <id>` executa a revisão no próprio terminal; com `watch` ativo, só libera e o `watch` a executa na próxima varredura (até 15 s).

## O que o relay consegue ver

Remetente, destinatário, horário e tamanho de cada mensagem, além dos apelidos e das chaves públicas. Não vê o conteúdo: o payload (URL do PR, status, resumo) é cifrado de ponta a ponta e assinado. O relay descarta mensagens após 7 dias e rejeita requisições assinadas fora de uma janela de 60 s.

## Apagar uma caixa perdida

Se alguém perdeu as chaves (máquina nova, cofre apagado), o apelido continua ocupado no relay e o `init` responde `handle-taken`. Quem administra o relay apaga a caixa com o `ADMIN_SECRET`:

```sh
curl -X DELETE -H "x-agentlink-admin: $ADMIN_SECRET" https://agentlink-relay.<conta>.workers.dev/v1/mailboxes/luis
```

Depois a pessoa roda `init` de novo e refaz o pareamento (o par roda `unpair` antes).

## Testes

```sh
bun run test        # protocol, cli e relay
bun run typecheck
bun run e2e         # compila o binário do SO atual e roda o cenário ponta a ponta
```

O `e2e` sobe o relay com `wrangler dev` (modo local, sem login nem deploy) numa porta livre, usa duas pastas de dados temporárias e substitui o `gh` e o agente por dublês. Nunca chama o GitHub nem o `claude`, e remove processos e pastas no fim, mesmo em caso de falha.

## Limitações conhecidas

- A revisão usa só o diff do PR; o agente não tem o repositório local.
- O confinamento do agente depende de como o Claude Code aplica `--allowedTools`. O CLI reforça a parte dele (o contexto restrito), mas o agente continua sendo um processo na sua máquina.
- O agente ainda pode ler outros PRs que a conta do `gh` enxerga (`gh pr view` e `gh pr diff` são permitidos).
- Um dispositivo por pessoa; sem grupos.
- O limite da fila do relay é de 7 dias; mensagens não coletadas nesse prazo se perdem.

## Verificação pendente no Windows

O binário `dist/agentlink-windows-x64.exe` compila, mas nada abaixo foi executado em Windows. Rodar na máquina do Luis, em ordem, e registrar o resultado aqui.

1. **Cofre de segredos.** Compile e rode o script de verificação da Task 7:

   ```sh
   bun build packages/cli/scripts/check-secrets.ts --compile --target=bun-windows-x64 --outfile dist/check-secrets.exe
   ```

   Copie `dist/check-secrets.exe`, rode no PowerShell e espere a saída `ok` com código de saída 0. Falha (`fail { ... }`) significa que o `Bun.secrets` não funciona no Credential Manager e o `init` não pode ser usado como está.
2. **`init` e `status`.** `agentlink init luis --relay <url>` e depois `agentlink status`. Esperado: `Registrado como luis`; `status` mostra `Conexão: conectado`. Em `Painel de Controle > Gerenciador de Credenciais > Credenciais do Windows`, entradas do serviço `agentlink` (`device-keys` e `storage-key`).
3. **Pareamento e fingerprint** com o Lucas: os dois lados devem exibir o mesmo fingerprint.
4. **Notificação.** Com um pedido para uma branch em modo `manual`, o `watch` deve mostrar um balão "agentlink: revisão aguardando você" na bandeja. Sem balão, a notificação (PowerShell `NotifyIcon`) não funciona nessa máquina.
5. **`service install`.** `agentlink service install`, depois `schtasks /Query /TN agentlink-watch`. Esperado: tarefa listada, estado `Pronto`/`Em execução`. Faça logoff e login: `agentlink status` deve mostrar o relay conectado sem abrir um terminal; confira que o `watch` está rodando no Gerenciador de Tarefas. `agentlink service uninstall` deve remover a tarefa (`schtasks /Query /TN agentlink-watch` passa a falhar).
6. **Encerramento do runner (process group).** No Windows o runner é encerrado sem grupo de processos (`child.kill`), então um agente que dispara subprocessos pode deixar netos vivos após o tempo limite. Teste: configure `[runner] command = ["powershell", "-Command", "Start-Process ping -ArgumentList '-t','127.0.0.1'; Start-Sleep 600"]`, envie um pedido, e force o tempo limite (ou Ctrl+C duas vezes no `watch`). Esperado: o `powershell` termina; verifique no Gerenciador de Tarefas se o `PING.EXE` também terminou. Se sobrar, é preciso encerrar a árvore com `taskkill /T /F /PID <pid>`.
7. **Revisão de ponta a ponta** com `gh` autenticado: o Lucas envia um PR para `dev`; o `watch` do Luis deve publicar a aprovação e o Lucas receber `approved` em `agentlink history`.
