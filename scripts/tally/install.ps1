[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string] $PythonPath,
    [Parameter(Mandatory)][PSCredential] $TaskCredential,
    [Security.SecureString] $ConnectorToken,
    [ValidateSet('wide', 'period', 'none')][string] $DateVariables = 'wide',
    [ValidateSet('compact-typed', 'display-typed', 'display-untyped', 'compact-untyped')][string] $DateFormat = 'compact-typed',
    [ValidateSet('auto', 'identity', 'date')][string] $DetailPartition = 'auto',
    [ValidateRange(1, 64)][int] $DetailBatchSize = 12,
    [ValidateRange(1, 64)][int] $DetailResponseMib = 16,
    [ValidateSet('utf-8', 'utf-16', 'auto')][string] $DetailRequestEncoding = 'utf-16',
    [string] $InstallPath = (Join-Path $env:ProgramData 'AltonTallyConnector')
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$account = [Security.Principal.NTAccount]::new($TaskCredential.UserName)
if ($account.Translate([Security.Principal.SecurityIdentifier]).Value -ne $identity.User.Value) {
    throw 'Run the installer as the same Windows account that will run the task so DPAPI can decrypt its credential.'
}
$root = [IO.Path]::GetFullPath($InstallPath)
if ($root -eq [IO.Path]::GetPathRoot($root)) { throw 'Choose a dedicated connector directory.' }
$python = (Get-Item -LiteralPath $PythonPath).FullName
$marker = Join-Path $root '.alton-tally-connector'
if ((Test-Path -LiteralPath $root) -and -not (Test-Path -LiteralPath $marker)) {
    throw 'The installation directory already exists and has no Tally connector marker.'
}
if ((Test-Path -LiteralPath $root) -and ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The installation directory must be a local, non-reparse directory.'
}
if (-not $PSCmdlet.ShouldProcess($root, 'Install the Alton Tally connector and register its scheduled task')) { return }

if (-not $ConnectorToken) { $ConnectorToken = Read-Host 'Dedicated Tally connector token' -AsSecureString }
$secret = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ConnectorToken)
try {
    if ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($secret) -cnotmatch '^[a-f0-9]{64}$') {
        throw 'The connector token must contain 64 lowercase hexadecimal characters.'
    }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secret)
}

$taskName = 'Alton TallyPrime Phase 2 Connector'
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing -and -not (Test-Path -LiteralPath $marker)) {
    throw 'The Tally scheduled task belongs to an existing installation.'
}
if ($existing -and -not $existing.Actions.Arguments.Contains('"' + $root + '"')) {
    throw 'The scheduled task points to another installation.'
}
if ($existing -and $existing.State -eq 'Running') { throw 'Stop the connector task before changing its installation.' }

$security = New-Object Security.AccessControl.DirectorySecurity
$security.SetAccessRuleProtection($true, $false)
foreach ($sid in @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544') | Select-Object -Unique) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl',
        'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
}
if (-not (Test-Path -LiteralPath $root)) { [void][IO.Directory]::CreateDirectory($root, $security) }
Set-Acl -LiteralPath $root -AclObject $security
Set-Content -LiteralPath $marker -Value 'Alton Tally connector installation' -Encoding ASCII
foreach ($file in @('connector.py', 'phase2.py', 'phase2_extract.py', 'reports.py', 'report_controls.py', 'tally_xml.py', 'detail_batches.py')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $root $file)
}
$encrypted = Join-Path $root 'credential.dpapi.new'
$ConnectorToken | ConvertFrom-SecureString | Set-Content -LiteralPath $encrypted -Encoding ASCII
Move-Item -LiteralPath $encrypted -Destination (Join-Path $root 'credential.dpapi') -Force

$script = Join-Path $root 'connector.py'
$arguments = ('-B "{0}" --phase2 --job scheduled --state-dir "{1}" --date-variables {2} --date-format {3} ' +
    '--detail-partition {4} --detail-batch-size {5} --detail-response-mib {6} --detail-request-encoding {7}') -f
    $script, $root, $DateVariables, $DateFormat, $DetailPartition, $DetailBatchSize, $DetailResponseMib, $DetailRequestEncoding
$action = New-ScheduledTaskAction -Execute $python -Argument $arguments -WorkingDirectory $root
$startup = New-ScheduledTaskTrigger -AtStartup
$daily = New-ScheduledTaskTrigger -Daily -At ([datetime]::Today)
$daily.Repetition = (New-ScheduledTaskTrigger -Once -At ([datetime]::Today) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 1)).Repetition
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)
$registration = @{
    TaskName = $taskName; Action = $action; Trigger = @($startup, $daily); Settings = $settings
    User = $TaskCredential.UserName; Password = $TaskCredential.GetNetworkCredential().Password
    RunLevel = 'Limited'; Force = $true
}
try {
    Register-ScheduledTask @registration | Out-Null
} finally {
    $registration.Remove('Password')
}
Write-Output "Installed the connector task. Its protected state directory is $root."
