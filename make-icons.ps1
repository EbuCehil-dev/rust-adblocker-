# Generates icon16/48/128.png: rounded green square + white "blocked" circle-slash over a red "R" block.
Add-Type -AssemblyName System.Drawing

$dir = "C:\Users\Admin\edge-rust-adblocker\extension\assets"

function New-Icon([int]$size, [string]$path) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

  # Background: rounded square, shield-green
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 46, 125, 50))   # #2E7D32
  $r = [Math]::Max(2, [int]($size * 0.22))
  $rect = New-Object System.Drawing.Rectangle(0, 0, $size, $size)
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $gp.AddArc($rect.X, $rect.Y, 2*$r, 2*$r, 180, 90)
  $gp.AddArc($rect.Right - 2*$r, $rect.Y, 2*$r, 2*$r, 270, 90)
  $gp.AddArc($rect.Right - 2*$r, $rect.Bottom - 2*$r, 2*$r, 2*$r, 0, 90)
  $gp.AddArc($rect.X, $rect.Bottom - 2*$r, 2*$r, 2*$r, 90, 90)
  $gp.CloseFigure()
  $g.FillPath($bgBrush, $gp)

  # Letter "R" (Rust)
  $font = New-Object System.Drawing.Font("Arial", ($size * 0.62), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $textRect = New-Object System.Drawing.RectangleF(0, ($size * -0.04), $size, $size)
  $g.DrawString("R", $font, $white, $textRect, $sf)

  # Red "no" circle + slash
  if ($size -ge 32) {
    $penW = [Math]::Max(2, [int]($size * 0.09))
    $redPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(235, 229, 57, 53), $penW)  # #E53935
    $inset = $size * 0.14
    $d = $size - 2*$inset
    $g.DrawEllipse($redPen, $inset, $inset, $d, $d)
    $angle = [Math]::Sqrt(2) / 2
    $cx = $size / 2
    $half = ($d / 2) * $angle
    $g.DrawLine($redPen, ($cx - $half), ($cx + $half), ($cx + $half), ($cx - $half))
  }

  $g.Dispose()
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Host "Wrote $path ($size x $size)"
}

New-Icon 16  (Join-Path $dir "icon16.png")
New-Icon 48  (Join-Path $dir "icon48.png")
New-Icon 128 (Join-Path $dir "icon128.png")
