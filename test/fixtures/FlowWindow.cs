// Disposable Windows UI Automation target for native-flow.live.ts. Never reads or writes user data.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

class FlowWindow {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [STAThread]
    static void Main(string[] args) {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        var log = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
        var clock = Stopwatch.StartNew();
        Action<string> record = name => log.WriteLine(name + " " + clock.ElapsedMilliseconds);
        var scenario = args[1];
        var f = new Form { Text=args[0], Name="FlowWindow", ClientSize=new Size(550,235), StartPosition=FormStartPosition.CenterScreen, FormBorderStyle=FormBorderStyle.FixedSingle, MaximizeBox=false };
        var label = new Label {Text="Local UI Automation test", Left=20, Top=15, Width=490, Height=30};
        var field = new TextBox {Name="QueryField", AccessibleName="Query", Left=20, Top=55, Width=270, UseSystemPasswordChar=scenario=="password"};
        var submit = new Button {Name="Submit", Text="Search", Left=315, Top=50, Width=100, Height=35};
        var status = new Label {Name="Result", Text="Waiting", Left=20, Top=105, Width=260, Height=30};
        bool workflow=scenario=="workflow";
        var pick = new Button {Name="Pick", Text=workflow?"Preview":"Pick result", Enabled=false, Left=20, Top=150, Width=140, Height=35};
        var wait = new Timer {Interval=scenario=="route"?90:340};
        int reported=0;
        field.TextChanged += delegate { record("input"); };
        submit.Click += delegate {
            record("submit"); pick.Enabled=false; status.Text="Pending";
            if (scenario=="dialog") {
                var dialog=new Form {Text="Test dialog", StartPosition=FormStartPosition.CenterParent, ClientSize=new Size(220,100)};
                dialog.Show(f); record("dialog"); return;
            }
            if (scenario=="resize") {f.Width+=50; return;}
            if (scenario=="rename") {f.Text="Changed " + args[0];return;}
            if (scenario!="slow") wait.Start();
        };
        wait.Tick += delegate {
            wait.Stop(); status.Text=workflow?"Ready":scenario=="route"?"Ready "+(++reported):"Found " + field.Text; pick.Enabled=true;
            if (scenario=="duplicate") f.Controls.Add(new Button {Text="Pick result", Left=190, Top=150, Width=140, Height=35});
            record("ready");
        };
        pick.Click += delegate {record("pick");status.Text=workflow?"Selected":"Selected " + field.Text;pick.Enabled=false;};
        if(workflow)f.Shown+=delegate{
            System.Threading.Tasks.Task.Run(delegate{
                string line;
                while((line=Console.ReadLine())!=null){
                    var cmd=line;
                    f.BeginInvoke(new Action(delegate{
                        status.Text="Waiting";pick.Enabled=false;
                        if(cmd=="move")pick.Left=190;
                        if(cmd=="rename")pick.Text="Changed";
                        if(cmd=="relearn")pick.Text="Preview";
                        if(cmd=="duplicate")f.Controls.Add(new Button{Name="Other",Text="Search",Left=425,Top=50,Width=95,Height=35});
                        record("armed");
                    }));
                }
            });
        };
        f.Controls.AddRange(new Control[]{label,field,submit,status,pick});
        var selfClose = new Timer {Interval=90000}; selfClose.Tick += delegate {f.Close();};
        f.Shown += delegate {selfClose.Start();log.WriteLine("READY " + Process.GetCurrentProcess().Id + " " + f.Handle.ToInt64());};
        Application.Run(f);
    }
}
