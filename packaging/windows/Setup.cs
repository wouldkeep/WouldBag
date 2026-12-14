using System;
using System.Linq;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Reflection;
using System.Security.Principal;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Drawing;
using Microsoft.Win32;
[assembly: AssemblyTitle("WouldBag 入门试用版 R4安装程序")]
[assembly: AssemblyDescription("Per-user offline installer for the isolated WouldBag review build")]
[assembly: AssemblyCompany("WouldBag contributors")]
[assembly: AssemblyProduct("WouldBag Local Review")]
[assembly: AssemblyVersion("0.2.9.4")]
[assembly: AssemblyFileVersion("0.2.9.4")]

internal class Setup {
    [STAThread] static int Main(string[] args) {
        bool qa=args.Length==3&&args[0]=="--qa"&&args[2]=="--install";
        const bool docs=false;
        if(args.Length>0&&!qa)return 10;
        try{
            if(!Environment.Is64BitOperatingSystem||!Environment.Is64BitProcess)throw new InvalidOperationException("需要 64 位 Windows。");
            if(new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))
                throw new InvalidOperationException("请以普通用户运行，不需要管理员权限。");
            var loc=new InstallPaths(qa||docs?args[1]:null);
            if(qa){Install(loc);return 0;}
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var win=new SetupWindow(loc);
            Application.Run(win);return Environment.ExitCode;
        } catch(Exception e) {
            if(!qa)MessageBox.Show(e.Message,InstallPaths.Display,MessageBoxButtons.OK,MessageBoxIcon.Error);
            return 1;
        }
    }
    static string MissingRequirement() {
        int release=0;
        using(var k=Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full"))
            if(k!=null&&k.GetValue("Release") is int)release=(int)k.GetValue("Release");
        if(release<528040)return "未检测到 .NET Framework 4.8 或更新的 4.x 运行环境。";
        const string id=@"Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
        using(var local=Registry.LocalMachine.OpenSubKey(@"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"))
        using(var user=Registry.CurrentUser.OpenSubKey(id)){
            foreach(var k in new[]{local,user}){
                Version v;
                if(k!=null&&Version.TryParse(k.GetValue("pv") as string,out v)&&v>new Version(0,0,0,0))return null;
            }
        }
        return "未检测到 Microsoft Edge WebView2 Evergreen Runtime。请先从微软官方下载并安装 x64 运行时，再重新打开。";
    }
    static void Install(InstallPaths loc) {
        string missing=MissingRequirement();if(missing!=null)throw new InvalidOperationException(missing);
        InstallPaths.PlainParents(loc.App);
        InstallPaths.PlainParents(loc.Data);
        InstallPaths.PlainParents(loc.Shortcut);
        if (Directory.Exists(loc.App)||File.Exists(loc.App)||File.Exists(loc.Shortcut)||loc.GetRegistryTag()!=null)
            throw new IOException("检测到同名试用版或已有冲突，不覆盖。请先用对应的卸载程序处理试用版。");
        string parent=Path.GetDirectoryName(loc.App);
        string stage=InstallPaths.Descend(parent,".wbr-stage-"+Guid.NewGuid().ToString("N"));
        bool moved=false;
        try{
            Directory.CreateDirectory(stage);
            using(var data=Assembly.GetExecutingAssembly().GetManifestResourceStream("WouldBag.Review.Payload")){
                if(data==null||data.Length<1024||data.Length>100000000||InstallPaths.Hash(data)!=PayloadDigest.Value)
                    throw new InvalidDataException("安装包校验失败。");
                data.Position=0;
                using(var zip=new ZipArchive(data,ZipArchiveMode.Read,true)){
                    if(zip.Entries.Count<30||zip.Entries.Count>1000)throw new InvalidDataException("异常安装包文件数。");
                    var seen=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    long total=0;
                    foreach(var row in zip.Entries){
                        if(row.FullName.Length>200||row.FullName.Contains('\\')||row.FullName.StartsWith("/",StringComparison.Ordinal)||
                           !Regex.IsMatch(row.FullName,@"^[A-Za-z0-9_.\-/]+$")||
                           row.FullName.Split('/').Any(p=>p=="."||p==".."||p.EndsWith(".")||p.EndsWith(" ")||p.Length==0)||
                           !seen.Add(row.FullName)||row.Length<1||row.Length>130000000||total+row.Length>180000000)
                            throw new InvalidDataException("异常安装包文件路径或大小。");
                        total+=row.Length;
                        string target=InstallPaths.Descend(stage,row.FullName.Split('/'));
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        InstallPaths.PlainParents(target);
                        using(var src=row.Open())
                        using(var dst=new FileStream(target,FileMode.CreateNew,FileAccess.Write,FileShare.None)){
                            src.CopyTo(dst);if(dst.Length!=row.Length)throw new InvalidDataException("文件长度不匹配。");
                        }
                    }
                }
            }
            if(!File.Exists(Path.Combine(stage,InstallPaths.Runner))||!File.Exists(Path.Combine(stage,InstallPaths.Remove)))
                throw new InvalidDataException("安装包不完整。");
            File.WriteAllText(Path.Combine(stage,InstallPaths.Marker),InstallPaths.Tag,new System.Text.UTF8Encoding(false));
            Directory.Move(stage,loc.App);moved=true;
            loc.Register();
            loc.ShortcutCreate();
        }catch{
            if(moved&&loc.OwnInstall(loc.App)){
                loc.Unregister();
                InstallPaths.PlainTree(loc.App);
                Directory.Delete(loc.App,true);
            }else if(Directory.Exists(stage)&&Path.GetFileName(stage).StartsWith(".wbr-stage-",StringComparison.Ordinal)){
                InstallPaths.PlainTree(stage);Directory.Delete(stage,true);
            }
            throw;
        }
    }
    sealed class SetupWindow:Form {
        readonly Button next,close;
        readonly Label info;
        readonly ProgressBar pg;
        readonly InstallPaths loc;bool busy,done;
        public SetupWindow(InstallPaths p){
            loc=p;
            Text=InstallPaths.Display+"安装程序";
            StartPosition=FormStartPosition.CenterScreen;
            ClientSize=new Size(660,406);
            FormBorderStyle=FormBorderStyle.FixedDialog;MaximizeBox=false;
            Font=new Font("Microsoft YaHei UI",10);
            var heading=new Label{Text="安装 WouldBag 入门试用版 R4",Font=new Font(Font.FontFamily,17,FontStyle.Bold),AutoSize=true,Left=26,Top=23};
            info=new Label{AutoSize=false,Left=27,Top=73,Width=603,Height=164,
                Text="仅为当前 Windows 账户安装，不需要管理员权限。\r\n安装位置：%LOCALAPPDATA%\\Programs\\WouldBag-Practice-R4\r\n试用数据：%LOCALAPPDATA%\\WouldBag-Practice-R4-Data\r\n\r\n需要 .NET Framework 4.8 和 Microsoft Edge WebView2 Runtime。\r\n不导入原资料、不连接 NAS；本安装器不会下载运行时。"};
            pg=new ProgressBar{Left=26,Top=321,Width=606,Height=14,Visible=false,Style=ProgressBarStyle.Marquee};
            next=new Button{Text="安装",Left=437,Top=357,Width=91,Height=34};
            close=new Button{Text="取消",Left=541,Top=357,Width=91,Height=34};
            string missing=MissingRequirement();
            var check=new Label{Left=27,Top=231,Width=606,Height=32,
                Text=missing==null?"前置检查通过：Windows x64、.NET Framework 和 WebView2。":"前置检查未通过；不会安装。"};
            var webviewLink=new LinkLabel{Left=27,Top=267,Width=230,Height=30,Text="打开微软官方 WebView2 下载页"};
            webviewLink.LinkClicked+=(s,e)=>{
                try {Process.Start(new ProcessStartInfo("https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download"){UseShellExecute=true});}
                catch {MessageBox.Show("未能打开浏览器。请用浏览器查找 Microsoft Edge WebView2 Runtime 官方下载页。",InstallPaths.Display);}
            };
            var copyHash=new Button{Left=270,Top=264,Width=176,Height=31,Text="复制 PowerShell 校验命令"};
            copyHash.Click+=(s,e)=>{
                try {Clipboard.SetText(@"Get-FileHash -LiteralPath '.\WouldBag-Practice-Setup-x64.exe' -Algorithm SHA256"); copyHash.Text="已复制校验命令";}
                catch {MessageBox.Show("剪贴板不可用。从使用手册复制校验命令。",InstallPaths.Display);}
            };
            Controls.AddRange(new Control[]{heading,info,check,webviewLink,copyHash,pg,next,close});AcceptButton=next;CancelButton=close;
            if(missing!=null){info.Text=missing+"\r\n\r\n未安装任何试用版文件。";next.Enabled=false;close.Text="关闭";}
            close.Click+=(s,e)=>{if(!busy)Close();};
            next.Click+=async(s,e)=>{
                if(done){
                    string launch=loc.Qa==null?"":"--qa "+loc.Qa;
                    Process.Start(new ProcessStartInfo(Path.Combine(loc.App,InstallPaths.Runner),launch){UseShellExecute=false});Close();return;
                }
                busy=true;next.Enabled=false;close.Enabled=false;pg.Visible=true;
                try{await Task.Run(()=>Install(loc));done=true;info.Text="安装完成。可以从开始菜单打开「WouldBag 入门试用版 R4」。\r\n\r\n卸载只移除试用版的程序与入口，试用数据默认保留。";next.Text="打开";
                    close.Text="完成";next.Enabled=true;
                }
                catch(Exception ex){info.Text="未安装："+ex.Message;next.Enabled=false;close.Text="关闭";}
                finally{busy=false;pg.Visible=false;close.Enabled=true;}
            };
            FormClosing+=(s,e)=>{if(busy)e.Cancel=true;};
        }
    }
}
