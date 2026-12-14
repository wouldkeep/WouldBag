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
[assembly: AssemblyTitle("WouldBag 入门试用版 R3")]
[assembly: AssemblyCompany("WouldBag contributors")]
[assembly: AssemblyProduct("WouldBag Local Review")]
[assembly: AssemblyVersion("0.2.9.3")]
[assembly: AssemblyFileVersion("0.2.9.3")]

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
 // Only used by --qa + --self-test with an owned, newly installed fixture.
 string fixtureDownloads;
 readonly System.Collections.Generic.List<CoreWebView2DownloadOperation> practiceWitness
    =new System.Collections.Generic.List<CoreWebView2DownloadOperation>();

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
    if(verify&&locations.Qa!=null&&view==main){
       fixtureDownloads=InstallPaths.Descend(locations.Data,"DuplicateDownloadQA");
       if(Directory.Exists(fixtureDownloads)||File.Exists(fixtureDownloads))
          throw new IOException("隔离下载验收要求全新的目录。");
       Directory.CreateDirectory(fixtureDownloads);InstallPaths.PlainParents(fixtureDownloads);
       core.Profile.DefaultDownloadFolderPath=fixtureDownloads;
    }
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
    core.DownloadStarting+=(s,e)=>{
       bool localBlob=e.DownloadOperation.Uri.StartsWith("blob:"+origin.GetLeftPart(UriPartial.Authority)+"/",StringComparison.Ordinal);
       if(!Within(e.DownloadOperation.Uri)&&!localBlob){e.Cancel=true;return;}
       if(verify&&view==main&&fixtureDownloads!=null){
          if(!localBlob||!String.Equals(Path.GetDirectoryName(e.ResultFilePath),fixtureDownloads,StringComparison.OrdinalIgnoreCase)){
             e.Cancel=true;return;
          }
          // Suppress only the fixture's built-in download pane. Never replace
          // the selected path or assign a suffix: record WebView2's result.
          e.Handled=true;
          practiceWitness.Add(e.DownloadOperation);
       }
    };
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
 async Task<string> GetRealPracticeDownload(int ordinal){
     if(!verify||locations.Qa==null||fixtureDownloads==null)throw new IOException("缺少隔离下载目录");
     // Drive each real click through the renderer so the WebView receives two
     // separate user activations. No download security settings are changed.
     var position=json.Deserialize<int[]>(await main.CoreWebView2.ExecuteScriptAsync(@"(()=>{const b=[...document.querySelectorAll('.practice-stage button')].find(x=>x.textContent==='下载合成练习文件');
       if(!b)return null;b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();
       return [Math.floor(r.left+r.width/2),Math.floor(r.top+r.height/2)];})()"));
     if(position==null||position.Length!=2||position[0]<0||position[1]<0)
        throw new IOException("未找到真实的练习下载按钮");
     foreach(var phase in new[]{"mousePressed","mouseReleased"})
       await main.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent",json.Serialize(
         new {type=phase,x=position[0],y=position[1],button="left",buttons=phase=="mousePressed"?1:0,clickCount=1}));
     for(int i=0;i<120;i++){
       if(practiceWitness.Count>=ordinal){
         var op=practiceWitness[ordinal-1];
         if(op.State==CoreWebView2DownloadState.Interrupted)
           throw new IOException("WebView2 下载中断："+op.InterruptReason);
         if(op.State==CoreWebView2DownloadState.Completed&&File.Exists(op.ResultFilePath)){
            var path=Path.GetFullPath(op.ResultFilePath);InstallPaths.PlainParents(path);
            if(!String.Equals(Path.GetDirectoryName(path),fixtureDownloads,StringComparison.OrdinalIgnoreCase))
               throw new IOException("下载未保存在隔离目录");
            return path;
         }
       }
       await Task.Delay(100);
     }
     throw new IOException("WebView2 真实下载未完成：序号 "+ordinal+"，已见事件 "+practiceWitness.Count);
 }
 async Task SelectFixtureFile(string path){
     if(!verify||locations.Qa==null||!Path.GetFullPath(path).StartsWith(
       Path.GetFullPath(locations.Data).TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))
        throw new IOException("只能将验收目录内的真实文件提供给文件输入控件");
     InstallPaths.PlainParents(path);
     var doc=json.DeserializeObject(await main.CoreWebView2.CallDevToolsProtocolMethodAsync("DOM.getDocument","{}"))
        as System.Collections.Generic.Dictionary<string,object>;
     var root=doc["root"] as System.Collections.Generic.Dictionary<string,object>;
     var field=json.DeserializeObject(await main.CoreWebView2.CallDevToolsProtocolMethodAsync("DOM.querySelector",
       json.Serialize(new{nodeId=root["nodeId"],selector=".practice-stage input[type=file]"})))
       as System.Collections.Generic.Dictionary<string,object>;
     if(Convert.ToInt32(field["nodeId"])==0)throw new IOException("没有练习文件的真实输入控件");
     await main.CoreWebView2.CallDevToolsProtocolMethodAsync("DOM.setFileInputFiles",
         json.Serialize(new{nodeId=field["nodeId"],files=new[]{ path }}));
     var label=json.Serialize(Path.GetFileName(path));
     await WaitBool(main,"document.querySelector('.practice-stage input[type=file]').files?.[0]?.name==="+label,
        "WebView2 未选中验收文件");
 }
 async Task CheckAsync(){
     await WaitBool(main,"!!document.querySelector('#dialog[open] input[value=minimal]:checked')","本机佐证：首次设置或最小权限不可见");
     await WaitBool(main,"document.querySelector('#dialog-title').textContent==='新建本机账号'&&!document.querySelector('#dialog .login-advanced')","首次本机账号或设置码界面不匹配");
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
     await WaitBool(main,"document.querySelector('#wb-welcome-layer:popover-open')!==null","首次新手教程未启动");
     await main.CoreWebView2.ExecuteScriptAsync("[...document.querySelectorAll('.wb-welcome-actions button')].find(b=>b.textContent==='跳过全部').click()");
     await WaitBool(main,"document.querySelector('#wb-welcome-layer').hidden&&!document.querySelector('#welcome-example').closest('[inert]')","跳过后未恢复原工作台");
     await main.CoreWebView2.ExecuteScriptAsync("document.querySelector('#welcome-example').click()");
     await WaitBool(main,"document.querySelector('#reader').textContent.includes('合成示例｜样品记录演练')","未能打开内置演示项目");
     await main.CoreWebView2.ExecuteScriptAsync("document.querySelector('#home').click()");
     await WaitBool(main,"!!document.querySelector('#welcome-practice-home')&&document.querySelector('#studio-home').hidden===false","工作台缺少入门动手练习");
     await main.CoreWebView2.ExecuteScriptAsync("document.querySelector('#welcome-practice-home').click()");
     await WaitBool(main,"document.querySelector('.practice-stage input')!==null","动手练习未打开");
     if(!await JsBool(main,@"(()=>{const p=document.querySelector('.practice-stage');
       p.querySelector('input').value='本机原生验收合成项目';p.querySelector('textarea').value='正文里写虚构的练习目标';
       [...p.querySelectorAll('button')].find(b=>b.textContent==='创建我的练习项目').click();return true;})()"))
       throw new IOException("未能操作原生练习项目表单");
     await WaitBool(main,"document.querySelector('.practice-stage input[type=file]')!==null","未收到原生练习创建回执");
     var original=await GetRealPracticeDownload(1);
     var numbered=await GetRealPracticeDownload(2);
     if(!String.Equals(Path.GetFileName(original),"wouldbag-practice.txt",StringComparison.Ordinal)
          ||!String.Equals(Path.GetFileName(numbered),"wouldbag-practice (1).txt",StringComparison.Ordinal)
          ||InstallPaths.Hash(original)!=InstallPaths.Hash(numbered))
          throw new IOException("WebView2 没有产生预期的相同内容编号副本");
     var rejectedFolder=InstallPaths.Descend(locations.Data,"RejectDuplicateQA");Directory.CreateDirectory(rejectedFolder);
     var wrong=InstallPaths.Descend(rejectedFolder,"wouldbag-practice (2).txt");
     var differing=File.ReadAllBytes(original);differing[0]=(byte)(differing[0]^1);
     File.WriteAllBytes(wrong,differing);
     var empty=InstallPaths.Descend(rejectedFolder,"wouldbag-practice.txt");File.WriteAllBytes(empty,new byte[0]);
     string importClick="[...document.querySelectorAll('.practice-stage button')].find(b=>b.textContent==='确认导入到练习项目').click()";
     await SelectFixtureFile(wrong);
     await main.CoreWebView2.ExecuteScriptAsync(importClick);
     await WaitBool(main,"document.querySelector('.practice-status').textContent.includes('内容和原练习文件不同')","同长度同名但异内容的练习文件未拒绝");
     await SelectFixtureFile(empty);
     await main.CoreWebView2.ExecuteScriptAsync(importClick);
     await WaitBool(main,"document.querySelector('.practice-status').textContent.includes('只是占位')","空占位练习文件未拒绝");
     await SelectFixtureFile(numbered);
     await main.CoreWebView2.ExecuteScriptAsync(importClick);
     await WaitBool(main,"document.querySelector('.practice-stage input')?.placeholder==='青色样片'","未收到原生练习导入回执");
     await main.CoreWebView2.ExecuteScriptAsync(@"(()=>{const p=document.querySelector('.practice-stage');p.querySelector('input').value='青色样片';
       [...p.querySelectorAll('button')].find(b=>b.textContent==='在练习项目中搜索').click();})()");
     await WaitBool(main,"document.querySelector('.practice-stage input')!==null&&document.querySelector('.practice-stage textarea')!==null","原生练习中未能搜索到合成文件");
     await main.CoreWebView2.ExecuteScriptAsync(@"(()=>{const p=document.querySelector('.practice-stage');
       p.querySelector('input').value='合成练习关联笔记';p.querySelector('textarea').value='记录已确认的虚构样片。';
       [...p.querySelectorAll('button')].find(b=>b.textContent==='保存这条关联笔记').click();})()");
     await WaitBool(main,"document.querySelector('.practice-receipts').textContent.includes('关联笔记已保存')","原生练习的关联笔记未保存");
     await main.CoreWebView2.ExecuteScriptAsync("[...document.querySelectorAll('.practice-body button')].find(b=>b.textContent==='关闭练习').click()");
     await WaitBool(main,"!document.querySelector('#dialog[open]')","完成练习后未返回工作台");
     await main.CoreWebView2.ExecuteScriptAsync("document.querySelector('#guide').click()");
     for(int i=0;i<100&&lastGuide==null;i++)await Task.Delay(100);
     if(lastGuide==null)throw new IOException("内置使用手册没有打开");
     await lastGuide.CoreWebView2.ExecuteScriptAsync("document.querySelectorAll('img').forEach(x=>x.loading='eager')");
     await WaitBool(lastGuide,"document.querySelector('h1').textContent==='WouldBag 使用手册'&&document.querySelector('#install')&&document.querySelector('#quick')&&document.querySelector('#practice-guide')&&document.images.length===13&&Array.from(document.images).every(i=>i.complete&&i.naturalWidth>0)","内置手册或截图未正常加载");
     File.WriteAllText(Path.Combine(locations.Data,"qa-result.txt"),"NATIVE_WEBVIEW_OK; MANUAL_IMAGES=13; PRACTICE_REAL_SAVE=true; NATIVE_DOWNLOADS=2; NUMBERED_FILE_ACCEPTED=true; WRONG_AND_EMPTY_REJECTED=true; WELCOME_AUTOSTART=true; SKIP_UNLOCKS=true; SAMPLE_PROJECT=true; DEFAULT_TRUST=minimal; CLOUD_ENABLED=false; UNBOUND_LOOPBACK=403");
 }
 void StopEngine(){
    if(engine!=null){
       try {engine.StandardInput.Close();if(!engine.WaitForExit(4500)){engine.Kill();engine.WaitForExit(1500);}}catch(InvalidOperationException){}
       engine.Dispose();engine=null;
    }
    cap=null;if(lease!=null){lease.Dispose();lease=null;}
 }
}
