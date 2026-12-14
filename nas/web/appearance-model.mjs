import {isHexColor,cleanRange,themeValues} from './color-input.mjs';

export const APPEARANCE_DEFAULTS=Object.freeze({backgroundColor:'#f4f6f8',textColor:'#20262b',panelColor:'#ffffff',topBarOpacity:100,pageOpacity:100,font:'system',fontSize:16,backgroundImage:'',shade:0});
export const FONT_FAMILIES=Object.freeze({system:'"Microsoft YaHei UI", "Segoe UI Variable", "Segoe UI", sans-serif',serif:'"SimSun", Georgia, serif',mono:'Consolas, "Microsoft YaHei UI", monospace'});
const rgb=hex=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));
export function mixColor(a,b,t){return '#'+rgb(a).map((v,i)=>Math.round(v*(1-t)+rgb(b)[i]*t).toString(16).padStart(2,'0')).join('');}
export function luminance(hex){return rgb(hex).map(v=>{const c=v/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;}).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);}
export function contrastRatio(a,b){const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);}
export function readableColor(background){return contrastRatio('#1f3647',background)>=4.5?'#1f3647':contrastRatio('#ffffff',background)>=4.5?'#ffffff':'#000000';}
export function panelBackgrounds(a,opacity){return a.backgroundImage?['#000000','#ffffff'].map(bg=>mixColor(a.panelColor,bg,1-opacity/100)):[mixColor(a.panelColor,mixColor(a.backgroundColor,'#000000',(a.shade||0)/100),1-opacity/100)];}
export function readableOn(foreground,backgrounds){return backgrounds.every(bg=>contrastRatio(foreground,bg)>=4.5);}
export function canvasSurface(a){
 const color=readableOn(a.textColor,[a.backgroundColor])?a.backgroundColor:a.panelColor;
 const bases=a.backgroundImage?['#000000','#ffffff']:[mixColor(a.backgroundColor,'#000000',a.shade/100)];
 let opacity=a.pageOpacity;while(opacity<100&&!readableOn(a.textColor,bases.map(bg=>mixColor(color,bg,1-opacity/100))))opacity=Math.min(100,opacity+1);
 return {color,opacity,backgrounds:bases.map(bg=>mixColor(color,bg,1-opacity/100))};
}
export function validBackground(value){return typeof value==='string'&&value.length<3e6&&/^data:image\/(png|jpeg|webp|avif|bmp);base64,[A-Za-z0-9+/=]+$/.test(value)?value:'';}
export function normalizeAppearance(value={}){
 const a=value&&typeof value==='object'?value:{},theme=themeValues(a,APPEARANCE_DEFAULTS);
 const panel=theme.panelColor,requested=theme.textColor,text=contrastRatio(requested,panel)>=4.5?requested:readableColor(panel);
 // Raise transparency only as far as required against both photograph extremes.
 const result={backgroundColor:theme.backgroundColor,textColor:text,panelColor:panel,topBarOpacity:cleanRange(a.topBarOpacity,0,100,100),pageOpacity:cleanRange(a.pageOpacity,0,100,100),font:Object.hasOwn(FONT_FAMILIES,a.font)?a.font:'system',fontSize:cleanRange(a.fontSize,12,24,16),backgroundImage:validBackground(a.backgroundImage),shade:theme.shade};
 for(const key of ['pageOpacity','topBarOpacity'])while(result[key]<100&&!readableOn(text,panelBackgrounds(result,result[key])))result[key]=Math.min(100,result[key]+1);
 return result;
}
export function appearanceWarnings(value={}){
 const warnings=[];
 for(const k of ['backgroundColor','textColor','panelColor'])if(value[k]!==undefined&&!isHexColor(value[k]))warnings.push('颜色格式无效，已恢复安全颜色。');
 if(isHexColor(value.textColor)&&isHexColor(value.panelColor)&&contrastRatio(value.textColor,value.panelColor)<4.5)warnings.push('文字与面板对比不足，预览已改用清晰文字颜色。');
 const safe=normalizeAppearance(value);if((value.pageOpacity>=0&&value.pageOpacity<safe.pageOpacity)||(value.topBarOpacity>=0&&value.topBarOpacity<safe.topBarOpacity))warnings.push('当前配色需要不透明面板以保持清晰，已自动提高。');
 if(contrastRatio(safe.textColor,safe.backgroundColor)<4.5)warnings.push('背景与文字反差不足，内容区域使用面板底色。');
 return [...new Set(warnings)];
}
