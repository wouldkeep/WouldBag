import {must, owner, now, IDEA_WRITE} from './core.mjs';
import { assumptionStates } from './web/hypothesis-states.mjs';
import { sortedEntries } from './web/entry-filters.mjs';
import { librarySorts } from './library-command-format.mjs';

export const IDEA_FEATURE = 'ideas-v1';
const fields = ['body','title','sourceURL','tags','projectIds','topicIds','explorationState','hypothesisState','privacy'];
// Entry JSON remains authoritative. Taxonomy IDs are reused, not a second topic registry.
export class Ideas {
  constructor(lib, classification) { this.lib=lib; this.classification=classification; }
  get(actor,id,revision) {
    if(revision!==undefined)must(Number.isSafeInteger(revision)&&revision>0,'INVALID_REVISION','Positive revision required');
    const r=this.lib.get(actor,id,revision);
    must(r.kind==='idea','NOT_FOUND','Idea not found',404);return r;
  }
  topics(actor) {
    must(['owner','agent'].includes(actor.role),'FORBIDDEN','Read access required',403);
    const active=this.classification?.activeTaxonomy() ?? {taxonomy:null};
    if(!active.taxonomy)return {taxonomy:null,topics:[]};
    const t=active.taxonomy;
    const definition=JSON.parse(this.lib.db.prepare('SELECT data FROM classification_taxonomies WHERE id=? AND version=? AND hash=?').get(t.id,t.version,t.sha256).data);
    return {taxonomy:t,topics:definition.terms.filter(t=>t.fields.includes('topicIds')).map(t=>({id:t.id,label:t.label}))};
  }
  input(actor,input,before=null) {
    owner(actor);must(input&&typeof input==='object'&&!Array.isArray(input),'INVALID_RECORD','Object required');
    must(Object.keys(input).every(k=>fields.includes(k)),'UNKNOWN_FIELD','Unsupported idea field');
    const p={...input};
    if(Object.hasOwn(p,'title'))must(typeof p.title==='string','INVALID_TEXT','Title must be text');
    if(Object.hasOwn(p,'projectIds'))must(Array.isArray(p.projectIds)&&p.projectIds.length<=50&&p.projectIds.every(x=>typeof x==='string'),'INVALID_PROJECT','Project IDs must be an array');
    if(!before) {
      must(p.body === undefined || typeof p.body === 'string', 'INVALID_TEXT', '正文须为文本');
      must(p.body?.trim() || p.title?.trim() && p.sourceURL, 'BODY_REQUIRED', '请填写灵感正文，或记录标题和来源');
      if(!p.title?.trim())p.title=p.body.trim().split(/\r?\n/)[0].slice(0,240);
    }
    let topicTaxonomy=before?.topicTaxonomy??null;
    if(Object.hasOwn(p,'topicIds')) {
      must(Array.isArray(p.topicIds)&&p.topicIds.length<=20&&p.topicIds.every(x=>typeof x==='string'),'INVALID_TOPIC','Invalid topics');
      const available=this.topics(actor);
      must(!p.topicIds.length||available.taxonomy,'TAXONOMY_UNCONFIGURED','Configure the existing classification taxonomy before selecting topics',422);
      must(p.topicIds.every(id=>available.topics.some(t=>t.id===id)),'INVALID_TOPIC','Topic does not belong to active taxonomy');
      topicTaxonomy=p.topicIds.length?available.taxonomy:null;
    }
    for(const id of p.projectIds??[]) {const project=this.lib.get(actor,id);must(project.kind==='project'&&!project.deletedAt,'INVALID_PROJECT','Active project required');}
    return {patch:p,topicTaxonomy};
  }
  create(actor,input) {
    const {patch,topicTaxonomy}=this.input(actor,input);
    return {status:201,record:this.lib.create(actor,{...patch,kind:'idea',type:'note',scope:'global'},{ideaWrite:IDEA_WRITE,ideaMetadata:{topicTaxonomy}})};
  }
  edit(actor,id,baseRevision,patch) {
    owner(actor);const old=this.get(actor,id);must(!old.deletedAt,'IDEA_TRASHED','Restore idea before editing',409);
    must(Number.isSafeInteger(baseRevision)&&baseRevision>0,'PRECONDITION_REQUIRED','baseRevision required',428);
    const data=this.input(actor,patch,old);
    return this.lib.edit(actor,id,baseRevision,data.patch,{ideaWrite:IDEA_WRITE,ideaMetadata:{topicTaxonomy:data.topicTaxonomy}});
  }
  status(actor) {
    must(['owner','agent'].includes(actor.role),'FORBIDDEN','Read access required',403);
    const {seq}=this.lib.db.prepare(`SELECT COALESCE(MAX(c.seq),0) AS seq
      FROM changes c JOIN entries e ON e.id=c.entry_id WHERE e.kind='idea'`).get();
    return {snapshot:String(seq),workspaceId:this.lib.setting('workspaceId')};
  }
  list(actor,query={}) {
    const {limit=50,offset=0,snapshot,q='',projectId,topic,tag,updatedFrom,updatedBefore,sort='default',explorationState,hypothesisState,trash}=query;
    must(!hypothesisState||Object.hasOwn(assumptionStates,hypothesisState),'INVALID_HYPOTHESIS_STATE','假设的验证状态无效');
    must(librarySorts.includes(sort),'INVALID_SORT','请选择支持的排序');
    must(/^\d+$/.test(String(limit))&&Number(limit)>=1&&Number(limit)<=500&&/^\d+$/.test(String(offset))&&Number.isSafeInteger(Number(offset)),'INVALID_PAGE','Invalid pagination');
    const {snapshot:current}=this.status(actor);
    must(snapshot===undefined||snapshot===current,'SEARCH_CHANGED','List changed; reload',409);
    const matches=sortedEntries(this.lib.search(actor,{kind:'idea',q,projectId,trash:trash===true||trash==='true',
      entryFilters:{tag,updatedFrom,updatedBefore}}).filter(r=>
      (!topic||r.topicIds.includes(topic))&&
      (!explorationState||r.explorationState===explorationState)&&(!hypothesisState||r.hypothesisState===hypothesisState)),sort);
    const records=matches.slice(Number(offset),Number(offset)+Number(limit)),hasMore=Number(offset)+records.length<matches.length;
    return {records,total:matches.length,limit:Number(limit),offset:Number(offset),hasMore,nextOffset:hasMore?Number(offset)+records.length:null,snapshot:current};
  }
  trash(actor,id,baseRevision,restore=false) {owner(actor);this.get(actor,id);return {record:this.lib.trash(actor,id,baseRevision,restore)};}
  project(actor,id,input) {
    owner(actor);
    must(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).every(k=>['baseRevision','title','projectId'].includes(k)),'INVALID_PROJECT_REQUEST','Invalid project request');
    const {baseRevision,title,projectId}=input;
    must(projectId===undefined||typeof projectId==='string'&&projectId.length>0,'INVALID_PROJECT','Invalid project ID');
    must(title===undefined||typeof title==='string'&&title.trim().length>0&&title.length<=240,'INVALID_TEXT','Invalid project title');
    const old=this.get(actor,id);must(!old.deletedAt,'IDEA_TRASHED','Restore idea first',409);
    must(old.revision===baseRevision,'REVISION_CONFLICT','Idea changed; reload',409);
    let project,created=false;
    if(projectId){project=this.lib.get(actor,projectId);must(project.kind==='project'&&!project.deletedAt,'INVALID_PROJECT','Active project required');}
    else {
      project=this.lib.create(actor,{title:title??old.title,kind:'project',type:'project',body:'Created from idea '+old.id+' at revision '+old.revision,privacy:old.privacy,sources:[{id:old.id,revision:old.revision}]});created=true;
    }
    if(old.projectIds.includes(project.id))return {record:old,project,created:false};
    const evolutionLinks=[...old.evolutionLinks,{projectId:project.id,sourceRevision:old.revision,action:created?'created':'linked',at:now(),actorId:actor.principalId||actor.id}];
    const edited=this.lib.edit(actor,id,old.revision,{projectIds:[...old.projectIds,project.id]},{ideaWrite:IDEA_WRITE,ideaMetadata:{evolutionLinks}});
    // Pinned project source will become historical immediately, which core correctly marks needsReview.
    return {record:edited.record,project:this.lib.get(actor,project.id),created};
  }
  export(actor,id) {
    const r=this.get(actor,id);
    const lines=['# '+r.title,'','Entry: '+r.id,'Workspace: '+this.lib.setting('workspaceId'),'Original revision: 1','Exported revision: '+r.revision,'Created: '+r.createdAt,'Updated: '+r.updatedAt,'Exploration: '+r.explorationState,'Projects: '+r.projectIds.join(', '),'Topic IDs: '+r.topicIds.join(', '),'Tags: '+r.tags.join(', ')];
    if(r.hypothesisState)lines.push('假设验证状态：'+assumptionStates[r.hypothesisState]);
    if(r.topicTaxonomy)lines.push('Topic taxonomy: '+r.topicTaxonomy.id+' version '+r.topicTaxonomy.version+' SHA256 '+r.topicTaxonomy.sha256);
    if(r.sourceURL)lines.push('Source URL (not fetched or verified): '+r.sourceURL);
    for(const e of r.evolutionLinks)lines.push('Evolution: '+e.action+' project '+e.projectId+' from revision '+e.sourceRevision+' at '+e.at);
    // Deliberately omit provenance/session/actor metadata. User-authored body is exported verbatim.
    return {filename:r.id+'.md',markdown:lines.join('\n')+'\n\n'+r.body+'\n'};
  }
}
