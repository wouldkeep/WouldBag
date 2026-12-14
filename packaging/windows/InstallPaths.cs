using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using System.Security.Cryptography;
using System.Diagnostics;

internal sealed class InstallPaths {
    internal const string Display="WouldBag 入门试用版 R3";
    internal const string Tag="wouldbag-practice-r3-65d238f1";
    internal const string Runner="WouldBagReview.exe";
    internal const string Remove="WouldBagReview-Uninstall.exe";
    internal const string Marker=".wouldbag-review-install";
    internal readonly string App, Data, Shortcut, RegistryPath, Qa;
    internal InstallPaths(string qa) {
        Qa=qa;
        if (qa!=null){
            Guid n;
            if (!Guid.TryParseExact(qa,"D",out n) || n.ToString("D")!=qa) throw new InvalidOperationException("Invalid QA label");
            var root=Descend(Path.GetTempPath(),"WouldBagInstallerQA",qa);
            App=Descend(root,"Programs","WouldBagReview");
            Data=Descend(root,"Profile");
            Shortcut=Descend(root,"Shortcuts","WouldBag Review.lnk");
            RegistryPath=@"Software\WouldBagPracticeR3QA\"+qa+@"\Uninstall";
        } else {
            var root=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            App=Descend(root,"Programs","WouldBag-Practice-R3");
            Data=Descend(root,"WouldBag-Practice-R3-Data");
            Shortcut=Descend(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"WouldBag 入门试用版 R3.lnk");
            RegistryPath=@"Software\Microsoft\Windows\CurrentVersion\Uninstall\WouldBag-Practice-R3-"+Tag;
        }
    }
    internal static string Descend(string root,params string[] parts) {
        if (String.IsNullOrWhiteSpace(root)||!Path.IsPathRooted(root)||root.StartsWith(@"\\",StringComparison.Ordinal)) throw new IOException("Unsafe local root");
        if(parts.Any(x=>String.IsNullOrWhiteSpace(x)||x=="."||x==".."||x.IndexOfAny(new[]{':','\\','/'})>=0))throw new IOException("Unsafe component");
        var head=Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        var next=Path.GetFullPath(Path.Combine(new[]{head}.Concat(parts).ToArray()));
        if(!next.StartsWith(head+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new IOException("Path not confined");
        return next;
    }
    internal static void PlainParents(string file) {
        string full=Path.GetFullPath(file);
        string root=Path.GetPathRoot(full);
        for(string current=full;!String.Equals(current,root,StringComparison.OrdinalIgnoreCase);current=Path.GetDirectoryName(current)){
            CheckedPath(current);
        }
    }
    private static void CheckedPath(string path) {
        try {
            if((File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)throw new IOException("Reparse point not allowed");
        } catch(FileNotFoundException) {} catch(DirectoryNotFoundException){}
    }
    internal static void PlainTree(string folder) {
        PlainParents(folder);
        foreach(var f in Directory.EnumerateFileSystemEntries(folder)) {
            CheckedPath(f);
            if(Directory.Exists(f))PlainTree(f);
        }
    }
    internal bool OwnInstall(string folder) {
        return String.Equals(Path.GetFullPath(folder).TrimEnd('\\'),App,StringComparison.OrdinalIgnoreCase)
          && File.Exists(Path.Combine(folder,Marker))
          && new FileInfo(Path.Combine(folder,Marker)).Length==Tag.Length
          && File.ReadAllText(Path.Combine(folder,Marker))==Tag;
    }
    internal string GetRegistryTag() {
        using(var k=Registry.CurrentUser.OpenSubKey(RegistryPath,false))return k==null?null:(string)k.GetValue("WouldBagReviewId",null);
    }
    internal void Register() {
        if(GetRegistryTag()!=null && GetRegistryTag()!=Tag)throw new IOException("Registry target belongs to another application");
        using(var k=Registry.CurrentUser.CreateSubKey(RegistryPath)){
            k.SetValue("WouldBagReviewId",Tag);
            k.SetValue("DisplayName",Display);
            k.SetValue("DisplayVersion","0.2.9-review.3");
            k.SetValue("Publisher","WouldBag contributors");
            k.SetValue("InstallLocation",App);
            k.SetValue("DisplayIcon",Path.Combine(App,Runner));
            k.SetValue("UninstallString",Quote(Path.Combine(App,Remove))+(Qa==null?"":" --qa "+Qa+" --remove"));
            k.SetValue("NoModify",1,RegistryValueKind.DWord);
            k.SetValue("NoRepair",1,RegistryValueKind.DWord);
        }
    }
    internal void ShortcutCreate() {
        PlainParents(Shortcut);
        if(File.Exists(Shortcut))throw new IOException("The trial shortcut already exists");
        Directory.CreateDirectory(Path.GetDirectoryName(Shortcut));
        dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell",true));
        dynamic shortcut=shell.CreateShortcut(Shortcut);
        shortcut.TargetPath=Path.Combine(App,Runner);
        shortcut.Arguments=Qa==null?"":"--qa "+Qa;
        shortcut.WorkingDirectory=App;
        shortcut.Description=Display;
        shortcut.Save();
    }
    internal void Unregister() {
        if(GetRegistryTag()==Tag)Registry.CurrentUser.DeleteSubKey(RegistryPath,false);
        if(File.Exists(Shortcut)) {
            PlainParents(Shortcut);
            dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell",true));
            if(String.Equals((string)shell.CreateShortcut(Shortcut).TargetPath,Path.Combine(App,Runner),StringComparison.OrdinalIgnoreCase))
                File.Delete(Shortcut);
        }
    }
    internal static string Quote(string x) { if(x.IndexOf('"')>=0||x.EndsWith("\\"))throw new IOException("Unsafe parameter");return "\""+x+"\""; }
    internal static string Hex(byte[] b){return BitConverter.ToString(b).Replace("-","").ToLowerInvariant();}
    internal static string Hash(Stream s){using(var h=SHA256.Create())return Hex(h.ComputeHash(s));}
    internal static string Hash(string f){using(var s=File.OpenRead(f))return Hash(s);}
}
