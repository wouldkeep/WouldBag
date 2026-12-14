using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;
using System.Drawing;
[assembly: AssemblyTitle("WouldBag 入门试用版 R4卸载程序")]
[assembly: AssemblyCompany("WouldBag contributors")]
[assembly: AssemblyVersion("0.2.9.4")]
[assembly: AssemblyFileVersion("0.2.9.4")]

internal sealed class ReviewPrompt:Form {
    ReviewPrompt(bool completed){
        Text=InstallPaths.Display+"卸载程序";
        StartPosition=FormStartPosition.CenterScreen;
        ClientSize=new Size(590,235);
        FormBorderStyle=FormBorderStyle.FixedDialog;MaximizeBox=false;MinimizeBox=false;
        Font=new Font("Microsoft YaHei UI",10);
        var title=new Label{Text=completed?"试用版已卸载":"卸载 WouldBag 入门试用版 R4？",
            Font=new Font(Font.FontFamily,15,FontStyle.Bold),Left=25,Top=24,AutoSize=true};
        var l=new Label{Left=25,Top=71,Width=542,Height=98,Text=(completed?
            "试用版程序和入口已移除。下列试用数据仍保留：":"只移除试用版程序和入口。下列试用数据不会删除：")+
            "\r\n%LOCALAPPDATA%\\WouldBag-Practice-R4-Data\r\n\r\n不影响原有 WouldBag。"};
        var yes=new Button{Left=completed?471:369,Top=180,Width=93,Height=34,
            Text=completed?"完成":"卸载",DialogResult=DialogResult.OK};
        Controls.AddRange(new Control[]{title,l,yes});AcceptButton=yes;
        if(!completed){
            var no=new Button{Left=471,Top=180,Width=93,Height=34,Text="取消",DialogResult=DialogResult.Cancel};
            Controls.Add(no);CancelButton=no;
            ActiveControl=no;AcceptButton=no;
        }else CancelButton=yes;
    }
    internal static bool Show(InstallPaths loc,bool completed,bool capture){
        Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
        using(var form=new ReviewPrompt(completed)){
            return form.ShowDialog()==DialogResult.OK;
        }
    }
}

internal static class RemoveReview {
 [STAThread] static int Main(string[] a){
    bool worker=a.Length==3&&a[0]=="--worker";
    bool qa=!worker&&a.Length==3&&a[0]=="--qa"&&a[2]=="--remove";
    bool quiet=qa||(worker&&a[2]!="-");
    try{
      if(!(worker||qa||a.Length==0))return 10;
      var loc=new InstallPaths(qa?a[1]:worker&&a[2]!="-"?a[2]:null);
      InstallPaths.PlainParents(loc.App);
      InstallPaths.PlainParents(loc.Data);
      if (!loc.OwnInstall(loc.App))throw new IOException("本机试用版标记不匹配，未删除任何文件。");
      if(!worker){
        if(!String.Equals(Path.GetFullPath(Assembly.GetExecutingAssembly().Location),Path.Combine(loc.App,InstallPaths.Remove),StringComparison.OrdinalIgnoreCase))return 2;
        if(!qa&&!ReviewPrompt.Show(loc,false,false))return 0;
        var candidate=InstallPaths.Descend(Path.GetTempPath(),"WouldBagReviewUninstall-"+Guid.NewGuid().ToString("N")+".exe");
        InstallPaths.PlainParents(candidate);
        File.Copy(Assembly.GetExecutingAssembly().Location,candidate,false);
        Process.Start(new ProcessStartInfo(candidate,"--worker "+Process.GetCurrentProcess().Id+" "+(qa?a[1]:"-")){UseShellExecute=false});
        return 0;
      }
      var own=Assembly.GetExecutingAssembly().Location;int parentId;
      if(!Int32.TryParse(a[1],out parentId)||parentId<1||!String.Equals(Path.GetDirectoryName(own),Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\'),StringComparison.OrdinalIgnoreCase)
         ||!Path.GetFileName(own).StartsWith("WouldBagReviewUninstall-",StringComparison.Ordinal)
         ||InstallPaths.Hash(own)!=InstallPaths.Hash(Path.Combine(loc.App,InstallPaths.Remove)))return 3;
      try{using(var parent=Process.GetProcessById(parentId)){if(!parent.WaitForExit(6000))return 4;}}
      catch(ArgumentException){}
      string lockfile=Path.Combine(loc.Data,"session.lock");
      FileStream lease=null;
      try {
        if(Directory.Exists(loc.Data)){
            InstallPaths.PlainParents(lockfile);
            try{lease=new FileStream(lockfile,FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);}
            catch(IOException){throw new IOException("请关闭 WouldBag 入门试用版 R4后再卸载。");}
        }
        if(!loc.OwnInstall(loc.App)||loc.GetRegistryTag()!=InstallPaths.Tag)throw new IOException("试用版标记已变化，未继续卸载。");
        InstallPaths.PlainTree(loc.App);
        Directory.Delete(loc.App,true);
        loc.Unregister();
      } finally {if(lease!=null)lease.Dispose();}
      if(!quiet)ReviewPrompt.Show(loc,true,false);
      return 0;
    }catch(Exception e){if(!quiet)MessageBox.Show(e.Message,InstallPaths.Display,MessageBoxButtons.OK,MessageBoxIcon.Error);return 1;}
 }
}
