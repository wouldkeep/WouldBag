import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { must } from './core.mjs';

export async function requestWindowsFileLink(executable, {side,target}) {
  must(process.platform==='win32' && executable && ![executable,side,target].some(path=>path.includes('"')),
    'WINDOWS_LINK_UNAVAILABLE','当前客户端无法请求创建文件链接。',409);
  const script=[
    "$ErrorActionPreference='Stop'",
    "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)",
    "$r=[Console]::In.ReadToEnd()|ConvertFrom-Json",
    "$s=New-Object System.Diagnostics.ProcessStartInfo",
    "$s.FileName=$r.executable",
    "$s.WorkingDirectory=[IO.Path]::GetDirectoryName($s.FileName)",
    "$s.Arguments='--create-wouldbag-file-link \"'+$r.side+'\" \"'+$r.target+'\"'",
    "$s.UseShellExecute=$true",
    "$s.Verb='runas'",
    "$s.WindowStyle='Hidden'",
    "try {$p=[Diagnostics.Process]::Start($s); $p.WaitForExit(); exit $p.ExitCode} catch {exit 125}",
  ].join('\n');
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const child=spawn(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    {windowsHide:true,stdio:['pipe','ignore','ignore']});
  const result=new Promise((ok,fail)=>{child.once('error',fail);child.once('close',ok);});
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify({executable,side,target}));
  must(await result===0,'WINDOWS_LINK_NOT_AUTHORIZED','Windows 文件链接授权未完成。',409);
}
