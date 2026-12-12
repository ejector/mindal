# Mindal shell integration for PowerShell (pwsh and Windows PowerShell). Mindal starts the shell
# with `-NoExit -Command` loading this file after the user's profiles; that command sets
# $global:__MindalNonce first (not the environment: the profiles and their programs never get it;
# the process table shows that command line to the user's own processes).
# Adds OSC 133 prompt marks (A prompt start, B command start, C command runs (with PSReadLine
# only), D;<exit code>;<nonce> command end), OSC 633 E with the command line and the session's nonce
# before C (as VS Code's shell integration sends it; with PSReadLine only), OSC 7 with the current
# folder, and puts the folder with the `mindal` CLI first on PATH after the profiles and at every
# prompt.
if (-not $global:__MindalLoaded) {
    $global:__MindalLoaded = $true
    # The nonce sent with each command line and command end: a global variable, out of the programs' environment.
    if ($null -eq $global:__MindalNonce) { $global:__MindalNonce = '' }
    $global:__MindalLastHistoryId = $null
    $global:__MindalOriginalPrompt = $function:prompt

    function global:__MindalFixPath {
        if ($env:MINDAL_BIN) {
            $sep = [IO.Path]::PathSeparator
            $rest = @($env:PATH -split [regex]::Escape($sep) | Where-Object { $_ -and $_ -ne $env:MINDAL_BIN })
            $env:PATH = (@($env:MINDAL_BIN) + $rest) -join $sep
        }
    }
    __MindalFixPath

    # An OSC 633 value, escaped as VS Code does: \ → \\, ; → \x3b, characters below 0x20 → \xNN.
    function global:__MindalEscape([string]$value) {
        [regex]::Replace($value, '[\x00-\x1f\\;]', {
            param($match)
            $code = [int][char]$match.Value
            if ($code -eq 92) { '\\' } else { '\x{0:x2}' -f $code }
        })
    }

    function global:prompt {
        $ok = $global:?
        $code = $global:LASTEXITCODE
        $esc = [char]27
        $bel = [char]7
        $out = ''
        __MindalFixPath
        $last = Get-History -Count 1
        if ($last -and $last.Id -ne $global:__MindalLastHistoryId) {
            $global:__MindalLastHistoryId = $last.Id
            $exit = if ($ok) { 0 } elseif ($code) { $code } else { 1 }
            $out += "$esc]133;D;$exit;$global:__MindalNonce$bel"
        }
        if ($PWD.Provider.Name -eq 'FileSystem') {
            $path = $PWD.ProviderPath -replace '\\', '/'
            if (-not $path.StartsWith('/')) { $path = '/' + $path }
            $encoded = ($path -split '/' | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
            $out += "$esc]7;file://$([Environment]::MachineName)$encoded$bel"
        }
        $out += "$esc]133;A$bel"
        $text = if ($global:__MindalOriginalPrompt) { & $global:__MindalOriginalPrompt } else { "PS $($PWD.Path)> " }
        $global:LASTEXITCODE = $code
        return "$out$text$esc]133;B$bel"
    }

    # E (the line) and C (a command line runs) once PSReadLine has read the line and before it
    # runs, as VS Code does. Without PSReadLine neither is sent.
    if (Get-Module -Name PSReadLine) {
        $global:__MindalOriginalReadLine = $function:PSConsoleHostReadLine
        function global:PSConsoleHostReadLine {
            $line = $global:__MindalOriginalReadLine.Invoke()
            $escaped = __MindalEscape ([string]$line)
            [Console]::Write("$([char]27)]633;E;$escaped;$global:__MindalNonce$([char]7)$([char]27)]133;C$([char]7)")
            $line
        }
    }
}
