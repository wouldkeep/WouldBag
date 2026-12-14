export const practiceFile=Object.freeze({
 name:'wouldbag-practice.txt',
 title:'入门练习 · 合成观察记录',
 text:'WouldBag 入门练习文件（完全虚构）\n关键词：青色样片\n两次虚构读数：4、6。这份文件只用于学习导入和搜索。\n',
 keyword:'青色样片',
});
export const practiceSteps=Object.freeze([
 '新建我的项目','导入练习文件','在项目里搜到它','保存关联笔记',
]);
export const practiceMarker='wouldbag-guided-practice-v1';

// Chromium/WebView2 keeps the suggested name, or appends a positive
// collision index before the extension. This accepts only that exact shape.
export function isPracticeDownloadName(name) {
 if(typeof name!=='string')return false;
 const m=/^wouldbag-practice(?: \([1-9][0-9]{0,8}\))?\.txt$/.exec(name);
 return m?.[0]===name;
}
