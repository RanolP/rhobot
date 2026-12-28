// 작은 그림 엔진: 제어점 → 매끈한 곡선, 굵기가 변하는 선, 가닥, 클리핑 음영, 림 라이트
(function(){
const lerp=(a,b,t)=>a+(b-a)*t, clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)), sm=t=>{t=clamp(t);return t*t*(3-2*t)};
function spl(p,n=16){ if(p.length<3) return p.map(q=>q.slice(0,2)); const o=[];
  for(let i=0;i<p.length-1;i++){const b=p[i],c=p[i+1],a=p[i-1]||[2*b[0]-c[0],2*b[1]-c[1]],d=p[i+2]||[2*c[0]-b[0],2*c[1]-b[1]];
    for(let k=0;k<n;k++){const t=k/n,t2=t*t,t3=t2*t;o.push([0,1].map(j=>.5*((2*b[j])+(-a[j]+c[j])*t+(2*a[j]-5*b[j]+4*c[j]-d[j])*t2+(-a[j]+3*b[j]-3*c[j]+d[j])*t3)))}}
  o.push(p[p.length-1].slice(0,2)); return o;}
// 여러 매끈한 마디를 이어 닫힌 도형으로. 마디 사이는 뾰족한 모서리다.
const shape=(...segs)=>segs.flatMap(s=>spl(s));
const path=poly=>{const P=new Path2D();poly.forEach((q,i)=>i?P.lineTo(q[0],q[1]):P.moveTo(q[0],q[1]));P.closePath();return P};
const fill=(c,poly,style)=>{c.fillStyle=style;c.fill(path(poly))};
const norms=q=>q.map((_,i)=>{const a=q[Math.max(0,i-1)],b=q[Math.min(q.length-1,i+1)],dx=b[0]-a[0],dy=b[1]-a[1],l=Math.hypot(dx,dy)||1;return[-dy/l,dx/l]});
const arc=q=>{let s=0;const r=[0];for(let i=1;i<q.length;i++){s+=Math.hypot(q[i][0]-q[i-1][0],q[i][1]-q[i-1][1]);r.push(s)}return r.map(v=>v/(s||1))};
const grad=(c,a,b,stops)=>{const g=c.createLinearGradient(a[0],a[1],b[0],b[1]);stops.forEach((s,i)=>Array.isArray(s)?g.addColorStop(s[0],s[1]):g.addColorStop(i/(stops.length-1),s));return g};
const rgrad=(c,x,y,r,stops,r0=0)=>{const g=c.createRadialGradient(x,y,r0,x,y,r);stops.forEach((s,i)=>Array.isArray(s)?g.addColorStop(s[0],s[1]):g.addColorStop(i/(stops.length-1),s));return g};
// 굵기가 변하는 선. a,b = 시작·끝 굵기 비율
function ink(c,pts,w,{a=0,b=0,col='#2a2238',e=.4,raw=false}={}){const q=raw?pts:spl(pts),n=norms(q),t=arc(q);
  const pr=u=>Math.min(u<e?lerp(a,1,sm(u/e)):1,u>1-e?lerp(b,1,sm((1-u)/e)):1)*w/2;
  const L=q.map((p,i)=>[p[0]+n[i][0]*pr(t[i]),p[1]+n[i][1]*pr(t[i])]),R=q.map((p,i)=>[p[0]-n[i][0]*pr(t[i]),p[1]-n[i][1]*pr(t[i])]);
  fill(c,L.concat(R.reverse()),col)}
// 머리 가닥: 중심선과 폭. 뿌리 r, 가장 넓은 곳 m, 끝은 뾰족
function ribbon(pts,w,{r=.35,m=.45,tip=.8}={}){const q=spl(pts),n=norms(q),t=arc(q);
  const pr=u=>(u<m?lerp(r,1,sm(u/m)):Math.pow(Math.max(0,1-Math.pow((u-m)/(1-m),1.6)),tip))*w/2;
  const at=(k)=>q.map((p,i)=>[p[0]+n[i][0]*pr(t[i])*k,p[1]+n[i][1]*pr(t[i])*k]);
  return {q,t,at,L:at(1),R:at(-1),poly:at(1).concat(at(-1).reverse())}}
class Layer{constructor(W,H){this.cv=document.createElement('canvas');this.cv.width=W;this.cv.height=H;this.c=this.cv.getContext('2d')}
  atop(fn,op='source-atop'){const c=this.c;c.save();c.globalCompositeOperation='source-atop';fn(c);c.restore()}
  // 실루엣에서 (dx,dy)만큼 민 실루엣을 뺀 테두리에 빛을 얹는다
  rim(dx,dy,col,blur=0,alpha=1){const{width:W,height:H}=this.cv,t=new Layer(W,H);t.c.drawImage(this.cv,0,0);t.c.globalCompositeOperation='destination-out';if(blur)t.c.filter=`blur(${blur}px)`;t.c.drawImage(this.cv,dx,dy);t.c.filter='none';t.c.globalCompositeOperation='source-in';t.c.fillStyle=col;t.c.fillRect(0,0,W,H);
    this.c.save();this.c.setTransform(1,0,0,1,0,0);this.c.globalCompositeOperation='source-atop';this.c.globalAlpha=alpha;this.c.drawImage(t.cv,0,0);this.c.restore()}}
// ── 빛은 하나다: 왼쪽 위 앞에서 온다. 그늘은 손으로 칠하지 않고 이 방향으로 도형을 밀어 만든다
const LV=[.5,.87],mv=(p,x,y)=>p.map(q=>[q[0]+x,q[1]+y]),inClip=(c,p,fn)=>{c.save();if(p)c.clip(path(p));fn();c.restore()};
const mul=(c,p,col)=>{c.save();c.globalCompositeOperation='multiply';fill(c,p,col);c.restore()};
// 돌아 들어가는 면: 도형을 빛 쪽(dx,dy)으로 밀고 남는 초승달
const form=(c,p,dx,dy,col)=>inClip(c,p,()=>{const P=new Path2D();P.rect(-4000,-4000,9000,9000);P.addPath(path(mv(p,dx,dy)));c.globalCompositeOperation='multiply';c.fillStyle=col;c.fill(P,'evenodd')});
// 떨어지는 그늘: 가리는 것을 높이 h만큼 빛 방향으로 민다
const cast=(c,recv,occ,h,col)=>inClip(c,recv,()=>mul(c,mv(occ,LV[0]*h,LV[1]*h),col));
window.K={LV,mv,inClip,mul,form,cast,lerp,clamp,sm,spl,shape,path,fill,ink,ribbon,grad,rgrad,Layer,norms,arc};
})();
