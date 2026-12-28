# Verify the installer and installed executable before promoting a Windows release.
[CmdletBinding()]
param([string]$OutputDirectory = 'dist')

$ErrorActionPreference = 'Stop'
# Use the signing module that ships with this PowerShell host, including when invoked from pwsh.
Import-Module -Name (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
$project = Split-Path -Parent $PSScriptRoot
$package = Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json
$dir = (Resolve-Path -LiteralPath $OutputDirectory).Path
$name = "WorkSpaceAgent-$($package.version)-win-x64.exe"
$installer = Join-Path $dir $name
$binary = Join-Path $dir 'win-unpacked\WorkSpaceAgent.exe'
$signer = $null
foreach ($path in @($binary, $installer)) {
  $signature = Get-AuthenticodeSignature -LiteralPath $path
  if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate) {
    throw "Release blocked. No valid Authenticode signature for $(Split-Path -Leaf $path)."
  }
  if ($signer -and $signer -ne $signature.SignerCertificate.Thumbprint) {
    throw 'Release blocked. The app and installer must have the same signer.'
  }
  $signer = $signature.SignerCertificate.Thumbprint
}
$digest = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$installer.sha256", "$digest  $name" + [char]10, [Text.Encoding]::ASCII)
Write-Output "Verified Windows release $name"
