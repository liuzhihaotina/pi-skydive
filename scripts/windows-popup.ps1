# One short-lived Windows 11 foreground check. No generic UI actions, launch, keys or settings.
# Windows PowerShell 5 reads scripts as ANSI by default; keep this file ASCII and the pipes UTF-8.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function reply($row) { [Console]::WriteLine(($row | ConvertTo-Json -Compress)) }
function now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function pickers { Get-Process -Name OpenWith -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } }
function stamp([string]$path) {
    if ($path -notmatch '^[A-Z]:\\[^\x00-\x1f<>:"|?*]+\.docx$' -or [IO.Path]::GetFullPath($path) -cne $path -or
        [IO.DriveInfo]::new($path.Substring(0,3)).DriveType -ne 'Fixed') { throw 'path' }
    $dir = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($path))
    $parents = @()
    while ($null -ne $dir) { $parents += $dir; $dir = $dir.Parent }
    for ($i = $parents.Length - 1; $i -ge 0; $i--) {
        if (!$parents[$i].Exists -or ($parents[$i].Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'link' }
    }
    $f = [IO.FileInfo]::new($path)
    if (!$f.Exists -or $f.Length -le 0 -or ($f.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'file' }
    return "$($f.Length):$($f.LastWriteTimeUtc.Ticks)"
}
try {
    $request = [Console]::ReadLine() | ConvertFrom-Json
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($request.action -ceq 'arm') {
        $mark = stamp $request.file
        if (@(pickers).Count -ne 0) { throw 'existing picker' }
        reply @{kind='armed';since=(now);stamp=$mark}; exit
    }
    if ($request.action -cnotin @('resolve','inspect')) { throw 'action' }
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Popup {
    [StructLayout(LayoutKind.Sequential)] struct GUI {
        public int size,flags; public IntPtr active,focus,capture,menu,move,caret; public int l,t,r,b;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h,uint mode);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint id,ref GUI info);
    [StructLayout(LayoutKind.Sequential)] struct Last { public uint size, tick; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Last info);
    public static uint LastInput() { var i=new Last(); i.size=(uint)Marshal.SizeOf(i); if (!GetLastInputInfo(ref i)) throw new InvalidOperationException(); return i.tick; }
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,uint cmd);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr h,string name);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder buf,int n);
    public static uint Owner(IntPtr h) { uint p; return GetWindowThreadProcessId(h,out p)==0 ? 0 : p; }
    public static string ClassOf(IntPtr h) { var b=new StringBuilder(128); GetClassName(h,b,128);return b.ToString(); }
    public static bool Dialog(IntPtr h) { return ClassOf(h)=="#32770" || GetWindow(h,4)!=IntPtr.Zero; }
    public static IntPtr Focus(IntPtr h,uint process) {
        GUI g = new GUI(); g.size=Marshal.SizeOf(g);
        if (h==IntPtr.Zero || h!=GetForegroundWindow() || !IsWindowVisible(h) || !IsWindowEnabled(h) ||
            Owner(h)!=process || ClassOf(h)!="Open With" || !GetGUIThreadInfo(0,ref g) || g.active!=h ||
            g.menu!=IntPtr.Zero || g.capture!=IntPtr.Zero || g.move!=IntPtr.Zero || g.focus==IntPtr.Zero ||
            GetAncestor(g.focus,2)!=h || Owner(g.focus)!=process || ClassOf(g.focus)!="InputSiteWindowClass") return IntPtr.Zero;
        return g.focus;
    }
    public static bool Bound(IntPtr h,string key,long value) { return value>0 && GetProp(h,key).ToInt64()==value; }
}
'@
    function activeFile {
        # Do not open a COM instance or read any document content. Only compare the active Writer path.
        try {
            $fg = [Popup]::GetForegroundWindow()
            $proc = Get-Process -Id ([Popup]::Owner($fg))
            if ($proc.ProcessName -ine 'wps' -or $proc.SessionId -ne $session) { return $false }
            $app = [Runtime.InteropServices.Marshal]::GetActiveObject('KWPS.Application')
            $child = [IntPtr]::new([long]$app.ActiveWindow.Hwnd)
            return $child -ne [IntPtr]::Zero -and [Popup]::GetAncestor($child,2) -eq $fg -and
                [string]::Equals($app.ActiveDocument.FullName,$request.file,[StringComparison]::OrdinalIgnoreCase) -and
                [Popup]::GetForegroundWindow() -eq $fg -and [long]$app.ActiveWindow.Hwnd -eq $child.ToInt64()
        } catch { return $false }
    }
    function control($nodes, $id, $type) {
        $matchesById = @($nodes | Where-Object { $_.Current.AutomationId -ceq $id })
        if ($matchesById.Count -ne 1) { throw 'not unique' }
        $c = $matchesById[0].Current
        if ($c.ProcessId -ne $owner -or $c.ControlType.ProgrammaticName -cne "ControlType.$type" -or $c.IsOffscreen -or
            !$c.IsEnabled -or $c.BoundingRectangle.IsEmpty) { throw 'disabled' }
        return $matchesById[0]
    }
    function readPicker {
        if ($focus -eq [IntPtr]::Zero -or [Popup]::Focus($h,$owner) -ne $focus) { throw 'focus' }
        # The top-level window has an empty title and an empty UIA subtree. Its input site owns the WinUI peers.
        $site = [System.Windows.Automation.AutomationElement]::FromHandle($focus)
        $tree = [System.Windows.Automation.TreeScope]::Descendants
        $nodes = $site.FindAll($tree,[System.Windows.Automation.Condition]::TrueCondition)
        $head = control $nodes 'HeaderTextBlock' 'Text'
        if ($head.Current.Name -notmatch '^(?:\u9009\u62e9\u4e00\u4e2a\u5e94\u7528\u4ee5\u6253\u5f00\u6b64\s*\.docx\s*\u6587\u4ef6|(?:Select|Choose) an app to open this \.docx file)$') { throw 'not docx' }
        $list = control $nodes 'OpenWith_GroupedAppList' 'List'
        # Windows uses a different id if the caller did not offer registration. Never match by caption alone.
        $buttons = @($nodes | Where-Object { $_.Current.AutomationId -cin @('OpenWith_OnceButton','OpenWith_SingleButton') })
        if ($buttons.Count -ne 1) { throw 'ambiguous one-time action' }
        $once = control $nodes $buttons[0].Current.AutomationId 'Button'
        if ($once.Current.Name -notmatch '^(?:\u4ec5\u4e00\u6b21|Just once)$') { throw 'button' }
        $items = @($list.FindAll($tree,[System.Windows.Automation.Condition]::TrueCondition) | Where-Object {
            $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::ListItem -and $_.Current.Name -ceq 'WPS Office' })
        if ($items.Count -ne 1 -or $items[0].Current.ProcessId -ne $owner -or !$items[0].Current.IsEnabled -or
            $items[0].Current.IsOffscreen -or $items[0].Current.BoundingRectangle.IsEmpty) { throw 'app' }
        $item = $items[0].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $selected = $item.Current.IsSelected
        $selection = $list.GetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern).Current.GetSelection()
        if ($selection.Count -gt 1 -or $selected -ne ($selection.Count -eq 1 -and $selection[0].Equals($items[0]))) { throw 'selection' }
        $invoke = $once.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $signature = ($items[0].GetRuntimeId() -join '.') + ':' + ($once.GetRuntimeId() -join '.')
        return @{selected=$selected; item=$item; invoke=$invoke; signature=$signature}
    }
    function dispatch($step,$sample) {
        if ((stamp $request.file) -cne $request.stamp -or (now) - $request.since -gt 30000) { throw 'intent expired' }
        reply @{offer=$step;pid=$owner;window_id=$h.ToInt64()}
        $permit = [Console]::ReadLine() | ConvertFrom-Json
        if ($permit.step -cne $step -or $permit.identity -cnotmatch '^(PiComputerUse\.[a-f0-9]{32}):(\d+):(\d+)$') { throw 'no admission' }
        $key = $Matches[1]; $processId = [long]$Matches[2]; $value = [long]$Matches[3]
        $fresh = readPicker
        $age = (now) - $permit.at
        if ($owner -ne $processId -or $age -lt 0 -or $age -gt 650 -or $sample.signature -cne $fresh.signature -or
            [Popup]::LastInput() -ne $lastInput -or (now) - $request.since -gt 30000 -or
            $sample.selected -ne $fresh.selected -or [Popup]::Focus($h,$owner) -ne $focus -or ![Popup]::Bound($h,$key,$value)) { throw 'changed' }
        if ($step -ceq 'select' -and !$fresh.selected) { $fresh.item.Select() }
        elseif ($step -ceq 'once' -and $fresh.selected) { $fresh.invoke.Invoke() }
        else { throw 'unexpected step' }
    }
    $inspect = $request.action -ceq 'inspect'
    $deadline = (now) + 2200
    do {
        $h = [Popup]::GetForegroundWindow(); $owner = [Popup]::Owner($h)
        if ($owner -eq 0) { throw 'foreground' }
        $process = Get-Process -Id $owner
        if ($process.Path -ieq "$env:SystemRoot\System32\OpenWith.exe" -and $process.SessionId -eq $session -and [Popup]::ClassOf($h) -ceq 'Open With') { break }
        if ($inspect) { $kind = if ([Popup]::Dialog($h)) { 'dialog' } else { 'other' }; reply @{kind=$kind}; exit }
        if (activeFile) { reply @{kind='verified'}; exit }
        if ([Popup]::Dialog($h) -or (now) -ge $deadline) { throw 'unrelated' }
        Start-Sleep -Milliseconds 70
    } while ($true)
    if (!$inspect -and ([DateTimeOffset]::new($process.StartTime).ToUnixTimeMilliseconds() -le $request.since -or @(pickers).Count -ne 1)) { throw 'old or ambiguous' }
    $focus = [Popup]::Focus($h,$owner)
    $lastInput = [Popup]::LastInput()
    try { $sample = readPicker } catch { reply @{kind='open_with'}; exit }
    if ($inspect) { reply @{kind='docx_picker';selected=$sample.selected}; exit }
    if (!$sample.selected) {
        dispatch 'select' $sample
        $previous = $sample; $sample = readPicker
        if (!$sample.selected -or $sample.signature -cne $previous.signature) { throw 'selection unverified' }
    }
    dispatch 'once' $sample
    $deadline = (now) + 5200
    do {
        if (activeFile) { reply @{kind='verified'}; exit }
        Start-Sleep -Milliseconds 80
    } while ((now) -lt $deadline)
    reply @{kind='unverified'}
} catch { reply @{kind='unrelated'} }
