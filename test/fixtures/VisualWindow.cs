// A synthetic color chart. No child controls, files, account, network or system input.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

class VisualWindow : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    readonly StreamWriter journal = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly Rectangle pad = new Rectangle(60, 100, 140, 80);
    readonly Timer tick = new Timer { Interval=25 };
    string scenario;
    bool armed, ready, selected, disturbed, returned;
    int clicks;
    void Report(string what) { journal.WriteLine(what + " " + clock.ElapsedMilliseconds); }
    VisualWindow(string title, string mode) {
        scenario=mode; Text=title; FormBorderStyle=FormBorderStyle.None;
        ClientSize=new Size(480,280); StartPosition=FormStartPosition.CenterScreen; DoubleBuffered=true;
        BackColor=Color.FromArgb(24,32,49); KeyPreview=true;
        Shown += delegate {
            clock.Restart(); tick.Start(); journal.WriteLine("READY " + Process.GetCurrentProcess().Id + " " + Handle.ToInt64());
            System.Threading.Tasks.Task.Run(delegate {
                string line;
                while ((line=Console.ReadLine())!=null) {
                    string next=line;
                    BeginInvoke(new Action(delegate {
                        scenario=next; clicks=0; ready=selected=disturbed=returned=false;
                        armed=true; clock.Restart(); Refresh(); Report("armed");
                    }));
                }
            });
        };
        tick.Tick += delegate {
            long ms=clock.ElapsedMilliseconds;
            if (ms>45000) { Close(); return; }
            if (armed && !disturbed && ms>230) {
                disturbed=true;
                if (scenario=="resize") Width+=40;
                if (scenario=="popup") new Form {Text="Synthetic offer", Width=180, Height=120, StartPosition=FormStartPosition.CenterParent}.Show(this);
            }
            if (armed && !ready && !returned && ms>520 && scenario!="timeout") { ready=true; Refresh(); Report("ready"); }
            if ((scenario=="blink" || scenario=="stream-flash") && ready && ms>920) { ready=false; returned=true; Refresh(); Report("returned"); }
            Invalidate();
        };
    }
    protected override void OnPaint(PaintEventArgs e) {
        Graphics g=e.Graphics;
        if (scenario=="stream" || scenario=="stream-flash") {
            bool flash=scenario=="stream-flash" && ready && !returned;
            g.FillRectangle(flash ? Brushes.LimeGreen : Brushes.White,80,80,250,95);
            using (var label=new Font("Segoe UI",31,FontStyle.Regular,GraphicsUnit.Pixel))
                g.DrawString("Search",label,Brushes.Black,148,105);
            return;
        }
        g.FillRectangle(Brushes.White,20,20,56,40);
        g.FillRectangle(disturbed && scenario=="shift" ? Brushes.Orange : Brushes.Black,20,20,28,40);
        g.DrawString("Local visual test",Font,Brushes.White,100,32);
        g.FillRectangle(ready ? Brushes.LimeGreen : Brushes.DimGray,pad);
        g.FillRectangle(selected || scenario=="done" ? Brushes.DodgerBlue : Brushes.SlateGray,280,100,140,80);
        g.DrawString("Target",Font,Brushes.White,60,188);g.DrawString("Result",Font,Brushes.White,280,188);
        if (scenario=="move") {
            int x=224+(ready?28:0);
            g.FillRectangle(Brushes.White,x,110,26,26);
            g.FillRectangle(Brushes.Black,x+4,114,12,13);
            g.FillRectangle(Brushes.Red,x+15,126,8,8);
        }
        g.FillRectangle(Brushes.Orange, 10+(int)(clock.ElapsedMilliseconds/4%420),245,32,8);
    }
    protected override void OnKeyDown(KeyEventArgs e) {
        ++clicks; Report(e.KeyCode==Keys.Space && ready && clicks==1 ? "space" : "unexpected");
        if (e.KeyCode==Keys.Space && ready && scenario!="noop") selected=true;
        Invalidate();
    }
    protected override void OnMouseDown(MouseEventArgs e) {
        ++clicks; Report(ready && pad.Contains(e.Location) && clicks==1 ? "hit" : "unexpected");
        if (ready && pad.Contains(e.Location) && scenario!="noop") selected=true;
        Invalidate();
    }
    [STAThread] static void Main(string[] args) {SetProcessDPIAware();Application.EnableVisualStyles();Application.Run(new VisualWindow(args[0],args[1]));}
}
