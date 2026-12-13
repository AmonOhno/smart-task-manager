$ErrorActionPreference = 'Stop'
$script:tasks = @{}
$script:registrations = @()
function New-Collection($item) {
    $collection = [pscustomobject]@{ Count = 1; Value = $item }
    $collection | Add-Member ScriptMethod Item { param($index) $this.Value }
    $collection | Add-Member ScriptMethod Create { param($type) $this.Value }
    return $collection
}
$script:mockFolder = [pscustomobject]@{}
$script:mockFolder | Add-Member ScriptMethod GetTasks { param($flags) @($script:tasks.Values) }
$script:mockFolder | Add-Member ScriptMethod DeleteTask {
    param($name, $flags)
    if ($name -eq $script:failDelete) { throw 'Mock deletion denied' }
    $script:tasks.Remove($name)
}
$script:mockFolder | Add-Member ScriptMethod GetTask {
    param($name)
    if (!$script:tasks.ContainsKey($name)) {
        throw (New-Object System.Runtime.InteropServices.COMException('Not found', -2147024894))
    }
    return $script:tasks[$name]
}
$script:mockFolder | Add-Member ScriptMethod RegisterTaskDefinition {
    param($name, $definition, $flags, $user, $password, $logon)
    if ($flags -notin @(2, 4) -or $logon -ne 3) { throw 'Unexpected registration options' }
    $script:registrations += $flags
    $script:tasks[$name] = [pscustomobject]@{ Definition = $definition }
}
$mockService = [pscustomobject]@{}
$mockService | Add-Member ScriptMethod Connect {}
$mockService | Add-Member ScriptMethod GetFolder {
    param($name)
    if ($name -cne '\DailyNotes') { throw 'Access outside managed folder' }
    return $script:mockFolder
}
$mockService | Add-Member ScriptMethod NewTask {
    param($flags)
    return [pscustomobject]@{
        RegistrationInfo = [pscustomobject]@{ Description = '' }
        Principal = [pscustomobject]@{ UserId = ''; LogonType = 0; RunLevel = 0 }
        Settings = [pscustomobject]@{ StartWhenAvailable = $true; WakeToRun = $true; DisallowStartIfOnBatteries = $true; StopIfGoingOnBatteries = $true }
        Triggers = (New-Collection ([pscustomobject]@{ StartBoundary = ''; Type = 1 }))
        Actions = (New-Collection ([pscustomobject]@{ Path = ''; Arguments = '' }))
    }
}
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'schedule-meetings.ps1'))
$source = $source.Replace('$service = New-Object -ComObject ''Schedule.Service''', '$service = $mockService')
$result = . ([scriptblock]::Create($source))
if ($script:registrations.Count -ne 2 -or $script:registrations[0] -ne 2 -or $script:registrations[1] -ne 4) { throw "Expected exactly one create and one title update: $result / $script:registrations" }
if ($script:tasks.Count -ne 1) { throw 'Duplicate registration' }
$task = @($script:tasks.Values)[0].Definition
if ($task.RegistrationInfo.Description -cne 'Updated' -or $task.Actions.Item(1).Arguments -cne 'safe-arguments' -or $task.Triggers.Item(1).StartBoundary -ne '2099-01-02T10:00:00') { throw 'Title-only update failed' }
function Add-Fixture($fixture, $name, $state = 3) {
    $definition = $mockService.NewTask(0)
    $definition.Triggers.Item(1).StartBoundary = $fixture.start
    $definition.Actions.Item(1).Path = $actionPath
    $definition.Actions.Item(1).Arguments = $fixture.arguments
    $script:tasks[$name] = [pscustomobject]@{ Name = $name; State = $state; Definition = $definition }
}
foreach ($count in @(49, 50, 51)) {
    $script:tasks = @{}
    for ($i = 0; $i -lt $count; $i++) {
        $fixture = $payload.cleanupFixtures[$i]
        Add-Fixture $fixture ('MTG-' + $fixture.id)
    }
    Add-Fixture $payload.futureFixture ('MTG-' + $payload.futureFixture.id)
    Add-Fixture $payload.runningFixture ('MTG-' + $payload.runningFixture.id) 4
    Add-Fixture $payload.cleanupFixtures[0] 'Manual-task'
    Add-Fixture $payload.cleanupFixtures[0] ('MTG-' + ('f' * 64))
    $cleanup = Remove-ExpiredMeetings $script:mockFolder $actionPath
    $expected = if ($count -lt 50) { 0 } else { $count }
    if ($cleanup.deleted -ne $expected -or $cleanup.errors.Count -ne 0 -or $script:tasks.Count -ne ($count + 4 - $expected)) { throw "Cleanup threshold/scope failure at $count : $($cleanup | ConvertTo-Json -Compress)" }
}
$script:tasks = @{}
foreach ($fixture in $payload.cleanupFixtures) { Add-Fixture $fixture ('MTG-' + $fixture.id) }
$script:failDelete = 'MTG-' + $payload.cleanupFixtures[0].id
$cleanup = Remove-ExpiredMeetings $script:mockFolder $actionPath
if ($cleanup.deleted -ne 50 -or $cleanup.errors.Count -ne 1 -or $script:tasks.Count -ne 1) { throw 'Partial cleanup failure was not reported accurately' }
$result
