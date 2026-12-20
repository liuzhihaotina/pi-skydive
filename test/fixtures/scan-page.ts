// A local canvas with no accessible controls or text nodes. The journal is an independent test oracle.
export const previewKeys=["Atlas","Maple","River","Cedar","Delta","Stone"];
export const previewCopy=["Robot control","Depth sensing","Voice testing","Cloud tools","Camera data","Model training"];
export const prices=["30K","35K","28K","32K","25K","40K"];
export const chineseRows=["机械臂抓取","数据采集","语音评测","自动化测试","深度相机","模型训练"];
export const scanLayout=(w:number,h:number)=>{
  const box=(x:number,y:number,width:number,height:number)=>({x:Math.round(x*w),y:Math.round(y*h),width:Math.round(width*w),height:Math.round(height*h)});
  const stride_y=Math.round(.135*h);
  return {anchor:box(.45,.055,.12,.065),heading:box(.45,.23,.4,.12),body:box(.44,.39,.47,.48),
    region:{...box(.065,.105,.295,.103),count:6,stride_y}};
};
export const records=(w:number,h:number,count=3)=>{
  const {region:{count:_,stride_y,...first},...panels}=scanLayout(w,h);
  return {...panels,verb:"Preview",end:"Complete",rows:previewKeys.slice(0,count).map((key,i)=>({...first,key,y:first.y+i*stride_y}))};
};
export const cnKeys=["抓取","数据","语音"],cnCopy=["机械臂操作","数据采集","语音评测"];
// Separate implementation: Chinese HTML controls, not Canvas hit testing. No DOM locators in the scan.
function chinesePage() {
  return `<!doctype html><meta charset="utf-8"><title>本地项目目录</title><style>
    body{margin:0;overflow:hidden;background:#d1d8e2}
    div,button,section{position:absolute;border:0;padding:0;text-align:center;display:grid;place-items:center;
      background:#fff;color:#151c26;font:normal min(2.1vw,5.1vh) 'Microsoft YaHei'}
    div{top:4vh;left:41vw;width:19vw;height:10vh;background:linear-gradient(to right,#fff 50%,#151c26 50%)}
    button{left:6vw;width:30.5vw;height:11.3vh;outline:none;border-radius:7px}
    section{top:23vh;left:45vw;width:40vw;height:12vh}
    #copy{top:42vh;height:15vh}#end{top:68vh;height:13vh}
  </style><div></div>
  ${cnKeys.map((key,i)=>`<button type="button" style="top:${10+13.5*i}vh">预览${key}</button>`).join("")}
  <section id="name">目录</section><section id="copy">请选择项目</section><section id="end"></section>
  <script>const record=s=>fetch(location.pathname+'/'+s,{method:'POST'});
  document.querySelectorAll('button').forEach((b,i)=>b.onclick=e=>{
    record(e.isTrusted?'hit'+i:'wrong');document.querySelector('#end').textContent='';
    setTimeout(()=>{document.querySelector('#name').textContent=${JSON.stringify(cnKeys)}[i];
      document.querySelector('#copy').textContent=${JSON.stringify(cnCopy)}[i];document.querySelector('#end').textContent='显示完毕';record('ready'+i)},180);
  });</script>`;
}
export function scanPage(kind="normal") {
  if(kind==="html")return chinesePage();
  return `<!doctype html><meta charset="utf-8"><title>Temporary visual index</title>
  <style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas><script>
  const kind=${JSON.stringify(kind)},keys=${JSON.stringify(previewKeys)},copy=${JSON.stringify(previewCopy)},prices=${JSON.stringify(prices)},chinese=${JSON.stringify(chineseRows)};
  const canvas=document.querySelector('canvas'),g=canvas.getContext('2d'),w=canvas.width=innerWidth,h=canvas.height=innerHeight;
  const rect=(x,y,a,b,c)=>{g.fillStyle=c;g.fillRect(x*w,y*h,a*w,b*h)};
  function ink(text,x,y,zh=false){g.textAlign='center';g.textBaseline='middle';g.fillStyle='#14273B';g.font=Math.round(Math.min(.024*w,.055*h))+'px '+(zh?'Microsoft YaHei':'Segoe UI');g.fillText(text,x*w,y*h)}
  function anchor(){rect(.44,.05,.14,.08,'#FFF');rect(.44,.05,.07,.08,'#122235')}
  function list(){for(let i=0;i<6;i++){
    rect(.06,.10+.135*i,.305,.113,'#F8FAFC');ink(kind==='zh'?chinese[i]:'Preview '+keys[i],.2125,.1565+.135*i,kind==='zh');
  }}
  function render(title,line,price,end){rect(.42,.2,.52,.69,'#FEFEFE');ink(title,.65,.29);ink(line,.675,.46);ink(price,.675,.625);ink(end,.675,.79)}
  function ready(i){render(keys[i],copy[i],prices[i],'Complete')}
  const record=s=>fetch(location.pathname+'/'+s,{method:'POST'});
  rect(0,0,1,1,'#293B54');anchor();list();render('Index','Select a record','','');
  if(kind==='selected')ready(1);
  if(kind==='duplicate'){rect(.06,.235,.305,.113,'white');ink('Preview Atlas',.2125,.2915)}
  if(kind==='dialog'){const modal=document.createElement('dialog');modal.textContent='Local modal';document.body.append(modal);modal.showModal()}
  if(kind==='blank')rect(.45,.055,.12,.065,'white');
  if(kind==='overlay'){
    const link=document.createElement('a');link.href='#wrong';link.style.cssText='position:fixed;inset:0;opacity:0';
    link.onclick=()=>record('wrong');document.body.append(link);
  }
  // An unrelated animation must not force the reader to re-send this page to the model.
  let tick=0;setInterval(()=>rect(.955,.1,.024,.04,++tick%2?'#39AD60':'#319EF3'),55);
  canvas.addEventListener('click',e=>{
    const x=e.clientX/w,y=e.clientY/h,i=Math.floor((y-.10)/.135);
    if(!e.isTrusted||x<=.06||x>=.365||i<0||i>5||y>.213+.135*i){record('wrong');return}
    record('hit'+i);
    if(kind==='noop' || kind==='partial'&&i===1)return;
    if(kind==='anchor')rect(.44,.05,.14,.08,'white');
    if(kind==='reorder'){rect(.06,.235,.305,.113,'white');ink('Preview Delta',.2125,.2915)}
    if(kind==='modal'){const modal=document.createElement('dialog');document.body.append(modal);modal.showModal();return}
    render(keys[i],'Loading','','');
    setTimeout(()=>{
      if(kind==='wrong')ready(4);
      else if(kind==='incomplete')render(keys[i],copy[i],prices[i],'Loading');
      else ready(i);
      record('ready'+i);
    },135);
  });
  </script>`;
}
