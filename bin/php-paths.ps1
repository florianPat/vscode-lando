# Lando PHP wrapper path translation (Windows), called by php.bat when
# VSCODE_LANDO_PATH_MAP is set: translates host paths in the arguments and the
# working directory into the container, then runs PHP there with docker exec.

$map = @()
foreach ($pair in ($env:VSCODE_LANDO_PATH_MAP -split ';')) {
    $parts = $pair -split '\|', 2
    if ($parts.Count -eq 2 -and $parts[0] -and $parts[1]) {
        $map += , @($parts[0].TrimEnd('\', '/'), $parts[1])
    }
}

function ConvertTo-RemotePath([string] $value) {
    foreach ($entry in $map) {
        $local = $entry[0]
        if ($value.Equals($local, [StringComparison]::OrdinalIgnoreCase) -or
            $value.StartsWith("$local\", [StringComparison]::OrdinalIgnoreCase) -or
            $value.StartsWith("$local/", [StringComparison]::OrdinalIgnoreCase)) {
            return $entry[1] + ($value.Substring($local.Length) -replace '\\', '/')
        }
    }
    return $null
}

# $args would split "--option=c:\path" at the colon, so read the arguments as the OS passed them.
$commandLine = [Environment]::GetCommandLineArgs()
$scriptIndex = 0
for ($i = 0; $i -lt $commandLine.Count; $i++) {
    if ($commandLine[$i].EndsWith('php-paths.ps1', [StringComparison]::OrdinalIgnoreCase)) { $scriptIndex = $i; break }
}
$phpArgs = @($commandLine | Select-Object -Skip ($scriptIndex + 1))

$translated = @()
foreach ($arg in $phpArgs) {
    $value = [string] $arg
    $remote = $null
    if ($value -match '^(--[^=]+=)(.+)$') {
        $option = $Matches[1]
        $remote = ConvertTo-RemotePath $Matches[2]
        if ($remote) { $remote = $option + $remote }
    } else {
        $remote = ConvertTo-RemotePath $value
    }
    if ($remote) { $translated += $remote } else { $translated += $value }
}

$workdir = ConvertTo-RemotePath (Get-Location).Path
if (-not $workdir) { $workdir = $env:VSCODE_LANDO_EXEC_CWD }

$dockerArgs = @('exec', '-i', '-w', $workdir)
if ($env:VSCODE_LANDO_EXEC_USER) { $dockerArgs += @('-u', $env:VSCODE_LANDO_EXEC_USER) }
$dockerArgs += @($env:VSCODE_LANDO_PHP_CONTAINER, 'php')

& docker @dockerArgs @translated
exit $LASTEXITCODE
