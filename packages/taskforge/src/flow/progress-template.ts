/** Static parts of the progress page (style, footer, refresh script). */
export const PAGE_HEAD = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>科学题目 · 出题过程</title>
<style>
:root {
  color-scheme:light dark;
  --paper:light-dark(#fff,#1c2432);
  --canvas:light-dark(#f5f8fc,#151d29);
  --ink:light-dark(#172137,#edf2fc);
  --muted:light-dark(#52627c,#acb9ce);
  --edge:light-dark(#dbe2ed,#39475d);
  --accent:light-dark(#2959cc,#a1b9ff);
  --selected:light-dark(#e8efff,#243653);
  --error:light-dark(#b22640,#ff9baa);
  font:16px/1.65 system-ui,-apple-system,"Noto Sans CJK SC",sans-serif;
  color:var(--ink);
  background:var(--canvas);
}
* { box-sizing:border-box; }
body { margin:0; }
header { padding:24px max(5vw,16px); background:var(--paper); border-bottom:1px solid var(--edge); }
header p { max-width:74ch; }
h1 { margin:8px 0; font-size:clamp(25px,4vw,36px); letter-spacing:-.025em; }
.tag { display:inline-block; padding:2px 8px; border-radius:6px; background:var(--selected); color:var(--accent); font-size:.8rem; font-weight:650; }
.tag.rejected { color:var(--error); }
.controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; margin-top:14px; }
.controls :is(button,a) { border:1px solid var(--edge); border-radius:7px; padding:5px 10px; font:inherit; font-size:.875rem; background:var(--paper); color:var(--accent); cursor:pointer; }
.controls :is(button,a):hover { background:var(--selected); }
a { color:var(--accent); text-underline-offset:.18em; }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
::selection { background:var(--selected); color:var(--ink); }
.layout { display:grid; grid-template-columns:220px minmax(0,840px); gap:28px; max-width:1160px; margin:auto; padding:24px 16px; }
nav { position:sticky; top:16px; align-self:start; max-height:calc(100vh - 32px); overflow:auto; }
nav a { display:block; padding:6px 9px; border-radius:6px; color:var(--muted); font-size:.875rem; text-decoration:none; overflow-wrap:anywhere; }
nav a:hover { background:var(--selected); color:var(--accent); }
article { background:var(--paper); border:1px solid var(--edge); border-radius:12px; padding:20px; margin-bottom:16px; scroll-margin-top:16px; overflow-wrap:anywhere; }
h2 { margin:4px 0 12px; font-size:1.3rem; }
h3 { font-size:1.05rem; }
.label,.small,footer { color:var(--muted); font-size:.8125rem; }
.line { white-space:pre-wrap; }
pre { white-space:pre-wrap; padding:12px; border-radius:7px; background:var(--canvas); font-size:.8125rem; overflow:auto; }
code { background:var(--canvas); padding:2px 4px; }
blockquote { border-inline-start:1px solid var(--edge); padding:8px 14px; margin-inline:0; background:var(--canvas); }
footer { padding:16px; text-align:center; }
@media (max-width:760px) {
  .layout { grid-template-columns:minmax(0,1fr); gap:14px; }
  nav { position:static; max-height:150px; }
  article { padding:14px; }
}
</style>
</head>
<body>`;

export const PAGE_TAIL = "</main></div><footer id=\"end\">本页只展示已保存的内容，不将历史记录冒充实时工作。下载副本不会接收后续更新。</footer><script>\nconst key='authoring:'+location.pathname;let enabled=true;\ntry{enabled=sessionStorage.getItem(key+':paused')!=='yes';const y=sessionStorage.getItem(key+':scroll');if(y!==null&&performance.getEntriesByType('navigation')[0]?.type==='reload')requestAnimationFrame(()=>scrollTo(0,Number(y)));}catch(e){}\nconst btn=document.getElementById('toggle'),notice=document.getElementById('notice');\nfunction labels(){btn.textContent=enabled?'暂停自动更新':'恢复自动更新';notice.textContent=enabled?(location.protocol==='file:'?'每 5 秒重新读取原 HTML 文件':'每 5 秒检查更新'):'已暂停，可安心阅读';}labels();\nbtn.onclick=()=>{enabled=!enabled;try{sessionStorage.setItem(key+':paused',enabled?'no':'yes');}catch(e){}labels();};\naddEventListener('scroll',()=>{try{sessionStorage.setItem(key+':scroll',String(scrollY));}catch(e){}},{passive:true});\nlet current=null;\nasync function poll(){if(!enabled||document.hidden||String(getSelection()).length)return;\nif(location.protocol==='file:'){location.reload();return;}\ntry{const r=await fetch(location.href,{cache:'no-store'});if(!r.ok)throw Error(r.status);const s=await r.text();if(current===null){current=document.documentElement.outerHTML;}\nconst parsed=new DOMParser().parseFromString(s,'text/html');\nif(parsed.querySelector('main')?.innerHTML!==document.querySelector('main').innerHTML || parsed.querySelector('header p.small')?.textContent!==document.querySelector('header p.small').textContent)location.reload();\nnotice.textContent='已检查 · '+new Date().toLocaleTimeString();}catch(e){notice.textContent='更新暂不可用，保留当前内容';}}\nsetInterval(poll,5000);\n</script></body></html>";
