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

    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,System.Text.StringBuilder b,int n);
    public static bool Caption(IntPtr h,string title) {
        var b=new System.Text.StringBuilder(512);
        if(String.IsNullOrWhiteSpace(title)||GetWindowText(h,b,512)==0)return false;
        return b.ToString().StartsWith(title+" - ",StringComparison.Ordinal);
    }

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

    // Guard an explicitly requested batch type or correction. A missing UIA Value is not proof
    // of an empty field. Only standard unmasked Win32 Edit controls expose this independent check.
    [StructLayout(LayoutKind.Sequential)] struct GUI {
        public int size,flags; public IntPtr active,focus,capture,menu,move,caret; public int l,t,r,b;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint id,ref GUI info);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint mode);
    [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern int GetStyle(IntPtr h,int index);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h,uint msg,IntPtr count,System.Text.StringBuilder text,uint flags,uint timeout,out IntPtr result);
    [StructLayout(LayoutKind.Sequential)] struct Last { public uint size, tick; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Last info);
    public static long InputTick() {
        var last=new Last();last.size=(uint)Marshal.SizeOf(last);
        return GetLastInputInfo(ref last)?(long)last.tick:-1L;
    }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    public static string Draft(IntPtr root,uint pid,string expected,int x,int y,int width,int height,string kind) {
        GUI g=new GUI();g.size=Marshal.SizeOf(g);
        if(expected==null || expected.Length>2000 || root!=GetForegroundWindow() || !GetGUIThreadInfo(0,ref g) ||
            g.active!=root || g.focus==IntPtr.Zero || g.capture!=IntPtr.Zero || g.menu!=IntPtr.Zero || g.move!=IntPtr.Zero ||
            GetAncestor(g.focus,2)!=root || !IsWindowVisible(g.focus) || !IsWindowEnabled(g.focus)) return null;
        uint p;var name=new System.Text.StringBuilder(256);
        if(GetWindowThreadProcessId(g.focus,out p)==0 || p!=pid || GetClassName(g.focus,name,256)==0)return null;
        string cls=name.ToString();
        bool plain=cls=="Edit" || cls.StartsWith("WindowsForms10.EDIT.",StringComparison.Ordinal);
        bool rich=System.Text.RegularExpressions.Regex.IsMatch(cls,@"^(?:WindowsForms10\.)?RichEdit(?:20W|50W|D2DPT)(?:\.|$)",System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if(kind=="rich" ? !rich : !plain || (kind!="plain" && kind!="multiline"))return null;
        // UIA frames are physical pixels. Scope DPI awareness to this private peer thread.
        var previous=SetThreadDpiAwarenessContext(new IntPtr(-4));
        if(previous==IntPtr.Zero)return null;
        try {
            Rect r;
            if(!GetWindowRect(g.focus,out r) || r.left!=x || r.top!=y || r.right-x!=width || r.bottom-y!=height)return null;
        } finally { SetThreadDpiAwarenessContext(previous); }
        int style=GetStyle(g.focus,-16);
        if(style==0 || (style & (0x20 | 0x800))!=0)return null; // password or read-only
        if((kind=="multiline" || expected.Contains("\n")) && (style & 4)==0)return null;
        var text=new System.Text.StringBuilder(4002);IntPtr result;
        if(SendMessageTimeout(g.focus,13,new IntPtr(text.Capacity),text,2,100,out result)==IntPtr.Zero ||
           result.ToInt64()!=text.Length || text.Length>=4001 || root!=GetForegroundWindow())return null;
        string value=text.ToString().Replace("\r\n","\n");
        if(rich)value=value.Replace("\r","\n");
        if(value!=expected)return null;
        var last=new Last();last.size=(uint)Marshal.SizeOf(last);
        var focused=g.focus;
        if(!GetLastInputInfo(ref last) || !GetGUIThreadInfo(0,ref g) || g.focus!=focused || g.active!=root)return null;
        return g.focus.ToInt64().ToString()+":"+last.tick.ToString();
    }

    // No activation. Return only a local focus/input epoch for an already active window.
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    public static string ActiveProof(IntPtr root,uint pid) {
        var g=new GUI();g.size=Marshal.SizeOf(g);
        var last=new Last();last.size=(uint)Marshal.SizeOf(last);
        uint focusPid;
        if(root!=GetForegroundWindow() || !GetGUIThreadInfo(0,ref g) || g.active!=root || g.focus==IntPtr.Zero ||
           GetAncestor(g.focus,2)!=root || GetWindowThreadProcessId(g.focus,out focusPid)==0 || focusPid!=pid ||
           g.menu!=IntPtr.Zero || g.capture!=IntPtr.Zero || g.move!=IntPtr.Zero || !GetLastInputInfo(ref last))return null;
        foreach(int key in new int[]{1,2,4,5,6,16,17,18,27,91,92})if(GetAsyncKeyState(key)<0)return null;
        return root==GetForegroundWindow() ? g.focus.ToInt64().ToString()+":"+last.tick.ToString() : null;
    }

    // For local UIA flows only. No titles, content or other window ids leave this check.
    private delegate bool Visit(IntPtr h, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit visit, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr h, uint command);
    public static bool Leaf(IntPtr hwnd) { return GetWindow(hwnd,5 /* GW_CHILD */)==IntPtr.Zero; }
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
            if ($request.pulse -eq $true -and $null -ne $identity -and !$request.create) {
                $reply.pulse = [PiWindowIdentity]::InputTick()
            }
            if ($null -ne $request.draft -and $null -ne $identity -and !$request.create) {
                $b = $request.bounds
                $reply.draft = [PiWindowIdentity]::Draft($hwnd, $owner, [string]$request.draft, $b.x, $b.y, $b.width, $b.height, [string]$request.draft_kind)
                if ([PiWindowIdentity]::GetProp($hwnd, $key).ToInt64() -ne $value) { $reply.draft = $null }
            }
            if ($request.popup_hint -eq $true -and $null -ne $identity) {
                $reply.popup_hint = [PiWindowIdentity]::PopupHint($hwnd)
            }
            if ($request.flow -eq $true) {
                $reply.flow_ready = $null -ne $identity -and [PiWindowIdentity]::FlowReady($hwnd, $owner) -and ([PiWindowIdentity]::GetProp($hwnd, $key).ToInt64() -eq $value)
                if ($request.leaf -eq $true) { $reply.flow_ready = $reply.flow_ready -and [PiWindowIdentity]::Leaf($hwnd) }
                if ($reply.flow_ready -and $request.caption) {
                    $reply.caption = [PiWindowIdentity]::Caption($hwnd,[string]$request.caption) -and ([PiWindowIdentity]::GetProp($hwnd,$key).ToInt64() -eq $value)
                }
                if ($reply.flow_ready -and $request.active -eq $true -and !$request.create) {
                    $reply.active = [PiWindowIdentity]::ActiveProof($hwnd, $owner)
                    $reply.flow_ready = [PiWindowIdentity]::GetProp($hwnd, $key).ToInt64() -eq $value
                }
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
