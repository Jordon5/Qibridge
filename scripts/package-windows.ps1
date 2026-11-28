param(
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$NodeLicensePath
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json
$node = (Get-Command node.exe).Source
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
$output = [IO.Path]::GetFullPath($OutputDirectory)
$folder = Join-Path $output ('DSH Remote Console ' + $manifest.version)
$archive = Join-Path $output ('DSH-Remote-Console-' + $manifest.version + '-win-x64.zip')
if ((Test-Path -LiteralPath $folder) -or (Test-Path -LiteralPath $archive)) {
    throw 'Choose an output directory without an existing package for this version.'
}
& $node -e "process.exit(process.platform === 'win32' && process.arch === 'x64' ? 0 : 1)"
if ($LASTEXITCODE -ne 0) { throw 'An x64 Windows Node.js runtime is required.' }

$app = Join-Path $folder 'app'
$runtime = Join-Path $folder 'runtime'
New-Item -ItemType Directory -Path $app,$runtime -Force | Out-Null
Copy-Item -LiteralPath $node -Destination (Join-Path $runtime 'node.exe')
$nodeLicense = if ($NodeLicensePath) { $NodeLicensePath } else { Join-Path (Split-Path $node) 'LICENSE' }
if (!(Test-Path -LiteralPath $nodeLicense -PathType Leaf)) { throw 'Supply the LICENSE for the bundled Node.js version with -NodeLicensePath.' }
Copy-Item -LiteralPath $nodeLicense -Destination (Join-Path $runtime 'LICENSE')

& $node (Join-Path $project 'scripts\build-web.mjs') --check
if ($LASTEXITCODE -ne 0) { throw 'Build the web assets with npm run build:web before packaging.' }
foreach ($name in @('backend.mjs','managed-dsh.mjs','stream-replay.mjs','session-status.mjs','pi-client.mjs','engine-router.mjs','session-index.mjs','package.json','package-lock.json','public')) {
    Copy-Item -LiteralPath (Join-Path $project $name) -Destination $app -Recurse
}
Copy-Item -LiteralPath (Join-Path $project 'scripts\WindowsPackage.md') -Destination (Join-Path $folder '使用说明.md')

$cache = Join-Path $project 'node_modules\.windows-package-cache'
Push-Location $app
try {
    & cmd.exe /d /c npm ci --omit=dev --ignore-scripts --no-audit --no-fund --cache $cache
    if ($LASTEXITCODE -ne 0) { throw 'Production dependency installation failed.' }
} finally { Pop-Location }

$exe = Join-Path $folder 'DSH Remote Console.exe'
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$exe" (Join-Path $PSScriptRoot 'WindowsLauncher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
& tar.exe -a -cf $archive -C $output (Split-Path $folder -Leaf)
if ($LASTEXITCODE -ne 0) { throw 'ZIP creation failed.' }
Get-Item -LiteralPath $exe,$archive | Select-Object FullName,Length
