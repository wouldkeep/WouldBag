"""Build the Linux R3 tarball from the verified public R3 tree and frozen inputs."""
import base64, gzip, hashlib, io, json, re, shutil, subprocess, sys, tarfile
from pathlib import Path
from fontTools.ttLib import TTFont
from PIL import Image
from isolated_trial import transform

root=Path.cwd()
src=root/'src'; linux=root/'candidate-r4/linux'; cache=root/'cache'; out=Path(sys.argv[1]).resolve()
assert out.is_relative_to(root) and not out.exists()
check=lambda *cmd:subprocess.check_output(cmd,cwd=src).decode().strip()
commit='deddcb479ee03d140c1ab8d16d254a3ba8bf36d6'
assert check('git','rev-parse','HEAD')==commit and not check('git','status','--porcelain')
assert check('git','rev-parse','HEAD^{tree}')=='26c9ac5b92062302eea380bced978420a8d5cad1'
stage=out/'WouldBag-Linux-x86_64-0.2.9-review.4'
stage.mkdir(parents=True)
hash256=lambda b:hashlib.sha256(b).hexdigest()
def put(n,b,mode=0o644):
 p=stage/n
 assert p.resolve().is_relative_to(stage) and not p.exists()
 p.parent.mkdir(parents=True,exist_ok=True)
 p.write_bytes(b if isinstance(b,bytes) else b.encode('utf8'));p.chmod(mode)
def read(n):
 p=src/n;assert p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(src)
 return p.read_bytes()
def patch(s,a,b):
 assert s.count(a)==1,(a,s.count(a));return s.replace(a,b)
selected_shots={'tutorial-desktop.png','practice-r3-numbered.png'}
track=subprocess.check_output(['git','ls-files','-z'],cwd=src).decode().split('\0')
files=[n for n in track if n in {'client/library.js','tools/assets.lock.json'} or
       n.startswith(('client/importer/','nas/ro-crate/','nas/web/')) or re.fullmatch(r'nas/[a-zA-Z0-9_.-]+\.mjs',n)]
for n in files:
 if n in {'nas/windows-runtime.mjs','nas/cli.mjs','nas/web/manual.html','nas/web/connections.html','nas/web/connections.mjs'}:continue
 if n.startswith('nas/web/manual-images/') and n.split('/')[-1] not in selected_shots:continue
 b=read(n)
 if n=='nas/web/build-info.mjs':
  b=patch(b.decode(),"export const RELEASE_KIND='WouldBag · local source preview';","export const RELEASE_KIND='WouldBag · Linux x86_64 local trial';\nexport const LINUX_TRIAL=true;").encode()
 if n=='nas/web/app.mjs':
  t=b.decode()
  t=patch(t,"{DEFAULT_NAS_ORIGIN,STANDALONE_RELEASE,initialServerOrigin}","{DEFAULT_NAS_ORIGIN,STANDALONE_RELEASE,initialServerOrigin,LINUX_TRIAL}")
  t=patch(t,"let base = initialServerOrigin(location,localStorage.getItem('wouldbag-server') || '');","let base = LINUX_TRIAL?location.origin:initialServerOrigin(location,localStorage.getItem('wouldbag-server') || '');")
  t=patch(t,"const localPreview = !nativeRemember && ['127.0.0.1','localhost','[::1]'].includes(location.hostname);","const localPreview = !nativeRemember && (LINUX_TRIAL||['127.0.0.1','localhost','[::1]'].includes(location.hostname));")
  t=patch(t,"online ? (windowsLocal?","online ? (LINUX_TRIAL?'Linux 本机试用库':windowsLocal?")
  t=patch(t,"'登录后读取 NAS 正式资料；本机草稿会继续保留。'","(LINUX_TRIAL?'登录后继续使用隔离的本机试用库。':'登录后读取 NAS 正式资料；本机草稿会继续保留。')")
  t=patch(t,"async function exitDesktop(){await flushEditor();await invokeNative('exit_desktop');}","""async function exitDesktop(){
 if(dialog.mayLeave?.()===false)return;
 await flushEditor();
 if(!LINUX_TRIAL){await invokeNative('exit_desktop');return;}
 const r=await fetch('/__wouldbag/quit',{method:'POST',headers:{'X-WouldBag-Quit':'1'},credentials:'include'});
 if(!r.ok)throw Error('无法退出，请先保存，再关闭试用窗口。');
}""")
  t=patch(t,"nativeRemember,windowsLocal,isOnline,cacheOnly,identity,rememberedLogin,base,localPreview,","nativeRemember,windowsLocal,isOnline,cacheOnly,identity,rememberedLogin,base,localPreview,linuxTrial:LINUX_TRIAL,")
  t=patch(t,"accessCommands:()=>isSignedInOwner() ? [","accessCommands:()=>isSignedInOwner()&&!LINUX_TRIAL ? [")
  t=t.replace("请先设置 NAS 服务地址","当前未连接到本机试用库").replace("NAS 暂时无法提供有效响应","试用库暂时无法提供有效响应")
  b=t.encode()
 if n=='nas/web/settings-hub-ui.mjs':
  t=b.decode()
  t=patch(t,"s.nativeRemember ? h('section', { class: 'wb-settings-group' },\n          h('h3', {}, '桌面应用'),","(s.nativeRemember || s.linuxTrial) ? h('section', { class: 'wb-settings-group' },\n          h('h3', {}, '桌面应用'),")
  t=patch(t,"if (activeTab === 'ai') {","""if (activeTab === 'ai' && s.linuxTrial) {
      addNodes(h('section',{class:'wb-settings-group'},
        h('h3',{},'Linux 试用：仅本机助手'),
        h('p',{},'在工作区的助手中选择「管理工作区」，或从左侧打开「助手信任模式」。本试用版不提供外部模型、Agent、MCP 或 NAS 设置。')));
    }
    if (activeTab === 'ai' && !s.linuxTrial) {""")
  b=t.encode()
 if n=='nas/web/practice-ui.mjs':
  b=b.replace('Windows 或浏览器可能'.encode(),'Chromium 可能'.encode()).replace('从「下载」文件夹（或你选的保存位置）'.encode(),'从试用数据的 downloads 文件夹（或你选的保存位置）'.encode())
 if n=='nas/web/index.html':
  b=b.replace(b'<title>WouldBag</title>', '<title>WouldBag Linux 入门试用版 R4</title>'.encode())
 if n in ('client/importer/local-reader.mjs','nas/web/office-preview.mjs','nas/web/paper-reader.mjs'):
  b=b.replace(b'useSystemFonts:false',b'useSystemFonts:true')
 b=transform(n,b,'linux')
 put('app/'+n,b)
put('app/linux-launch.mjs',(linux/'linux-launch.mjs').read_bytes())
for n in ('common.sh','install.sh','uninstall.sh','run-wouldbag'):
 put(n,(linux/n).read_bytes(),0o755 if n!='common.sh' else 0o644)
for n in ('LICENSE','THIRD_PARTY.md','AGENT-SETUP-PROMPT.md'):
 b=read(n)
 if n=='THIRD_PARTY.md':
  b+=("\n## Linux trial packaging\n\nThis archive includes upstream Node.js 24.24.0 for Linux x64 (runtime/node and its complete combined LICENSE). Chromium and graphical system libraries are not redistributed. The same locked web assets, notices and PDF CMap-only selection apply. The optional Foxit and Liberation standard fonts are not included. This trial does not bundle third-party UI images.\n").encode()
 if n=='AGENT-SETUP-PROMPT.md':
  b=b.replace('Windows EXE 安装版或源码版'.encode(),'Linux tar.gz 应用窗口版、Windows EXE 或源码版'.encode())
  b=b.replace('试用 EXE 没有提供可接入真实工作区的独立 MCP 服务。'.encode(),'Linux 应用窗口版和试用 EXE 均没有提供可接入真实工作区的独立 MCP 服务。Linux 内置手册不提供实际配置入口。'.encode())
 put(n,b)
put('notices/WouldBag-MIT.txt',read('LICENSE'))
lock=json.loads(read('tools/assets.lock.json'))
vendors=src/'client/importer/vendor'
for n,h in lock['assets'].items():
 b=(vendors/n).read_bytes()
 assert hash256(b)==h
 if n.endswith(('LICENSE_LIBERATION','LICENSE_FOXIT')):continue
 if n.endswith('/pdf-resources.js'):
  saved=json.loads(re.search(rb'window\.WouldBagPDFResources=(\{.+\});\s*$',b).group(1))
  assert {k:len(v) for k,v in saved.items()}=={'cMapUrl':168,'standardFontDataUrl':14}
  saved['standardFontDataUrl']={}
  b=('/* Linux trial: exact Adobe CMaps only; see LICENSE_CMAPS. No bundled standard fonts. */\nwindow.WouldBagPDFResources='+json.dumps(saved,sort_keys=True,separators=(',',':'))+';\n').encode()
 put('app/client/importer/vendor/'+n,b)
notices=set()
for f in (vendors/'katex-0.19.0/fonts').glob('*.ttf'):
 with TTFont(f) as tt:
  for n in tt['name'].names:
   if n.nameID==13:
    v=n.toUnicode();assert 'SIL Open Font License' in v; notices.add(v)
assert len(notices)>=10
put('notices/KaTeX-font-OFL.txt',('\n\n'+'='*70+'\n').join(sorted(notices)))
for row in lock['packages']:
 b=(cache/(row['name']+'.tgz')).read_bytes();assert hashlib.new(row['algorithm'],b).hexdigest()==row['digest']
 if row['name']=='dompurify':
  with tarfile.open(fileobj=io.BytesIO(b),mode='r:gz') as arc:
   for n in ('package/LICENSE-MPL','package/src/license_header'):
    put('notices/DOMPurify-'+Path(n).name+'.txt',arc.extractfile(n).read())
ofl=(cache/'SIL-OFL.txt').read_bytes();assert hash256(ofl)=='1d361a8f8e8ce6e68457dcd93fb56e162e6baa3bbb7e7573a290d44399f6b57e'
legal=ofl.decode('utf-8-sig');put('notices/SIL-OFL-1.1.txt',legal[legal.index('SIL OPEN FONT LICENSE'):])
node=cache/'node-v24.24.0-linux-x64.tar.xz'
expected='e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17'
assert hash256(node.read_bytes())==expected
assert expected+'  '+node.name in (cache/'node-shasums.txt').read_text()
valid=[x.split()[-1] for x in (root/'evidence/node-verification.txt').read_text().splitlines() if x.startswith('[GNUPG:] VALIDSIG ')]
assert len(valid)==1 and (cache/'node-release-keys/keys'/f'{valid[0]}.asc').is_file(),valid
with tarfile.open(node,mode='r:xz') as archive:
 prefix='node-v24.24.0-linux-x64/'
 for member in ('bin/node','LICENSE'):
  b=archive.extractfile(prefix+member).read()
  put('runtime/node' if member.endswith('/node') else 'notices/Node.js-LICENSE.txt',b,0o755 if member.endswith('/node') else 0o644)
put('notices/BUILD-PROVENANCE.txt',f"""WouldBag 0.2.9-review.4 for Debian x86_64, isolated Linux preview.
Public source commit: {commit}
https://github.com/wouldkeep/WouldBag/tree/v0.2.9-review.3
Source MIT; Linux launcher and packaging modifications MIT. No Chromium binary included.
Node.js 24.24.0 Linux x64 official xz SHA-256:
{expected}
Node upstream signed checksum verified with Node.js Release Keys. Signer primary fingerprint:
{valid[0]}
SHA-256 sums for this trial tarball are not a project signature.
No npm, WebView2, private projects, database, user browser profile, credentials,
external agents, models or project connections. Runtime is loopback-only.
""")
doc=(linux/'guide-source.html').read_text(encoding='utf8')
snap=linux/'linux-first.png'
if snap.is_file():
 b=snap.read_bytes()
 with Image.open(snap) as im:assert im.mode=='RGB' and not im.info
 selected_shots.add(snap.name);put('app/nas/web/manual-images/'+snap.name,b)
 doc=patch(doc,'<!--LINUX_CAPTURE-->','<figure><img src="./manual-images/linux-first.png" width="1240" height="780" loading="lazy" alt="Debian 上第一次建库的独立 Chromium 应用窗口"><figcaption>上一版 R3 的 Debian 13 Chromium 渲染实拍（R4 保留了这些按钮）：新建本机账号表单，默认选中最小权限。账号及密码未填写。</figcaption></figure>')
else:doc=patch(doc,'<!--LINUX_CAPTURE-->','')
put('app/nas/web/manual.html',doc)
s=doc.replace('<link rel="stylesheet" href="./manual.css">','<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; form-action \'none\'; base-uri \'none\'"><style>'+read('nas/web/manual.css').decode()+'</style>')
s=patch(s,'<a class="back" href="./">返回工作台</a>','<a class="back" href="#install">返回安装说明</a>')
def embed(m):
 n=m.group(1);assert n in selected_shots
 return 'src="data:image/png;base64,'+base64.b64encode((stage/('app/nas/web/manual-images/'+n)).read_bytes()).decode()+'"'
s=re.sub(r'src="\./manual-images/([^"]+)"',embed,s)
assert s.count('src="data:image/png;base64,')==len(selected_shots)
put('WouldBag-Linux-Manual.zh-CN.html',s)
copy=out/'WouldBag-Linux-Manual.zh-CN.html'
shutil.copyfile(stage/copy.name,copy)
files=sorted((p for p in stage.rglob('*') if p.is_file()),key=lambda p:p.relative_to(stage).parts)
manifest=''.join(hash256(p.read_bytes())+'  '+p.relative_to(stage).as_posix()+'\n' for p in files)
put('PACKAGE-MANIFEST.sha256',manifest)
tar=out/(stage.name+'.tar.gz')
with tar.open('xb') as fd,gzip.GzipFile(fileobj=fd,filename='',mode='wb',mtime=0,compresslevel=8) as gz,tarfile.open(fileobj=gz,mode='w',format=tarfile.PAX_FORMAT) as arc:
 for p in [stage]+sorted(stage.rglob('*'),key=lambda p:p.relative_to(stage).parts):
  assert not p.is_symlink()
  item=arc.gettarinfo(str(p),arcname=p.relative_to(stage.parent).as_posix())
  item.mtime=item.uid=item.gid=0;item.uname=item.gname=''
  item.mode=0o755 if p.is_dir() or (p.name in {'install.sh','run-wouldbag','uninstall.sh','node'}) else 0o644
  if item.isreg():
   with p.open('rb') as f:arc.addfile(item,f)
  else:
   assert item.isdir();arc.addfile(item)
(out/'SHA256SUMS.txt').write_text(hash256(tar.read_bytes())+'  '+tar.name+'\n'+hash256(copy.read_bytes())+'  '+copy.name+'\n')
print('Bundled:',len(files)+1,'files;',len(selected_shots),'synthetic screenshots',tar.stat().st_size,'bytes')
print((out/'SHA256SUMS.txt').read_text())

