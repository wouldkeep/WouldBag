"""Build WouldBag offline, from fixed upstream inputs in a separate output directory.
Never signs, installs, submits or distributes the artifacts.
"""
from pathlib import Path
import argparse,hashlib,io,json,os,re,stat,subprocess,tarfile,zipfile
from fontTools.ttLib import TTFont

project=Path(__file__).resolve().parent
source=project.parent.parent
parser=argparse.ArgumentParser(description=__doc__)
for arg in ('out','cache','node-zip','sdk-nupkg','ofl'):
 parser.add_argument('--'+arg,type=Path,required=True)
args=parser.parse_args()
assert os.name=='nt', 'Windows x64 compiler required'
r=args.out.resolve()
assert r!=source and not r.is_relative_to(source),'Output must be a new directory outside the source tree'
r.mkdir(parents=False,exist_ok=False)
target=r/'payload';target.mkdir()
node_zip=args.node_zip.resolve(strict=True)
sdk_nupkg=args.sdk_nupkg.resolve(strict=True)
cache=args.cache.resolve(strict=True)
ofl_file=args.ofl.resolve(strict=True)
def put(name,data):
 p=target/name
 assert p.resolve().is_relative_to(target.resolve())
 p.parent.mkdir(parents=True,exist_ok=True)
 p.write_bytes(data)
def appput(name,data):put('app/'+name,data)
def clone_blob(path):
 p=source/path
 assert not p.is_symlink() and p.resolve().is_relative_to(source)
 return p.read_bytes()
def sha(b):return hashlib.sha256(b).hexdigest()

all_src=subprocess.check_output(['git','-C',str(source),'ls-files','-z']).decode().split('\0')
files=[x for x in all_src if x in ('LICENSE','THIRD_PARTY.md','client/library.js','tools/demo-mcp.mjs','tools/demo-mcp-dsh.patch.yml','tools/assets.lock.json')
       or x.startswith(('client/importer/','nas/ro-crate/','nas/web/'))
       or re.fullmatch(r'nas/[a-zA-Z0-9_\-.]+\.mjs', x)]
# Offline desktop trial offers this Node web build, not Tauri/CLI integration.
files=[x for x in files if x not in ('nas/windows-runtime.mjs','nas/cli.mjs')]

for name in files:
 b=clone_blob(name)
 assert len(b)<3500000
 if name=='nas/server.mjs':
  s=b.decode('utf8')
  key='      const url = new URL(req.url,'
  assert s.count(key)==1
  s=s.replace(key,'''      if (config.installerCapability) {
        if (!config.installerCapability(req.headers['x-wouldbag-review-instance']))
          return send(res, 403, {error:{code:'REVIEW_INSTANCE',message:'仅允许本机试用客户端访问。'}});
        if ((req.method === 'POST' && req.url?.split('?',1)[0] === '/api/v1/model-policy') ||
            req.url?.startsWith('/api/v1/mcp-import/') ||
            req.url?.startsWith('/api/v1/hub/paired-mcp/') ||
            req.url?.startsWith('/api/v1/hub/host-access/'))
          return send(res, 403, {error:{code:'REVIEW_LOCAL_ONLY',message:'试用版不启用云模型、宿主访问或外部连接。'}});
      }
'''+key)
  b=s.encode('utf8')
 if name in ('client/importer/local-reader.mjs','nas/web/office-preview.mjs','nas/web/paper-reader.mjs'):
  b=b.replace(b'useSystemFonts:false',b'useSystemFonts:true')
 if name=='nas/web/build-info.mjs':
  b=b.replace(b'0.2.9-review.3', b'0.2.9-review.3').replace(b'local source preview',b'Windows x64 local trial')
 appput(name,b)
appput('launch-review.mjs',(project/'launch-review.mjs').read_bytes())

lock=json.loads((source/'tools/assets.lock.json').read_text(encoding='utf8'))
vendors=source/'client/importer/vendor'
staged_vendor=set()
for name,expected in lock['assets'].items():
 b=(vendors/name).read_bytes()
 assert sha(b)==expected,name
 if name.endswith(('LICENSE_LIBERATION','LICENSE_FOXIT')):continue
 if name.endswith('pdf-resources.js'):
  m=re.search(rb'window\.WouldBagPDFResources=(\{.+\});\s*$',b)
  tables=json.loads(m.group(1))
  assert len(tables['standardFontDataUrl'])==14 and len(tables['cMapUrl'])==168
  tables['standardFontDataUrl']={}
  b=('/* Installed review: unmodified CMaps only; see LICENSE_CMAPS. No bundled standard fonts. */\n'+
     'window.WouldBagPDFResources='+json.dumps(tables,sort_keys=True,separators=(',',':'))+';\n').encode()
  assert not any(w in b for w in [b'LiberationSans',b'Foxit'])
 appput('client/importer/vendor/'+name,b)
 staged_vendor.add(name)

# Reproduce the SIL licensing terms and reserved-font names from the actual
# installed font sources, rather than assigning the JS library's license to them.
ka=vendors/'katex-0.19.0/fonts'
notices=set()
for file in ka.glob('*.ttf'):
 with TTFont(file) as t:
  for n in t['name'].names:
   if n.nameID==13:
    v=n.toUnicode()
    assert 'SIL Open Font License' in v
    notices.add(v)
assert len(notices)>=10
put('notices/KaTeX-font-OFL.txt',('\n\n'+'='*70+'\n').join(sorted(notices)).encode())
for name in ['dompurify','marked','katex','pdfjs-dist','xlsx','fflate']:
 info=next(x for x in lock['packages'] if x['name']==name)
 data=(cache/(name+'.tgz')).read_bytes()
 assert hashlib.new(info['algorithm'],data).hexdigest()==info['digest'],name
 if name=='dompurify':
  with tarfile.open(fileobj=io.BytesIO(data),mode='r:gz') as g:
   for n in ['package/LICENSE-MPL','package/src/license_header']:
    put('notices/DOMPurify-'+Path(n).name+'.txt',g.extractfile(n).read())

node=node_zip;nodedigest=hashlib.file_digest(node.open('rb'),'sha256').hexdigest()
assert nodedigest=='97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
with zipfile.ZipFile(node) as z:
 b='node-v24.24.0-win-x64/'
 put('runtime/node.exe',z.read(b+'node.exe'))
 put('notices/Node.js-LICENSE.txt',z.read(b+'LICENSE'))

sdk=sdk_nupkg;assert sha(sdk.read_bytes())=='1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4'
with zipfile.ZipFile(sdk) as z:
 for n in ('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll'):
  put(n,z.read('lib/net462/'+n))
 put('WebView2Loader.dll',z.read('runtimes/win-x64/native/WebView2Loader.dll'))
 for n in ('LICENSE','NOTICE'):put('notices/WebView2-SDK-'+n+'.txt',z.read(n+'.txt'))
put('notices/WouldBag-MIT.txt',clone_blob('LICENSE'))
put('notices/INSTALL-BUILD.txt',f"""WouldBag local review, Windows x64
Builder format: 0.2.9-review.3
MIT source license: WouldBag-MIT.txt. A local trial; check the accompanying delivery receipt and verify the actual Windows signature.
Node v24.24.0 Win x64: official Node distribution; only node.exe and the complete
combined upstream licensing file are included, not npm/corepack. ZIP SHA-256:
{nodedigest}
WebView2 SDK 1.0.4370.26: Microsoft-signed NuGet; Core + WinForms + x64 loader only.
NuGet SHA-256: {sha(sdk.read_bytes())}
The installed Evergreen WebView2 Runtime, Windows fonts and .NET Framework are
required system components and are not redistributed or downloaded by setup.
Browser JavaScript assets: exact input checksums in app/tools/assets.lock.json.
Full upstream notices in app/client/importer/vendor and notices are retained
for each selected component. This package does not bundle the prepared vendor
tree as a whole. The PDF.js wrapper map includes only the original licensed
CMaps and no Foxit or Liberation standard-font binaries. PDF.js uses system
fonts or fonts in a PDF; documents without embedded fonts can render differently.
KaTeX code is MIT and the unmodified KaTeX fonts retain their separate OFL notices
and reserved names. DOMPurify applicable license and supplemental notices retained.
Samples are synthetic. No application state, browser profile or credentials are
included. No production paths or migration are used. This offline review build
does not include production NAS, vault integration, or desktop plug-in packaging.
""".encode())
print('Frozen source selections:',len(files),'reviewed vendor resources:',len(staged_vendor))
print('PDF CMaps:',168,'optional packaged standard fonts:',0)

terms=ofl_file.read_bytes()
assert sha(terms)=='1d361a8f8e8ce6e68457dcd93fb56e162e6baa3bbb7e7573a290d44399f6b57e'
ofl_text=terms.decode('utf-8-sig')
put('notices/SIL-OFL-1.1.txt',ofl_text[ofl_text.index('SIL OPEN FONT LICENSE'):].encode('utf8'))
compiler=Path(os.environ['WINDIR'])/'Microsoft.NET'/'Framework64'/'v4.0.30319'/'csc.exe'
assert compiler.is_file()
common=['/nologo','/target:winexe','/platform:x64','/optimize+','/debug-','/codepage:65001',
        '/win32manifest:'+str(project/'as-invoker.manifest'),'/reference:System.Windows.Forms.dll',
        '/reference:System.Drawing.dll','/reference:Microsoft.CSharp.dll']
def cs(out,flags,namelist):
 result=subprocess.run([str(compiler),*common,'/out:'+str(out),*flags,*[str(x) for x in namelist]],cwd=r,check=True)
apprefs=['/reference:System.Web.Extensions.dll']+['/reference:'+str(target/n) for n in ('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll')]
cs(target/'WouldBagReview.exe',apprefs,[project/'InstallPaths.cs',project/'Shell.cs'])
cs(target/'WouldBagReview-Uninstall.exe',[],[project/'InstallPaths.cs',project/'Uninstall.cs'])
def items():
 for p in sorted(target.rglob('*')):
  if not p.is_file():continue
  n=p.relative_to(target).as_posix()
  assert not p.is_symlink() and not getattr(p.lstat(),'st_file_attributes',0)&1024
  assert re.fullmatch('[A-Za-z0-9_.\\-/]+',n) and all(x not in ('.','..') for x in n.split('/')),n
  assert p.suffix.lower() not in ('.db','.sqlite','.pfx','.pem','.key','.pdb','.zip','.pdf','.docx','.lnk'),n
  assert 0<p.stat().st_size<=130000000,n
  yield n,p
rows=dict(items())
assert len(rows)==len({n.casefold() for n in rows})
assert sum(n.startswith('app/nas/web/manual-images/') for n in rows)==13
put('PACKAGE-MANIFEST.sha256',''.join(sha(p.read_bytes())+'  '+n+'\n' for n,p in sorted(rows.items())).encode('ascii'))
rows.update(dict(items()))
bundle=r/'payload.zip'
with zipfile.ZipFile(bundle,'w') as z:
 for n,p in sorted(rows.items()):
  f=zipfile.ZipInfo(n,(2026,12,14,0,0,0));f.create_system=0;f.external_attr=0o644<<16
  z.writestr(f,p.read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=8)
digest=r/'PayloadDigest.cs'
digest.write_text('internal static class PayloadDigest { internal const string Value="'+sha(bundle.read_bytes())+'"; }\n',encoding='ascii')
exe=r/'WouldBag-Practice-Setup-x64.exe'
cs(exe,['/reference:System.IO.Compression.dll','/resource:'+str(bundle)+',WouldBag.Review.Payload,private'],
   [project/'InstallPaths.cs',project/'Setup.cs',digest])
(r/'build-result.json').write_text(json.dumps({'file':exe.name,'bytes':exe.stat().st_size,'sha256':sha(exe.read_bytes()),
 'payload_items':len(rows),'authenticode':'not_signed_by_this_builder'},indent=2),encoding='utf8')
print('Built:',exe.name,'(unsigned; not for public distribution)')
