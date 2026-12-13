$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
function Test-MissingTask($exception) {
    while ($null -ne $exception) {
        if ($exception.HResult -eq -2147024894) { return $true }
        $exception = $exception.InnerException
    }
    return $false
}
function Test-ExpiredMeeting($task, $now, $actionPath) {
    try {
        if ($task.Name -cnotmatch '^MTG-[a-f0-9]{64}$' -or $task.State -eq 4) { return $false }
        $definition = $task.Definition
        if ($definition.Triggers.Count -ne 1 -or $definition.Actions.Count -ne 1) { return $false }
        $trigger = $definition.Triggers.Item(1)
        $action = $definition.Actions.Item(1)
        $start = $trigger.StartBoundary
        if ($trigger.Type -ne 1 -or $start -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$' -or [datetime]$start -ge $now -or $action.Path -ine $actionPath) { return $false }
        if ($action.Arguments -cnotmatch '^-NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$') { return $false }
        $launch = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))
        $prefix = "Start-Process -FilePath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"
        $suffix = "')))"
        if (!$launch.StartsWith($prefix) -or !$launch.EndsWith($suffix)) { return $false }
        $encodedUrl = $launch.Substring($prefix.Length, $launch.Length - $prefix.Length - $suffix.Length)
        $url = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedUrl))
        $uri = [uri]$url
        if (!$uri.IsAbsoluteUri -or $uri.Scheme -notin @('http', 'https')) { return $false }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("${start}`n${url}"))).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        return $task.Name -ceq "MTG-$hash"
    } catch { return $false }
}
function Remove-ExpiredMeetings($folder, $actionPath) {
    $cleanup = @{ deleted = 0; errors = @() }
    try {
        $now = Get-Date
        $expired = @($folder.GetTasks(1) | Where-Object { Test-ExpiredMeeting $_ $now $actionPath })
        if ($expired.Count -ge 50) {
            foreach ($task in $expired) {
                try {
                    $current = $folder.GetTask($task.Name)
                    if (!(Test-ExpiredMeeting $current $now $actionPath)) { continue }
                    $folder.DeleteTask($task.Name, 0)
                    $cleanup.deleted++
                } catch { $cleanup.errors += "$($task.Name): $($_.Exception.Message)" }
            }
        }
    } catch { $cleanup.errors += $_.Exception.Message }
    return $cleanup
}
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
try { $folder = $service.GetFolder('\DailyNotes') }
catch {
    if (!(Test-MissingTask $_.Exception)) { throw }
    if ($payload.cleanupOnly) {
        @{ results = @(); cleanup = @{ deleted = 0; errors = @() } } | ConvertTo-Json -Depth 5 -Compress
        return
    }
    $folder = $service.GetFolder('\').CreateFolder('DailyNotes')
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$actionPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$cleanup = Remove-ExpiredMeetings $folder $actionPath
$results = @()
foreach ($meeting in $payload.meetings) {
    try {
        if ([datetime]$meeting.start -le [datetime]::Now) {
            $results += @{ title = $meeting.title; status = 'skipped' }
            continue
        }
        $name = 'MTG-' + $meeting.id
        $task = $null
        try { $task = $folder.GetTask($name) }
        catch {
            if (!(Test-MissingTask $_.Exception)) { throw }
        }
        if ($task) {
            $definition = $task.Definition
            if ($definition.Triggers.Count -ne 1 -or $definition.Actions.Count -ne 1 -or $definition.Triggers.Item(1).StartBoundary -ne $meeting.start -or $definition.Actions.Item(1).Arguments -cne $meeting.arguments -or $definition.Actions.Item(1).Path -ine $actionPath) {
                throw 'Existing task definition does not match the meeting.'
            }
            if ($definition.RegistrationInfo.Description -ceq $meeting.title) {
                $status = 'unchanged'
            } else {
                $definition.RegistrationInfo.Description = $meeting.title
                $null = $folder.RegisterTaskDefinition($name, $definition, 4, $null, $null, 3)
                $status = 'updated'
            }
        } else {
            $definition = $service.NewTask(0)
            $definition.RegistrationInfo.Description = $meeting.title
            $definition.Principal.UserId = $user
            $definition.Principal.LogonType = 3
            $definition.Principal.RunLevel = 0
            $definition.Settings.StartWhenAvailable = $false
            $definition.Settings.WakeToRun = $false
            $definition.Settings.DisallowStartIfOnBatteries = $false
            $definition.Settings.StopIfGoingOnBatteries = $false
            $trigger = $definition.Triggers.Create(1)
            $trigger.StartBoundary = $meeting.start
            $action = $definition.Actions.Create(0)
            $action.Path = $actionPath
            $action.Arguments = $meeting.arguments
            $null = $folder.RegisterTaskDefinition($name, $definition, 2, $user, $null, 3)
            $status = 'created'
        }
        $results += @{ title = $meeting.title; status = $status }
    } catch {
        $results += @{ title = $meeting.title; status = 'failed'; error = $_.Exception.Message }
    }
}
@{ results = @($results); cleanup = $cleanup } | ConvertTo-Json -Depth 5 -Compress
