# Do it English: one-click backup.
# Makes a dated zip of the site page, the server code and the answer files.
# Saves one copy on E: and one copy on Google Drive (G:). Keeps the newest 30 on each.
$ErrorActionPreference = 'Stop'
$root  = 'E:\do it'
$stamp = Get-Date -Format 'yyyy-MM-dd_HHmm'
$tmp   = Join-Path $env:TEMP "doit-backup-$stamp"
New-Item -ItemType Directory -Force $tmp | Out-Null

Copy-Item "$root\do-it-english.html" $tmp
Copy-Item "$root\supabase" "$tmp\supabase" -Recurse
Copy-Item "$root\class-server-script.gs" $tmp -ErrorAction SilentlyContinue
Get-ChildItem $root -Filter '*answers*.txt' | Copy-Item -Destination $tmp
Copy-Item "$root\questions-answer-key.txt" $tmp -ErrorAction SilentlyContinue

$gDir = Get-ChildItem 'G:\' -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'Do it' } | Where-Object { Test-Path $_ } | Select-Object -First 1
$targets = @("$root\backups")
if ($gDir) { $targets += (Join-Path $gDir 'backups') } else { 'NOTE: Google Drive folder not found, only E: copy made.' }
foreach ($t in $targets) {
  try {
    New-Item -ItemType Directory -Force $t | Out-Null
    $zip = Join-Path $t "do-it-backup-$stamp.zip"
    Compress-Archive -Path "$tmp\*" -DestinationPath $zip -Force
    Get-ChildItem $t -Filter 'do-it-backup-*.zip' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 30 | Remove-Item -Force
    "OK  $zip  ({0:N1} MB)" -f ((Get-Item $zip).Length / 1MB)
  } catch { "FAILED $t : $($_.Exception.Message)" }
}
Remove-Item $tmp -Recurse -Force
