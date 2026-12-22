using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// Only this synthetic document receives wheel messages. The log is test evidence, not used by the classifier.
class ScrollWindow : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    readonly StreamWriter log = new StreamWriter(Console.OpenStandardOutput()) {AutoFlush=true};
    string scene="idle";
    int offset,count;
    bool indicator;
    ScrollWindow(string title){
        FormBorderStyle=FormBorderStyle.None; Text=title; ClientSize=new Size(760,480);
        StartPosition=FormStartPosition.CenterScreen; DoubleBuffered=true;BackColor=Color.White;
        Font=new Font("Segoe UI",16,FontStyle.Regular,GraphicsUnit.Pixel);
        var limit=new Timer { Interval=90000 };limit.Tick+=delegate{Close();};
        Shown+=delegate{
            limit.Start();log.WriteLine("READY "+Process.GetCurrentProcess().Id+" "+Handle.ToInt64());
            System.Threading.Tasks.Task.Run(delegate{
                string cmd;
                while((cmd=Console.ReadLine())!=null){string line=cmd;BeginInvoke(new Action(delegate{
                    if(line=="exit"){Close();return;}
                    scene=line;offset=count=0;indicator=false;Refresh();log.WriteLine("armed "+scene);
                }));}
            });
        };
    }
    protected override void OnPaint(PaintEventArgs e){
        var g=e.Graphics;
        g.FillRectangle(Brushes.DarkSlateBlue,0,0,760,38);
        g.DrawString("V15   /   Test catalogue",Font,Brushes.White,25,6);
        if(scene.StartsWith("wake-")){
            g.FillRectangle(Brushes.Black,24,60,40,40);
            g.FillRectangle(Brushes.White,44,60,20,40);
            Brush fill=scene=="wake-red"?Brushes.Red:scene=="wake-green"?Brushes.Lime:Brushes.Gray;
            g.FillRectangle(fill,118,110,84,74);
            g.DrawString("Search",Font,Brushes.Black,260,126);
            return;
        }
        if(scene.StartsWith("list-")){
            var names=new string[]{"Atlas","Maple","River","Cedar","Delta","Storm","Oak","Azure","Pine","Polar"};
            var teams=new string[]{"Robotics","Vision","Data","Control","Speech","Platform","Planning"};
            g.SetClip(new Rectangle(24,50,700,385));
            using(var font=new Font("Segoe UI",23,FontStyle.Regular,GraphicsUnit.Pixel))
            for(int i=0;i<30;i++){
                int y=55+i*72-offset;
                if(y < -20 || y>435)continue;
                int no=scene=="list-duplicate" && i==12?2:i;
                using(var icon=new SolidBrush(Color.FromArgb(34+no*51%160,54+no*71%130,45+no*37%185)))
                    g.FillRectangle(icon,35,y+17,32,32);
                g.DrawString(names[no%10],font,Brushes.Black,83,y+15);
                g.DrawString(teams[no%7],font,Brushes.Black,245,y+15);
                g.DrawString((25+no).ToString()+"K",font,Brushes.Black,527,y+15);
                g.DrawLine(Pens.LightGray,28,y+68,718,y+68);
            }
            g.ResetClip();return;
        }
        g.SetClip(new Rectangle(10,40,735,430));
        for(int i=0;i<24;i++){
            int y=42+(i-5)*41-offset;
            if(y < -5 || y>475)continue;
            if(scene=="repeat"){
                g.FillRectangle(Brushes.Navy,15,y,724,13);continue;
            }
            using(var b=new SolidBrush(Color.FromArgb(220+i%5*7,214+i%6*6,245-i%4*7)))g.FillRectangle(b,16,y,720,36);
            string[] words={"Review depth and calibration report","Window capture and display measurements","System latency and device checks","Inspect local data collection status","Synthetic benchmark and control validation"};
            string name=words[(i*7)%words.Length];
            g.DrawString((i+1).ToString("00")+"    "+name,Font,Brushes.Black,32+i%4*7,y+6);
            g.DrawString((i*3571+15).ToString()+" ms",Font,Brushes.DarkBlue,510+i%5*6,y+7);
        }
        if(indicator)g.FillRectangle(Brushes.Orange,354,218,42,30);
        g.ResetClip();
    }
    protected override void OnMouseWheel(MouseEventArgs e){
        count++;
        if(scene.StartsWith("list-")){
            if(scene!="list-ignored")offset+=-Math.Sign(e.Delta)*(scene=="list-reverse"?-72:scene=="list-fraction"?61:72);
            if(scene=="list-resize")Width+=8;
        }
        else if(scene=="flash")indicator=true;
        else if(scene!="ignored")offset+=-Math.Sign(e.Delta)*(scene=="reverse"?-66:scene=="repeat"?23:66);
        Refresh(); log.WriteLine("wheel "+count+" "+offset+" "+e.Delta);
    }
    [STAThread] static void Main(string[] args){SetProcessDPIAware();Application.EnableVisualStyles();Application.Run(new ScrollWindow(args[0]));}
}
