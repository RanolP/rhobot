// 우편 가방과 끈. 실물 사진에서 본 구조로 짠다. 머리는 head.js가 같은 window.Parts에 덧붙인다.
(function(){
const {shape,path,fill,ink,ribbon,grad,spl,arc,norms}=K;
const clip=(c,p,fn)=>{c.save();c.clip(path(p));fn();c.restore()};
const dot=(c,x,y,rx,ry,s,r=0)=>{c.fillStyle=s;c.beginPath();c.ellipse(x,y,rx,ry,r,0,7);c.fill()};
const soft=(c,b,a,fn)=>{c.save();c.globalAlpha=a;c.filter=`blur(${b}px)`;fn();c.restore()};
const sl=(c,p,w,col,o={})=>fill(c,ribbon(p,w,{r:o.r??.05,m:o.m??.35,tip:o.tip??1.1}).poly,col);
const part=(c,p,base,line,sh,w=1.7)=>{fill(c,p,base);if(sh)clip(c,p,sh);if(line)ink(c,[...p,p[0]],w,{raw:true,col:line,a:1,b:1})};
const off=(p,x,y)=>p.map(q=>[q[0]+x,q[1]+y]);
// 바느질: 땀 하나씩, 땀 아래에 눌린 그늘
const stitch=(c,p,col='#e6b98d',w=1.7,on=5,gap=3.4)=>{c.save();c.lineCap='round';c.setLineDash([on,gap]);c.lineWidth=w;c.lineWidth=w*.75;c.strokeStyle='#d0ab90';c.beginPath();spl(p).forEach((q,i)=>i?c.lineTo(q[0],q[1]):c.moveTo(q[0],q[1]));c.stroke();c.restore()};
const L={hi:'#b98a6e',a:'#a5765d',b:'#80574c',c:'#664341',d:'#4a2f34',ln:'#291a20',edge:'#c9a187'},G={a:'#ecdcae',b:'#c2a068',c:'#8d6c4a',ln:'#3d2b29'},{form,mul}=K,LM='#c3aab4';
// ── 놋쇠 버클: 틀, 두께, 핀
function buckle(c,x,y,w,h,r=0){c.save();c.translate(x,y);c.rotate(r);const box=(d,s,l)=>{c.strokeStyle=s;c.lineWidth=l;c.beginPath();c.roundRect(-w/2,-h/2+d,w,h,3.5);c.stroke()};box(0,G.ln,7.4);box(0,G.b,4.6);c.save();c.beginPath();c.rect(-w,-h,w*2,h*.95);c.clip();box(-.6,G.a,2.4);c.restore();c.strokeStyle=G.ln;c.lineWidth=4.6;c.lineCap='round';c.beginPath();c.moveTo(0,-h/2);c.lineTo(0,h/2+2);c.stroke();c.strokeStyle=G.a;c.lineWidth=2.2;c.stroke();c.restore()}
const rivet=(c,x,y,r=4)=>{dot(c,x+.6,y+1.4,r+1.2,r+1.2,L.ln);dot(c,x,y,r,r,G.b);dot(c,x-r*.25,y-r*.3,r*.55,r*.5,'#fff0c4')};
// D자 고리: 끈이 당기는 쪽으로 돈다
function dring(c,x,y,r,s=1){c.save();c.translate(x,y);c.rotate(r);const p=()=>{c.beginPath();c.moveTo(-13*s,6*s);c.lineTo(13*s,6*s);c.bezierCurveTo(15*s,-16*s,-15*s,-16*s,-13*s,6*s);c.stroke()};c.lineJoin='round';c.strokeStyle=G.ln;c.lineWidth=7;p();c.strokeStyle=G.b;c.lineWidth=4.2;p();c.strokeStyle=G.a;c.lineWidth=1.6;c.translate(-.8,-1);p();c.restore()}
// ── 끈: 어깨에서 손, 손에서 고리까지 팽팽하게 간다. 뒤쪽 끈은 몸 뒤로 넘어간다
// 끈이 몸을 앞뒤로 감으니 가방의 긴 쪽도 앞뒤로 놓인다: 정면에선 폭이 줄고 앞쪽 옆면이 치마에 닿은 채 보인다
const BAG={x:480,y:1024,r:-.02,w:.62};
function strapBack(c){const p=shape([[410,1016],[470,890],[560,700]],[[560,700],[584,714]],[[584,714],[494,902],[432,1026]],[[432,1026],[410,1016]]);part(c,p,L.c,L.ln,()=>fill(c,off(p,10,6),L.d))}
const lft=[[748,566],[700,664],[640,770],[576,890],[527,999]],rgt=[[557,1012],[604,904],[668,784],[730,676],[782,582]],strapP=shape(lft,[[527,999],[557,1012]],rgt,[[782,582],[748,566]]);
const strapShadow=c=>mul(c,off(strapP,9,9),'#8c88a8');
function strap(c){const p=strapP;
 part(c,p,L.a,L.ln,()=>form(c,p,-8,-4,LM));
 stitch(c,lft.map(([x,y])=>[x+7,y+3]),'#e6b98d',1.4,4.6,3.4);stitch(c,rgt.map(([x,y])=>[x-7,y-3]),'#d2a07b',1.4,4.6,3.4);
 // 길이 조절: 겹친 끈 끝, 구멍, 버클
 const at=t=>{const q=spl([[765,574],[715,670],[654,777],[590,897],[542,993]]),i=Math.round(t*(q.length-1));return q[i]},a=1.09;
 const T=(t,d=0)=>{const[x,y]=at(t);return[x+d*Math.sin(a)*1,y+d*Math.cos(a)*.52]};
 const e0=at(.70),e1=at(.86);c.save();c.translate(e0[0],e0[1]);c.rotate(Math.atan2(e1[1]-e0[1],e1[0]-e0[0]));const len=Math.hypot(e1[0]-e0[0],e1[1]-e0[1]);
 const tip=shape([[-6,-12],[len-12,-12]],[[len-12,-12],[len+4,0],[len-12,12]],[[len-12,12],[-6,12]],[[-6,12],[-6,-12]]);fill(c,off(tip,3,3),L.d);part(c,tip,L.hi,L.ln,()=>fill(c,[[-10,5],[len+9,5],[len+9,14],[-10,14]],L.a),1.9);for(let i=0;i<3;i++){dot(c,20+i*14,0,2.5,2.5,L.ln)}buckle(c,0,0,17,31,0);
 c.fillStyle=L.b;c.strokeStyle=L.ln;c.lineWidth=1.8;c.beginPath();c.roundRect(len*.76,-16,9,32,2.5);c.fill();c.stroke();c.restore()}

// ── 가방: 앞판, 옆 무(주름), 덮개, 잠금 띠 둘, 앞주머니. 무게로 바닥이 처지고 옆이 부푼다
function bag(c){c.save();c.translate(BAG.x,BAG.y);c.rotate(BAG.r);c.scale(-BAG.w,1);
 // 옆 무: 가운데가 안으로 접힌 두 면
 const gus=shape([[-88,6],[-93,80],[-86,146]],[[-86,146],[-118,144],[-146,128]],[[-146,128],[-158,74],[-144,2]],[[-144,2],[-88,6]]);
 part(c,gus,L.b,L.ln,()=>{fill(c,shape([[-120,-4],[-114,70],[-124,150]],[[-124,150],[-86,150],[-86,-4]],[[-86,-4],[-120,-4]]),L.d);sl(c,[[-146,20],[-152,72],[-142,120]],9,L.a,{r:.3})});ink(c,[[-120,14],[-114,74],[-122,138]],2,{col:L.ln,a:.4});
 const fr=shape([[-90,6],[-95,80],[-89,136]],[[-89,136],[-78,153],[-40,159],[4,161],[46,158],[80,151],[90,134]],[[90,134],[97,78],[91,6]],[[91,6],[-90,6]]);
 part(c,fr,L.a,L.ln,()=>{
  form(c,fr,13,-8,LM);// 가로를 뒤집어 그리므로 빛 쪽은 +x다
  // 앞주머니
  const pk=shape([[-72,96],[-73,130]],[[-73,130],[-66,143],[-40,146],[36,146],[66,142],[74,130]],[[74,130],[75,96]]);ink(c,pk,2,{raw:true,col:L.ln,a:1,b:1});ink(c,off(pk,1.5,2.4),1.4,{raw:true,col:L.hi,a:1,b:1});stitch(c,[[-67,104],[-68,128],[-60,139],[-34,141],[32,141],[60,138],[69,127],[70,104]],'#e6b98d',1.4,4.4,3.2)});
 ink(c,[[-86,137],[-76,149],[-40,154],[4,156],[46,153],[78,146],[87,132]],1.6,{col:L.d,a:.6,b:.6});
 // 덮개 옆으로 비어져 나온 편지
 [[82,20,.10,'#f7f9ff','#4a78c8'],[90,30,.17,'#e9eefb','#e2606c']].forEach(([x,y,r,f,k])=>{c.save();c.translate(x,y);c.rotate(r);c.fillStyle=f;c.strokeStyle='#4a5684';c.lineWidth=1.7;c.beginPath();c.rect(-30,-6,46,58);c.fill();c.stroke();for(let i=0;i<6;i++){c.fillStyle=i%2?k:'#f7f9ff';c.fillRect(10,-4+i*9.4,5,6)}c.restore()});
 // 덮개
 const fl=shape([[-93,2],[-101,48],[-97,82]],[[-97,82],[-90,97],[-66,102],[-30,105],[0,106],[32,105],[68,101],[91,96],[98,81]],[[98,81],[102,46],[94,0]],[[94,0],[0,-7],[-93,2]]);
 clip(c,fr,()=>fill(c,off(fl,-5,9),L.c));
 part(c,fl,L.a,L.ln,()=>{form(c,fl,14,-7,LM);
  // 닳은 가장자리
  ink(c,[[-93,84],[-86,93],[-64,98],[0,102],[66,97],[88,92],[94,80]],2.2,{col:L.edge,a:.2,b:.2})});
 stitch(c,[[-85,10],[-92,48],[-89,78],[-82,88],[-62,93],[0,97],[64,92],[84,87],[90,77],[93,46],[86,8]],'#edc49a',1.6,5,3.6);
 // 윗면: 덮개가 등판에서 넘어오는 두께
 const topf=shape([[-144,4],[-132,-13],[-90,-20],[0,-26],[78,-20],[92,-12],[94,1]],[[94,1],[0,-7],[-93,2]],[[-93,2],[-144,4]]);part(c,topf,L.hi,L.ln,()=>{fill(c,shape([[-90,1],[0,-9],[92,-1]],[[92,-1],[92,-6],[0,-15],[-92,-5]],[[-92,-5],[-90,1]]),L.edge);fill(c,[[-150,-30],[-90,-30],[-88,8],[-150,8]],L.a)});
 // 손잡이: 제 무게로 뒤로 눕는다
 {const h=shape([[-38,-19],[-34,-36],[-10,-42],[14,-42],[38,-36],[42,-19]],[[42,-19],[33,-18]],[[33,-18],[28,-29],[10,-33],[-8,-33],[-25,-29],[-29,-18]],[[-29,-18],[-38,-19]]);part(c,h,L.a,L.ln,()=>fill(c,off(h,2,5),L.b));rivet(c,-33,-17,3.4);rivet(c,38,-17,3.4)}
 // 잠금 띠 둘과 버클
 for(const x of[-54,54]){const s=shape([[x-10.5,22],[x-11,70],[x-10.5,126]],[[x-10.5,126],[x-6,136],[x,140],[x+6,136],[x+10.5,126]],[[x+10.5,126],[x+11,70],[x+10.5,22]],[[x+10.5,22],[x,14],[x-10.5,22]]);
  fill(c,off(s,-4,5),'rgba(58,30,38,.5)');part(c,s,L.hi,L.ln,()=>mul(c,[[x-16,10],[x-3,10],[x-3,142],[x-16,142]],LM),1.6);
  stitch(c,[[x-6,26],[x+6,26]],'#edc49a',1.3,3,2.4);rivet(c,x,33,3.6);[62,76].forEach(y=>dot(c,x,y,2.2,2.6,L.ln));dot(c,x,125,2.2,2.6,L.ln);
  buckle(c,x,98,29,19);c.fillStyle=L.b;c.strokeStyle=L.ln;c.lineWidth=1.7;c.beginPath();c.roundRect(x-14,112,28,7,2);c.fill();c.stroke()}
 // 놋쇠 명판: 봉투 새김
 {c.save();c.translate(0,48);dot(c,1,3,24,18,L.d);dot(c,0,0,24,18,G.ln);dot(c,0,0,22,16,G.b);c.save();c.beginPath();c.ellipse(0,0,22,16,0,0,7);c.clip();fill(c,[[24,-20],[-6,-20],[10,20],[24,20]],G.a);c.restore();c.strokeStyle=G.ln;c.lineWidth=1.8;c.lineJoin='round';c.strokeRect(-11,-7,22,14);c.beginPath();c.moveTo(-11,-7);c.lineTo(0,2.5);c.lineTo(11,-7);c.stroke();c.restore()}
 // 양옆 고리 고정 가죽
 const tab=(x,y)=>{const t=shape([[x-10,y],[x-10,y+26],[x,y+33],[x+10,y+26],[x+10,y]],[[x+10,y],[x-10,y]]);part(c,t,L.a,L.ln,()=>fill(c,[[x-3,y],[x-12,y],[x-12,y+40],[x-3,y+40]],L.b),1.6);rivet(c,x,y+20,3.4)};
 tab(-112,4);dring(c,-112,1,-.72,1.05);tab(92,-2);dring(c,92,-6,-.6,1);
 // 끈 끝이 고리를 감고 되접혀 리벳으로 물린다
 for(const[x,y,r,b]of[[99,-13,-.6,L.c],[-119,-9,-.72,L.a]]){c.save();c.translate(x,y);c.rotate(r);const l=shape([[-14,-34],[-14.5,-8],[-13,4]],[[-13,4],[0,8],[13,4]],[[13,4],[14.5,-8],[14,-34]],[[14,-34],[-14,-34]]);part(c,l,b,L.ln,()=>{fill(c,[[-16,-1],[16,-1],[16,10],[-16,10]],L.d);fill(c,[[-5,-40],[-17,-40],[-17,0],[-5,0]],b===L.a?L.b:L.d)},1.7);stitch(c,[[-9,-28],[9,-28]],'#e6b98d',1.3,3.4,2.6);rivet(c,0,-15,3.6);c.restore()}
 // 꼬리표: 고리에서 수직으로 늘어진다
 c.translate(98,2);c.rotate(-BAG.r+.03);ink(c,[[0,0],[2,20],[0,40]],2,{col:L.ln,a:1,b:1});c.fillStyle='rgba(40,50,110,.3)';c.fillRect(-11,46,30,50);const tg=[[-9,38],[9,38],[15,46],[15,92],[-15,92],[-15,46]];part(c,tg,'#fbfcff','#4a5684',()=>{fill(c,[[8,30],[20,30],[20,99],[8,99]],'#d5deF2');for(let i=0;i<5;i++){c.fillStyle=i%2?'#e2606c':'#4a78c8';c.fillRect(-14+i*6.2,83,4,7)}c.fillStyle='#8f9cc0';c.fillRect(-9,58,16,1.8);c.fillRect(-9,65,18,1.8);c.fillRect(-9,72,11,1.8)},1.7);dot(c,0,45,4.2,4.2,G.ln);dot(c,0,45,2.6,2.6,G.a);
 c.restore()}
// 가방이 치마와 허벅지에 떨어뜨리는 그늘
function bagShade(c,col='rgba(120,124,176,.4)'){c.save();c.translate(BAG.x,BAG.y+12);c.rotate(BAG.r);fill(c,shape([[-60,10],[-60,150]],[[-60,150],[20,164],[92,146]],[[92,146],[108,110],[111,70],[100,24],[84,2]],[[84,2],[-60,10]]),col);c.restore()}
// 항공 봉투. 왼쪽 위가 원점인 246×158. 정면과 돌린 그림이 함께 쓴다
function letter(c,w=2.2){const WL='#3b3f5c',R=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]],line=(p,w,col,o={})=>ink(c,p,w,{col,a:1,b:1,...o});part(c,R(0,0,246,158),'#fdfdff',WL,()=>{
  for(let i=-1;i<18;i++){const k=i%2?'#e2646f':'#4a6fc0',x=i*15;[0,149].forEach(y=>fill(c,[[x+4,y],[x+12,y],[x+8,y+9],[x,y+9]],k))}for(let i=0;i<11;i++){const k=i%2?'#4a6fc0':'#e2646f',y=i*15;[0,237].forEach(x=>fill(c,[[x,y+4],[x+9,y],[x+9,y+8],[x,y+12]],k))}
  fill(c,R(9,9,228,140),'#fdfdff');
  [[70,96,96],[70,110,72]].forEach(([x,y,l])=>line([[x,y],[x+l,y]],2.2,'#8f9cc4'));
  mul(c,R(199,22,30,36),'#bfc3df');fill(c,R(196,19,30,36),'#fff');fill(c,R(199,22,24,30),'#3fa7b5');fill(c,[[203,41],[219,29],[213,46],[210,40]],'#fff');line([[196,19],[226,19],[226,55],[196,55],[196,19]],1,WL,{raw:true});
  c.strokeStyle='#7d8bb8';c.lineWidth=2;[15,10].forEach(r=>{c.beginPath();c.arc(174,38,r,0,7);c.stroke()});[30,38,46].forEach(y=>line([[189,y],[197,y-3],[205,y],[213,y+3]],1.6,'#7d8bb8'))},w)}
window.Parts={L,BAG,letter,buckle,rivet,stitch,strapBack,strapShadow,strap,bag,bagShade};
})();
