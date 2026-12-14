import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAppearance,contrastRatio,appearanceWarnings,APPEARANCE_DEFAULTS,panelBackgrounds,canvasSurface} from '../web/appearance-model.mjs';
import {sanitizeSettings} from '../workspace-settings.mjs';

test('invalid input and invisible type recover to a readable appearance',()=>{
 for(const input of [null,[],{textColor:'#ffffff',panelColor:'#ffffff'},{textColor:'#000000',panelColor:'#000000'},{backgroundColor:'url(javascript:x)',textColor:'invalid',panelColor:'bad',font:'arbitrary',fontSize:Infinity}]){
  const a=normalizeAppearance(input);assert(contrastRatio(a.textColor,a.panelColor)>=4.5);assert(/^#[a-f0-9]{6}$/i.test(a.backgroundColor));assert(['system','serif','mono'].includes(a.font));assert(a.fontSize>=12&&a.fontSize<=24);
 }
 assert(appearanceWarnings({textColor:'#ffffff',panelColor:'#ffffff'}).length);
});
test('legacy valid fonts, colors and size survive; transparent panels adjust to the actual contrast floor',()=>{
 const a=normalizeAppearance({backgroundColor:'#112233',textColor:'#222222',panelColor:'#ffffff',font:'serif',fontSize:21,topBarOpacity:30,pageOpacity:0});
 assert.equal(a.backgroundColor,'#112233');assert.equal(a.textColor,'#222222');assert.equal(a.font,'serif');assert.equal(a.fontSize,21);for(const opacity of [a.pageOpacity,a.topBarOpacity])for(const bg of panelBackgrounds(a,opacity))assert(contrastRatio(a.textColor,bg)>=4.5);
});
test('image settings reject remote, SVG and oversized payloads',()=>{
 for(const image of ['https://example.org/picture.png','data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,'+'a'.repeat(3000000)])assert.equal(normalizeAppearance({backgroundImage:image}).backgroundImage,'');
 assert.equal(normalizeAppearance({backgroundImage:'data:image/png;base64,YQ=='}).backgroundImage,'data:image/png;base64,YQ==');
});
test('atomic settings shape preserves presets, backup and unrelated preferences without API keys',()=>{
 const a={...APPEARANCE_DEFAULTS,font:'mono',fontSize:19},s=sanitizeSettings({appearance:a,appearancePresets:[{name:'my view',appearance:a}],appearanceBackup:{font:'serif',fontSize:18},cache:{enabled:false},ai:{endpoint:'https://example.org/v1',model:'synthetic',key:'never-export'},daily:{enabled:false,time:'13:20',sources:[]}});
 assert.equal(s.appearance.font,'mono');assert.equal(s.appearancePresets[0].appearance.fontSize,19);assert.equal(s.appearanceBackup.fontSize,18);assert.equal(s.cache.enabled,false);assert.equal(s.daily.time,'13:20');assert(!JSON.stringify(s).includes('never-export'));
});
test('custom background photographs cannot reduce a valid text color below the readability floor',()=>{
 for(const panel of ['#ffffff','#000000','#777777','#243b4b','#dce7df'])for(const text of ['#757575','#ffffff','#000000','#214734'])for(const background of ['#ffffff','#000000','#e8eef2']){
  const a=normalizeAppearance({panelColor:panel,textColor:text,backgroundColor:background,backgroundImage:'data:image/png;base64,YQ==',pageOpacity:92,topBarOpacity:94});
  for(const opacity of [a.pageOpacity,a.topBarOpacity])for(const surface of panelBackgrounds(a,opacity))assert(contrastRatio(a.textColor,surface)>=4.5);
 }
});

test('legacy UI2 settings remain stable and absent shade defaults to zero',()=>{
 const legacy={...APPEARANCE_DEFAULTS,backgroundColor:'#dce7df',textColor:'#214734',font:'serif',fontSize:21,pageOpacity:94,topBarOpacity:96};delete legacy.shade;
 const a=normalizeAppearance(legacy);for(const key of Object.keys(legacy))assert.equal(a[key],legacy[key]);assert.equal(a.shade,0);
 const settings=sanitizeSettings({appearance:legacy,appearanceBackup:legacy,appearancePresets:[{name:'legacy',appearance:legacy}]});assert.deepEqual(settings.appearance,settings.appearanceBackup);assert.deepEqual(settings.appearance,settings.appearancePresets[0].appearance);
});
test('shade matches the reused range and both transparency controls remain independently safe',()=>{
 for(const shade of [-100,0,38,72,Infinity,'invalid',100])for(const image of ['', 'data:image/png;base64,YQ==']){
 const a=normalizeAppearance({backgroundColor:'#111111',panelColor:'#ffffff',textColor:'#333333',shade,backgroundImage:image,pageOpacity:0,topBarOpacity:80});assert(a.shade>=0&&a.shade<=72);for(const opacity of [a.pageOpacity,a.topBarOpacity])for(const bg of panelBackgrounds(a,opacity))assert(contrastRatio(a.textColor,bg)>=4.5);
 }
});
test('local format allow-list includes the original app AVIF/BMP while excluding paths and remote images',()=>{
 for(const type of ['png','jpeg','webp','avif','bmp'])assert.equal(normalizeAppearance({backgroundImage:`data:image/${type};base64,YQ==`}).backgroundImage,`data:image/${type};base64,YQ==`);
 for(const backgroundImage of ['file:///D:/example.png','D:/example.png','https://example.org/a.bmp','data:image/svg+xml;base64,YQ=='])assert.equal(normalizeAppearance({backgroundImage}).backgroundImage,'');
});

test('canvas transparency accounts for solid-background shade as well as image extremes',()=>{
 for(const backgroundColor of ['#f4f6f8','#eeeeee','#111111','#dce7df'])for(const textColor of ['#20262b','#757575','#ffffff','#214734'])for(const panelColor of ['#ffffff','#243b4b'])for(const shade of [0,38,72])for(const pageOpacity of [0,40,75,100])for(const backgroundImage of ['', 'data:image/png;base64,YQ==']){
 const a=normalizeAppearance({backgroundColor,textColor,panelColor,shade,pageOpacity,backgroundImage}),canvas=canvasSurface(a);assert(canvas.opacity>=a.pageOpacity&&canvas.opacity<=100);for(const bg of canvas.backgrounds)assert(contrastRatio(a.textColor,bg)>=4.5);
 }
});
