// Local-only lab. Emits the actual TextBox contents over a pipe, independently of UIA.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
class DraftWindow {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    class TestEdit : TextBox {
        public int Chars, ImeStart, ImeEnd, ImeComposing, Down, Packet;
        protected override void WndProc(ref Message m) {
            if (m.Msg==0x102) Chars++;
            if (m.Msg==0x100) { Down++; if (m.WParam.ToInt32()==231) Packet++; }
            if (m.Msg==0x10D) ImeStart++; if(m.Msg==0x10E) ImeEnd++; if(m.Msg==0x10F)ImeComposing++;
            base.WndProc(ref m);
        }
    }
    [STAThread] static void Main(string[] args) {
        SetProcessDPIAware(); Application.EnableVisualStyles();
        var output = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush=true };
        var form = new Form { Text=args[0], Name="DraftWindow", Width=660, Height=226, StartPosition=FormStartPosition.CenterScreen };
        var edit = new TestEdit { Name="DraftInput", AccessibleName="Draft", Left=20, Top=18, Width=595, TabIndex=0 };
        // This control only, not the desktop input method or the user's application.
        bool plain=args.Length>1 && args[1]=="plain";
        if (plain) edit.ImeMode=ImeMode.Disable;
        var status = new Label { Name="JobState", Left=20, Top=115, Width=380, Height=28, Text="Idle" };
        var run = new Button { Name="MakeReport", Left=20, Top=60, Width=135, Height=36, Text="Make report" };
        var clear = new Button { Name="ResetDraft", Left=175, Top=60, Width=135, Height=36, Text="Reset draft" };
        var drop = new Button { Name="DropOne", Left=345, Top=60, Width=240, Height=36, Text="Drop one period" };
        bool omitted=false, inject=false;
        edit.KeyPress += delegate(object sender, KeyPressEventArgs e) {
            if (inject && !omitted && e.KeyChar=='.') { e.Handled=true; omitted=true; output.WriteLine("DROP"); }
        };
        edit.TextChanged += delegate {output.WriteLine("TEXT "+Convert.ToBase64String(Encoding.UTF8.GetBytes(edit.Text)));};
        clear.Click += delegate { edit.Clear(); edit.Focus(); if (plain) edit.ImeMode=ImeMode.Disable; status.Text="Idle"; omitted=false; };
        drop.Click += delegate { inject=true; edit.Focus(); };
        var next = new Timer { Interval=100 };
        int tick=0; string file=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"report.html");
        run.Click += delegate { if (next.Enabled || File.Exists(file)) return; status.Text="Working"; output.WriteLine("START"); next.Start(); };
        next.Tick += delegate {
            tick++;
            if (tick==1) { File.WriteAllText(file,"<html><p>");output.WriteLine("PART"); }
            if (tick==4) { File.AppendAllText(file,"48/60 = 80%</p></html>");output.WriteLine("FILE"); }
            if (tick==12) { next.Stop(); status.Text="Report ready"; output.WriteLine("DONE"); }
        };
        form.Controls.AddRange(new Control[]{edit,run,clear,drop,status});
        if (args.Length>3 && args[3]=="matrix") {
            form.Height=465;
            var multi=new TextBox { Name="Multi", AccessibleName="Multiline", Left=20, Top=155, Width=595, Height=90, Multiline=true };
            var rich=new RichTextBox { Name="Rich", AccessibleName="Rich text", Left=20, Top=285, Width=595, Height=90, DetectUrls=false };
            var m=new Button {Name="NewMulti", Left=20, Top=245, Width=170, Height=32, Text="Empty multiline"};
            var r=new Button {Name="NewRich", Left=20, Top=375, Width=170, Height=32, Text="Empty rich text"};
            m.Click += delegate {multi.Clear();multi.Focus();};
            r.Click += delegate {rich.Clear();rich.Focus();};
            // Multiline WM_SETTEXT is not guaranteed to generate EN_CHANGE. Read the app's own
            // control property on its UI thread, without relying on change notifications or UIA.
            var reader=new Timer {Interval=25};
            string prev=null;
            reader.Tick += delegate {
                TextBoxBase active=form.ActiveControl as TextBoxBase;
                if(active==null || prev==active.Text)return;
                prev=active.Text;
                output.WriteLine("TEXT "+Convert.ToBase64String(Encoding.UTF8.GetBytes(prev)));
            };
            reader.Start();
            form.Controls.AddRange(new Control[]{multi,rich,m,r});
        }
        var stats = new Timer { Interval=240 };
        stats.Tick += delegate { if(edit.Chars>0)output.WriteLine("STATS "+edit.ImeMode+" focus="+edit.Focused+" chars="+edit.Chars+" keydown="+edit.Down+" packet="+edit.Packet+" ime="+edit.ImeStart+"/"+edit.ImeComposing+"/"+edit.ImeEnd+" lang="+InputLanguage.CurrentInputLanguage.Culture.Name); };
        if (args.Length>2 && args[2]=="probe") stats.Start();
        var stop = new Timer { Interval=90000 }; stop.Tick += delegate {form.Close();};
        form.Shown += delegate {edit.Focus();if (plain) edit.ImeMode=ImeMode.Disable;stop.Start();output.WriteLine("READY "+Process.GetCurrentProcess().Id+" "+form.Handle.ToInt64());};
        Application.Run(form);
    }
}
