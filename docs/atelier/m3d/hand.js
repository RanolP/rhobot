// 손: 뼈 길이와 관절 각도에서 거리장(SDF)을 만들어 표면을 뽑는다. 단위 cm, 왼손 기준.
// 원점은 손목 가운데, +X 손끝 쪽, +Y 손등, +Z 엄지 쪽. 오른손은 X를 뒤집는다.
// 손가락마다 메시를 따로 뽑아 겹친 자리에 외곽선이 생기게 한다(손바닥과는 첫 마디만 녹여 잇는다).
(function(){
const {V,clamp,lerp,sm,hex}=M,D=Math.PI/180,A=V.add,S=V.sub,U=V.mul,dot=V.dot;
// 관절 한계(도). [최소, 최대]. MCP·PIP·DIP·엄지 MP·IP 굽힘과 손목은 AAOS 값, 벌림·엄지 CMC는 강좌·교과서 값
const LIM={mcp:[-30,90],pip:[0,100],dip:[-5,80],abd:[-20,20],tPalm:[0,60],tRad:[-15,55],tRoll:[0,75],tMp:[0,50],tIp:[-15,80]};
// 이름, 손허리뼈 뿌리, MCP, 첫·둘째·끝마디 길이(끝은 살 끝의 중심까지), 굵기 다섯, 편 때 벌림, 굽힌 때 모임
const F=[['Index',[1.3,.25,1.15],[8.0,.22,2.45],[4.0,2.35,1.55],[.82,.73,.71,.63,.60,.42],3,6],
 ['Middle',[1.1,.4,.35],[8.15,.42,.72],[4.45,2.75,1.65],[.84,.74,.73,.65,.62,.43],0,1],
 ['Ring',[1.1,.32,-.45],[7.75,.30,-.92],[4.15,2.6,1.62],[.80,.70,.69,.61,.58,.41],-3,-7],
 ['Little',[1.1,.1,-1.15],[7.05,-.02,-2.35],[3.25,1.85,1.45],[.71,.60,.59,.52,.50,.36],-8,-15]];
const CMC=[1.7,-.45,1.75],TL=[4.0,3.05,1.85],TR=[1.02,.86,.77,.76,.70,.46];
// ── 마디 자리 ──
function finger(f,[m,p,d],sp=0){const[n,,o,L,,e,c]=F[f],y=(lerp(e,c,sm(m/80))+sp)*D,dir=a=>[Math.cos(a*D)*Math.cos(y),-Math.sin(a*D),Math.cos(a*D)*Math.sin(y)],pad=a=>[-Math.sin(a*D)*Math.cos(y),-Math.cos(a*D),-Math.sin(a*D)*Math.sin(y)],P=[o],a=[m,m+p,m+p+d];a.forEach((x,k)=>P.push(A(P[k],U(dir(x),L[k]))));return{P,dir:a.map(dir),pad:a.map(pad)}}
function thumb([al,be,ro,m,i]){const dm=[Math.cos(al*D)*Math.cos(be*D),-Math.sin(al*D),Math.cos(al*D)*Math.sin(be*D)],f0=[-.1,-.4*Math.cos(ro*D)+.92*Math.sin(ro*D),-.92*Math.cos(ro*D)-.4*Math.sin(ro*D)],fd=V.norm(S(f0,U(dm,dot(f0,dm)))),dir=a=>A(U(dm,Math.cos(a*D)),U(fd,Math.sin(a*D))),pad=a=>A(U(fd,Math.cos(a*D)),U(dm,-Math.sin(a*D))),P=[CMC],a=[0,m,m+i];a.forEach((x,k)=>P.push(A(P[k],U(dir(x),TL[k]))));return{P,dir:a.map(dir),pad:a.map(pad)}}
// ── 거리장 ── 마디는 굵기가 변하는 캡슐
const cap=(a,b,r,s)=>[...a,...S(b,a),r,s,1/Math.max(1e-6,dot(S(b,a),S(b,a)))];
const dc=(c,x,y,z)=>{const X=x-c[0],Y=y-c[1],Z=z-c[2];let t=(X*c[3]+Y*c[4]+Z*c[5])*c[8];t=t<0?0:t>1?1:t;const a=X-t*c[3],b=Y-t*c[4],e=Z-t*c[5];return Math.sqrt(a*a+b*b+e*e)-c[6]-(c[7]-c[6])*t};
const smin=(a,b,k)=>{const h=Math.max(k-Math.abs(a-b),0)/k;return Math.min(a,b)-h*h*k*.25};
const uni=(l,k)=>(x,y,z)=>{let d=1e3;for(const c of l)d=smin(d,dc(c,x,y,z),k);return d};
// pose: {Index:[m,p,d],…, spread:[…], thumb:[손바닥쪽, 노쪽, 돌림, MP, IP], fore:아래팔이 손끝 쪽을 보는 방향}
function field(pose){const G=F.map((q,f)=>finger(f,pose[q[0]],pose.spread?pose.spread[f]:0)),T=thumb(pose.thumb),fa=V.norm(pose.fore||[1,0,0]);
 const dn=V.norm(S([0,1,0],U(fa,fa[1]))),sd=V.cross(fa,dn),at=(x,y,z)=>A(U(fa,x),A(U(dn,y),U(sd,z)));
 // 손허리뼈 넷: 굽히면 너클이 솟는다
 const pal=F.map((q,f)=>{const k=sm(pose[q[0]][0]/80);return cap(q[1],A(q[2],[0,.08*k,0]),.92,q[4][0]*lerp(1.0,1.04,k))});
 pal.push(cap([7.0,-.55,1.9],[6.4,-.62,-1.9],.80,.74));// 손가락 밑 두덩
 const hyp=cap([1.5,-.45,-1.25],[5.4,-.5,-2.05],1.12,.86);// 새끼 두덩
 // 엄지 두덩: 손허리뼈를 따라 움직인다
 const th=[cap(A(CMC,[-.5,-.05,-.55]),V.lerp(T.P[0],T.P[1],.62),1.12,1.10),cap(T.P[0],T.P[1],TR[0],TR[1]),cap([4.6,-.15,1.5],V.lerp(T.P[0],T.P[1],.78),.72,.55)];
 // 물갈퀴: 첫 마디 40% 자리에서 이웃을 잇는다
 const web=[0,1,2].map(f=>{const a=V.lerp(G[f].P[0],G[f].P[1],.30),b=V.lerp(G[f+1].P[0],G[f+1].P[1],.34);return cap(a,b,.60,.56)});
 const pl=uni(pal,.7),wr=uni([cap(at(-9,.03,.80),at(.6,0,.62),1.78,1.34),cap(at(-9,0,-.80),at(.6,0,-.68),1.78,1.30),cap(at(-1.4,.30,-.95),at(-.5,.30,-.95),1.10,1.08)],.9),tm=uni(th,.8),wb=uni(web,.25);
 const palm=(x,y,z)=>{let d=smin(pl(x,y,z),wr(x,y,z),1.3);d=smin(d,dc(hyp,x,y,z),.9);d=smin(d,tm(x,y,z),.75);return smin(d,wb(x,y,z),.45)};
 const chain=(P,R,pads)=>[cap(P[0],V.lerp(P[0],P[1],.55),R[0],R[1]),cap(V.lerp(P[0],P[1],.55),P[1],R[1],R[2]),cap(P[1],P[2],R[2]*.985,R[4]),cap(P[2],P[3],R[4],R[5]),...pads];
 const parts=G.map((g,f)=>{const R=F[f][4],L=F[f][3],pd=[cap(A(V.lerp(g.P[0],g.P[1],.25),U(g.pad[0],.14)),A(V.lerp(g.P[0],g.P[1],.75),U(g.pad[0],.12)),R[1]*.92,R[1]*.90),cap(A(V.lerp(g.P[1],g.P[2],.25),U(g.pad[1],.08)),A(V.lerp(g.P[1],g.P[2],.75),U(g.pad[1],.08)),R[3]*.95,R[3]*.93),cap(A(V.lerp(g.P[2],g.P[3],.3),U(g.pad[2],.09)),A(V.lerp(g.P[2],g.P[3],.8),U(g.pad[2],.09)),R[4]*.90,R[5]*.98)];
	  // 꽉 쥐면 마디 살이 눌려 손가락 고리 안을 메운다. 옆면보다 조금 얕아 골은 남는다
	  if(pose.fist){const c=U(A(A(g.P[0],g.P[1]),A(g.P[2],g.P[3])),.25);pd.push(cap(V.lerp(c,g.P[0],.35),V.lerp(c,g.P[3],.35),R[1]*.86,R[1]*.86),cap(V.lerp(c,g.P[1],.3),V.lerp(c,g.P[2],.3),R[1]*.84,R[1]*.84),cap(V.lerp(c,g.P[3],.3),V.lerp(A(g.P[3],U(g.pad[2],.3)),[g.P[3][0]-.5,-.6,g.P[3][2]],.6),R[1]*.8,R[1]*.8))}
	  const C=chain(g.P,R,pd),all=uni(C,.34),pr=uni([C[0],C[1],C[4]],.34);return{name:F[f][0],own:all,g,prims:C,d:(x,y,z)=>Math.min(smin(pr(x,y,z),palm(x,y,z),.55),smin(all(x,y,z),palm(x,y,z),.03))}});
 {const R=TR,pd=[cap(A(V.lerp(T.P[1],T.P[2],.45),U(T.pad[1],.14)),A(V.lerp(T.P[1],T.P[2],.6),U(T.pad[1],.14)),.68,.68),cap(A(V.lerp(T.P[2],T.P[3],.25),U(T.pad[2],.14)),A(V.lerp(T.P[2],T.P[3],.8),U(T.pad[2],.12)),.67,.47)],C=[cap(T.P[1],V.lerp(T.P[1],T.P[2],.5),R[1],R[2]),cap(V.lerp(T.P[1],T.P[2],.5),T.P[2],R[2],R[3]),cap(T.P[2],T.P[3],R[4],R[5]),...pd],all=uni(C,.34),pr=uni([C[0]],.1);parts.push({name:'Thumb',own:all,g:T,prims:C,d:(x,y,z)=>Math.min(smin(pr(x,y,z),palm(x,y,z),.5),smin(all(x,y,z),palm(x,y,z),.03))})}
 return{palm,parts,G,T,pal,fa}}
// ── 표면 뽑기(surface nets) ── keep으로 붙일 자리만 남긴다
function mesh(d,lo,hi,h,keep){const n=[0,1,2].map(k=>Math.ceil((hi[k]-lo[k])/h)+1),I=(i,j,k)=>i+n[0]*(j+n[1]*k),val=new Float32Array(n[0]*n[1]*n[2]),B=5;
 for(let c=0;c<n[2];c+=B)for(let b=0;b<n[1];b+=B)for(let a=0;a<n[0];a+=B){const q=d(lo[0]+(a+2)*h,lo[1]+(b+2)*h,lo[2]+(c+2)*h),far=Math.abs(q)>B*h*1.5;for(let k=c;k<Math.min(c+B,n[2]);k++)for(let j=b;j<Math.min(b+B,n[1]);j++)for(let i=a;i<Math.min(a+B,n[0]);i++)val[I(i,j,k)]=far?q:d(lo[0]+i*h,lo[1]+j*h,lo[2]+k*h)}
 const p=[],id=new Int32Array(val.length).fill(-1),idx=[];
 const grad=(x,y,z)=>{const e=.02;return V.norm([d(x+e,y,z)-d(x-e,y,z),d(x,y+e,z)-d(x,y-e,z),d(x,y,z+e)-d(x,y,z-e)])};
 for(let k=0;k<n[2]-1;k++)for(let j=0;j<n[1]-1;j++)for(let i=0;i<n[0]-1;i++){let c=0,x=0,y=0,z=0;const v=[];let neg=0;for(let q=0;q<8;q++){const w=val[I(i+(q&1),j+(q>>1&1),k+(q>>2))];v.push(w);if(w<0)neg++}if(!neg||neg===8)continue;for(let q=0;q<8;q++)for(const b of[1,2,4])if(!(q&b)){const r=q|b;if((v[q]<0)!==(v[r]<0)){const t=v[q]/(v[q]-v[r]);x+=(q&1)+(b===1?t:0);y+=(q>>1&1)+(b===2?t:0);z+=(q>>2)+(b===4?t:0);c++}}
  let P=[lo[0]+(i+x/c)*h,lo[1]+(j+y/c)*h,lo[2]+(k+z/c)*h];for(let s=0;s<2;s++)P=S(P,U(grad(...P),clamp(d(...P),-h*.6,h*.6)));id[I(i,j,k)]=p.length;p.push(P)}
 const Q=(a,b,c,e,f)=>{if(a<0||b<0||c<0||e<0)return;const m=[0,1,2].map(q=>(p[a][q]+p[c][q])/2);if(keep&&!keep(m))return;f?idx.push(a,b,c,a,c,e):idx.push(a,c,b,a,e,c)};
 for(let k=1;k<n[2]-1;k++)for(let j=1;j<n[1]-1;j++)for(let i=1;i<n[0]-1;i++){const o=val[I(i,j,k)]<0;if(o!==(val[I(i+1,j,k)]<0))Q(id[I(i,j-1,k-1)],id[I(i,j,k-1)],id[I(i,j,k)],id[I(i,j-1,k)],o);if(o!==(val[I(i,j+1,k)]<0))Q(id[I(i-1,j,k-1)],id[I(i-1,j,k)],id[I(i,j,k)],id[I(i,j,k-1)],o);if(o!==(val[I(i,j,k+1)]<0))Q(id[I(i-1,j-1,k)],id[I(i,j-1,k)],id[I(i,j,k)],id[I(i-1,j,k)],o)}
 // 안 쓰는 점 빼기
 const map=new Int32Array(p.length).fill(-1),q=[];const ix=idx.map(a=>{if(map[a]<0){map[a]=q.length;q.push(p[a])}return map[a]});return{p:q,n:q.map(a=>grad(...a)),idx:ix}}
const box=(l,m)=>{const lo=[9e9,9e9,9e9],hi=[-9e9,-9e9,-9e9];for(const c of l)for(let k=0;k<3;k++){const r=Math.max(c[6],c[7])+m;lo[k]=Math.min(lo[k],c[k]-r,c[k]+c[3+k]-r);hi[k]=Math.max(hi[k],c[k]+r,c[k]+c[3+k]+r)}return[lo,hi]};
// ── 손 하나 ── 살 메시들과 손톱·손금. 좌표는 손 기준 cm
function build(pose,{h=.13}={}){const f=field(pose),skin=[],nails=[],lines=[];
 const BASE=hex('#fff0e7'),RED=hex('#f9b4a8'),tint=(l)=>q=>{let a=0;for(const[c,r,w]of l)a+=w*Math.exp(-dot(S(q,c),S(q,c))/(r*r));return V.lerp(BASE,RED,Math.min(.62,a))},wx=(l,m)=>{l.c=l.p.map(m);l.t=l.p.map(()=>[0,0]);return l};
 const spots=[];f.G.forEach((g,i)=>{spots.push([A(g.P[0],U(g.pad[0],-.8)),.75,.42],[A(g.P[1],U(g.pad[0],-.6)),.6,.42],[A(g.P[3],U(g.pad[2],.3)),.75,.55],[A(g.P[2],U(g.pad[1],-.5)),.4,.22])});spots.push([A(f.T.P[3],U(f.T.pad[2],.3)),.85,.5],[A(f.T.P[2],U(f.T.pad[1],-.6)),.6,.3],[[2.8,-2.0,1.6],1.5,.26],[[3.4,-1.6,-2.1],1.4,.26],[[6.9,-1.5,0],1.6,.2]);const C=tint(spots);
 {const [lo,hi]=box([...f.pal,cap(f.T.P[0],f.T.P[1],1.2,1.1),cap([1,-.5,-1.5],[5.4,-.5,-2.2],1.2,1),cap(f.G[0].P[0],V.lerp(f.G[0].P[0],f.G[0].P[1],.4),.8,.8),cap(f.G[3].P[0],V.lerp(f.G[3].P[0],f.G[3].P[1],.4),.8,.8),cap(U(f.fa,-8.4),U(f.fa,.2),1.9,1.6)],.35);skin.push(wx(mesh(f.palm,lo,hi,h,null),C))}
 for(const a of f.parts){const[lo,hi]=box(a.prims,.35);skin.push(wx(mesh(a.d,lo,hi,h,q=>a.own(...q)<.75),C));
  // 손톱: 끝마디 등에 얹은 판. 살 끝보다 조금만 나온다
  const g=a.g,k=2,d=g.dir[k],up=U(g.pad[k],-1),s=V.cross(d,up),L=V.len(S(g.P[3],g.P[2])),tb=a.name==='Thumb',nu=14,nv=12,p=[],idx=[];
  for(let j=0;j<=nv;j++)for(let i=0;i<=nu;i++){const u=i/nu*2-1,v=j/nv,w=(tb?62:58)*D*Math.pow(1-Math.pow(Math.abs(v*2-1),5),.42)*(.86+.14*v),t=lerp(tb?.45:.45,tb?1.17:1.19,v)-(v<.5?.0:.12*u*u),o=A(g.P[2],U(d,L*t)),r=A(U(up,Math.cos(u*w)),U(s,Math.sin(u*w)));let q=A(o,U(r,1.4));for(let c=0;c<14;c++){const e=a.own(...q);if(e<.012)break;q=S(q,U(r,e*.9));if(dot(S(q,o),r)<.1)break}p.push(A(q,U(r,.055+.02*v)))}
  for(let j=0;j<nv;j++)for(let i=0;i<nu;i++){const x=j*(nu+1)+i;idx.push(x,x+1,x+nu+2,x,x+nu+2,x+nu+1)}
  const m={p,idx};const c=p.reduce((q,x)=>A(q,x),[0,0,0]).map(x=>x/p.length),t=V.cross(S(p[idx[1]],p[idx[0]]),S(p[idx[2]],p[idx[0]]));const mid=Math.floor(nv/2)*(nu+1)+Math.floor(nu/2),nn=V.cross(S(p[mid+1],p[mid]),S(p[mid+nu+1],p[mid]));if(dot(nn,up)<0)for(let i=0;i<idx.length;i+=3){const x=idx[i+1];idx[i+1]=idx[i+2];idx[i+2]=x}m.n=p.map(q=>V.norm(A(U(up,1.2),U(V.norm(S(q,c)),.4))));m.t=p.map(()=>[0,0]);m.c=p.map((_,i)=>V.lerp(hex('#ffd8d2'),hex('#fff1ec'),sm((Math.floor(i/(nu+1))/nv-.78)/.12)));nails.push(m)}
 // 손금과 마디 주름: 손바닥 쪽에서 쏘아 붙인다
 const fall=(a,d,fld)=>{let q=a;for(let c=0;c<60;c++){const e=fld(...q);if(e<.01)return q;q=A(q,U(d,e*.8))}return null},line=(P,d,fld,r)=>{const q=P.map(a=>fall(a,d,fld)).filter(Boolean);if(q.length<3)return;const m=M.tube(q,t=>[r*Math.sin(Math.PI*clamp(t,.08,.92)),r*.6],{seg:24,n:6,color:'#d98f88'});m.t=m.p.map(()=>[0,0]);lines.push(m)},Y=[0,1,0];
 if(!pose.fist){line([[7.3,-6,2.6],[6.3,-6,1.6],[4.9,-6,.75],[3.2,-6,.35],[1.6,-6,.3]],Y,f.palm,.045);line([[7.2,-6,1.0],[6.7,-6,-.2],[6.35,-6,-1.5],[6.2,-6,-2.9]],Y,f.palm,.04)}
 f.parts.slice(0,4).forEach(a=>{for(const k of[1,2]){const g=a.g,b=V.norm(A(g.pad[k-1],g.pad[k])),s=V.cross(g.dir[k-1],g.pad[k-1]);if(V.len(S(g.P[k+1],g.P[k-1]))>3.0&&dot(g.dir[k-1],g.dir[k])>.8)line([-1,-.5,0,.5,1].map(u=>A(g.P[k],A(U(b,2),U(s,u*.34)))),U(b,-1),a.own,.032)}});
 return{skin,nails,lines,f}}
// ── 물건에 닿게 굽히기 ── obj(p): 물건까지 거리. 손끝 살이 닿고 어디도 뚫지 않는 각도를 한계 안에서 찾는다
function search(x,lim,cost){let b=x.slice(),c=cost(b);for(const st of[16,8,4,2,1])for(let it=0;it<14;it++){let g=false;for(let i=0;i<b.length;i++)for(const s of[1,-1]){const y=b.slice();y[i]=clamp(y[i]+s*st,...lim[i]);const e=cost(y);if(e<c-1e-7){b=y;c=e;g=true}}if(!g)break}return b}
function wrap(fi,obj,x0,{target=null,w=1}={}){const R=F[fi][4];return search(x0,[LIM.mcp,LIM.pip,LIM.dip],a=>{const g=finger(fi,a),P=g.P,tip=A(V.lerp(P[2],P[3],.7),U(g.pad[2],.1));let e=0;for(let k=0;k<3;k++)for(const t of[.25,.6,1]){const q=V.lerp(P[k],P[k+1],t),pen=lerp(R[k*2]||.6,R[Math.min(5,k*2+1)],t)-obj(...q);if(pen>0)e+=pen*pen*8}const c=obj(...tip)-R[5]*1.12;e+=w*c*c*3;if(target)e+=.4*dot(S(tip,target),S(tip,target));e+=2e-4*Math.pow(a[2]-a[1]*.66,2);a.forEach((v,i)=>e+=6e-5*Math.pow(v-x0[i],2));return e})}
function press(target,nrm,x0,obj,{k=1}={}){return search(x0,[LIM.tPalm,LIM.tRad,LIM.tRoll,LIM.tMp,LIM.tIp],a=>{const g=thumb(a),tip=A(V.lerp(g.P[2],g.P[3],.75),U(g.pad[2],.62)),d=S(tip,target);let e=k*dot(d,d)+.9*(1+dot(g.pad[2],nrm));if(obj)for(const[i,r]of[[1,.85],[2,.72]])for(const t of[.3,.7,1]){const pen=r-obj(...V.lerp(g.P[i],g.P[i+1],t));if(pen>0&&!(i===2&&t>.5))e+=pen*pen*3}a.forEach((v,i)=>e+=5e-5*Math.pow(v-x0[i],2));return e})}
// 손가락 각도가 한계를 넘었는지
function check(pose){const out=[];const t=(n,v,l)=>{if(v<l[0]-.5||v>l[1]+.5)out.push(`${n} ${Math.round(v)} (${l[0]}~${l[1]})`)};F.forEach(([n])=>['mcp','pip','dip'].forEach((k,i)=>t(n+' '+k,pose[n][i],LIM[k])));['tPalm','tRad','tRoll','tMp','tIp'].forEach((k,i)=>t(k,pose.thumb[i],LIM[k]));return out}
// ── 정해 둔 모양 ──
const POSES={
 flat:{Index:[0,3,2],Middle:[0,3,2],Ring:[0,3,2],Little:[0,4,3],spread:[3,0,-3,-6],thumb:[8,46,8,4,2]},
 relax:{Index:[18,24,12],Middle:[26,30,16],Ring:[32,34,18],Little:[36,34,18],thumb:[26,30,30,12,14]},
 fist:(()=>{const p={Index:[80,100,74],Middle:[84,100,74],Ring:[86,100,72],Little:[88,98,70],fist:1};const g=[0,1].map(f=>finger(f,p[F[f][0]])),t=A(V.lerp(V.lerp(g[0].P[1],g[0].P[2],.55),V.lerp(g[1].P[1],g[1].P[2],.5),.8),[0,-.72,0]);p.thumb=press(t,[0,-1,0],[40,18,60,30,35]);return p})()};
// 납작한 끈 쥐기: 끈은 손바닥 위를 비스듬히 지난다
{const ob=11*D,s=[Math.sin(ob),0,Math.cos(ob)],w=[Math.cos(ob),0,-Math.sin(ob)],c=[5.75,-1.80,0],obj=(x,y,z)=>{const q=S([x,y,z],c),a=Math.abs(dot(q,w))-1.45,b=Math.abs(q[1])-.20;return Math.hypot(Math.max(a,0),Math.max(b,0))+Math.min(Math.max(a,b),0)};
 const p={fist:1};F.forEach(([n],f)=>p[n]=wrap(f,obj,[[68,96,60],[72,98,62],[75,98,62],[78,94,60]][f],{w:.12}));const g=[0,1].map(f=>finger(f,p[F[f][0]])),t=A(V.lerp(V.lerp(g[0].P[1],g[0].P[2],.55),V.lerp(g[1].P[1],g[1].P[2],.5),.55),[0,-.72,0]);p.thumb=press(t,[0,-1,0],[42,20,60,28,30]);p.obj={c,s,w,n:[0,-1,0],hw:1.45,ht:.2};POSES.strap=p}
// 편지 들기: 네 손가락이 뒤를 받치고 엄지 살이 앞면을 누른다
{const n=V.norm([-.24,-.97,.02]),c=[9.2,-2.35,.6],obj=(x,y,z)=>Math.abs(dot(S([x,y,z],c),n))-.10,p={};F.forEach(([k],f)=>p[k]=wrap(f,(x,y,z)=>-dot(S([x,y,z],c),n)-.10,[[16,20,10],[18,20,10],[24,24,12],[30,30,16]][f]));const t0=A(c,[0,0,0]),t=A(t0,U(n,.10));p.thumb=press(t,n,[40,30,50,14,8],obj);const u=V.norm(S([1,0,.0],U(n,n[0])));p.obj={c,n,u,r:V.cross(u,n)};POSES.letter=p}
window.Hand={F,LIM,finger,thumb,field,build,wrap,press,check,POSES,CM:.0056};
})();
