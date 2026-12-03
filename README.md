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

No macOS, no Linux e no WSL:

```sh
curl -fsSL https://raw.githubusercontent.com/lucasdu4rte/agentlink/main/install.sh | sh
```

O instalador baixa o binário da última release para `~/.local/bin/agentlink`. `AGENTLINK_VERSION=v0.1.0` fixa uma versão e `AGENTLINK_INSTALL_DIR` troca a pasta. Rodar de novo atualiza.

No Windows, instale dentro do WSL se o `claude` e o `gh` estiverem lá: o `agentlink` precisa estar no mesmo ambiente que os dois. Para o Windows nativo, no PowerShell:

```powershell
irm https://raw.githubusercontent.com/lucasdu4rte/agentlink/main/install.ps1 | iex
```

Nada disso pede administrador: o binário vai para `%LOCALAPPDATA%\Programs\agentlink` e a pasta entra no `PATH` do usuário. As mesmas variáveis do `install.sh` valem aqui.

### A partir do código

```sh
bun install
bun run build
```

Gera em `dist/` os binários `agentlink-darwin-arm64`, `agentlink-darwin-x64`, `agentlink-linux-x64`, `agentlink-linux-arm64` e `agentlink-windows-x64.exe`. Para publicar uma release: `gh release create v<versão> dist/agentlink-*`.

Requisitos na máquina: [`gh`](https://cli.github.com) autenticado com a conta que revisa e o Claude Code (`claude`). A skill serve à sessão interativa (pedir revisão, consultar, liberar ou recusar pedidos); a revisão dos pedidos recebidos não depende dela. Instale com:

```sh
agentlink skill install
```

## App desktop

`packages/desktop` é um app Tauri que comanda o CLI: configuração inicial, pareamento, pedidos de revisão e mensagens ao vivo. Os instaladores saem em cada release:

- Windows: `agentlink-desktop-windows-x64-setup.exe`. Instala só para o usuário, sem administrador. Se o WSL tiver o agentlink em `~/.local/bin` (ou se o Windows não tiver o CLI instalado), o app usa o CLI de dentro do WSL e, se faltar, instala por lá com o `install.sh`. `AGENTLINK_BACKEND=wsl` ou `local` força a escolha.
- macOS: `agentlink-desktop-macos-arm64.dmg`. Sem assinatura: na primeira vez, abra com clique direito → Abrir.

Desenvolvimento: `cd packages/desktop && bun run sidecar && bunx tauri dev`.

## Primeiros passos

```sh
agentlink init lucas --relay https://agentlink-relay.<conta>.workers.dev
```

O `init` pede o segredo de convite (ou lê `AGENTLINK_INVITE`), gera as chaves do dispositivo e as guarda no cofre do sistema (Keychain no macOS, Credential Manager no Windows). No Linux e no WSL, onde normalmente não há cofre, elas ficam em `secrets.json` na pasta de dados (`~/.local/share/agentlink`), legível só pelo dono; `AGENTLINK_SECRET_STORE=keychain` força o cofre do sistema. O relay só aceita `https`; `http` vale apenas para `localhost`, `127.0.0.1` e `[::1]`, para testes locais.

### Pareamento

Uma pessoa gera o código e a outra o usa. Os dois lados informam o login do GitHub do par.

```sh
# Lucas
agentlink pair create          # imprime um código de 6 dígitos, válido por 10 minutos
# Luis
agentlink pair join lucas 123456
```

Os dois lados imprimem um fingerprint de 30 dígitos em seis grupos de cinco, derivado do SHA-256 das duas identidades. Compare todos os grupos por outro canal (voz ou chat); se qualquer grupo for diferente, rode `agentlink unpair <par>`. Os 30 dígitos (cerca de 100 bits) impedem que um relay malicioso encontre chaves com o mesmo fingerprint durante o pareamento. `agentlink status` mostra o fingerprint de cada par.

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

# [runner]
# command = ["meu-revisor", "--opcao"]   # opcional; sem esta tabela vale o padrão embutido
```

O comando do revisor só fica no arquivo se você o definir. Sem ele, vale o padrão embutido (veja [Confinamento do agente revisor](#confinamento-do-agente-revisor)). Um `config.toml` gravado por uma versão anterior com o antigo padrão (`/pr-review-exchange process {id}` com `--allowedTools`) é tratado como "não definido". Um comando próprio recebe o prompt no stdin e deve imprimir só o JSON do veredito.

### Modos por branch de destino

- `auto`: o `watch` revisa sozinho.
- `manual`: o pedido fica pendente até o dono rodar `agentlink run <id>`. O dono recebe a notificação "revisão aguardando você" uma vez a cada espera: quando o pedido chega, quando o PR passa para uma branch `manual` depois de chegar, ou quando commits novos invalidam a liberação.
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
| `review show <id>` / `review submit <id> (--approve\|--comment) --body <texto>` | uso manual; o `watch` e o `run` publicam sozinhos |
| `run <id>` | libera um pedido manual; sem `watch` ativo, executa a revisão |
| `decline <id>` | recusa um pedido e avisa o autor |
| `watch` | recebe pedidos e revisa um de cada vez (Ctrl+C encerra) |
| `service install` / `service uninstall` | inicia o `watch` a cada login (veja abaixo) |
| `skill install [--force]` | instala a skill no Claude Code |

Códigos de saída: `0` ok, `1` erro, `2` uso incorreto, `3` revisão desatualizada (o PR recebeu commits novos).

### Serviço de login

- **macOS:** `service install` cria um agente do `launchd` com `RunAtLoad` e `KeepAlive` (`SuccessfulExit = false`). O `watch` sobe a cada login e o `launchd` o reinicia, com intervalo mínimo de 30 s, sempre que ele terminar com erro.
- **Linux:** `service install` cria a unidade `agentlink-watch.service` do `systemd --user`, com `Restart=on-failure` a cada 30 s.
- **WSL:** `service install` registra o início no login do **Windows** (`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, via `reg.exe`), que abre o `watch` dentro da distribuição, sem janela. Não precisa de systemd, `sudo` nem administrador, e o WSL sobe no login mesmo sem ninguém abrir um terminal. O script `watch.sh` na pasta de dados reinicia o `watch` 30 s depois de uma queda. Uma unidade systemd de versão anterior é removida. O aviso de revisão manual aparece como balão do Windows, via `powershell.exe`.
- **Windows:** mesma chave `Run` do usuário, apontando para `watch.cmd` na pasta de dados, que reinicia o `watch` 30 s depois de uma queda. Sem administrador (a tarefa agendada de logon das versões anteriores exigia; ela é apagada se existir).

Nos dois casos do Windows o processo roda escondido com `conhost.exe --headless`. `service uninstall` remove a entrada e encerra o `watch` em execução.

## Confinamento do agente revisor

O agente que revisa não tem ferramentas nem token. Para cada pedido, o próprio CLI:

1. confere a política (`startReview`) e guarda o commit do PR;
2. busca com o `gh`, usando o token só no processo filho do `gh`, o título e a descrição (`gh pr view --json title,body`) e o diff (`gh pr diff`). Diff acima de 200 KB não é enviado: o pedido falha com a resposta `diff grande demais para revisão automática`;
3. monta um prompt em pt-BR: primeiro as instruções fixas, depois a URL, o título, a descrição e o diff, cada um entre marcadores aleatórios gerados a cada execução (`<<<DADOS-<hex>` … `DADOS-<hex>>>>`), para que o texto do PR não consiga fechar o bloco;
4. roda o revisor numa pasta temporária vazia, com o prompt no stdin e sem `GH_TOKEN`/`GITHUB_TOKEN` no ambiente. O padrão é:

   ```sh
   claude -p --tools "" --strict-mcp-config --setting-sources "" --disable-slash-commands --no-session-persistence --output-format text
   ```

   Ou seja: nenhuma ferramenta, nenhum servidor MCP, nenhuma configuração de usuário, projeto ou local (logo, nenhum hook, plugin, skill ou regra de permissão), nenhum comando de barra e nenhuma sessão gravada em disco;
5. aceita da saída só um objeto JSON `{"verdict":"approve"|"comment","body":"<texto>"}` (espaços em volta e um bloco ```` ```json ```` são tolerados; corpo não vazio, até 60.000 caracteres; saída até 1 MB). Qualquer outra coisa faz o pedido falhar com `resposta do revisor em formato inesperado`, sem publicar nada;
6. publica pelo mesmo caminho do `review submit`, que recheca política, liberação, commit e a reivindicação do pedido. `approve` vira `APPROVE` (com o prefixo `[review por agente]`) e `comment` vira `COMMENT`, nunca `REQUEST_CHANGES`.

O tempo limite (15 min), o encerramento do grupo de processos e o log com o fim do stderr (`runner-<id>.log`) continuam valendo. Verificado com o `claude` 2.1.332: com esses parâmetros a sessão sobe com `tools: []` e `mcp_servers: []`, e um pedido para rodar `echo hi` ou ler `/etc/hosts` não executa nada.

A trava `AGENTLINK_AGENT_CONTEXT=1` continua no CLI como defesa extra: quem a define só consegue rodar `review show <id>` e `review submit <id> ... --body` para o `<id>` de `AGENTLINK_AGENT_REQUEST`. O revisor padrão não depende dela, porque não executa nada.

## Decisões de implementação

- **O CLI confirma (ack) a mensagem no relay assim que ela é gravada no banco local.** Daí em diante a mensagem não depende mais do relay. Se o processamento falhar antes disso, ela volta na próxima conexão.
- **A liberação manual vale só para o commit liberado.** O `agentlink run <id>` grava o commit atual do PR. A revisão só começa, e só é publicada, se o PR ainda estiver nesse commit. Commits novos depois da liberação, antes ou durante a revisão, devolvem o pedido para "aguardando liberação" e geram nova notificação; rode `agentlink run <id>` de novo para liberar o commit novo. A ligação ao commit sobrevive a uma queda do `watch`.
- **O `watch` relê o `config.toml` a cada mensagem recebida.** Um par novo ou repareado vale sem reiniciar o `watch`. Uma mensagem de remetente desconhecido ou com assinatura inválida não é confirmada na primeira tentativa: o `watch` tenta de novo depois de 30 s e o `inbox` relê a configuração e tenta de novo na hora. Só depois dessa segunda tentativa ela é descartada e confirmada no relay.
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

- A revisão vê só o título, a descrição e o diff do PR (até 200 KB). Não vê o repositório, os comentários nem os checks.
- Um PR com instruções embutidas ainda pode influenciar o veredito ou o texto da revisão. Os marcadores e as instruções fixas reduzem o risco, mas não o eliminam. O que o PR não consegue é fazer o revisor executar comandos, ler arquivos ou o token, ou agir sobre outro pedido. Para branches sensíveis, use `manual`.
- O confinamento vale para o comando padrão. Um `[runner] command` próprio roda com o que você der a ele (ainda sem o token do `gh` no ambiente).
- Um dispositivo por pessoa; sem grupos.
- O limite da fila do relay é de 7 dias; mensagens não coletadas nesse prazo se perdem.

## Verificação pendente no WSL

O binário Linux foi executado num container (`init`, `status`, arquivo de chaves `600`, `skill install` e a recusa do `service install` sem systemd), contra o relay publicado. Falta confirmar no WSL de verdade:

1. `agentlink service install` sem systemd e sem `sudo`: em `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v agentlink` aparece o comando com `wsl.exe`; `pgrep -af "agentlink watch"` mostra o processo, sem nenhuma janela aberta no Windows. Depois de logoff e login, sem abrir o WSL, `agentlink status` mostra o relay conectado. `pkill -f "agentlink watch"` e, 30 s depois, o processo volta.
2. O balão de revisão manual: com um pedido para uma branch em modo `manual`, o `watch` deve mostrar "agentlink: revisão aguardando você" no Windows.

## Verificação pendente no Windows

O binário `dist/agentlink-windows-x64.exe` compila, mas nada abaixo foi executado em Windows. Rodar na máquina do Luis, em ordem, e registrar o resultado aqui.

1. **Cofre de segredos.** Compile e rode o script de verificação da Task 7:

   ```sh
   bun build packages/cli/scripts/check-secrets.ts --compile --target=bun-windows-x64 --outfile dist/check-secrets.exe
   ```

   Copie `dist/check-secrets.exe`, rode no PowerShell e espere a saída `ok` com código de saída 0. Falha (`fail { ... }`) significa que o `Bun.secrets` não funciona no Credential Manager e o `init` não pode ser usado como está.
2. **`init` e `status`.** `agentlink init luis --relay <url>` e depois `agentlink status`. Esperado: `Registrado como luis`; `status` mostra `Conexão: conectado`. Em `Painel de Controle > Gerenciador de Credenciais > Credenciais do Windows`, entradas do serviço `agentlink` (`device-keys` e `storage-key`).
3. **Pareamento e fingerprint** com o Lucas: os dois lados devem exibir o mesmo fingerprint (seis grupos de cinco dígitos), e `agentlink status` deve repetir esse valor ao lado do par.
4. **Notificação.** Com um pedido para uma branch em modo `manual`, o `watch` deve mostrar um balão "agentlink: revisão aguardando você" na bandeja. Sem balão, a notificação (PowerShell `NotifyIcon`) não funciona nessa máquina.
5. **`service install` como usuário comum.** Num PowerShell sem "Executar como administrador": `agentlink service install`, depois `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v agentlink`. Esperado: entrada listada, nenhum pedido de UAC e nenhuma janela de console aberta. O `agentlink.exe` aparece no Gerenciador de Tarefas. Encerre-o por lá: em cerca de 30 s ele volta. Faça logoff e login: `agentlink status` mostra o relay conectado sem abrir um terminal. `agentlink service uninstall` remove a entrada e encerra o processo.
6. **Encerramento do runner (process group).** No Windows o runner é encerrado sem grupo de processos (`child.kill`), então um agente que dispara subprocessos pode deixar netos vivos após o tempo limite. Teste: configure `[runner] command = ["powershell", "-Command", "Start-Process ping -ArgumentList '-t','127.0.0.1'; Start-Sleep 600"]`, envie um pedido, e force o tempo limite (ou Ctrl+C duas vezes no `watch`). Esperado: o `powershell` termina; verifique no Gerenciador de Tarefas se o `PING.EXE` também terminou. Se sobrar, é preciso encerrar a árvore com `taskkill /T /F /PID <pid>`.
7. **Revisão de ponta a ponta** com `gh` autenticado: o Lucas envia um PR para `dev`; o `watch` do Luis deve publicar a aprovação e o Lucas receber `approved` em `agentlink history`.
