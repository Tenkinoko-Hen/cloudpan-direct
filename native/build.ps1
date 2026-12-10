$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "未找到 .NET Framework 编译器: $csc" }

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $path.AddArc($x, $y, $d, $d, 180, 90)
  $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

function Save-AppIco([string]$outPath) {
  $sizes = @(16, 32, 48, 256)
  $pngList = New-Object System.Collections.Generic.List[byte[]]

  foreach ($sz in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($sz * 0.06)
    $w = [float]($sz - $pad * 2)
    $rad = [float]($sz * 0.22)
    $bgPath = New-RoundedRectPath $pad $pad $w $w $rad

    $c1 = [System.Drawing.Color]::FromArgb(255, 22, 22, 22)
    $c2 = [System.Drawing.Color]::FromArgb(255, 10, 10, 10)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      (New-Object System.Drawing.PointF(0, 0)),
      (New-Object System.Drawing.PointF($sz, $sz)),
      $c1, $c2
    )
    $g.FillPath($brush, $bgPath)

    # Crisp Vermilion #ff3b00 Swiss border + download arrow
    $accent = [System.Drawing.Color]::FromArgb(255, 255, 59, 0)
    $borderPen = New-Object System.Drawing.Pen($accent, [Math]::Max(1.2, [float]($sz * 0.06)))
    $g.DrawPath($borderPen, $bgPath)
    $borderPen.Dispose()

    $penW = [Math]::Max(1.6, [float]($sz * 0.1))
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 244, 244, 244), $penW)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    $accentPen = New-Object System.Drawing.Pen($accent, $penW)
    $accentPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $accentPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round

    $cx = [float]($sz * 0.5)
    $g.DrawLine($pen, $cx, [float]($sz * 0.24), $cx, [float]($sz * 0.6))
    $g.DrawLine($pen, [float]($sz * 0.34), [float]($sz * 0.46), $cx, [float]($sz * 0.62))
    $g.DrawLine($pen, [float]($sz * 0.66), [float]($sz * 0.46), $cx, [float]($sz * 0.62))
    $g.DrawLine($accentPen, [float]($sz * 0.27), [float]($sz * 0.77), [float]($sz * 0.73), [float]($sz * 0.77))
    $accentPen.Dispose()

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngList.Add($ms.ToArray())

    $ms.Dispose(); $pen.Dispose(); $brush.Dispose(); $bgPath.Dispose(); $g.Dispose(); $bmp.Dispose()
  }

  $fs = [System.IO.File]::Create($outPath)
  $bw = New-Object System.IO.BinaryWriter($fs)
  $count = $sizes.Count
  $bw.Write([uint16]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]$count)

  $offset = 6 + (16 * $count)
  for ($i = 0; $i -lt $count; $i++) {
    $sz = $sizes[$i]
    $bytes = $pngList[$i]
    $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
    $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]$bytes.Length)
    $bw.Write([uint32]$offset)
    $offset += $bytes.Length
  }
  for ($i = 0; $i -lt $count; $i++) { $bw.Write($pngList[$i]) }
  $bw.Close()
  $fs.Close()
}

$buildTmp = Join-Path $root 'native\build_tmp'
New-Item -ItemType Directory -Force -Path $buildTmp | Out-Null

# 1. Generate icon
$appIco = Join-Path $buildTmp 'app.ico'
Save-AppIco $appIco
Copy-Item -Force $appIco (Join-Path $root 'public\favicon.ico')

# 1.5 Ensure Microsoft.Web.WebView2 SDK DLLs exist (auto-fetch from NuGet if needed)
$wvDir = Join-Path $root 'native\webview2'
$wvCore = Join-Path $wvDir 'Microsoft.Web.WebView2.Core.dll'
$wvForms = Join-Path $wvDir 'Microsoft.Web.WebView2.WinForms.dll'
$wvLoader = Join-Path $wvDir 'WebView2Loader.dll'
if (-not ((Test-Path $wvCore) -and (Test-Path $wvForms) -and (Test-Path $wvLoader))) {
  Write-Host "Fetching Microsoft.Web.WebView2 1.0.2903.40 from NuGet..."
  New-Item -ItemType Directory -Force -Path $wvDir | Out-Null
  $nupkg = Join-Path $buildTmp 'webview2.nupkg'
  curl.exe -sL 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.2903.40/microsoft.web.webview2.1.0.2903.40.nupkg' -o $nupkg
  $nz = [System.IO.Compression.ZipFile]::OpenRead($nupkg)
  foreach ($kv in @{
    'lib/net462/Microsoft.Web.WebView2.Core.dll' = $wvCore
    'lib/net462/Microsoft.Web.WebView2.WinForms.dll' = $wvForms
    'runtimes/win-x64/native/WebView2Loader.dll' = $wvLoader
  }.GetEnumerator()) {
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($nz.GetEntry($kv.Key), $kv.Value, $true)
  }
  $nz.Dispose()
  Remove-Item -Force $nupkg
}

# 2. Pack app.zip (all web UI, core logic, upstream MIT protocols, and WebView2 wrapper DLLs)
$appZip = Join-Path $buildTmp 'app.zip'
if (Test-Path $appZip) { Remove-Item -Force $appZip }

$zipStream = [System.IO.File]::Create($appZip)
$archive = New-Object System.IO.Compression.ZipArchive($zipStream, [System.IO.Compression.ZipArchiveMode]::Create)

function Add-ZipFile([string]$absPath, [string]$entryName) {
  $entry = $archive.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
  $es = $entry.Open()
  $fs = [System.IO.File]::OpenRead($absPath)
  $fs.CopyTo($es)
  $fs.Close()
  $es.Close()
}

foreach ($rel in @('package.json', 'server.mjs', 'LICENSE.upstream')) {
  Add-ZipFile (Join-Path $root $rel) $rel
}
foreach ($sub in @('core', 'upstream', 'public')) {
  $subAbs = Join-Path $root $sub
  Get-ChildItem -Path $subAbs -Recurse -File | ForEach-Object {
    $relPath = $_.FullName.Substring($root.Length + 1).Replace('\', '/')
    Add-ZipFile $_.FullName $relPath
  }
}
foreach ($dll in @($wvCore, $wvForms, $wvLoader)) {
  Add-ZipFile $dll ('webview2/' + (Split-Path -Leaf $dll))
}
$archive.Dispose()
$zipStream.Dispose()

# Compute build_id from app.zip SHA-256 (short 12 hex)
$zipHash = (Get-FileHash -Algorithm SHA256 $appZip).Hash.Substring(0, 12).ToLower()
$buildIdFile = Join-Path $buildTmp 'build_id.txt'
[System.IO.File]::WriteAllText($buildIdFile, $zipHash, (New-Object System.Text.UTF8Encoding($false)))

# 3. Compress system node.exe into node.exe.gz (cached by Node version)
$nodePath = (Get-Command node).Source
$nodeVer = (& $nodePath -v).Trim()
$nodeVerFile = Join-Path $buildTmp 'node_ver.txt'
[System.IO.File]::WriteAllText($nodeVerFile, $nodeVer, (New-Object System.Text.UTF8Encoding($false)))

$nodeGz = Join-Path $buildTmp "node-$nodeVer.exe.gz"
if (-not (Test-Path $nodeGz)) {
  Write-Host "Compressing $nodePath ($nodeVer) for standalone single-EXE bundle..."
  $inFs = [System.IO.File]::OpenRead($nodePath)
  $outFs = [System.IO.File]::Create($nodeGz)
  $gz = New-Object System.IO.Compression.GZipStream($outFs, [System.IO.Compression.CompressionLevel]::Optimal)
  $inFs.CopyTo($gz)
  $gz.Dispose()
  $outFs.Dispose()
  $inFs.Dispose()
}

# 4. Compile single self-contained 云盘直下盒.exe
$trayCs = Join-Path $root 'native\TrayLauncher.cs'
$exeOut = Join-Path $root '云盘直下盒.exe'

& $csc /nologo /optimize+ /target:winexe /platform:x64 /utf8output `
  /win32icon:$appIco `
  /resource:"$appZip,app.zip" `
  /resource:"$buildIdFile,build_id.txt" `
  /resource:"$nodeVerFile,node_ver.txt" `
  /resource:"$nodeGz,node.exe.gz" `
  /r:System.Windows.Forms.dll `
  /r:System.Drawing.dll `
  /r:System.IO.Compression.dll `
  /r:System.IO.Compression.FileSystem.dll `
  /r:"$wvCore" `
  /r:"$wvForms" `
  /out:$exeOut $trayCs

if ($LASTEXITCODE -ne 0) { throw "编译单文件 云盘直下盒.exe 失败" }

$info = Get-Item $exeOut
Write-Host ("Built standalone single-file EXE: {0} ({1:N2} MB, build={2}, bundledNode={3})" -f $info.Name, ($info.Length / 1MB), $zipHash, $nodeVer)
