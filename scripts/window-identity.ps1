# Session-owned window lifetime markers. No UI capture, input, or app launch.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class PiWindowIdentity {
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr GetProp(IntPtr hwnd, string name);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr RemoveProp(IntPtr hwnd, string name);

    // An optional foreground hint on the post-capture identity check. Never input authority.
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h, System.Text.StringBuilder name, int size);
    public static string PopupHint(IntPtr hwnd) {
        IntPtr front = GetForegroundWindow();
        if (front == IntPtr.Zero || front == hwnd || !IsWindowVisible(front)) return null;
        var name = new System.Text.StringBuilder(64);
        if (GetClassName(front, name, 64) == 0) return null;
        if (name.ToString() == "Open With") return "open_with";
        return name.ToString() == "#32770" || GetWindow(front, 4) == hwnd ? "dialog" : null;
    }

    // For local UIA flows only. No titles, content or other window ids leave this check.
    private delegate bool Visit(IntPtr h, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit visit, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr h, uint command);
    public static bool FlowReady(IntPtr hwnd, uint owner) {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || !IsWindowEnabled(hwnd)) return false;
        IntPtr popup = GetWindow(hwnd, 6 /* GW_ENABLEDPOPUP */);
        if (popup != IntPtr.Zero && popup != hwnd) return false;
        bool seen = false;
        bool complete = EnumWindows(delegate(IntPtr other, IntPtr unused) {
            if (other == hwnd) { seen = true; return true; }
            uint pid;
            return !IsWindowVisible(other) || (GetWindowThreadProcessId(other, out pid) != 0 && pid != owner &&
                GetWindow(other, 4 /* GW_OWNER */) != hwnd);
        }, IntPtr.Zero);
        return seen && complete;
    }
}
'@
$key = 'PiComputerUse.' + [Guid]::NewGuid().ToString('N')
$next = 0L
$owned = @{}
try {
    while ($null -ne ($line = [Console]::ReadLine())) {
        try {
            $request = $line | ConvertFrom-Json
            $hwnd = [IntPtr]::new([long]$request.window_id)
            $owner = [uint32]0
            $thread = [PiWindowIdentity]::GetWindowThreadProcessId($hwnd, [ref]$owner)
            $identity = $null
            if ($thread -ne 0 -and $owner -eq [uint32]$request.pid) {
                $value = [PiWindowIdentity]::GetProp($hwnd, $key).ToInt64()
                if ($value -eq 0 -and $request.create) {
                    $next++
                    if ([PiWindowIdentity]::SetProp($hwnd, $key, [IntPtr]::new($next))) {
                        $value = $next
                        $owned[[long]$request.window_id] = $value
                    }
                }
                if ($value -ne 0) { $identity = $key + ':' + $owner + ':' + $value }
            }
            $reply = @{ identity = $identity }
            if ($request.popup_hint -eq $true -and $null -ne $identity) {
                $reply.popup_hint = [PiWindowIdentity]::PopupHint($hwnd)
            }
            if ($request.flow -eq $true) {
                $reply.flow_ready = $null -ne $identity -and [PiWindowIdentity]::FlowReady($hwnd, $owner) -and ([PiWindowIdentity]::GetProp($hwnd, $key).ToInt64() -eq $value)
            }
            [Console]::WriteLine(($reply | ConvertTo-Json -Compress))
        } catch {
            [Console]::WriteLine((@{ error = $_.Exception.Message } | ConvertTo-Json -Compress))
        }
    }
} finally {
    foreach ($handle in @($owned.Keys)) {
        $hwnd = [IntPtr]::new([long]$handle)
        if ([PiWindowIdentity]::GetProp($hwnd, $key).ToInt64() -eq $owned[$handle]) {
            [void][PiWindowIdentity]::RemoveProp($hwnd, $key)
        }
    }
}
