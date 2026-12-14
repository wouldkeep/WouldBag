"""Local, isolated-profile LibreOffice UNO conversion. Never uses cloud services."""
import sys,subprocess,time,uuid,os
from pathlib import Path
import uno,unohelper
from com.sun.star.task import XInteractionHandler
class AbortInteraction(unohelper.Base,XInteractionHandler):
 def handle(self,request):
  for continuation in request.getContinuations():
   abort=uno.queryInterface(uno.getTypeByName('com.sun.star.task.XInteractionAbort'),continuation)
   if abort:abort.select();return
def prop(name,value):
 p=uno.createUnoStruct('com.sun.star.beans.PropertyValue');p.Name=name;p.Value=value;return p
soffice,source,target,profile=sys.argv[1:];pipe='wouldbag_'+uuid.uuid4().hex
process=subprocess.Popen([soffice,'--headless','--nologo','--nodefault','--norestore','--nofirststartwizard','-env:UserInstallation='+Path(profile).resolve().as_uri(),'--accept=pipe,name='+pipe+';urp;StarOffice.ServiceManager'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=0x08000000 if os.name=='nt' else 0)
desktop=None;doc=None
try:
 context=uno.getComponentContext();resolver=context.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver',context)
 for attempt in range(150):
  try:remote=resolver.resolve('uno:pipe,name='+pipe+';urp;StarOffice.ComponentContext');break
  except Exception:time.sleep(.1)
 else:raise RuntimeError('Local converter unavailable')
 desktop=remote.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop',remote)
 properties=(prop('Hidden',True),prop('ReadOnly',True),prop('UpdateDocMode',uno.getConstantByName('com.sun.star.document.UpdateDocMode.NO_UPDATE')),prop('MacroExecutionMode',uno.getConstantByName('com.sun.star.document.MacroExecMode.NEVER_EXECUTE')),prop('InteractionHandler',AbortInteraction()))
 doc=desktop.loadComponentFromURL(Path(source).resolve().as_uri(),'_blank',0,properties)
 if not doc:raise RuntimeError('Cannot load static document')
 kind='impress_pdf_Export' if source.lower().endswith('.pptx') else 'calc_pdf_Export'
 doc.storeToURL(Path(target).resolve().as_uri(),(prop('FilterName',kind),prop('Overwrite',False)))
 if not Path(target).is_file():raise RuntimeError('No static output')
finally:
 if doc:
  try:doc.close(True)
  except Exception:
   try:doc.dispose()
   except Exception:pass  # A disposed UNO connection must not override the conversion result.
 if desktop:
  try:desktop.terminate()
  except Exception:pass
 try:process.wait(timeout=3)
 except subprocess.TimeoutExpired:process.kill()
