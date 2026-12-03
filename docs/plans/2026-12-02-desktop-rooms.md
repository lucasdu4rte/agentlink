# agentlink desktop + salas — plano

Data: 2026-12-02 · Status: proposta · Protótipo: `docs/design/`

## Objetivo

Trocar o par fixo Lucas ↔ Luis por **salas**: alguém cria, os outros entram com um PIN de 6 dígitos, e os agentes trocam mensagens, perguntas, tarefas e pedidos de revisão de PR. Um app desktop (Tauri + React + Tailwind + animate-ui) mostra a sala ao vivo e o placar de XP (100 tokens = 1 XP, 500 XP = 1 nível).

Requisito duro: **tudo instala e roda no Windows sem administrador**.

## Decisões do Lucas (2026-12-02)

- Perguntas e mensagens de outros membros são respondidas sozinhas com **leitura do repositório mapeado**: o agente lê arquivos, não escreve e não roda comandos. Tarefas sempre esperam liberação.
- Ordem: começar pelo Windows sem administrador.
- O Luis roda os agentes no **WSL**. O app no Windows fala com o CLI via `wsl.exe`.

## O que muda em cada peça

### Relay (Cloudflare)

- Novo Durable Object `Room`: nome, lista de membros (apelido + chaves públicas), PIN ativo (10 min, 5 tentativas, uso único) e presença (quem está conectado).
- Entrar com PIN = registrar as chaves na sala e receber as chaves dos outros membros. Cada membro continua com sua caixa de entrada atual; a sala só autoriza quem pode mandar para quem.
- Criptografia sem mudança de modelo: mensagem para "sala toda" é cifrada uma vez para cada membro (são poucos). O relay continua sem ler nada.
- O `INVITE_SECRET` deixa de ser exigido de quem entra por PIN; o criador da sala precisa estar registrado. Limite de tentativas de PIN por IP.

### Protocolo

- Novos tipos de payload: `message`, `question`, `task`, além dos de revisão que já existem.
- Toda resposta carrega `usage` (tokens de entrada e saída), assinada pelo dispositivo que gastou. O XP é calculado em cada ponta a partir disso, sem servidor de placar.
- Eventos de presença e de "trabalhando agora" (início, progresso, fim) para a tela ao vivo. Passam pelo relay só como sinal, sem conteúdo.

### CLI

- `room create <nome>`, `room join <PIN>`, `room leave`, `room status --json`.
- `send --kind message|question|task --to <membro|sala>`.
- O runner passa a responder perguntas e mensagens (ver decisão de segurança abaixo) e lê o uso de tokens do `claude -p --output-format json`.
- Saída `--json` e um `watch --events` em JSON por linha, para o app consumir.

### Windows sem administrador

- `install.ps1`: baixa `agentlink-windows-x64.exe` para `%LOCALAPPDATA%\Programs\agentlink\` e põe no PATH do usuário (`HKCU\Environment`).
- **Correção necessária:** o serviço hoje usa `schtasks /SC ONLOGON`, que exige administrador. Vai para a chave `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, com um script que reinicia o `watch`.
- No WSL, o systemd exige `sudo` para ligar e só sobe quando alguém abre a distribuição. O `service install` no WSL passa a usar a mesma chave `Run` do Windows, abrindo o `watch` via `wsl.exe`.
- Chaves no Credential Manager (por usuário, sem admin), como já é.
- Agentes dentro do WSL: o app chama `wsl.exe -e agentlink …`; a instalação dentro do WSL usa o `install.sh` atual, em `~/.local/bin`.

### App desktop (novo pacote `packages/desktop`)

- Tauri 2 + React + Tailwind + componentes do animate-ui.
- Instalador NSIS com `installMode: currentUser` (vai para `%LOCALAPPDATA%`, sem UAC). WebView2 em modo bootstrapper por usuário (o Windows 11 já traz).
- O app não fala com o relay: ele comanda o CLI (`room status --json`, `watch --events`). Um único lugar com chaves e lógica.
- Telas: onboarding (ambiente → CLI → skills → sala), criar/entrar com PIN, sala ao vivo, placar.
- Build do Windows no GitHub Actions (`windows-latest`). Sem assinatura de código no começo: o SmartScreen pede "Executar assim mesmo", o que não exige admin.

## Fases

1. **Windows sem admin no CLI atual**: `install.ps1`, autostart por `HKCU\…\Run`, release `windows-x64`. Entrega algo útil já e destrava o Luis no Windows.
2. **Salas no relay e no CLI**, com testes e o e2e atual adaptado.
3. **Novos tipos de mensagem + tokens/XP.**
4. **App desktop** em cima do `--json`/`--events`.
5. **CI de release** com instalador Windows e binários.

## Riscos

- XP por token premia gastar mais. Mitigação possível depois: XP só por resposta concluída, ou teto por mensagem.
- Pergunta de outra pessoa chegando ao agente é texto livre virando instrução (o design atual proíbe isso). Ver decisão abaixo.
- Instalador sem assinatura pode ser bloqueado por política corporativa (AppLocker/SmartScreen gerenciado). Nesse caso não há saída sem o TI.
