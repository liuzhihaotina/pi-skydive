// One empty WinForms surface. Nothing painted on it is a native child control.
using System;
using System.Drawing;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
class ShapeWindow : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    readonly StreamWriter journal = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
    readonly Stopwatch timer = Stopwatch.StartNew();
    readonly Timer tick = new Timer { Interval = 20 };
    string kind = "idle";
    int trial, presses;
    bool moving, arrived, success;
    Rectangle original, target, distractor, destination;
    void Note(string name) { journal.WriteLine(name + " " + timer.ElapsedMilliseconds); }
    void SetScene(string command) {
        if (command == "go") {
            moving=true; timer.Restart(); Note("move"); return;
        }
        var parts=command.Split(' ');
        kind=parts[0]; trial=int.Parse(parts[1]);
        moving=arrived=success=false; presses=0;
        target=original=new Rectangle(58+(trial*29)%74,144+(trial*9)%27,64,64);
        int size=kind=="small"?48:kind=="large"?96:80;
        destination=new Rectangle(455+(trial*43)%142,108+(trial*31)%73,size,size);
        distractor=new Rectangle(324,156,64,64);
        timer.Restart(); Refresh(); if(kind!="idle")Note("armed");
    }
    ShapeWindow(string title) {
        Text=title; FormBorderStyle=FormBorderStyle.None; ClientSize=new Size(760,380);
        StartPosition=FormStartPosition.CenterScreen; DoubleBuffered=true;
        BackColor=Color.FromArgb(21,31,45); Font=new Font("Segoe UI",11);
        SetScene("idle 0");
        Shown += delegate {
            tick.Start(); journal.WriteLine("READY "+Process.GetCurrentProcess().Id+" "+Handle.ToInt64());
            System.Threading.Tasks.Task.Run(delegate {
                string input;
                while((input=Console.ReadLine())!=null){string line=input;BeginInvoke(new Action(delegate{SetScene(line);}));}
            });
        };
        tick.Tick += delegate {
            long ms=timer.ElapsedMilliseconds;
            if(ms>30000){Close();return;}
            if(moving && !arrived) {
                if (ms>=360) {
                    arrived=true; target=destination; distractor=original;
                    if(kind=="popup")new Form {Text="Synthetic popup",Width=200,Height=110,StartPosition=FormStartPosition.CenterParent}.Show(this);
                    Refresh(); Note("ready");
                } else {
                    target.X=original.X+(int)((destination.X-original.X)*ms/360);
                    target.Y=original.Y+(int)((destination.Y-original.Y)*ms/360);
                    // Do not overlap the moving mark with the decoy during the transition.
                    distractor=Rectangle.Empty;
                }
            }
            Invalidate();
        };
    }
    void Tile(Graphics g, Rectangle box, bool plus, bool tinted) {
        if(box.Width==0)return;
        using(var paint=new SolidBrush(tinted?Color.FromArgb(53,118,218):Color.FromArgb(35,101,200))) g.FillRectangle(paint,box);
        int x=box.X,y=box.Y,s=box.Width;
        if(plus){
            g.FillRectangle(Brushes.White,x+s*3/8,y+s/8,s/4,s*3/4);
            g.FillRectangle(Brushes.White,x+s/8,y+s*3/8,s*3/4,s/4);
        } else {
            g.FillRectangle(Brushes.White,x+s/8,y+s/8,s/8,s*3/4);
            g.FillRectangle(Brushes.White,x+s*3/4,y+s/8,s/8,s*3/4);
            g.FillRectangle(Brushes.White,x+s/8,y+s*3/8,s*3/4,s/4);
        }
    }
    protected override void OnPaint(PaintEventArgs e) {
        var g=e.Graphics;
        g.FillRectangle(Brushes.White,18,16,56,40);
        g.FillRectangle(arrived&&kind=="anchor"?Brushes.Orange:Brushes.Black,18,16,28,40);
        g.DrawString("V11  /  PIXEL LAB     +    Find the moving plus",Font,Brushes.White,96,22);
        g.FillRectangle(Brushes.SlateGray,12,70,735,1);
        Tile(g,distractor,arrived&&kind=="duplicate",false);
        if(!arrived||kind!="missing") Tile(g,target,true,arrived);
        if(arrived&&kind=="covered")g.FillRectangle(Brushes.Red,target.X+target.Width/2-3,target.Y+target.Height/2-3,7,7);
        g.FillRectangle(success?Brushes.LimeGreen:Brushes.SlateGray,611,318,114,42);
        g.DrawString(success?"Accepted":"Waiting",Font,Brushes.White,478,325);
        g.FillRectangle(Brushes.Orange,20+(int)(timer.ElapsedMilliseconds/5%370),328,28,7);
    }
    protected override void OnMouseDown(MouseEventArgs e) {
        bool hit=arrived && target.Contains(e.Location) && e.Button==MouseButtons.Left && ++presses==1;
        Note(hit?"hit":"wrong");
        if(hit && kind!="noop")success=true;
        Refresh();
    }
    [STAThread] static void Main(string[] args){SetProcessDPIAware();Application.EnableVisualStyles();Application.Run(new ShapeWindow(args[0]));}
}
