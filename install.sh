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
    *) fail "sistema não suportado: $(uname -s). No Windows nativo, use o install.ps1 (veja o README)." ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64 | amd64) echo x64 ;;
    arm64 | aarch64) echo arm64 ;;
    *) fail "arquitetura não suportada: $(uname -m)" ;;
  esac
}

command -v curl >/dev/null 2>&1 || fail "o curl é necessário para baixar o agentlink"

asset="agentlink-$(detect_os)-$(detect_arch)"
download_dir="$(mktemp -d)"
trap 'rm -rf "$download_dir"' EXIT

if [ -n "$VERSION" ]; then
  url="https://github.com/$REPO/releases/download/$VERSION/$asset"
else
  url="https://github.com/$REPO/releases/latest/download/$asset"
fi

curl -fL --proto '=https' --tlsv1.2 --progress-bar -o "$download_dir/$asset" "$url" || fail "não foi possível baixar $url"

mkdir -p "$INSTALL_DIR"
chmod +x "$download_dir/$asset"
mv "$download_dir/$asset" "$INSTALL_DIR/agentlink"

echo "agentlink instalado em $INSTALL_DIR/agentlink"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Adicione $INSTALL_DIR ao PATH: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
echo "Próximo passo: agentlink init <apelido> --relay <url>"
