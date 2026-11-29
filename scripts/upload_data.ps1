# Uploads public/data to Cloudflare R2, where the live site loads it from.
#
# Each file is gzipped and stored with Content-Encoding: gzip, so browsers download the
# small copy and unzip it themselves; the hillshade image is already compressed, so it
# goes up as it is. Subfolders such as sources/ keep their paths. Files go into a folder
# named by -Version and are cached for a year, so after changing the data, upload to a
# new folder and point VITE_DATA_URL in .github/workflows/deploy-pages.yml at it.
#
# Needs a one-time `npx wrangler login`. Run from the repo root:
#   .\scripts\upload_data.ps1 -Bucket conflict-explorer-data -Version 2026-11

param(
  [Parameter(Mandatory = $true)][string]$Bucket,
  [Parameter(Mandatory = $true)][string]$Version
)

$ErrorActionPreference = "Stop"

$types = @{ ".bin" = "application/octet-stream"; ".json" = "application/json"; ".webp" = "image/webp" }
$precompressed = @(".webp")
$source = (Resolve-Path (Join-Path $PSScriptRoot "..\public\data")).Path
$staging = Join-Path ([System.IO.Path]::GetTempPath()) "conflict-explorer-upload"
New-Item -ItemType Directory -Force $staging | Out-Null

foreach ($file in Get-ChildItem $source -File -Recurse) {
  $type = $types[$file.Extension]
  if (-not $type) { throw "No content type for $($file.Name)" }
  # The path inside public/data, with forward slashes, is the path in the bucket.
  $key = $file.FullName.Substring($source.Length + 1).Replace("\", "/")
  $cache = "public, max-age=31536000, immutable"

  if ($precompressed -contains $file.Extension) {
    $size = [math]::Round($file.Length / 1MB, 1)
    Write-Host "Uploading $key ($size MB) to $Bucket/$Version/"
    npx wrangler r2 object put "$Bucket/$Version/$key" --file $file.FullName --remote `
      --content-type $type --cache-control $cache
  } else {
    $zipped = Join-Path $staging "upload.gz"
    $reader = [System.IO.File]::OpenRead($file.FullName)
    $output = [System.IO.File]::Create($zipped)
    $gzip = New-Object System.IO.Compression.GZipStream($output, [System.IO.Compression.CompressionLevel]::Optimal)
    try { $reader.CopyTo($gzip) } finally { $gzip.Dispose(); $output.Dispose(); $reader.Dispose() }

    $size = [math]::Round((Get-Item $zipped).Length / 1MB, 1)
    Write-Host "Uploading $key ($size MB gzipped) to $Bucket/$Version/"
    npx wrangler r2 object put "$Bucket/$Version/$key" --file $zipped --remote `
      --content-type $type --content-encoding gzip --cache-control $cache
  }
  if ($LASTEXITCODE -ne 0) { throw "Upload of $key failed" }
}

Remove-Item -Recurse -Force $staging
Write-Host "Done. Point VITE_DATA_URL at the bucket's domain plus /$Version/"
