# Draws tippi's icon from its shapes (apps/linux/resources/icons/dev.tippi.tippi.svg), so no
# binaries live in the repo: tippi.ico for the program, tippi.png for notifications.
# Usage: icon.ps1 <out-dir>
param([Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$Out = (New-Item -ItemType Directory -Force $Out).FullName

function Draw([int] $size) {
  $image = [Drawing.Bitmap]::new($size, $size)
  $canvas = [Drawing.Graphics]::FromImage($image)
  $canvas.SmoothingMode = 'AntiAlias'
  # The icon fills its square here: Windows leaves no margin around one, as a Mac does.
  $canvas.ScaleTransform($size / 1024, $size / 1024)
  $corners = [Drawing.Drawing2D.GraphicsPath]::new()
  foreach ($corner in @(0, 0, 180), @(564, 0, 270), @(564, 564, 0), @(0, 564, 90)) {
    $corners.AddArc($corner[0], $corner[1], 460, 460, $corner[2], 90)
  }
  $corners.CloseFigure()
  $canvas.FillPath([Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml('#1E1E21')), $corners)
  $color = [Drawing.ColorTranslator]::FromHtml('#E4E4E7')
  $canvas.TranslateTransform(132.957, 118.326)
  $canvas.ScaleTransform(7.58087, 7.58087)
  $canvas.FillEllipse([Drawing.SolidBrush]::new($color), 28, 43, 44, 44)
  $canvas.TranslateTransform(50, 30.5)
  $canvas.RotateTransform(-14)
  $bar = [Drawing.Pen]::new($color, 13)
  $bar.StartCap = $bar.EndCap = 'Round'
  $canvas.DrawLine($bar, -29.5, 0, 29.5, 0)
  $canvas.Dispose()
  $bytes = [IO.MemoryStream]::new()
  $image.Save($bytes, [Drawing.Imaging.ImageFormat]::Png)
  , $bytes.ToArray()
}

$sizes = 16, 20, 24, 32, 40, 48, 64, 256
$images = foreach ($size in $sizes) { , (Draw $size) }
[IO.File]::WriteAllBytes("$Out\tippi.png", $images[-1])

# An .ico is a list of sizes, each pointing at its picture further down the file.
$icon = [IO.BinaryWriter]::new([IO.File]::Create("$Out\tippi.ico"))
$icon.Write([uint16] 0); $icon.Write([uint16] 1); $icon.Write([uint16] $sizes.Count)
$at = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $side = [byte] ($sizes[$i] % 256)
  $icon.Write($side); $icon.Write($side); $icon.Write([uint16] 0)
  $icon.Write([uint16] 1); $icon.Write([uint16] 32)
  $icon.Write([uint32] $images[$i].Length); $icon.Write([uint32] $at)
  $at += $images[$i].Length
}
foreach ($image in $images) { $icon.Write([byte[]] $image) }
$icon.Dispose()
