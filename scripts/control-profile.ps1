# Read-only, local Windows capability census. No screenshots, UI names, values, text, input or activation.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,UIAutomationClientsideProviders
# Load Microsoft's Win32 proxies in the client process only. No target objects are cached between calls.
$null = [System.Windows.Automation.AutomationElement]::RootElement
[System.Windows.Automation.ClientSettings]::RegisterClientSideProviders([UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable)
function Sample($q) {
    $AE = [System.Windows.Automation.AutomationElement]
    $CT = [System.Windows.Automation.ControlType]
    $h = [IntPtr]::new([long]$q.window_id)
    $root = $AE::FromHandle($h)
    if ($h -eq [IntPtr]::Zero -or $root.Current.ProcessId -ne $q.pid -or $root.Current.NativeWindowHandle -ne $q.window_id) {throw 'changed'}
    if ($q.leaf -eq $true) {
        $leaf = $root.Current.IsEnabled -and !$root.Current.IsOffscreen -and !$root.Current.IsPassword -and
            ($root.Current.ControlType -eq $CT::Window -or $root.Current.ControlType -eq $CT::Pane) -and
            $null -eq [System.Windows.Automation.TreeWalker]::RawViewWalker.GetFirstChild($root) -and
            !$root.GetCurrentPropertyValue($AE::IsInvokePatternAvailableProperty) -and
            !$root.GetCurrentPropertyValue($AE::IsValuePatternAvailableProperty) -and
            $root.Current.ProcessId -eq $q.pid -and $root.Current.NativeWindowHandle -eq $q.window_id
        return @{leaf=[bool]$leaf}
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $types = @($CT::Button, $CT::Edit, $CT::Document, $CT::TabItem, $CT::MenuItem)
    $conditions = @($types | Where-Object { $null -ne $_ } | ForEach-Object {
        [System.Windows.Automation.PropertyCondition]::new($AE::ControlTypeProperty, $_)
    })
    $filter = [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]$conditions)
    $cache = [System.Windows.Automation.CacheRequest]::new()
    $cache.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::None
    $cache.TreeScope = [System.Windows.Automation.TreeScope]::Element
    foreach ($property in @($AE::ControlTypeProperty,$AE::IsEnabledProperty,$AE::IsOffscreenProperty,$AE::IsPasswordProperty,
        $AE::IsInvokePatternAvailableProperty,$AE::IsValuePatternAvailableProperty)) { $cache.Add($property) }
    $lease = $cache.Activate()
    try {
        $rows = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $filter)
        if ($q.label) {
            # Ask the UIA provider for an exact match against a fixed control label.
            # Do not request the Name, Value, Text or document URL of any item.
            $named = [System.Windows.Automation.PropertyCondition]::new($AE::NameProperty,[string]$q.label)
            $controls = [System.Windows.Automation.AndCondition]::new($filter,$named)
            $found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$controls)
        }
    } finally { $lease.Dispose() }
    if ($rows.Count -gt 2000) {throw 'too many controls'}
    $counts = @{buttons=0;invoke=0;editors=0;value=0;documents=0;navigation=0}
    foreach ($row in $rows) {
        $c = $row.Cached
        if ($c.IsOffscreen -or !$c.IsEnabled -or $c.IsPassword) { continue }
        if ($c.ControlType -eq $CT::Button) {
            $counts.buttons++
            if ($row.GetCachedPropertyValue($AE::IsInvokePatternAvailableProperty) -eq $true) { $counts.invoke++ }
        } elseif ($c.ControlType -eq $CT::Edit) {
            $counts.editors++
            if ($row.GetCachedPropertyValue($AE::IsValuePatternAvailableProperty) -eq $true) { $counts.value++ }
        } elseif ($c.ControlType -eq $CT::Document) { $counts.documents++ }
        else { $counts.navigation++ }
    }
    if ($q.label) {
        $counts.matches = 0
        foreach ($item in $found) {
            if (!$item.Cached.IsOffscreen -and $item.Cached.IsEnabled -and !$item.Cached.IsPassword) { $counts.matches++ }
        }
    }
    $counts.walk_ms = $clock.ElapsedMilliseconds
    if ($root.Current.ProcessId -ne $q.pid -or $root.Current.NativeWindowHandle -ne $q.window_id) {throw 'changed'}
    return $counts
}
while ($null -ne ($line = [Console]::ReadLine())) {
    try {
        $reply = Sample ($line | ConvertFrom-Json)
        [Console]::WriteLine(($reply | ConvertTo-Json -Compress))
    } catch { [Console]::WriteLine('{"error":"unavailable"}') }
}
