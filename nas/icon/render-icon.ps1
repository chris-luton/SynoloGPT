# Renders icon.svg to the PNG sizes DSM needs (transparent background), using headless Edge,
# then high-quality downscaling. Output: nas\icon\png\icon_<size>.png (used by nas/build-spk.mjs).
param([string]$Out = (Join-Path $PSScriptRoot "png"))
$ErrorActionPreference = "Stop"
$edge = @("C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", "C:\Program Files\Microsoft\Edge\Application\msedge.exe") |
  Where-Object { Test-Path $_ } | Select-Object -First 1
New-Item -ItemType Directory -Force $Out | Out-Null
$svg = Get-Content (Join-Path $PSScriptRoot "icon.svg") -Raw
$html = Join-Path $Out "render.html"
Set-Content $html "<!DOCTYPE html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;width:1024px;height:1024px}</style></head><body>$svg</body></html>"
$prof = Join-Path $Out "edge-profile"
$big = Join-Path $Out "icon_1024.png"
& $edge --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$prof" --default-background-color=00000000 `
  --window-size=1024,1024 --force-device-scale-factor=1 --screenshot="$big" "file:///$($html -replace '\\','/')" 2>$null | Out-Null
for ($i = 0; $i -lt 50 -and -not (Test-Path $big); $i++) { Start-Sleep -Milliseconds 200 }
Remove-Item $prof -Recurse -Force -ErrorAction SilentlyContinue
if (-not (Test-Path $big)) { throw "Edge did not render the icon" }

Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($big)
foreach ($s in 16, 24, 32, 48, 64, 72, 96, 128, 256) {
  $bmp = New-Object System.Drawing.Bitmap $s, $s, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($src, 0, 0, $s, $s)
  $g.Dispose()
  $bmp.Save((Join-Path $Out "icon_$s.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
$src.Dispose()
Remove-Item $html, $big -Force -ErrorAction SilentlyContinue
"Rendered icons to $Out"
