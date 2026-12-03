$ErrorActionPreference = 'Stop'

$repo = if ($env:AGENTLINK_REPO) { $env:AGENTLINK_REPO } else { 'lucasdu4rte/agentlink' }
$installDir = if ($env:AGENTLINK_INSTALL_DIR) { $env:AGENTLINK_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\agentlink' }
$version = $env:AGENTLINK_VERSION

if (-not [Environment]::Is64BitOperatingSystem) { throw 'agentlink: só há binário para Windows x64.' }

$asset = 'agentlink-windows-x64.exe'
$url = if ($version) { "https://github.com/$repo/releases/download/$version/$asset" } else { "https://github.com/$repo/releases/latest/download/$asset" }

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$target = Join-Path $installDir 'agentlink.exe'
$download = "$target.download"

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $download
Move-Item -Force -Path $download -Destination $target

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$entries = if ($userPath) { $userPath -split ';' } else { @() }
if ($entries -notcontains $installDir) {
  $newPath = (@($entries | Where-Object { $_ }) + $installDir) -join ';'
  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
  Write-Host "Adicionado ao PATH do usuário: $installDir (abra um terminal novo)"
}

Write-Host "agentlink instalado em $target"
Write-Host 'Próximo passo: agentlink init <apelido> --relay <url>'
