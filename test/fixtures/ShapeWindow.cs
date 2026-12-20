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
    bool changed;
    void SetScene(string command) {
        if (command == "perturb") { changed=true;Refresh();Note("changed");return; }
        if (command == "go") {
            moving=true; timer.Restart(); Note("move"); return;
        }
        var parts=command.Split(' ');
        kind=parts[0]; trial=int.Parse(parts[1]);
        moving=arrived=success=changed=false; presses=0;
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
    void Card(Graphics g,Rectangle r,string label,bool dark) {
        using(var fill=new SolidBrush(dark ? Color.FromArgb(52,94,166) : Color.FromArgb(246,248,251)))
        using(var ink=new SolidBrush(dark ? Color.White : Color.FromArgb(19,30,48)))
        using(var font=new Font("Microsoft YaHei",24,FontStyle.Regular,GraphicsUnit.Pixel))
        using(var style=new StringFormat {Alignment=StringAlignment.Center,LineAlignment=StringAlignment.Center}) {
            g.FillRectangle(fill,r);
            if(label=="lens"||label=="ring") {
                using(var line=new Pen(ink,4)) {
                    g.DrawEllipse(line,r.X+10,r.Y+10,25,25);
                    if(label=="lens")g.DrawLine(line,r.X+31,r.Y+31,r.X+45,r.Y+45);
                }
            } else g.DrawString(label,font,ink,r,style);
        }
    }
    void Words(Graphics g) {
        bool dark=trial%2==1, en=kind.EndsWith("en");
        g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.TextRenderingHint=System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
        string cancel=en ? "Cancel" : "\u53d6\u6d88";
        string search=en ? "Search" : "\u641c\u7d22";
        int start=106+trial*13%67;
        var box=new Rectangle(start,93,223,56);
        var lens=new Rectangle(box.Right+20,93,56,56);
        var button=new Rectangle(460+(trial*19)%110,229,141,54);
        target=kind.StartsWith("word-lens") ? lens : button;
        Card(g,new Rectangle(26,93,56,56),"lens",dark);
        Card(g,box,search,dark);
        Card(g,lens,kind=="word-ring"?"ring":"lens",dark);
        if(kind=="word-duplicate-icon")Card(g,new Rectangle(lens.Right+16,93,56,56),"lens",dark);
        Card(g,new Rectangle(584,93,132,56),kind=="word-duplicate-anchor"?search:cancel,dark);
        Card(g,new Rectangle(225,229,149,54),kind=="word-duplicate-text"?cancel:(en?"Apply":"\u786e\u8ba4"),dark);
        Card(g,button,kind=="word-other"?"\u4e0d\u53d6\u6d88":changed&&kind=="word-change"?"\u7ee7\u7eed":cancel,dark);
        if(changed && kind=="word-cover")g.FillRectangle(Brushes.Red,button.X+50,button.Y+10,40,35);
        if(changed && kind=="word-reference")g.FillRectangle(Brushes.Orange,box.X+20,box.Y+10,40,35);
    }
    protected override void OnPaint(PaintEventArgs e) {
        var g=e.Graphics;
        g.FillRectangle(Brushes.White,18,16,56,40);
        g.FillRectangle(arrived&&kind=="anchor"?Brushes.Orange:Brushes.Black,18,16,28,40);
        g.FillRectangle(Brushes.SlateGray,12,70,735,1);
        if (kind=="scan") {
            // Only the two columns are OCR targets. Outside text and the animation are not.
            g.DrawString("PRIVATE OUTSIDE TEST",Font,Brushes.White,96,22);
            string[] names={"Atlas","Maple","River","Cedar","Delta","Stone","Cloud","Forest","Camera","Robot"};
            for(int i=0;i<10;i++) Card(g,new Rectangle(20+365*(i/5),74+48*(i%5),336,44),names[i],false);
        } else if (kind=="route") {
            g.DrawString("V13  /  Painted search",Font,Brushes.White,96,22);
            target=new Rectangle(224+(trial*29)%90,134,158,56);
            Card(g,target,"Search",trial%2==1);
        } else if(kind.StartsWith("word-")) {
            g.DrawString("V12  /  LOCAL OCR     |     "+kind,Font,Brushes.White,96,22);Words(g);
        } else {
            g.DrawString("V11  /  PIXEL LAB     +    Find the moving plus",Font,Brushes.White,96,22);
            Tile(g,distractor,arrived&&kind=="duplicate",false);
            if(!arrived||kind!="missing") Tile(g,target,true,arrived);
            if(arrived&&kind=="covered")g.FillRectangle(Brushes.Red,target.X+target.Width/2-3,target.Y+target.Height/2-3,7,7);
        }
        g.FillRectangle(success?Brushes.LimeGreen:Brushes.SlateGray,611,318,114,42);
        g.DrawString(success?"Accepted":"Waiting",Font,Brushes.White,478,325);
        g.FillRectangle(Brushes.Orange,20+(int)(timer.ElapsedMilliseconds/5%370),328,28,7);
    }
    protected override void OnMouseDown(MouseEventArgs e) {
        bool hit=(arrived||kind.StartsWith("word-")||kind=="route") && target.Contains(e.Location) && e.Button==MouseButtons.Left && ++presses==1;
        Note(hit?"hit":"wrong");
        if(hit && kind!="noop")success=true;
        Refresh();
    }
    [STAThread] static void Main(string[] args){SetProcessDPIAware();Application.EnableVisualStyles();Application.Run(new ShapeWindow(args[0]));}
}
