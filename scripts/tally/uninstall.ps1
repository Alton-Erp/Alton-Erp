[CmdletBinding(SupportsShouldProcess)]
param([string] $InstallPath = (Join-Path $env:ProgramData 'AltonTallyConnector'))

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($InstallPath)
$marker = Join-Path $root '.alton-tally-connector'
if ($root -eq [IO.Path]::GetPathRoot($root) -or -not (Test-Path -LiteralPath $marker)) {
    throw 'The selected directory is not a marked Alton Tally connector installation.'
}
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The selected installation directory is a reparse point.'
}
$taskName = 'Alton TallyPrime Phase 2 Connector'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task -and -not $task.Actions.Arguments.Contains('"' + $root + '"')) {
    throw 'The task points to another installation.'
}
if ($PSCmdlet.ShouldProcess($root, 'Unregister the Tally connector task and remove its local credential')) {
    if ($task) {
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    foreach ($name in @('credential.dpapi', 'credential.dpapi.new', 'connector.py', 'phase2.py', 'phase2_extract.py', 'reports.py', 'report_controls.py', 'tally_xml.py', 'detail_batches.py')) {
        $file = Join-Path $root $name
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
    }
    Write-Output "Removed the task and local credential. The protected queue, configuration, and logs are retained at $root."
}
