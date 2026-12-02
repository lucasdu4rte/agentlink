#!/bin/sh
set -eu

REPO="${AGENTLINK_REPO:-lucasdu4rte/agentlink}"
INSTALL_DIR="${AGENTLINK_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${AGENTLINK_VERSION:-}"

fail() {
  echo "agentlink: $1" >&2
  exit 1
}

detect_os() {
  case "$(uname -s)" in
    Linux) echo linux ;;
    Darwin) echo darwin ;;
    *) fail "sistema não suportado: $(uname -s). No Windows, rode este instalador dentro do WSL." ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64 | amd64) echo x64 ;;
    arm64 | aarch64) echo arm64 ;;
    *) fail "arquitetura não suportada: $(uname -m)" ;;
  esac
}

command -v gh >/dev/null 2>&1 || fail "o GitHub CLI (gh) é necessário: https://cli.github.com"
gh auth status >/dev/null 2>&1 || fail "o gh não está autenticado. Rode: gh auth login"

asset="agentlink-$(detect_os)-$(detect_arch)"
download_dir="$(mktemp -d)"
trap 'rm -rf "$download_dir"' EXIT

if [ -n "$VERSION" ]; then
  gh release download "$VERSION" --repo "$REPO" --pattern "$asset" --dir "$download_dir"
else
  gh release download --repo "$REPO" --pattern "$asset" --dir "$download_dir"
fi

mkdir -p "$INSTALL_DIR"
chmod +x "$download_dir/$asset"
mv "$download_dir/$asset" "$INSTALL_DIR/agentlink"

echo "agentlink instalado em $INSTALL_DIR/agentlink"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Adicione $INSTALL_DIR ao PATH: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
echo "Próximo passo: agentlink init <apelido> --relay <url>"
