<#
.SYNOPSIS
  构建 pi-mcp-bridge Windows 桌面程序与发布包。

.DESCRIPTION
  默认（开发模式）：快速发布非自包含单文件 pi-mcp-bridge.exe 到 dist\pi-mcp-bridge\，运行时从仓库根目录加载 src\main.ts。
  -Bundle：额外复制 app\（src、生产依赖）以及 runtime\node.exe、runtime\cloudflared.exe 到 dist\pi-mcp-bridge\。
  -SelfContained：将 .NET 10 桌面运行时打包进 pi-mcp-bridge.exe，目标 Windows 电脑无需安装 .NET 10。
  -Zip：将 dist\pi-mcp-bridge\ 打包为 dist\pi-mcp-bridge-<Version>-win-x64-portable.zip。
  -Installer：若本机已安装 Inno Setup（iscc.exe），额外生成单文件安装程序 dist\pi-mcp-bridge-<Version>-win-x64-setup.exe。
  -Release：等价于 -Bundle -SelfContained -Zip -Installer（用于 GitHub Release 分发，其他 Windows 电脑开箱即用）。
#>
param(
  [switch]$Bundle,
  [switch]$SelfContained,
  [switch]$Zip,
  [switch]$Installer,
  [switch]$Release,
  [switch]$DownloadCloudflared,
  [string]$Version = "",
  [string]$Dotnet = "",
  [string]$NodePath = "",
  [string]$CloudflaredPath = ""
)
$ErrorActionPreference = "Stop"

if ($Release) {
  $Bundle = $true
  $SelfContained = $true
  $Zip = $true
  $Installer = $true
  $DownloadCloudflared = $true
}

$root = Split-Path $PSScriptRoot -Parent
$pkg = Get-Content (Join-Path $root "package.json") -Raw | ConvertFrom-Json
if (-not $Version) { $Version = $pkg.version }
$cleanVersion = $Version.TrimStart("v")

if (-not $Dotnet) {
  # 优先用装有 SDK 的 dotnet：系统 PATH 里的可能只有运行时。
  $fromRoot = if ($env:DOTNET_ROOT) { Join-Path $env:DOTNET_ROOT "dotnet.exe" } else { $null }
  $dotnetCandidates = @(
    (Get-Command dotnet -ErrorAction SilentlyContinue).Source,
    $fromRoot,
    "$env:LOCALAPPDATA\pi-mcp-bridge-dev\dotnet\dotnet.exe"
  ) | Where-Object { $_ -and (Test-Path $_) }
  $Dotnet = $dotnetCandidates | Where-Object { & $_ --list-sdks } | Select-Object -First 1
  if (-not $Dotnet) { throw "找不到 .NET SDK。请安装 .NET 10 SDK，或通过 -Dotnet 指定 dotnet.exe 路径。" }
}

$dist = Join-Path $root "dist"
$out = Join-Path $dist "pi-mcp-bridge"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"

$target = Join-Path $out "pi-mcp-bridge.exe"
$running = Get-Process pi-mcp-bridge -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $target }
if ($running) { throw "pi-mcp-bridge.exe 正在运行（PID $($running.Id -join ', ')），无法覆盖。请先在托盘菜单里选择「退出 pi-mcp-bridge」，再重新运行本脚本。" }

if ($Bundle -and (Test-Path $out)) {
  Remove-Item $out -Recurse -Force
}
New-Item -ItemType Directory -Force $out | Out-Null

$scFlag = if ($SelfContained) { "true" } else { "false" }
$publishArgs = @(
  "publish", (Join-Path $PSScriptRoot "PiMcpBridge.Desktop.csproj"),
  "-c", "Release",
  "-r", "win-x64",
  "--self-contained", $scFlag,
  "-p:Version=$cleanVersion",
  "-p:PublishSingleFile=true",
  "-p:IncludeNativeLibrariesForSelfExtract=true",
  "-o", $out
)
if ($SelfContained) {
  $publishArgs += @(
    "-p:EnableCompressionInSingleFile=true",
    "-p:DebugType=none",
    "-p:DebugSymbols=false"
  )
}

Write-Host "正在构建 pi-mcp-bridge.exe（Version=$cleanVersion, SelfContained=$scFlag）..."
& $Dotnet @publishArgs
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed" }

if ($Bundle) {
  $app = Join-Path $out "app"
  if (Test-Path $app) { Remove-Item $app -Recurse -Force }
  New-Item -ItemType Directory -Force $app | Out-Null
  Copy-Item (Join-Path $root "package.json"), (Join-Path $root "package-lock.json") $app
  Copy-Item (Join-Path $root "src") $app -Recurse
  Push-Location $app
  try {
    & npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
  } finally {
    Pop-Location
  }

  # 清理非 Windows 平台的原生二进制，减小发布包体积。
  $nativeDir = Join-Path $app "node_modules\@earendil-works\pi-tui\native"
  foreach ($plat in @("darwin", "linux")) {
    $platDir = Join-Path $nativeDir $plat
    if (Test-Path $platDir) { Remove-Item $platDir -Recurse -Force }
  }

  $runtime = Join-Path $out "runtime"
  New-Item -ItemType Directory -Force $runtime | Out-Null

  # 打包 node.exe
  if (-not $NodePath) {
    $NodePath = (Get-Command node -ErrorAction Stop).Source
  }
  Copy-Item $NodePath (Join-Path $runtime "node.exe")

  # 打包 cloudflared.exe（实现开箱即用隧道）
  if (-not $CloudflaredPath) {
    $cfCandidates = @(
      (Get-Command cloudflared -ErrorAction SilentlyContinue).Source,
      (Join-Path ${env:ProgramFiles(x86)} "cloudflared\cloudflared.exe"),
      (Join-Path $env:ProgramFiles "cloudflared\cloudflared.exe"),
      (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\cloudflared.exe")
    ) | Where-Object { $_ -and (Test-Path $_) }
    $CloudflaredPath = $cfCandidates | Select-Object -First 1
  }
  $cfDest = Join-Path $runtime "cloudflared.exe"
  if ($CloudflaredPath -and (Test-Path $CloudflaredPath)) {
    Copy-Item $CloudflaredPath $cfDest
    Write-Host "已打包 cloudflared.exe：$CloudflaredPath"
  } elseif ($DownloadCloudflared) {
    $cfUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
    Write-Host "本机未找到 cloudflared，正在下载：$cfUrl"
    Invoke-WebRequest -Uri $cfUrl -OutFile $cfDest -UseBasicParsing
  } else {
    Write-Warning "未找到 cloudflared.exe，已跳过打包。可传入 -CloudflaredPath 或 -DownloadCloudflared。"
  }

  # 顺手放一份 LICENSE
  $license = Join-Path $root "LICENSE"
  if (Test-Path $license) { Copy-Item $license $out }
}

Write-Host "已生成：$target"

if ($Zip) {
  $zipName = "pi-mcp-bridge-v$cleanVersion-win-x64-portable.zip"
  $zipPath = Join-Path $dist $zipName
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  Write-Host "正在打包便携压缩包：$zipPath"
  $tar = (Get-Command tar.exe -ErrorAction SilentlyContinue).Source
  if ($tar) {
    & $tar -a -cf $zipPath -C $dist "pi-mcp-bridge"
    if ($LASTEXITCODE -ne 0) { throw "tar zip failed" }
  } else {
    Compress-Archive -Path $out -DestinationPath $zipPath -CompressionLevel Optimal
  }
  Write-Host "已生成：$zipPath"
}

if ($Installer) {
  $iscc = @(
    (Get-Command iscc -ErrorAction SilentlyContinue).Source,
    (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
    (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe")
  ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

  $iss = Join-Path $PSScriptRoot "installer.iss"
  if ($iscc -and (Test-Path $iss)) {
    Write-Host "正在生成安装包（Inno Setup）：$iscc"
    & $iscc "/DMyAppVersion=$cleanVersion" "/DSourceDir=$out" "/DOutputDir=$dist" $iss
    if ($LASTEXITCODE -ne 0) { throw "ISCC failed" }
  } else {
    Write-Host "未检测到 Inno Setup（ISCC.exe），跳过生成 setup.exe 安装包（GitHub Actions release 工作流会自动生成）。"
  }
}
