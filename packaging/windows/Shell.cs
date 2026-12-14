using System;
using System.Linq;
using System.IO;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;
using System.Security.Cryptography;
using System.Diagnostics;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Drawing;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Reflection;
[assembly: AssemblyTitle("WouldBag 本机试用版")]
[assembly: AssemblyCompany("WouldBag contributors")]
[assembly: AssemblyProduct("WouldBag Local Review")]
[assembly: AssemblyVersion("0.2.8.4")]
[assembly: AssemblyFileVersion("0.2.8.4")]

internal sealed class ReviewApp:Form {
 readonly InstallPaths locations;
 readonly bool verify;
 readonly JavaScriptSerializer json=new JavaScriptSerializer();
 readonly WebView2 main=new WebView2{Dock=DockStyle.Fill};
 readonly Label hint=new Label{Text="正在启动隔离的本机试用库…",Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleCenter};
 readonly System.Collections.Generic.List<Form> guides=new System.Collections.Generic.List<Form>();
 Process engine;FileStream lease;string cap;Uri origin;
 CoreWebView2Environment browser;
 WebView2 lastGuide;

 [STAThread] static int Main(string[] args) {
   bool qa=(args.Length==2||args.Length==3&&args[2]=="--self-test")&&args[0]=="--qa";
   if(args.Length!=0&&!qa)return 10;
   try{
     var path=new InstallPaths(qa?args[1]:null);
     InstallPaths.PlainParents(path.App);
     InstallPaths.PlainParents(path.Data);
     if(!path.OwnInstall(AppDomain.CurrentDomain.BaseDirectory))throw new IOException("只能从已安装的试用目录运行。");
     foreach(string env in Environment.GetEnvironmentVariables().Keys.Cast<string>().Where(n=>n.StartsWith("WEBVIEW2_",StringComparison.OrdinalIgnoreCase)))
         Environment.SetEnvironmentVariable(env,null,EnvironmentVariableTarget.Process);
     Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
     using(var app=new ReviewApp(path,qa&&args.Length==3)){
       Application.Run(app);
     }
     return Environment.ExitCode;
   }catch(Exception ex){
     if(!qa)MessageBox.Show(ex.Message,InstallPaths.Display,MessageBoxButtons.OK,MessageBoxIcon.Error);
     return 1;
   }
 }
 ReviewApp(InstallPaths p,bool test){
    locations=p;verify=test;
    Text=InstallPaths.Display+" · 与正式资料库隔离";
    Size=new Size(1240,840);MinimumSize=new Size(480,470);StartPosition=FormStartPosition.CenterScreen;
    Controls.Add(main);Controls.Add(hint);hint.BringToFront();
    if(verify){ShowInTaskbar=false;Opacity=0;}
    Shown+=async(s,e)=>{
        try{await OpenAsync();if(verify){await CheckAsync();Environment.ExitCode=0;Close();}}
        catch(Exception ex){
            Environment.ExitCode=1;
            if(verify){
                File.WriteAllText(Path.Combine(locations.Data,"qa-error.txt"),ex.GetType().Name+": "+ex.Message);
                Close();
            }else{
                MessageBox.Show("无法打开试用版。请确认本机已安装 WebView2 Runtime，并且没有另一个试用版窗口仍在运行。\r\n\r\n"+ex.Message,
                    InstallPaths.Display,MessageBoxButtons.OK,MessageBoxIcon.Error);Close();
            }
        }
    };
    FormClosed+=(s,e)=>{ foreach(var form in guides.ToArray())form.Close(); StopEngine();};
 }
 async Task OpenAsync(){
   Directory.CreateDirectory(locations.Data);
   InstallPaths.PlainParents(locations.Data);
   string lockfile=Path.Combine(locations.Data,"session.lock");
   InstallPaths.PlainParents(lockfile);
   lease=new FileStream(lockfile,FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);
   string temp=InstallPaths.Descend(locations.Data,"Temp");
   string profile=InstallPaths.Descend(locations.Data,"Browser");
   Directory.CreateDirectory(temp);InstallPaths.PlainParents(temp);
   InstallPaths.PlainParents(profile);
   string node=Path.Combine(locations.App,"runtime","node.exe");
   string root=Path.Combine(locations.App,"app");
   var start=new ProcessStartInfo(node,InstallPaths.Quote(Path.Combine(root,"launch-review.mjs"))){
       WorkingDirectory=root,UseShellExecute=false,CreateNoWindow=true,
       RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true
   };
   start.EnvironmentVariables.Clear();
   foreach(string k in new[]{"SystemRoot","WINDIR","COMSPEC","PATHEXT","SystemDrive","PROCESSOR_ARCHITECTURE"}){
       string v=Environment.GetEnvironmentVariable(k);if(v!=null)start.EnvironmentVariables[k]=v;
   }
   start.EnvironmentVariables["PATH"]=Path.GetDirectoryName(node)+";"+Environment.SystemDirectory;
   start.EnvironmentVariables["TEMP"]=start.EnvironmentVariables["TMP"]=temp;
   start.EnvironmentVariables["HOME"]=start.EnvironmentVariables["USERPROFILE"]=locations.Data;
   start.EnvironmentVariables["APPDATA"]=start.EnvironmentVariables["LOCALAPPDATA"]=locations.Data;
   start.EnvironmentVariables["NODE_NO_WARNINGS"]="1";
   var secret=new byte[32];using(var rng=RandomNumberGenerator.Create())rng.GetBytes(secret);
   cap=InstallPaths.Hex(secret);Array.Clear(secret,0,secret.Length);
   engine=Process.Start(start);engine.BeginErrorReadLine();
   var boot=Encoding.UTF8.GetBytes(json.Serialize(new{data=locations.Data,capability=cap})+"\n");
   var input=engine.StandardInput.BaseStream;input.Write(boot,0,boot.Length);input.Flush();Array.Clear(boot,0,boot.Length);
   var read=engine.StandardOutput.ReadLineAsync();
   int port;
   if(await Task.WhenAny(read,Task.Delay(12000))!=read||!Int32.TryParse(await read,out port)||port<1024||port>65535)
      throw new IOException("本机资料库未能启动。");
   origin=new Uri("http://127.0.0.1:"+port+"/");
   var options=new CoreWebView2EnvironmentOptions();
   options.AdditionalBrowserArguments="--disable-background-networking --disable-sync --disable-domain-reliability --no-first-run";
   browser=await CoreWebView2Environment.CreateAsync(null,profile,options);
   await Configure(main);
   hint.Hide();
   await Go(main,origin);
 }
 bool Within(string address){
   Uri n;return Uri.TryCreate(address,UriKind.Absolute,out n)&&n.Scheme==origin.Scheme&&n.Host==origin.Host&&n.Port==origin.Port&&String.IsNullOrEmpty(n.UserInfo);
 }
 async Task Configure(WebView2 view){
    await view.EnsureCoreWebView2Async(browser);
    var core=view.CoreWebView2;
    var settings=core.Settings;
    settings.AreDevToolsEnabled=false;
    settings.AreDefaultContextMenusEnabled=false;
    settings.AreHostObjectsAllowed=false;
    settings.IsWebMessageEnabled=false;
    settings.IsPasswordAutosaveEnabled=false;
    settings.IsGeneralAutofillEnabled=false;
    core.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All,CoreWebView2WebResourceRequestSourceKinds.All);
    core.WebResourceRequested+=(s,e)=>{
       if(Within(e.Request.Uri))e.Request.Headers.SetHeader("X-WouldBag-Review-Instance",cap);
       else if(!(e.Request.Uri.StartsWith("blob:"+origin.GetLeftPart(UriPartial.Authority)+"/",StringComparison.Ordinal)
              ||e.Request.Uri.StartsWith("data:",StringComparison.Ordinal)
              ||e.Request.Uri=="about:blank"))
            e.Response=browser.CreateWebResourceResponse(new MemoryStream(),403,"Blocked","Content-Type: text/plain\r\nCache-Control: no-store");
    };
    core.NavigationStarting+=(s,e)=>{if(!Within(e.Uri)&&e.Uri!="about:blank")e.Cancel=true;};
    core.FrameNavigationStarting+=(s,e)=>{if(!Within(e.Uri)&&e.Uri!="about:blank")e.Cancel=true;};
    core.PermissionRequested+=(s,e)=>{e.SavesInProfile=false;e.State=CoreWebView2PermissionState.Deny;};
    core.DownloadStarting+=(s,e)=>{if(!Within(e.DownloadOperation.Uri) && !e.DownloadOperation.Uri.StartsWith("blob:"+origin.GetLeftPart(UriPartial.Authority)+"/",StringComparison.Ordinal))e.Cancel=true;};
    core.NewWindowRequested+=(s,e)=>{
        e.Handled=true;
        Uri u;
        if(Within(e.Uri)&&Uri.TryCreate(e.Uri,UriKind.Absolute,out u)&&u.AbsolutePath=="/manual.html" && guides.Count<3)
            OpenGuide(u);
        else if(e.IsUserInitiated&&!verify){
            MessageBox.Show("试用版不在内置窗口打开外部网页。需要浏览官方来源时，请使用普通浏览器。",InstallPaths.Display,
              MessageBoxButtons.OK,MessageBoxIcon.Information);
        }
    };
 }
 async void OpenGuide(Uri u){
    var view=new WebView2{Dock=DockStyle.Fill};
    var form=new Form{Text="WouldBag 使用手册 · 本机",Size=new Size(1070,780),StartPosition=FormStartPosition.CenterParent};
    if(verify){form.Opacity=0;form.ShowInTaskbar=false;}
    guides.Add(form);
    form.FormClosed+=(s,e)=>guides.Remove(form);
    form.Controls.Add(view);form.Show(this);
    try{await Configure(view);await Go(view,u);lastGuide=view;}
    catch{form.Close();}
 }
 async Task Go(WebView2 v,Uri url){
    var loaded=new TaskCompletionSource<bool>();
    EventHandler<CoreWebView2NavigationCompletedEventArgs> h=(s,e)=>loaded.TrySetResult(e.IsSuccess);
    v.CoreWebView2.NavigationCompleted+=h;
    try{
      v.CoreWebView2.Navigate(url.AbsoluteUri);
      if(await Task.WhenAny(loaded.Task,Task.Delay(12000))!=loaded.Task||!await loaded.Task)throw new IOException("本机页面加载失败。");
    }finally{v.CoreWebView2.NavigationCompleted-=h;}
 }
 async Task<bool> JsBool(WebView2 target,string text) {return (await target.CoreWebView2.ExecuteScriptAsync(text))=="true";}
 async Task WaitBool(WebView2 v,string expression,string why,int milliseconds=16000){
     var expires=DateTime.UtcNow.AddMilliseconds(milliseconds);
     while(DateTime.UtcNow<expires){
        if(v!=null&&await JsBool(v,expression))return;
        await Task.Delay(125);
     }
     throw new IOException(why);
 }
 async Task CheckAsync(){
     await WaitBool(main,"!!document.querySelector('#dialog[open] input[value=minimal]:checked')","本机佐证：首次设置或最小权限不可见");
     var status=await Task.Run(()=>{
       var req=(HttpWebRequest)WebRequest.Create(new Uri(origin,"api/v1/health"));
       req.Proxy=null;req.Timeout=3000;
       try{using(var r=(HttpWebResponse)req.GetResponse())return (int)r.StatusCode;}
       catch(WebException e){using(var r=(HttpWebResponse)e.Response)return r==null?0:(int)r.StatusCode;}
     });
     if(status!=403)throw new IOException("本机访问令牌未保护端点");
     if(!await JsBool(main,@"(()=>{
       const f=document.querySelector('#dialog[open] form'),u=f?.querySelector('input[autocomplete=username]'), p=f?.querySelector('input[autocomplete=new-password]');
       if(!u||!p)return false;
       u.value='WouldBag 合成验收';p.value=crypto.randomUUID();
       f.querySelector('button[type=submit]').click();return true;
     })()"))throw new IOException("未能操作隔离的首次设置入口");
     await WaitBool(main,"!document.querySelector('#dialog[open]')&&!!document.querySelector('#guide')&&!document.querySelector('#workbench-trust').hidden","未完成隔离账号初始化");
     await main.CoreWebView2.ExecuteScriptAsync(@"(()=>{Promise.all(['/api/v1/workbench-tools','/api/v1/model-policy'].map(x=>fetch(x).then(r=>r.json())))
         .then(([a,b])=>{document.documentElement.dataset.wbrTest=String(a.mode==='minimal'&&b.enabled===false&&b.dailyBudgetCents===0);})
         .catch(()=>document.documentElement.dataset.wbrTest='false');})()");
     await WaitBool(main,"document.documentElement.dataset.wbrTest==='true'","最小权限或模型预算实测未通过");
     await main.CoreWebView2.ExecuteScriptAsync("document.querySelector('#guide').click()");
     for(int i=0;i<100&&lastGuide==null;i++)await Task.Delay(100);
     if(lastGuide==null)throw new IOException("内置使用手册没有打开");
     await lastGuide.CoreWebView2.ExecuteScriptAsync("document.querySelectorAll('img').forEach(x=>x.loading='eager')");
     await WaitBool(lastGuide,"document.querySelector('h1').textContent==='WouldBag 使用手册'&&document.querySelector('#install')&&document.images.length===12&&Array.from(document.images).every(i=>i.complete&&i.naturalWidth>0)","内置手册或截图未正常加载");
     File.WriteAllText(Path.Combine(locations.Data,"qa-result.txt"),"NATIVE_WEBVIEW_OK; MANUAL_IMAGES=12; DEFAULT_TRUST=minimal; CLOUD_ENABLED=false; UNBOUND_LOOPBACK=403");
 }
 void StopEngine(){
    if(engine!=null){
       try {engine.StandardInput.Close();if(!engine.WaitForExit(4500)){engine.Kill();engine.WaitForExit(1500);}}catch(InvalidOperationException){}
       engine.Dispose();engine=null;
    }
    cap=null;if(lease!=null){lease.Dispose();lease=null;}
 }
}
