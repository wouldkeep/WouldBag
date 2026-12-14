import { dialogPage } from './navigation-history.mjs';
export function installMcpImportSettings({ h, button, dialog, invoke, canAuthorize }) {
  const call = (operation, args = {}) => invoke('local_workspace', { operation: 'mcp.import.' + operation, args });

  async function showDefaults() {
    const {defaultPolicy}=await call('status');
    const enabled=h('input',{type:'checkbox'});
    const automatic=h('input',{type:'checkbox'});
    enabled.checked=defaultPolicy.enabled;
    automatic.checked=defaultPolicy.automaticOperations;
    const roots=[...(defaultPolicy.sourceDirectories??(defaultPolicy.sourceDirectory?[defaultPolicy.sourceDirectory]:[]))];
    const shared=h('input',{type:'checkbox'});shared.checked=defaultPolicy.shareSources===true;
    const rootPath=h('ul',{});
    function render(){rootPath.replaceChildren(...roots.map((path,index)=>h('li',{},path,button('移除',()=>{roots.splice(index,1);render();},'quiet'))));}
    render();
    dialogPage(dialog, 'mcp-defaults', 'MCP 默认授权', showDefaults,
      h('label',{class:'check'},enabled,'为本库现有和新建项目启用默认 MCP 权限'),
      h('label',{class:'check'},automatic,'默认开启便捷模式'),
      h('label',{class:'check'},shared,'也将通用目录用于已单独授权的项目'),
      h('h3',{},'通用迁移目录'),rootPath,
      h('div',{class:'actions'},button('选择通用源目录',async()=>{
        const chosen=await call('source.pick');
        if(chosen.cancelled)return;
        if(!roots.includes(chosen.path))roots.push(chosen.path);render();
      },'secondary')),
      button('保存默认权限', async()=>{
        await call('defaults',{enabled:enabled.checked,automaticOperations:automatic.checked,sourceDirectories:roots,shareSources:shared.checked});
        await showDefaults();
      },'primary'));
  }

  return async function openMcpImportSettings(record) {
    if (!canAuthorize()) throw Error('请使用 Windows 本地库的所有者会话。');
    if(!record)return showDefaults();
    function render(status) {
      const current = status.enabled && status.projectId === record.id;
      const caption = status.inherited ? '此项目使用本库的默认权限。' :
        status.excluded ? '此项目的 MCP 授权已关闭。' : current ? '此项目使用单独保存的权限。' : '此项目尚未授权。';
      const read = h('input', { type: 'checkbox' });
      const write = h('input', { type: 'checkbox' });
      const propose = h('input', { type: 'checkbox' });
      const packageAccess = h('input', { type: 'checkbox' });
      const manage = h('input', { type: 'checkbox' });
      const automatic = h('input', { type: 'checkbox' });
      read.checked = current && status.permissions?.read === true;
      write.checked = current && status.permissions?.write === true;
      propose.checked = current && status.permissions?.propose === true;
      packageAccess.checked = current && status.permissions?.package === true;
      manage.checked = current && status.permissions?.manage === true;
      automatic.checked = current && status.automaticOperations === true;
      const sourceDirectories=current?[...(status.individualSources??(status.inherited&&status.defaultPolicy?.shareSources?[]:status.sourceDirectories)??[])]:[];
      const paths=h('ul',{'aria-label':'已授权迁移源目录'});
      function showPaths() {
        paths.replaceChildren(...sourceDirectories.map((path,index)=>h('li',{},h('span',{},path),
          button('移除',()=>{sourceDirectories.splice(index,1);showPaths();},'quiet'))));
      }
      showPaths();
      async function chooseSource() {
        const chosen=await call('source.pick');
        if(chosen.cancelled)return;
        if(!sourceDirectories.some(path=>path.toLowerCase()===chosen.path.toLowerCase())){
          sourceDirectories.push(chosen.path);
          showPaths();
        }
      }
      async function save() {
        render(await call('enable', { projectId: record.id,
          permissions: { read: read.checked, write: write.checked, propose: propose.checked, package:packageAccess.checked, manage:manage.checked },
          sourceDirectories, automaticOperations:automatic.checked }));
      }
      dialogPage(dialog, 'mcp-project:'+record.id, 'MCP 项目授权', () => openMcpImportSettings(record), h('strong', {}, record.title), h('p', {}, caption),
        button('本库默认权限',showDefaults,'quiet'),
        h('label', { class: 'check' }, read, '读取项目清单、资料和原件位置'),
        h('label', { class: 'check' }, write, '保存与更新笔记和灵感，提交待审的假设状态建议'),
        h('label', { class: 'check' }, propose, '提交工作项修改建议并查询审核回执'),
        h('label', { class: 'check' }, packageAccess, '在本机生成包含子项目和关联原件的项目 ZIP'),
        h('label', { class: 'check' }, manage, '管理项目资料，批量修改标签并回存 Office 工作副本'),
        h('label', { class: 'check' }, automatic, '便捷模式，允许此项目的 MCP 操作跳过软件内重复确认'),
        h('h3', {}, '迁移源目录'), paths, button('选择源目录', chooseSource, 'secondary'),
        current ? h('label', { class: 'field' }, '待导入目录', h('input', { type: 'text', readonly: '', value: status.inbox })) : null,
        current ? h('p', { class: 'muted' }, '把原件的副本放入此目录。支持 PDF、Office 文档、ZIP、RAR、COMSOL MPH 等，单文件上限 2 GiB。') : null,
        h('div', { class: 'actions' }, button(current ? '保存权限' : '授权此项目', save, 'primary'),
          status.defaultPolicy?.enabled&&!status.inherited ?
            button('使用本库默认权限',async()=>render(await call('inherit',{projectId:record.id})),'secondary') : null,
          current ? button('撤销此项目授权', async () => render(await call('disable',{projectId:record.id})), 'secondary') : null));
    }
    render(await call('status',{projectId:record.id}));
  };
}
