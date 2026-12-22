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
        if(scene=="flash")indicator=true;
        else if(scene!="ignored")offset+=-Math.Sign(e.Delta)*(scene=="reverse"?-66:scene=="repeat"?23:66);
        Refresh(); log.WriteLine("wheel "+count+" "+offset+" "+e.Delta);
    }
    [STAThread] static void Main(string[] args){SetProcessDPIAware();Application.EnableVisualStyles();Application.Run(new ScrollWindow(args[0]));}
}
