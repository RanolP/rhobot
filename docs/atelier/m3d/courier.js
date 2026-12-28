// 우편배달부: 이어진 소체 위에 얼굴·머리카락·세일러·로퍼·가방을 입힌다. 단위 키=1, 앞 +Z, 캐릭터 왼쪽 +X
// turn으로 몇 관절만 다르게 준다(예: {head:[-5,-16,-8]})
function Courier(st,KS=4,turn0={}){
const {V,table,tube,ball,hex,lerp,sm,clamp}=M,{hit,shell,slab,patch,box,bar,stitch,merge,col,xf,rigid,put,canvas}=W,D=Math.PI/180,B=Body.build(),BI=Body.BI;
const tx=c=>st.tex(c);
const SK={sh:[.94,.77,.80],line:[.60,.32,.38],rim:.05,recv:1,soft:.02,th:.50},NAVY='#4b5379',TEAL='#3fa7b5',PIPE='#f4f6fc',CL={sh:[.655,.64,.74],line:[.12,.12,.21],rim:0,soft:.012},WH={sh:[.86,.87,.945],line:[.24,.25,.38],rim:0,soft:.012},LE={sh:[.60,.50,.55],line:[.20,.09,.13],rim:.16,soft:.05},BR={cast:0,sh:[.62,.48,.42],line:[.30,.17,.12],rim:.35,soft:.03,ow:.6},TE={sh:[.60,.68,.84],line:[.08,.25,.32],rim:.05};
// ── 자세 ── 오른다리에 무게, 왼손은 편지를 들고 오른손은 가방끈을 쥔다
let pose={move:[-.006,.012,0],hips:[0,0,-5],spine:[2,0,4],chest:[-4,3,5],upperChest:[0,2,2],neck:[6,0,-2],head:[-5,-3,-6],rightUpperLeg:[0,0,4],rightLowerLeg:[0,0,1],rightFoot:[0,0,0],leftUpperLeg:[-9,12,9],leftLowerLeg:[13,0,0],leftFoot:[-4,8,-4],leftShoulder:[0,0,4],rightShoulder:[0,-6,3],...turn0};
// 가방 자리: 끈이 몸을 앞뒤로 감으니 가방의 긴 쪽도 앞뒤로 놓이고, 등판이 골반 옆에 기댄다.
// 끈은 윗변을 몸 쪽 위로 당기고 무게는 아래로 당기니, 치마의 경사만큼만 기운 채 두 고리가 같은 높이에 온다
const YAW=74*D,LEAN=14*D,U=1/1860,BC=[-.133,.532,.012],n0=[-Math.sin(YAW),0,Math.cos(YAW)],bw=[Math.cos(YAW),0,Math.sin(YAW)],bn=V.add(V.mul(n0,Math.cos(LEAN)),[0,Math.sin(LEAN),0]),bu=V.add([0,Math.cos(LEAN),0],V.mul(n0,-Math.sin(LEAN))),up=h=>V.mul(bu,h),bg=(x,y,z)=>V.add(BC,V.add(V.mul(bw,x*U),V.add(up((80-y)*U),V.mul(bn,z*U)))),bl=q=>{const d=V.sub(q,BC);return[V.dot(d,bw)/U,80-V.dot(d,bu)/U,V.dot(d,bn)/U]};
const RF=bg(100,-10,2),RB=bg(-104,-10,-6),CM=Hand.CM,LOG=window.LOG=window.LOG||[];
// 끈이 지나는 평면: 왼쪽 어깨 위 한 점과 두 고리를 지난다. e1 어깨 쪽, e2 앞, e3 끈의 너비
const G0=Body.solve(pose),B0=(b,q)=>{const g=G0[BI[b]];return V.add(Body.mv(g.R,V.sub(q,Body.bones[BI[b]].p)),g.t)};
const SP=(()=>{const S=B0('upperChest',[.043,.803,-.012]),mid=V.lerp(RF,RB,.5),e1=V.norm(V.sub(S,mid)),fw=V.norm(V.sub(B0('upperChest',[0,.76,.05]),B0('upperChest',[0,.76,-.05]))),e2=V.norm(V.sub(fw,V.mul(e1,V.dot(fw,e1)))),e3=V.cross(e1,e2),C=V.lerp(B0('chest',[0,.70,.008]),S,.25);return{S,e1,e2,e3,c0:V.add(C,V.mul(e3,V.dot(V.sub(S,C),e3)))}})();
const torso={p:Body.skinPts(B.p,B.skin,G0),idx:B.faces.filter(f=>f.every(i=>Math.abs(B.p[i][0])<.072&&B.p[i][1]>.56&&B.p[i][1]<.8)).flatMap(f=>f.length===4?[f[0],f[1],f[2],f[0],f[2],f[3]]:f)};
const turn=(v,x,a)=>{const c=Math.cos(a*D),s=Math.sin(a*D);return V.add(V.add(V.mul(v,c),V.mul(V.cross(x,v),s)),V.mul(x,V.dot(x,v)*(1-c)))},hp=(s,q)=>[s*q[0],q[1],q[2]];
// 손에 든 물건의 두 축을 세상의 두 축에 맞춘 손 회전
const hold=(s,o,a,b,A,Bw,at)=>{const R=Body.map(hp(s,a),hp(s,b),A,Bw);return{R,wrist:V.sub(at,V.mul(Body.mv(R,hp(s,o.c)),CM)),f:Body.mv(R,[s,0,0]),n:Body.mv(R,[0,-1,0])}};
// 오른손: 끈의 어디를, 끈에 얼마나 비스듬히, 얼마나 돌려 쥘지를 팔이 고른다. 끈은 손가락 두께만큼 몸에서 뜬다
for(const[s,...a]of[[1,[.158,.768,.070],[.5,-1,-.35],[.12,1,.10],[-.25,0,1]],[-1,[-.062,.690,.094],[-1,-.7,-.2],[.86,.50,.12],[.05,.1,-1]]]){const g=Body.probe(pose,s,...a);LOG.push('옛 '+(s>0?'왼':'오른')+'팔 '+Object.entries(g).map(([k,v])=>k+Math.round(v))+' 넘음 ['+Body.over(g)+']')}
let GRIP,LET;const oS=Hand.POSES.strap.obj;
{const LIFT=.0165,at=a=>{const o=V.add(SP.c0,V.mul(SP.e1,a)),h=hit(torso,V.add(o,V.mul(SP.e2,-.0)),SP.e2);return V.add(h?h.p:V.add(o,V.mul(SP.e2,.06)),V.mul(SP.e2,.0085+LIFT))};
 const gen=([a,ob,tl])=>{const N=turn(SP.e2,SP.e1,tl),s=turn(SP.e1,N,ob);return{...hold(-1,oS,oS.s,oS.n,s,V.mul(N,-1),at(a)),cost:Math.pow(ob/22,2)+Math.pow(tl/30,2)}};
 const r=Body.reach(pose,-1,gen,[-.02,0,0],[[-.075,.045],[-22,22],[-35,35]],[.02,10,12]);pose=r.pose;GRIP={a:r.x[0],p:at(r.x[0])};LOG.push('오른팔 '+JSON.stringify(r.g,(k,v)=>typeof v==='number'?Math.round(v):v)+' 변수 '+r.x.map(x=>x.toFixed(2))+' 넘음 ['+r.over+']')}
// 왼손: 편지 앞면은 보는 사람 쪽, 윗변은 위. 기울기와 자리는 팔이 고른다
const oL=Hand.POSES.letter.obj;
{const gen=([x,y,z,yaw,pit,rol])=>{const N=turn(turn([0,0,1],[0,1,0],yaw),[1,0,0],pit),up0=V.norm(V.sub([0,1,0],V.mul(N,N[1])));return{...hold(1,oL,oL.u,oL.n,turn(up0,N,rol),N,[x,y,z]),cost:Math.pow((yaw+8)/22,2)+Math.pow((pit+12)/20,2)+Math.pow((rol+8)/22,2)+Math.pow((x-.175)/.03,2)+Math.pow((y-.815)/.03,2)+Math.pow((z-.115)/.04,2)}};
 const r=Body.reach(pose,1,gen,[.175,.815,.115,-8,-12,-8],[[.13,.24],[.74,.86],[.06,.18],[-45,40],[-50,15],[-50,45]],[.02,.02,.02,12,12,12]);pose=r.pose;LOG.push('왼팔 '+JSON.stringify(r.g,(k,v)=>typeof v==='number'?Math.round(v):v)+' 변수 '+r.x.map(x=>x.toFixed(2))+' 넘음 ['+r.over+']')}
const G=Body.solve(pose),BM=(b,q)=>{const g=G[BI[b]];return V.add(Body.mv(g.R,V.sub(q,Body.bones[BI[b]].p)),g.t)},BD=(b,d)=>Body.mv(G[BI[b]].R,d);
// rig는 내보낼 때 T포즈로 되돌릴 길이다(export.js). 자세를 잡은 뒤 빚은 부품(posed=false)은 붙는 뼈를 on으로 적는다
const rigged=o=>{st.ms[st.ms.length-1].rig=o},add=(m,mat,posed=true,on='hips')=>{const r=st.add(put(m,posed?G:null,KS),mat);rigged({...(m.rest||(posed&&m.skin?{p:m.p,skin:m.skin}:typeof on==='function'?{skin:m.p.map(on)}:{on})),sway:m.sway});return r};
// 흔들리는 뼈 사슬(내보낼 때만 쓴다). 이웃한 판이 서로 뚫지 않게 판마다 두지 않고 둘레에 고르게 세운 사슬을 함께 따른다.
// 웨이트 함수는 T포즈의 점 → [사슬, 마디(-1은 부모 뼈), 무게]. s는 사슬을 따라 잰 자리로 관절에서 정수다
const CHAINS=[],along=(c,s,w)=>{const n=CHAINS[c].pts.length-1,u=Math.max(-1,Math.min(n-1,s-.5)),k=Math.floor(u),f=u-k;return[[c,k,w*(1-f)],[c,Math.min(n-1,k+1),w*f]]};
const ring=(name,A,closed,ys,pt,loc,o)=>{const c0=CHAINS.length,N=A.length;A.forEach((a,i)=>CHAINS.push({name:name+i,pts:ys.map(y=>pt(a,y)),...o}));
 return q=>{const[a,y]=loc(q),st=A[1]-A[0];let x=(a-A[0])/st;if(!closed)x=clamp(x,0,N-1);const i=Math.floor(x),f=x-i,at=k=>c0+(closed?(k%N+N)%N:Math.min(N-1,k));let j=0;while(j<ys.length-2&&y<ys[j+1])j++;const s=j+(ys[j]-y)/(ys[j]-ys[j+1]);return[...along(at(i),s,1-f),...along(at(i+1),s,f)]}};
// 끈은 아래가 가방을, 위가 어깨를 따른다
const onStrap=q=>{const k=sm((q[1]-.56)/.18);return[[BI.hips,1-k],[BI.upperChest,k]]};
// ── 목둘레와 깃의 경계: 가슴 속 한 점에서 본 방위와 올려본각
const PV=[0,.770,-.008],EI=table([[0,-4],[14,12],[30,34],[60,48],[90,53],[130,50],[180,46]]),EO=table([[0,-15],[16,-19],[36,-16],[60,1],[80,19],[92,23],[108,18],[128,-4],[146,-19],[180,-22]]);
const dir=(a,e)=>[Math.sin(a*D)*Math.cos(e*D),Math.sin(e*D),Math.cos(a*D)*Math.cos(e*D)],ang=q=>{const d=V.sub(q,PV);return[Math.abs(Math.atan2(d[0],d[2]))/D,Math.atan2(d[1],Math.hypot(d[0],d[2]))/D]};
const open=(q,k)=>{const[a,e]=ang(q);return q[1]>.74&&Math.abs(q[0])<.065&&e>EI(a)[0]+k};
// ── 살: 옷에 덮이는 면은 뺀다
{const m=shell(B,c=>c[1]<.525&&c[1]>.262||open(c,-14),()=>0);col(m,'#fff0e7');add(m,SK)}
// ── 윗옷: 몸에서 뜬 껍질을 펴서 가슴 밑과 허리에 달라붙지 않게
const topM=shell(B,c=>Math.abs(c[0])<.318&&c[1]>.606&&!open(c,-3),q=>{const x=Math.abs(q[0]);return x>.075?lerp(.0045,.0105,sm((x-.10)/.2)):.0065+.0075*sm((.665-q[1])/.05)},5);
topM.t=topM.p.map(q=>[(q[0]+.36)/.72,(q[1]-.58)/.26]);
// 굽힌 팔꿈치는 웨이트만으로 각이 지니, 자세를 잡은 뒤 그 둘레만 펴서 천처럼 둥글린다(줄어드는 만큼 되밀어 부피를 지킨다)
const topP={...topM,p:Body.skinPts(topM.p,topM.skin,G),skin:null,N:null,rest:{p:topM.p,skin:topM.skin}};
{const nb=topM.p.map(()=>new Set());topM.faces.forEach(f=>f.forEach((a,i)=>{const b=f[(i+1)%f.length];nb[a].add(b);nb[b].add(a)}));const w=topM.p.map(q=>{const x=Math.abs(q[0]);return x>.09?Math.exp(-Math.pow((x-.205)/.042,4)):0});
 for(let it=0;it<24;it++){const k=it%2?-.42:.45;topP.p=topP.p.map((q,i)=>{if(w[i]<.02||nb[i].size<3)return q;let s=[0,0,0];nb[i].forEach(j=>s=V.add(s,topP.p[j]));return V.lerp(q,V.mul(s,1/nb[i].size),k*w[i])})}}
// 그늘은 몸통과, 소매 대신 매끈한 관 두 개가 떨군다. 천이 떨구면 접힌 틈마다 빛 조각이 남는다
add({...topP,faces:topM.faces.filter(f=>f.every(i=>Math.abs(topM.p[i][0])<.085))},{ghost:1},false);
for(const s of['left','right']){const j=b=>G[BI[s+b]].t,a=j('UpperArm'),e=j('LowerArm'),w=j('Hand');add(tube([a,V.lerp(a,e,.5),e,V.lerp(e,w,.5),V.lerp(e,w,.96)],t=>[lerp(.021,.025,t),lerp(.021,.025,t)],{seg:24,n:16}),{ghost:1},false)}
add(topP,{...CL,two:1,cast:0,map:tx(canvas(4096,2048,(c,w,h)=>{const X=x=>(x+.36)/.72*w,Y=y=>(1-(y-.58)/.26)*h,R=(x0,x1,y0,y1,s)=>{c.fillStyle=s;c.fillRect(X(x0),Y(y1),X(x1)-X(x0),Y(y0)-Y(y1))};c.fillStyle=NAVY;c.fillRect(0,0,w,h);
 // 밑단: 박음선과 두 줄
 R(-.1,.1,.6315,.6321,'#2b2f49');R(-.1,.1,.6245,.6268,PIPE);R(-.1,.1,.6205,.6228,TEAL);
 // 오른팔의 우편 완장
 R(-.180,-.146,.7,.84,TEAL);R(-.1775,-.1755,.7,.84,PIPE);R(-.1505,-.1485,.7,.84,PIPE);R(-.1806,-.1800,.7,.84,'#1c3f55');R(-.146,-.1454,.7,.84,'#1c3f55');
 // 완장의 봉투: 어깨 쪽이 위
 const e=(a)=>{c.beginPath();a.forEach(([x,y],i)=>c[i?'lineTo':'moveTo'](X(x),Y(y)))};c.strokeStyle=PIPE;c.lineWidth=9;c.lineJoin='round';e([[-.1695,.776],[-.1565,.776],[-.1565,.796],[-.1695,.796],[-.1695,.776]]);c.closePath();c.stroke();e([[-.1565,.776],[-.1640,.786],[-.1565,.796]]);c.stroke()}))});
// 가슴주머니
{const P=patch(topM,10,10,(u,v)=>[[lerp(.030,.056,u),lerp(.692+.004*Math.pow(Math.abs(u*2-1),3),.727,v),0],[0,0,1]],.0006,.0012);add(P,{...CL,ow:.6,map:tx(canvas(256,320,(c,w,h)=>{c.fillStyle=NAVY;c.fillRect(0,0,w,h);c.fillStyle=PIPE;c.fillRect(0,14,w,18);c.fillStyle=TEAL;c.fillRect(0,46,w,12);c.strokeStyle='#2f3555';c.lineWidth=4;c.strokeRect(18,70,w-36,h-90)}))})}
// ── 깃
{const aOf=u=>(u*360),fold=a=>Math.abs(((a+180)%360)-180),full=shell(B,c=>Math.abs(c[0])<.2&&c[1]>.70,()=>.0065,3);const m=patch(full,96,10,(u,v)=>{const a=aOf(u),k=fold(a);return[PV,dir(a,lerp(EI(k)[0],EO(k)[0],v))]},(u,v)=>.0062+.005*sm(v*3),.0024,{closed:true});
 add(m,{...WH,map:tx(canvas(8,1024,(c,w,h)=>{c.fillStyle='#fcfcff';c.fillRect(0,0,w,h);c.fillStyle=NAVY;c.fillRect(0,h*.10,w,h*.05);c.fillRect(0,h*.19,w,h*.028)}))});
 // 깃 사이의 앞가슴 천
 const dk=patch(full,20,6,(u,v)=>{const a=(u*2-1)*27,e=EI(Math.abs(a))[0];return[PV,dir(a,lerp(e-12,Math.max(21,e+2),v))]},.0012,.0012);add(dk,{...WH,map:tx(canvas(8,256,(c,w,h)=>{c.fillStyle='#fcfcff';c.fillRect(0,0,w,h);c.fillStyle=TEAL;c.fillRect(0,h*.14,w,h*.09)}))})}
// ── 소맷부리
for(const s of[1,-1]){const m=slab(28,5,(u,v)=>{const a=u*2*Math.PI,r=.0268+.0012*v;return[s*lerp(.298,.332,v),.786+Math.sin(a)*r,-.0155+Math.cos(a)*(r+.0022)]},(u,v)=>{const a=u*2*Math.PI,r=.0236+.0012*v;return[s*lerp(.298,.332,v),.786+Math.sin(a)*r,-.0155+Math.cos(a)*(r+.0022)]},{closed:true,skin:[[BI[(s>0?'left':'right')+'LowerArm'],1]]});add(m,{...WH,cast:0,map:tx(canvas(8,512,(c,w,h)=>{c.fillStyle='#fcfcff';c.fillRect(0,0,w,h);c.fillStyle=NAVY;c.fillRect(0,h*.70,w,h*.075);c.fillRect(0,h*.83,w,h*.045)}))})}
// ── 리본: 매듭에서 고리 둘이 부풀고 꼬리는 제 무게로 늘어진다
{const h=hit(topM,[0,.757,0],[0,0,1]),c=[0,.765,h.p[2]+.011],P=(x,y,z)=>V.add(c,[x,y,z]),L=[];
 for(const s of[1,-1]){L.push(tube([P(0,0,0),P(s*.013,.004,.004),P(s*.031,.004,.003),P(s*.046,-.001,-.005)],t=>[lerp(.0045,.0175,sm(t*1.5))*(t>.9?.93:1),t<.06?.003:.0075*Math.sin(Math.PI*clamp(.18+t*.72))],{up:[0,0,1],seg:18,n:16,pow:2.6,color:'#43b3bf'}));
  L.push(tube([P(s*.002,-.002,-.001),P(s*.009,-.022,.001),P(s*(s>0?.020:.013),-.046,-.002),P(s*(s>0?.024:.019),-.068,-.004)],t=>[lerp(.004,.0092,t),.0013],{up:[.15*s,0,1],seg:14,n:10,pow:3,color:'#3aa5b2'}));
  L.push(tube([P(s*.010,.001,.0105),P(s*.022,.002,.0112),P(s*.031,.001,.0095)],t=>[.0011*Math.sin(Math.PI*clamp(t+.05)),.0006],{up:[0,0,1],seg:8,n:6,color:'#25808d'}))}
 L.push(tube([P(0,.0085,0),P(0,0,.0035),P(0,-.0085,0)],t=>[.0068,.0062],{up:[0,0,1],seg:8,n:14,pow:3,color:'#5cc5cc'}));add(rigid(merge(L),'upperChest'),TE)}
// ── 두 손: 관절 각도에서 뽑은 살, 손톱, 손금
const HANDS={};for(const[s,P]of[[1,Hand.POSES.letter],[-1,Hand.POSES.strap]]){const m0=st.ms.length;HANDS[s]=()=>st.ms.slice(m0,HANDS[s].end);const S=s>0?'left':'right',Rh=G[BI[S+'Hand']].R,a=Body.mv(Body.mt(Rh),BD(S+'LowerArm',[s,0,0])),H=Hand.build({...P,fore:hp(s,a)},{h:.11}),wr=G[BI[S+'Hand']].t,fix=m=>{const o={...m,p:m.p.map(q=>V.mul(V.add(wr,V.mul(Body.mv(Rh,hp(s,q)),CM)),KS)),n:m.n.map(q=>Body.mv(Rh,hp(s,q)))};if(s<0){o.idx=m.idx.slice();for(let i=0;i<o.idx.length;i+=3){const t=o.idx[i+1];o.idx[i+1]=o.idx[i+2];o.idx[i+2]=t}}return o};
 H.skin.forEach(m=>st.add(fix(m),{...SK,cast:0}));H.nails.forEach(m=>st.add(fix(m),{...SK,ow:.4,recv:0,th:.3}));H.lines.forEach(m=>st.add(fix(m),{...SK,ow:0,recv:0,sh:[1,1,1]}));HANDS[s].end=st.ms.length;HANDS[s]().forEach(e=>e.rig={on:S+'Hand'})}
// ── 치마: 한쪽으로 누운 주름. 가방 등판에 닿은 자리는 눌린다
{const T=table([[.489,.121,-.080,.090],[.53,.111,-.071,.083],[.57,.0975,-.061,.0755],[.60,.0835,-.049,.0705],[.63,.069,-.031,.068],[.655,.0615,-.022,.066]]),NP=18,ny=16,pts=[0,.30,.62,.90,1.0],R=[],R0=[];for(let j=0;j<=ny;j++){const y=lerp(.489,.652,j/ny),[rx,b,f]=T(y),am=lerp(.0110,.0014,Math.pow(j/ny,.7));R.push(Array.from({length:NP*pts.length},(_,i)=>{const k=Math.floor(i/pts.length),q=pts[i%pts.length],a=(k+Math.min(q,.94)+(q===1?.0:0))/NP*2*Math.PI,o=q===1?-am*.35:am*(q-.35),s=Math.sin(a),c=Math.cos(a);return[s*(rx+o),y+.004*Math.sin(a*3+.6)*(1-j/ny),(f+b)/2+c*((f-b)/2+o)]}));R0.push(Array.from({length:48},(_,i)=>{const a=i/48*2*Math.PI;return[Math.sin(a)*(rx-.002),y,(f+b)/2+Math.cos(a)*((f-b)/2-.002)]}))}
 const hem=ring('Skirt',Array.from({length:18},(_,i)=>i*20),true,[.612,.570,.530,.489],(a,y)=>{const[r,b,f]=T(y);return[Math.sin(a*D)*r,y,(f+b)/2+Math.cos(a*D)*(f-b)/2]},q=>{const[r,b,f]=T(q[1]);return[(Math.atan2(q[0]/r,(q[2]-(f+b)/2)/((f-b)/2))/D+360)%360,q[1]]},{parent:'hips',hit:['legs'],radius:.007,stiffness:2.2,gravity:.5,drag:.45/* 가벼우면 돌 때 뒤집힌다 */});
 // 허벅지에 지는 그늘은 주름 없는 원뿔이 대신 떨군다. 주름이 떨구면 그늘 가장자리가 톱니가 된다
 {const g=M.loft(R0,{cap:[false,false]});g.skin=g.p.map(q=>{const l=.55*sm((.60-q[1])/.12),k=sm(q[0]/.05+.5);return[[BI.hips,1-l],[BI.leftUpperLeg,l*k],[BI.rightUpperLeg,l*(1-k)]]});add(g,{ghost:1})}
 const m=M.loft(R,{cap:[false,false]});m.t=m.p.map((q,i)=>[Math.min(pts[i%pts.length],.94),(q[1]-.480)/.18]);m.skin=m.p.map(q=>{const l=.55*sm((.60-q[1])/.12),k=sm(q[0]/.05+.5);return[[BI.hips,1-l],[BI.leftUpperLeg,l*k],[BI.rightUpperLeg,l*(1-k)]]});
 const press=(m,lim)=>{m.p=Body.skinPts(m.p,m.skin,G).map(q=>{const[x,y,z]=bl(q),in_=sm((118-Math.abs(x))/28)*sm((y+30)/30)*sm((200-y)/40);if(z>lim&&in_>0){return V.add(q,V.mul(bn,(lim-z)*U*in_))}return q});m.rest={skin:m.skin};m.sway=hem;m.skin=null;m.N=null};press(m,-40);
 // 안감: 비스듬히 볼 때 먼 쪽 주름의 안면이 조각조각 비치는 것을 한 면으로 덮는다
 {const g=col(M.loft(R0.map((r,j)=>r.map(([x,y,z],i)=>{const a=i/48*2*Math.PI;return[x-Math.sin(a)*.0022,y-.001*(j===0)+.004*Math.sin(a*3+.6)*(1-j/ny),z-Math.cos(a)*.0022]})),{cap:[false,false]}),'#cfd2ea');g.skin=g.p.map(q=>{const l=.55*sm((.60-q[1])/.12),k=sm(q[0]/.05+.5);return[[BI.hips,1-l],[BI.leftUpperLeg,l*k],[BI.rightUpperLeg,l*(1-k)]]});press(g,-46);add(g,{...WH,two:1,cast:0,recv:0,ow:0,sh:[1,1,1]},false)}
 add(m,{...WH,two:1,lined:1,cast:0,map:tx(canvas(256,2048,(c,w,h)=>{c.fillStyle='#fcfcff';c.fillRect(0,0,w,h);const Y=v=>h*(1-(v-.480)/.18),b=(a,z,s)=>{c.fillStyle=s;c.fillRect(0,Y(z),w,Y(a)-Y(z))};b(.5085,.5120,NAVY);b(.5015,.5050,NAVY);b(.4960,.4976,TEAL);
 // 앞 주름이 다음 판에 떨군 그늘: 허리에서 0, 밑단으로 갈수록 넓다
 c.globalCompositeOperation='multiply';c.fillStyle='#d9dbee';c.beginPath();c.moveTo(0,h*.12);c.lineTo(w*.26,h);c.lineTo(0,h);c.fill()}))},false)}
// ── 양말. 신발 속에 드는 면은 뺀다
const TS=table([[-.0590,.0405,.0590,.0330,2.2],[-.0560,.0360,.0635,.0420,2.6],[-.045,.0318,.0677,.0430,3.2],[-.030,.0308,.0688,.0380,3.6],[-.012,.0300,.0695,.0350,3.6],[.004,.0290,.0705,.0385,3.2],[.016,.0282,.0716,.0455,2.6],[.030,.0268,.0736,.0425,2.4],[.050,.0256,.0750,.0335,2.4],[.070,.0266,.0740,.0265,2.4],[.084,.0302,.0704,.0215,2.4],[.093,.0352,.0650,.0160,2.3],[.0985,.0425,.0570,.0090,2.2]]);
{const m=shell(B,c=>c[1]<.283&&c[1]>.031&&(c[2]<.040||c[1]>.05),q=>.0022,0,q=>[Math.abs(Math.atan2(Math.abs(q[0])-.0495,q[2]+.008))/Math.PI,q[1]/.3]);m.p=m.p.map(([x,y,z])=>{y=lerp(y,Math.min(y,TS(z)[2]-.004),sm((z-.010)/.008)*sm((.070-y)/.014));const k=sm((.060-y)/.022),c=Math.sign(x)*.0495;return[c+(x-c)*(1-.26*k),y,z<-.02?z+.005*k:z]});m.N=null;add(m,{...CL,two:1,map:tx(canvas(1024,2048,(c,w,h)=>{c.fillStyle=NAVY;c.fillRect(0,0,w,h);c.fillStyle='#3a4166';for(let i=0;i<19;i++)c.fillRect(w*(.05+i*.05),h*(1-.281/.3),5,h*.0142/.3);const b=(a,z,s)=>{c.fillStyle=s;c.fillRect(0,h*(1-z/.3),w,h*(z-a)/.3)};b(.2655,.2663,'#2b2f49');b(.2580,.2612,PIPE);b(.2520,.2552,TEAL)}))})}
// ── 로퍼: 몸판, 신발목 테, 덮개, 가로 띠, 웰트와 밑창, 굽
for(const s of[1,-1]){const S=s>0?'left':'right',CX=.0495,fs=q=>{const t=sm((q[2]-.035)/.02);return[[BI[S+'Foot'],1-t],[BI[S+'Toes'],t]]},sk=m=>{m.skin=m.p.map(fs);return m};
 // z, 안쪽 x, 바깥 x, 윗면 높이, 각짐
 const T=TS;
 const ring=(z,grow=0,y0=.0005,hh=null)=>{const[xi,xo,h,pw]=T(z),n=36,H=hh??h;return Array.from({length:n},(_,k)=>{const a=k/n*2*Math.PI,c=Math.cos(a),y=Math.sin(a),e=2/pw,X=Math.sign(c)*Math.pow(Math.abs(c),e),Y=Math.sign(y)*Math.pow(Math.abs(y),y>0?e:.45);return[s*((xi+xo)/2+X*((xo-xi)/2+grow)*(1-.10*Math.max(0,Y))),(y0+H)/2+Y*(H-y0)/2,z]})};
 const zs=Array.from({length:44},(_,i)=>lerp(-.0590,.0985,Math.pow(i/43,1)));const up=M.loft(zs.map(z=>ring(z)),{});W.orient(up);
 const LC=q=>{const k=sm((q[1]-.004)/.03);return V.lerp(hex('#4a3534'),hex('#664940'),k)};sk(up);col(up,LC);const parts=[up];
 // 바닥에서 쏘는 광선으로 윗면에 덧댄다
 const O=[s*CX,.004,0],dn=(x,z)=>[[s*(CX+x),.002,z],[0,1,0]];
 const AP=table([[-.004,.0165],[.012,.0175],[.034,.0168],[.054,.0158],[.068,.0138],[.077,.0100],[.0825,.0035]]);
 const apron=patch(up,24,14,(u,v)=>{const z=lerp(.0135,.0823,u);return dn((v*2-1)*AP(z)[0]+.0006,z)},(u,v)=>.0002,.0022,{far:true});col(apron,q=>V.lerp(hex('#644740'),hex('#75544a'),sm((q[1]-.02)/.02)));parts.push(sk(apron));
 // 가로 띠와 칼집. 양 끝은 솔기에 물려 밑창으로 내려간다
 const sr=(u,z)=>{const a=lerp(8,172,u)*D;return[[s*CX,.006,z],[-s*Math.cos(a)*1,Math.sin(a),0]]};
 const strap=patch(up,30,6,(u,v)=>{const m=Math.abs(u-.5)*2;return sr(u,lerp(.0205-.004*m,.0375+.004*m*m,v))},()=>.0022,.0021);col(strap,'#6b4c43');parts.push(sk(strap));
 const slot=patch(strap,12,4,(u,v)=>{const x=lerp(-.0095,.0095,u),w=.0026*Math.sqrt(Math.max(.02,1-Math.pow(u*2-1,2)));return[[s*CX+x,.006,.0295+(v*2-1)*w],[0,1,0]]},.0001,.0005,{far:true});col(slot,'#2e131c');parts.push(sk(slot));
 // 신발목 테: 벌어진 입구를 감싼 말린 가죽
 {const rim=[];for(let i=0;i<=40;i++){const a=i/40*2*Math.PI,z=lerp(-.0545,.0095,(1-Math.cos(a))/2),[xi,xo,h]=T(z),x=(xi+xo)/2+Math.sin(a)*Math.min((xo-xi)/2*.80,.0162);rim.push([s*x,h+.0004,z])}
  const m=tube(rim,()=>[.0015,.0015],{seg:60,n:8,color:'#75544a'});parts.push(sk(m));
  const fl=slab(28,1,(u,v)=>{const a=u*2*Math.PI,z=lerp(-.0545,.0095,(1-Math.cos(a))/2),[xi,xo,h]=T(z),k=v;return[s*lerp((xi+xo)/2,(xi+xo)/2+Math.sin(a)*.0155,k),h+.0008,lerp(-.022,z,k)]},(u,v)=>{const a=u*2*Math.PI,z=lerp(-.0545,.0095,(1-Math.cos(a))/2),[xi,xo,h]=T(z);return[s*lerp((xi+xo)/2,(xi+xo)/2+Math.sin(a)*.0155,v),h-.002,lerp(-.022,z,v)]},{closed:true});parts.push(col(sk(fl),'#4a2229'))}
 // 뒤축 솔기
 add(merge(parts),{...LE,rim:.05,ow:.8});
 // 웰트(땀이 보이는 테), 밑창, 굽
 const out=[];const plate=(z0,z1,g,yt,yb,c,n=54)=>{const R=[],o=zz=>{const[xi,xo]=T(zz);return[xi-g,xo+g]};const N=n,P=[];for(let i=0;i<=N;i++){const z=lerp(z0,z1,1-Math.pow(1-i/N,1.8)),[a,b]=o(clamp(z,-.0588,.0984)),e=z1<0?1:Math.min(1,Math.sqrt(Math.max(0,1-Math.pow(clamp((z-(z1-.004))/.004),2)))+.05);P.push([z,(a+b)/2-(b-a)/2*e,(a+b)/2+(b-a)/2*e])}
   const m=slab(N,4,(u,v)=>{const q=P[Math.round(u*N)];return[s*lerp(q[1],q[2],v),yt(q[0]),q[0]]},(u,v)=>{const q=P[Math.round(u*N)];return[s*lerp(q[1],q[2],v),yb(q[0]),q[0]]});out.push(col(sk(m),c))};
 const spring=z=>.0035*sm((z-.065)/.035);
 plate(-.0600,.1000,.0026,z=>.0030+spring(z),z=>-.0010+spring(z),'#4a3534');plate(-.0600,.0995,.0020,z=>-.0010+spring(z),z=>-.0050-.0065*sm((z-.018)/.016)*(1-sm((z-.075)/.025)*.5)+spring(z)*.4,'#43262f');plate(-.0600,-.0130,.0016,()=>-.0045,()=>-.0120,'#2c1820',10);
 add(merge(out),{...LE,rim:0,ow:.7})}
// ── 끈: 몸통을 감는 평면 단면의 볼록 껍질을 지난다(팽팽한 끈은 오목한 곳에 붙지 않는다)
const dull=m=>{m.c=m.c.map(c=>{const g=.3*c[0]+.59*c[1]+.11*c[2];return c.map(x=>lerp(g,x,.66)*.96)});return m};
let strapFront;
{const tp={p:Body.skinPts(topM.p,topM.skin,G),faces:topM.faces.filter(f=>f.every(i=>Math.abs(topM.p[i][0])<.072))};tp.idx=tp.faces.flatMap(f=>f.length===4?[f[0],f[1],f[2],f[0],f[2],f[3]]:f);
 const{e1,e2,e3,c0}=SP;
 const to=q=>{const d=V.sub(q,c0);return[V.dot(d,e1),V.dot(d,e2),V.dot(d,e3)]},pts=[];for(let i=0;i<120;i++){const a=i/120*2*Math.PI,h=hit(tp,c0,V.add(V.mul(e1,Math.cos(a)),V.mul(e2,Math.sin(a))));if(h){const q=to(h.p),l=Math.hypot(q[0],q[1]);pts.push([q[0]*(1+.0012/l),q[1]*(1+.0012/l),0])}}
 // 쥔 자리에서는 손이 끈을 몸에서 들어 올린다
 for(const k of[-.022,0,.022]){const q=to(V.add(GRIP.p,V.mul(e1,k)));pts.push([q[0],q[1],0])}
 pts.push([...to(RF),'f'],[...to(RB),'b']);const P=[...pts].sort((a,b)=>a[0]-b[0]||a[1]-b[1]),cr=(o,a,b)=>(a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]),half=l=>{const h=[];for(const q of l){while(h.length>1&&cr(h[h.length-2],h[h.length-1],q)<=0)h.pop();h.push(q)}h.pop();return h};
 let H=[...half(P),...half([...P].reverse())];let i0=H.findIndex(q=>q[3]==='f');H=[...H.slice(i0),...H.slice(0,i0)];const ib=H.findIndex(q=>q[3]==='b');let path=H.slice(0,ib+1);if(Math.max(...path.map(q=>q[0]))<.03)path=[H[0],...H.slice(ib).reverse()];
 // 길이로 고르게 다시 나눈다. 고리로 가는 곧은 구간에서만 평면을 벗어난다
 const L=[0];for(let i=1;i<path.length;i++)L.push(L[i-1]+Math.hypot(path[i][0]-path[i-1][0],path[i][1]-path[i-1][1]));const tot=L[L.length-1],at=s=>{let i=0;while(i<L.length-2&&s>L[i+1])i++;const t=clamp((s-L[i])/(L[i+1]-L[i]));return[0,1,2].map(k=>lerp(path[i][k],path[i+1][k],t))};
 const N=110,Q=Array.from({length:N+1},(_,i)=>at(i/N*tot));for(let it=0;it<3;it++)for(let i=1;i<N;i++)Q[i]=[0,1,2].map(k=>(Q[i-1][k]+Q[i][k]*2+Q[i+1][k])/4);
 const w3=q=>V.add(c0,V.add(V.mul(e1,q[0]),V.add(V.mul(e2,q[1]),V.mul(e3,q[2])))),fr=Q.map((q,i)=>{const a=w3(Q[Math.max(0,i-1)]),b=w3(Q[Math.min(N,i+1)]),d=V.norm(V.sub(b,a)),o=w3([q[0]*1.02+1e-5,q[1]*1.02,q[2]]);let n=V.norm(V.cross(d,e3));if(V.dot(n,V.sub(w3(q),c0))<0)n=V.mul(n,-1);return{p:w3(q),n,w:V.norm(V.cross(d,n)),d}});
 // 끝은 가방 옆면을 보게 비틀린다
 const mk=(i0,i1,hw,a,b)=>slab(i1-i0,2,(u,v)=>{const f=fr[Math.round(i0+u*(i1-i0))];return V.add(f.p,V.add(V.mul(f.w,(v*2-1)*hw),V.mul(f.n,b)))},(u,v)=>{const f=fr[Math.round(i0+u*(i1-i0))];return V.add(f.p,V.add(V.mul(f.w,(v*2-1)*hw),V.mul(f.n,a)))});
 const HW=.0085,parts=[col(mk(0,N,HW,0,.0024),'#b5704f')];for(const s of[1,-1])parts.push(col(stitch(fr.map(f=>V.add(f.p,V.add(V.mul(f.w,s*HW*.78),V.mul(f.n,.0025)))),q=>{let b=fr[0],m=9;fr.forEach(f=>{const d=V.len(V.sub(f.p,q));if(d<m){m=d;b=f}});return b.n},{on:.0030,gap:.0020}),'#edc49a'));
 parts.push(col(mk(8,22,HW*.92,.0024,.0046),'#d0905f'),col(mk(13,14,HW*1.12,.0040,.0062),'#96543f'));
 add(dull(merge(parts)),{...LE,cast:0},false,onStrap);const g=[];const f=fr[22],X=(x,y,z=.0052)=>V.add(f.p,V.add(V.mul(f.w,x),V.add(V.mul(f.d,y),V.mul(f.n,z))));g.push(bar(X(-.0108,-.006),X(-.0108,.006),.0011,f.n),bar(X(.0108,-.006),X(.0108,.006),.0011,f.n),bar(X(-.0108,-.006),X(.0108,-.006),.0011,f.n),bar(X(-.0108,.006),X(.0108,.006),.0011,f.n),bar(X(0,.006,.0060),X(0,-.0068,.0060),.0008,f.n));
 add(col(merge(g),'#d9ab5e'),BR,false,onStrap);const hl=[];for(const i of[10,16,18,20]){const f=fr[i];hl.push(box(V.add(f.p,V.mul(f.n,.0047)),V.mul(f.w,.0011),V.mul(f.d,.0011),V.mul(f.n,.0002)))}add(col(merge(hl),'#3a1c26'),{...LE,ow:0,cast:0},false,onStrap);strapFront=fr}
// ── 가방 ── 안쪽 자리는 2D에서 잡은 배치(가로 ±92, 세로 0~160)를 그대로 쓴다
{const lea=[],br=[],bs=(x,y,z)=>bg(x,y,z);
 // 몸통: 옆 무가 안으로 접히고 무게로 바닥이 처지며 앞이 부푼다
 const R=[];for(let j=0;j<=22;j++){const t=j/22,y=lerp(2,161,t),e=Math.sqrt(Math.max(0,1-Math.pow(clamp((t-.90)/.10),2))),w=(90+6*Math.sin(t*Math.PI*.85))*lerp(.90,1,e),d=(27+9*Math.sin(Math.PI*clamp(t*.62+.12)))*lerp(.62,1,e);R.push(Array.from({length:48},(_,i)=>{const a=i/48*2*Math.PI,c=Math.cos(a),s=Math.sin(a),k=2/7;let X=Math.sign(c)*Math.pow(Math.abs(c),k)*w,Z=Math.sign(s)*Math.pow(Math.abs(s),k)*d;if(Math.abs(X)>w*.93)X-=Math.sign(X)*11*Math.exp(-Math.pow(Z/9,2))*(1-t*.55);if(Z>0)Z+=4*Math.sin(Math.PI*t)*Math.cos(X/w*1.4);return[X,y+(2.5*Math.cos(X/w*1.5)*sm((t-.6)/.4)),Z]}))}
 const body=M.loft(R.map(r=>r.map(q=>bs(...q))),{});W.orient(body);lea.push(col(body,(q)=>{const l=bl(q);return V.lerp(hex(Math.abs(l[0])>88?'#6d3a36':'#a6644a'),hex('#8a4b3c'),sm((l[1]-90)/70))}));
 const fz=t=>27+9*Math.sin(Math.PI*clamp(t/160*.62+.12))+4*Math.sin(Math.PI*clamp(t/160));
 // 덮개: 등판에서 넘어와 앞으로 덮인다
 const FP=[[-30,16],[-31,3],[-24,-5],[0,-9],[22,-6],[33,3],[36,18],[41,50],[43,78],[42.5,104]],fc=(v)=>M.cr(FP,v),flap=(o)=>(u,v)=>{const x=(u*2-1),[z,y]=fc(v),a=fc(Math.max(0,v-.02)),b=fc(Math.min(1,v+.02));let n=V.norm([0,-(b[0]-a[0]),(b[1]-a[1])].map(q=>q));const c=sm((v-.80)/.2)*Math.pow(Math.abs(x),7)*13,X=x*(97+3.5*Math.sin(Math.PI*v));return bs(X*(1-.0*c),y-c+n[1]*o,z+n[2]*o)};
 const fl=slab(30,30,flap(4.6),flap(.4));lea.push(col(fl,q=>{const l=bl(q);return V.lerp(hex('#d1926b'),hex('#ad6a4b'),sm((l[1]-2)/70))}));
 const onF=(x,y,o)=>{let v=.5;for(let k=0,a=.45,b=1;k<18;k++){v=(a+b)/2;fc(v)[1]<y?a=v:b=v}return bs(x,y,fc(v)[0]+o)},nn=()=>bn;
 const line=(P,o,f=onF)=>K.spl(P,8).map(([x,y])=>f(x,y,o));lea.push(col(stitch(line([[-88,8],[-91,48],[-89,76],[-80,87],[-60,91],[0,95],[60,91],[80,87],[89,76],[91,48],[88,8]],4.9),nn),'#f0cda4'));
 // 닳은 가장자리
 lea.push(tube(line([[-95,60],[-94,84],[-82,95],[-60,100],[0,104],[60,100],[82,95],[94,84],[95,60]],2.6),()=>[.0011,.0011],{seg:70,n:6,color:'#e3b18a'}));
 // 앞주머니 솔기
 const onB=(x,y,o)=>{const h=hit(body,bs(x,y,0),bn);return h?V.add(h.p,V.mul(bn,o*U)):bs(x,y,40)};lea.push(tube(line([[-76,112],[-75,134],[-62,146],[0,149],[62,146],[75,134],[76,112]],.4,onB),()=>[.0010,.0010],{seg:60,n:6,color:'#6d3a36'}),col(stitch(line([[-71,112],[-70,131],[-59,141],[0,144],[59,141],[70,131],[71,112]],.9,onB),nn),'#e6b98d'));
 // 잠금 띠와 버클
 for(const x of[-54,54]){const zt=y=>y<100?null:0,at=(y,o)=>y<102?onF(0,y,o):onB(0,y,o+lerp(4,1.5,sm((y-104)/20))),L=q=>bl(q)[2];const s=(o)=>(u,v)=>{const y=lerp(18,138,v),e=v>.93?1-.75*sm((v-.93)/.07):v<.05?.6+.4*v/.05:1;return bs(x+(u*2-1)*11*e,y,L(at(y,o)))};
  lea.push(col(slab(4,34,s(8.6),s(4.2)),'#d69a72'));const z=y=>L(at(y,9.2));for(const d of[1,-1])lea.push(col(stitch(Array.from({length:20},(_,i)=>{const y=lerp(27,84,i/19);return bs(x+d*7.6,y,z(y))}),nn,{on:.0020,gap:.0016}),'#f3d3ac'));
  const Y=101,zz=z(Y)+2,bx=(a,b)=>bs(x+a,Y+b,zz);br.push(bar(bx(-15,-10),bx(15,-10),.0013,bn),bar(bx(-15,10),bx(15,10),.0013,bn),bar(bx(-15,-10),bx(-15,10),.0013,bn),bar(bx(15,-10),bx(15,10),.0013,bn),bar(bs(x,Y-10,zz+1),bs(x,Y+12,zz+2),.0009,bn));
  lea.push(col(box(bs(x,116,z(116)),V.mul(bw,14*U),up(3.4*U),V.mul(bn,2*U)),'#96543f'));for(const y of[62,76,126])lea.push(col(box(bs(x,y,z(y)-.2),V.mul(bw,2*U),up(2.3*U),V.mul(bn,.5*U)),'#3a1c26'));br.push(ball(bs(x,33,z(33)),[3.6*U,3.6*U,3.6*U],{n:10,color:'#fff'}))}
 // 명판: 봉투 새김
 {const c=onF(0,48,5),n=28,R=[[0,24,18],[2.6,24,18],[3.6,21.5,15.5]].map(([o,a,b])=>Array.from({length:n},(_,i)=>{const q=i/n*2*Math.PI;return V.add(c,V.add(V.mul(bw,Math.cos(q)*a*U),V.add(up(Math.sin(q)*b*U),V.mul(bn,o*U))))}));const m=M.loft(R,{});W.orient(m);br.push(m);const e=(x,y)=>V.add(c,V.add(V.mul(bw,x*U),V.add(up(-y*U),V.mul(bn,3.9*U)))),eg=[[-11,-7,11,-7],[11,-7,11,7],[11,7,-11,7],[-11,7,-11,-7],[-11,-7,0,2],[0,2,11,-7]].map(([a,b,d,f])=>bar(e(a,b),e(d,f),.00042,bn));add(col(merge(eg),'#6d4526'),{...BR,ow:0},false)}
 // 손잡이는 제 무게로 뒤로 눕는다
 lea.push(tube([bs(-36,-8,2),bs(-33,-24,-3),bs(-14,-33,-9),bs(14,-33,-9),bs(33,-24,-3),bs(36,-8,2)],()=>[.0026,.0021],{seg:36,n:10,color:'#b5704f'}));br.push(ball(bs(-36,-9,6),[3.5*U,3.5*U,3.5*U],{n:10}),ball(bs(36,-9,6),[3.5*U,3.5*U,3.5*U],{n:10}));
 // 양옆 고리: 끈이 당기는 쪽으로 선다
 for(const[s,q,fr]of[[1,RF,strapFront[3]],[-1,RB,strapFront[strapFront.length-4]]]){const a=bs(s*96,6,s>0?2:-6),d=V.norm(V.sub(fr.p,a)),w=V.norm(V.cross(d,V.norm(V.cross(d,fr.w)))),P=(x,y)=>V.add(a,V.add(V.mul(w,x*U),V.mul(d,y*U)));br.push(tube([P(-15,0),P(-14,14),P(0,24),P(14,14),P(15,0)],()=>[.0012,.0012],{seg:20,n:8}),bar(P(-15,0),P(15,0),.0011,bn));lea.push(col(box(bs(s*96,20,s>0?2:-6),V.mul(bw,3.4*U),up(18*U),V.mul(bn,9*U)),'#b5704f'));br.push(ball(bs(s*99.5,28,s>0?2:-6),[3*U,3*U,3*U],{n:8}))}
 // 다리에 지는 가방 그늘은 매끈한 대역이 떨군다. 가방이 떨구면 모서리와 덮개가 계단으로 찍힌다
 add(box(bg(6,84,-34),V.mul(bw,96*U),up(60*U),V.mul(bn,62*U)),{ghost:1},false);
 add(dull(merge(lea)),{...LE,cast:0},false);add(col(merge(br),'#dcae62'),BR,false);
 // 꼬리표는 수직으로 늘어진다
 const tg=bs(108,64,14),m=box(tg,V.mul(bw,15*U),[0,27*U,0],V.mul(bn,1.2*U));add(m,{...WH,cast:0,map:tx(canvas(128,230,(c,w,h)=>{c.fillStyle='#fbfcff';c.fillRect(0,0,w,h);for(let i=0;i<7;i++){c.fillStyle=i%2?'#e2606c':'#4a78c8';c.fillRect(4+i*18,h-30,12,18)}c.fillStyle='#8f9cc0';[90,115,140].forEach((y,i)=>c.fillRect(22,y,[70,80,46][i],6));c.fillStyle='#8d5f3a';c.beginPath();c.arc(64,34,13,0,7);c.fill()}))},false);add(col(bar(bs(104,2,8),bs(108,40,14),.0004),'#3a1c26'),{...LE,ow:0},false)}
// ── 편지: 왼손 엄지와 검지 사이
{const H=d=>Body.mv(G[BI.leftHand].R,d),r=H(oL.r),n=H(oL.n),u=H(oL.u),c=V.add(G[BI.leftHand].t,V.mul(H(oL.c),CM)),m=box(V.add(c,V.add(V.mul(u,.031-.013),V.mul(r,.006))),V.mul(r,.048),V.mul(u,.031),V.mul(n,.0006));
 LET=add(m,{...WH,map:tx(canvas(960,620,(c,w,h)=>{c.fillStyle='#fdfdff';c.fillRect(0,0,w,h);for(let i=0;i<24;i++){c.fillStyle=i%2?'#e2606c':'#4a78c8';for(const y of[0,h-30]){c.beginPath();const x=i*42;c.moveTo(x+14,y);c.lineTo(x+38,y);c.lineTo(x+24,y+30);c.lineTo(x,y+30);c.fill()}}c.fillStyle='#8f9cc0';c.fillRect(300,330,360,9);c.fillRect(300,390,280,9);c.fillStyle='#3fb0bd';c.fillRect(780,70,110,140);c.fillStyle='#fff';c.beginPath();c.arc(835,140,26,0,7);c.fill();c.strokeStyle='#5a6da0';c.lineWidth=8;c.beginPath();c.arc(700,150,60,0,7);c.stroke();c.beginPath();c.arc(700,150,42,0,7);c.stroke()}))},false,'leftHand');LET=st.ms[st.ms.length-1]}
// ── 머리 ── 머리 단위(턱 -.455, 정수리 .515)를 키 단위로
// 눈 위쪽 머리통을 눌러 폭과 높이를 비슷하게 맞춘다
// 표정: 눈썹 세 점(안쪽부터), 눈(없으면 웃느라 감음), 입. 얼굴 그림만 갈아 끼운다
let faceMat,browMat;const FT={};function setFace(e){const t=FT[e]=FT[e]||[tx(faceTex(e)),tx(browTex(e))];faceMat.map=t[0];browMat.map=t[1]}
const MO=(c,dot,top,rest,{tongue,fang,teeth}={})=>{const{ink,shape,fill,path}=K,m=shape(top,rest),line='#8c3f56';fill(c,m,'#b04a60');c.save();c.clip(path(m));if(tongue)dot(...tongue,'#f59a98');if(teeth){c.fillStyle='#fffdfb';c.fillRect(-40,80,80,teeth-80)}if(fang){const[x,y]=fang;c.fillStyle='#fffdfb';c.beginPath();c.moveTo(x-5,y-4);c.lineTo(x+5,y-5);c.lineTo(x+.5,y+7);c.fill()}c.restore();return line};
const FACE={
 '기본':{brow:[[38,-28],[68,-34],[98,-23]],eye:{},mouth:(c,dot)=>{const col=MO(c,dot,[[-17,104],[0,109],[17,104]],[[17,104],[15,115],[8,124],[0,126],[-8,124],[-15,115],[-17,104]],{tongue:[0,125,13,9]});K.ink(c,[[-22,102],[-12,107],[0,109],[12,107],[22,102]],2.4,{col,a:.4,b:.4,e:.25})}},
 // 눈썹이 들려 둥글고, 입은 윗선이 얕게 처진 큰 반달
 '웃음':{brow:[[36,-34],[66,-46],[98,-34]],mouth:(c,dot)=>{const R=[[25,97],[24,112],[15,127],[0,132],[-15,127],[-24,112],[-25,97]],col=MO(c,dot,[[-25,97],[-10,102],[10,102],[25,97]],R,{tongue:[0,133,19,14],fang:[15,102]});K.ink(c,[[-30,94],[-24,98],[-10,102],[10,102],[24,98],[30,94]],2.6,{col,a:.4,b:.4,e:.2});K.ink(c,R,2,{col,a:.8,b:.8})}},
 // 눈꺼풀이 홍채에서 떨어져 흰자가 두르고, 홍채와 동공은 작아진다. 입은 아래가 넓은 둥근 네모
 '놀람':{brow:[[36,-46],[66,-56],[96,-44]],eye:{lid:-.10,iris:.74,pupil:.62,gy:.10},mouth:(c,dot)=>{const T=[[-11,103],[0,101],[11,103]],R=[[11,103],[17,112],[17,124],[9,131],[-9,131],[-17,124],[-17,112],[-11,103]],col=MO(c,dot,T,R,{tongue:[0,133,14,9]});K.ink(c,T,2.4,{col,a:.8,b:.8});K.ink(c,R,2.4,{col,a:.8,b:.8})}},
 // 눈썹 안쪽이 올라가고, 윗꺼풀이 내려와 홍채를 자르며, 시선은 아래. 입은 작게 처진 선
 '시무룩':{brow:[[33,-46],[58,-33],[94,-20]],eye:{lid:.36,tilt:.24,gy:.26,iris:.94},mouth:(c)=>{K.ink(c,[[-14,117],[-8,111],[0,109],[8,111],[14,118]],3,{col:'#8c3f56',a:.5,b:.5,e:.25});K.ink(c,[[-5,125],[0,126],[5,125]],1.8,{col:'#dca0a0',a:.2,b:.2})}},
 // 눈썹 안쪽이 내려와 모이고 눈꼬리가 들린다. 입은 시옷 모양으로 다문다
 '화남':{brow:[[33,-17],[62,-31],[96,-40]],eye:{lid:.24,tilt:-.16,iris:.92,gy:.04},mouth:(c)=>{K.ink(c,[[-17,119],[-9,112],[0,109],[9,112],[17,119]],3.4,{col:'#8c3f56',a:.5,b:.5,e:.25})}},
 '편안':{brow:[[38,-26],[68,-31],[98,-18]],blink:1,mouth:(c)=>{K.ink(c,[[-15,106],[-8,111],[0,112.5],[8,111],[15,106]],3,{col:'#8c3f56',a:.5,b:.5,e:.25})}}};
// 눈만 바꾸는 것과 입만 바꾸는 것. 얼굴 그림에서 눈 띠와 입 띠를 따로 골라 겹친다
const LIDS={'깜빡':{brow:[[38,-25],[68,-31],[98,-20]],blink:1},'반쯤':{brow:[[38,-27],[68,-33],[98,-22]],eye:{lid:.6}},'왼눈':{brow:FACE['기본'].brow,wink:1},'오른눈':{brow:FACE['기본'].brow,wink:-1}};
const say=(T,R,o)=>(c,dot)=>{const col=MO(c,dot,T,R,o);K.ink(c,T,2.5,{col,a:.7,b:.7});K.ink(c,R,2.1,{col,a:.8,b:.8})},round=(rx,ry,y,o)=>say([[-rx,y],[-rx*.6,y-ry*.8],[0,y-ry],[rx*.6,y-ry*.8],[rx,y]],[[rx,y],[rx*.72,y+ry*.74],[0,y+ry],[-rx*.72,y+ry*.74],[-rx,y]],o);
const SAY={'아':say([[-19,104],[-9,100],[0,99],[9,100],[19,104]],[[19,104],[18,119],[10,132],[0,135],[-10,132],[-18,119],[-19,104]],{tongue:[0,136,14,12]}),'이':say([[-22,104],[0,107],[22,104]],[[22,104],[15,115],[0,118.5],[-15,115],[-22,104]],{teeth:112.5}),'우':round(6.5,6,112),'에':say([[-19,103],[0,105],[19,103]],[[19,103],[15,117],[0,123],[-15,117],[-19,103]],{tongue:[0,125,12,7]}),'오':round(10.5,12,113,{tongue:[0,126,8,6]})};
const lids=(e,s)=>{const E=FACE[e]||LIDS[e];return E.wink?s===E.wink?LIDS['깜빡']:FACE['기본']:E};
const Z=.1567,hx=q=>[q[0]*Z*1.07,.9193+(q[1]>-.05?-.05+(q[1]+.05)*.85:q[1])*Z,q[2]*Z-.010],HS=[[BI.head,1]];
// 높이별 [반폭, 앞, 뒤]. 볼은 입 높이까지 통통하다가 턱에서 둥글게 모이고, 턱 밑은 귀 아래까지 거의 수평으로 간다
const HT=table([[-.455,.016,.245,.19],[-.440,.066,.282,.10],[-.410,.122,.296,.00],[-.370,.178,.303,-.07],[-.320,.228,.311,-.12],[-.260,.268,.322,-.21],[-.18,.296,.334,-.31],[-.08,.310,.342,-.39],[.05,.320,.360,-.435],[.16,.324,.372,-.450],[.28,.302,.345,-.430],[.38,.248,.27,-.36],[.46,.162,.16,-.235],[.505,.07,.045,-.12],[.515,.008,-.03,-.05]]);
const hs=(a,y,o=0)=>{const[w,f,b]=HT(y),c=lerp(b,f,.48),s=Math.sin(a*D),k=Math.cos(a*D),e=k>0?.88:1;return[Math.sign(s)*Math.pow(Math.abs(s),e)*(w+o),y,c+(k>0?Math.pow(k,e)*(f-c+o):k*(c-b+o))]};
// 얼굴 앞면의 조형. 눈은 앞을 보는 벽이 아니라 바깥으로 30도쯤 물러나는 평면에 놓인다: 그래야 옆에서 세모난 눈이 보이고, 비스듬히 볼 때 먼 눈이 윤곽에 잘리지 않으며 눈자리가 들어가고 볼이 나온다
const relief=p=>{const[x,y,z]=p,X=Math.abs(x),g=(cx,cy,sx,sy)=>Math.exp(-Math.pow((X-cx)/sx,2)-Math.pow((y-cy)/sy,2)),up=(t,a,b)=>sm((t-a)/(b-a));
 const f0=HT(y)[1],eye=up(y,-.262,-.185)*(1-up(y,-.07,.03))*up(X,.03,.09)*(1-up(X,.255,.31)),flat=f0-.012-.56*Math.max(0,X-.05);let q=lerp(z,Math.min(z,flat),eye);
 // 코는 위로 길게 흐르고 아래는 짧게 꺾인다. 입술은 아주 조금, 턱 끝은 둥글게
 const n=y>-.226?Math.exp(-Math.pow((y+.226)/.062,2)):Math.exp(-Math.pow((y+.226)/.024,2)),w=.020+.014*clamp((-.15-y)/.08);q+=.050*n*Math.exp(-Math.pow(X/w,2));
 q+=.006*g(0,-.312,.06,.020)+.004*g(0,-.352,.05,.016)+.010*g(0,-.420,.07,.026);
 const c=.011*g(.200,-.275,.10,.075);return[x+Math.sign(x)*c*.7,y,q+c]};
{const R=[],n=112;for(let j=0;j<=100/* 열여덟째 고리가 export.js의 SEAM */;j++){const y=lerp(-.455,.515,j/100);R.push(Array.from({length:n},(_,i)=>{const t=i/n*2*Math.PI,a=(t-.55*Math.sin(t))/D/* 앞쪽을 촘촘하게 */,p=hs(a,y);return Math.cos(a*D)>0?relief(p):p}))}
 const m=M.loft(R,{});m.t=m.p.map(q=>[q[2]<-.06?(q[0]<0?.02:.98)/* 뒤통수에 눈이 비치지 않게 */:(q[0]+.45)/.9,(q[1]+.5)/.9]);const cN=m.p.map(q=>V.norm(V.sub(q,[0,-.05,-.12]))),nn=m.n.map((n,i)=>V.norm(V.lerp(n,cN[i],.82)));m.p=m.p.map(hx);m.skin=m.p.map(()=>HS);const q=put(m,G,KS);q.n=nn.map(n=>BD('head',n));st.add(q,{...SK,map:0,recv:0,th:.25,soft:.02});rigged({p:m.p,skin:m.skin});faceMat=st.ms[st.ms.length-1].mat;/* 앞면만. 뒤통수에도 같은 그림이 투영된다 */const fi=[];for(let i=0;i<q.idx.length;i+=3){const f=q.idx.slice(i,i+3);if(f.every(k=>cN[k][2]>.15))fi.push(...f)}st.add({...q,idx:fi},{over:.62,map:0,ow:0,cast:0});browMat=st.ms[st.ms.length-1].mat;setFace('기본');
 for(const s of[1,-1]){const e=tube([[s*.300,-.05,-.03],[s*.345,-.12,-.05],[s*.300,-.21,-.02]].map(hx),t=>[.0075*Math.sin(Math.PI*clamp(t,.12,.88)),.003],{up:[s,0,0],n:10,color:'#fff0e7'});e.skin=e.p.map(()=>HS);add(e,SK)}}
// 앞머리 위로 비치는 눈썹. 표정의 절반은 눈썹이 정하는데 앞머리가 이마를 덮으면 하나도 안 보인다
function browTex(e){return canvas(1024,1024,c=>{const S=.00246*1024/.9;c.setTransform(S,0,0,S,512,.461*1024/.9);brows(c,FACE[e]||LIDS[e])})}
// 표준 파일에는 스텐실이 없다. 눈썹을 앞머리 겉면 바로 앞으로 옮긴 얇은 막에 그린다(q: 얼굴 위의 점, 키 단위)
const overBangs=q=>{const y0=(q[1]-.9193)/Z,y=y0>-.05?(y0+.05)/.85-.05:y0,x=q[0]/Z/1.07,o=.062,w=he(90,y,o)[0],a=Math.asin(Math.pow(Math.min(1,Math.abs(x)/w),1/.9))/D;return hx(he(Math.sign(x)*a,y,o))};
function brows(c,E){for(const s of[1,-1])K.ink(c,E.brow.map(([x,y])=>[s*x,y]),4.4,{col:'#8a4258',a:.4,b:.1})}
function faceTex(e,mouth=e,brow=true){return canvas(2048,2048,(c)=>{const{ink,shape,fill,path,grad,rgrad}=K,P=2048/.9,E=FACE[e]||LIDS[e];c.fillStyle='#fff0e7';c.fillRect(0,0,2048,2048);const S=.00246*P;c.setTransform(S,0,0,S,1024,(.4+.061)*P);
 const dot=(x,y,rx,ry,s,r=0)=>{c.fillStyle=s;c.beginPath();c.ellipse(x,y,rx,ry,r,0,7);c.fill()};
 c.fillStyle=grad(c,[0,-60],[0,6],['rgba(240,178,180,.9)','rgba(240,178,180,0)']);c.fillRect(-200,-190,400,196);
 for(const s of[1,-1]){c.save();c.translate(s*77,82);c.scale(1,.52);dot(0,0,29,29,rgrad(c,0,0,29,['rgba(250,130,138,.55)','rgba(250,130,138,0)']));c.restore();for(let i=0;i<3;i++)ink(c,[[s*84+i*9-10,87],[s*84+i*9-5,77]],1.8,{col:'rgba(222,96,112,.55)',a:.6,b:.6});const L=lids(e,s);L.eye?K.eyeBA(c,s*63,36,41,35,s,0,L.eye):L.blink?K.eyeBlink(c,s*63,36,41,35,s):K.eyeShut(c,s*63,40,41,35,s)}
 if(brow)brows(c,E);ink(c,[[-2,71],[2,74],[-1,77]],2.6,{col:'#c8707c',a:.5,b:.3});dot(-5,67,3,2.2,'#fffdfb');(SAY[mouth]||FACE[mouth].mouth)(c,dot)})}
// ── 머리카락: 두상을 감싸는 큰 판. 끝선만 들쭉날쭉하고 색은 하나
// 머리 전체의 겉모양: 정수리는 반구, 옆은 턱 높이에서 가장 넓고, 뒤는 뒤통수에서 나왔다 목덜미로 들어간 뒤 끝이 뻗친다
const TOP=.62,HE=table([[-.66,.570,.30,-.500],[-.56,.535,.30,-.455],[-.46,.500,.315,-.430],[-.34,.478,.35,-.445],[-.20,.464,.40,-.478],[-.04,.450,.44,-.502],[.12,.432,.455,-.510]]);
const he=(a,y,o=0)=>{let[w,f,b]=HE(Math.min(y,.12));const t=clamp((y-.12)/(TOP-.12)),d=Math.pow(Math.max(0,1-Math.pow(t,2.35)),1/2.35),c0=lerp(b,f,.48),c=lerp(c0,-.045,t),s=Math.sin(a*D),k=Math.cos(a*D),e=k>0?.90:1;w=w*d+o;return[Math.sign(s)*Math.pow(Math.abs(s),e)*w,y,c+(k>0?Math.pow(k,e)*((f-c0)*d+o):k*((c0-b)*d+o))]};
const HAIR={sh:[.88,.755,.80],line:[.37,.18,.26],hair:1,stc:hex('#ffe9dc'),rim:0,th:.40,soft:.012,ow:.9},hc=(q)=>{const y=(q[1]-.9193)/Z;return V.lerp(hex('#efa898'),hex('#f6bda6'),sm((y+.55)/.95))};
const HAIR0=st.ms.length;
// 뒷머리와 옆머리는 사슬 열, 앞머리는 짧은 사슬 넷
const hl=q=>{const y=(q[1]-.9193)/Z;return[Math.atan2(q[0]/1.07,q[2]+.010+.045*Z)/D,y>-.05?(y+.05)/.85-.05:y]},hp0=(a,y)=>hx(he(a,y));
const LOCKS=ring('Hair',Array.from({length:10},(_,i)=>50+i*260/9),false,[.10,-.12,-.33,-.54],hp0,q=>{const[a,y]=hl(q);return[(a+360)%360,y]},{parent:'head',hit:['head'],radius:.003,stiffness:.75,gravity:.08,drag:.28});
const BANGS=ring('Bang',[-45,-15,15,45],false,[.34,.14,-.08],hp0,hl,{parent:'head',hit:['head'],radius:.002,stiffness:1.3,gravity:.04,drag:.4});
function plate(c,w,bot,o={}){bot=bot.map(([u,y])=>[u,y<-.40?-.40+(y+.40)*.72:y]);
 // 끝은 얼굴 쪽으로 쓸린다: 뾰족한 자리를 앞쪽 골로 민다. 한쪽 변은 길게 휘고 다른 변은 짧게 꺾인다
 {const d=(((c+180)%360+360)%360-180)>0?-1:1;bot=bot.map((b,i)=>i&&i<bot.length-1&&b[1]<bot[i-1][1]&&b[1]<bot[i+1][1]?[b[0]+.55*(bot[i+d][0]-b[0]),b[1]]:b)}
 const{lift=0,sw=0,th=.045,nu=bot.length*7-7,nv=26,recv=0/* 판끼리 스치는 그늘은 얼룩이 된다. 겹침은 선이 보인다 */,see=0,fl=0}=o,bt=u=>{let i=0;while(i<bot.length-2&&u>bot[i+1][0])i++;const[a,b]=[bot[i],bot[i+1]],t=clamp((u-a[0])/(b[0]-a[0]));return lerp(a[1],b[1],a[1]<b[1]?Math.pow(t,1.5):1-Math.pow(1-t,1.5))},mx=Math.max(...bot.map(b=>b[1])),mn=Math.min(...bot.map(b=>b[1]));
 // 분할점이 끝의 뾰족한 자리에 오게 u를 마디로 나눈다
 const U0=u=>{const k=u*(bot.length-1),i=Math.min(bot.length-2,Math.floor(k+1e-9));return lerp(bot[i][0],bot[i+1][0],k-i)};
 const f=s=>(u,v)=>{const x=U0(u),b=bt(x),y=lerp(TOP,b,1.25*v*v/(v+.25)),a=c+x*w+sw*v*v,g=(b-mn)/((mx-mn)||1),e=Math.min(1,(1-Math.abs(x))*4+.12)*Math.min(1,(1-v)*5+.08),L=lift*lerp(.3,1,sm((TOP-y)/.35))+.016*(1-x*x)*sm((TOP-y)/.3)-.018*g*v*v+fl*Math.pow(v,6)*(1-g);const p=he(a,y,L-(s?0:th*e)-(1-e)*.010);if(!s)p[1]-=.012;return hx(p)};
 const m=slab(nu,nv,f(1),f(0),{skin:HS});col(m,hc);m.sway=see?BANGS:LOCKS;add(m,{...HAIR,recv,see,map:tx(strands(bot))});return f(1)}
// 판에 그리는 결: 끝이 갈라진 자리마다 그늘 쐐기와 속선이 정수리 쪽으로 휘며 가늘어진다
function strands(bot){return canvas(1024,1024,(c,w,h)=>{c.fillStyle='#fff';c.fillRect(0,0,w,h);const n=bot.length-1;for(let k=1;k<n;k++){const up=bot[k][1]>bot[k-1][1]&&bot[k][1]>bot[k+1][1];if(!up)continue;const X=k/n*w,H=h*[.66,.44,.56][k%3],mid=w/2,top=X+(mid-X)*.10,W=w/n*[.42,.28,.34][k%3],s=X<mid?1:-1;
 c.fillStyle='rgb(206,160,184)';c.beginPath();c.moveTo(X-W*.25,h);c.quadraticCurveTo(X-W*.1,h-H*.5,top,h-H);c.quadraticCurveTo(X+s*W*.9,h-H*.45,X+s*W*.8,h);c.fill();
 c.fillStyle='rgb(150,84,108)';c.beginPath();c.moveTo(X-5,h);c.quadraticCurveTo(X-3,h-H*.5,top,h-H*1.12);c.quadraticCurveTo(X+4,h-H*.5,X+5,h);c.fill()}
 // 끝과 끝 사이의 가는 속선: 위아래가 다 스러진다
 for(let k=1;k<n;k++){if(bot[k][1]>bot[k-1][1])continue;const X=(k-.18)/n*w,t=w/2+(X-w/2)*.94,y0=h*[.30,.42,.36][k%3],y1=h*[.80,.72,.86][k%3];c.fillStyle='rgb(176,112,134)';c.beginPath();c.moveTo(t,y0);c.quadraticCurveTo(X-3,(y0+y1)/2,X,y1);c.quadraticCurveTo(X+3,(y0+y1)/2,t,y0);c.fill()}})}
// 속머리
{const f=o=>(u,v)=>hx(he(lerp(78,282,u),lerp(.40,-.43+.03*Math.cos(u*60),v),o)),m=slab(60,14,f(-.085),f(-.11),{skin:HS});m.sway=LOCKS;add(col(m,'#8e4c6c'),{...HAIR,hair:0});
 // 목에 지는 그늘은 끝이 고른 대역이 떨군다
 const e=o=>(u,v)=>hx(he(lerp(62,298,u),lerp(.30,-.55,v),o));add(slab(40,8,e(-.05),e(-.07),{skin:HS}),{ghost:1});
 const g=o=>(u,v)=>hx(he(u*360,lerp(TOP,.14,v*v),o)),cap=slab(48,10,g(-.012),g(-.05),{closed:true,skin:HS});add(col(cap,hc),{...HAIR,ow:0})}
// 아랫단: 정수리에서 끝까지 이어지는 큰 판. 끝은 길이가 엇갈리고 바깥으로 뻗친다
plate(180,40,[[-1,-.46],[-.70,-.575],[-.42,-.50],[-.02,-.61],[.34,-.51],[.70,-.585],[1,-.46]],{lift:.000,fl:.03});
plate(134,30,[[-1,-.45],[-.50,-.585],[-.10,-.49],[.45,-.60],[1,-.46]],{lift:.012,sw:5,fl:.04});plate(-134,30,[[-1,-.46],[-.45,-.60],[.10,-.49],[.50,-.585],[1,-.45]],{lift:.012,sw:-5,fl:.04});
plate(95,25,[[-1,-.38],[-.55,-.53],[-.10,-.45],[.40,-.59],[1,-.44]],{lift:.022,sw:5,fl:.06});plate(-95,25,[[-1,-.44],[-.40,-.59],[.10,-.45],[.55,-.53],[1,-.38]],{lift:.022,sw:-5,fl:.06});
// 윗단: 가늘어지는 긴 가닥 몇 개. 끝이 아랫단 끝 가까이까지 내려와 비늘처럼 보이지 않는다
plate(163,13,[[-1,-.20],[.25,-.50],[1,-.16]],{lift:.026,sw:8,fl:.02});plate(212,11,[[-1,-.14],[-.3,-.44],[1,-.20]],{lift:.026,sw:-8,fl:.02});
plate(121,12,[[-1,-.16],[.3,-.47],[1,-.20]],{lift:.036,sw:9,fl:.05});plate(-118,12,[[-1,-.20],[-.3,-.49],[1,-.14]],{lift:.036,sw:-9,fl:.05});
// 옆 앞가닥
plate(80,14,[[-1,-.10],[-.45,-.43],[.15,-.30],[.55,-.50],[1,-.22]],{lift:.030,sw:-3,fl:.02});plate(-80,14,[[-1,-.22],[-.55,-.50],[-.15,-.30],[.45,-.43],[1,-.10]],{lift:.030,sw:3,fl:.02});
// 앞머리: 큰 판 셋과 옆으로 잇는 가닥 둘. 가르마는 캐릭터 왼쪽으로 조금
plate(-36,28,[[-1,-.16],[-.62,-.10],[-.30,.03],[.12,-.09],[.45,.04],[.72,-.05],[1,.06]],{lift:.012,sw:-6,th:.04,see:1});
const pBL=plate(40,27,[[-1,.06],[-.62,-.06],[-.30,.04],[.12,-.10],[.50,.02],[.75,-.12],[1,-.14]],{lift:.014,sw:6,th:.04,see:1});
plate(6,17,[[-1,.06],[-.35,-.095],[.10,.035],[.50,-.06],[1,.07]],{lift:.034,sw:-6,th:.04,see:1});
plate(-66,10,[[-1,-.02],[.0,-.27],[1,.04]],{lift:.040,sw:-5,th:.035});plate(66,10,[[-1,.04],[.0,-.25],[1,-.02]],{lift:.040,sw:5,th:.035});
// 바보털과 뻗친 가닥
for(const[p,r]of[[[[.0,.50,-.05],[-.05,.64,-.04],[-.17,.67,-.02],[-.25,.58,.0]],.022],[[[.10,.48,-.10],[.20,.57,-.08],[.29,.52,-.06]],.012]]){const m=tube(p.map(hx),t=>[Math.max(.0002,r*Z*Math.pow(1-t,.7)*(.4+1.6*Math.min(1,t*2.5))),Math.max(.0002,r*.4*Z*(1-t))],{up:[0,.2,1],seg:22,n:8}),P=p.map(hx),ci=CHAINS.push({name:'Tuft'+CHAINS.length,pts:P,parent:'head',hit:[],radius:0,stiffness:.6,gravity:0,drag:.15})-1;m.skin=m.p.map(()=>HS);
 m.sway=q=>{let b=0,e=9;for(let i=0;i<P.length-1;i++){const d=V.sub(P[i+1],P[i]),t=clamp(V.dot(V.sub(q,P[i]),d)/V.dot(d,d)),l=V.len(V.sub(q,V.lerp(P[i],P[i+1],t)));if(l<e){e=l;b=i+t}}return along(ci,b,1)};add(col(m,hc),{...HAIR,hair:0})}
// 우표 머리핀
{const a=pBL(.50,.70),b=pBL(.56,.70),d=pBL(.50,.76),x=V.norm(V.sub(b,a)),n=V.norm(V.cross(x,V.sub(a,d))),N=n[2]<0?V.mul(n,-1):n,y0=V.cross(N,x),r=-.35,X=V.add(V.mul(x,Math.cos(r)),V.mul(y0,Math.sin(r))),Y=V.cross(N,X),c=V.add(a,V.mul(N,.0030)),m=box(c,V.mul(X,.0088),V.mul(Y,.0112),V.mul(N,.0009)),pw=BANGS(c);m.skin=m.p.map(()=>HS);m.sway=()=>pw;/* 휘지 않게 한 무게로 */
 add(m,{...WH,cast:0,map:tx(canvas(400,510,(c,w,h)=>{c.fillStyle='#fbfcff';c.fillRect(0,0,w,h);c.fillStyle='#e09a90';for(let i=0;i<=8;i++){for(const y of[0,h]){c.beginPath();c.arc(i*50,y,15,0,7);c.fill()}}for(let i=0;i<=10;i++)for(const x of[0,w]){c.beginPath();c.arc(x,i*51,15,0,7);c.fill()}c.fillStyle='#3fb0bd';c.fillRect(60,65,280,380);c.fillStyle='#26789c';c.fillRect(240,65,100,380);c.fillStyle='#fff';c.beginPath();c.moveTo(95,300);c.lineTo(305,170);c.lineTo(235,370);c.lineTo(190,300);c.fill()}))})}
// 헤일로: 소인
{const c=[0,.675,-.06],E={emit:1,ow:0,cast:0,recv:0},T=(r,w)=>tube(Array.from({length:49},(_,i)=>{const a=i/48*2*Math.PI;return hx([c[0]+Math.sin(a)*r,c[1]+.03*Math.sin(a)-.10*Math.cos(a),c[2]+Math.cos(a)*r])}),()=>[w,w*.6],{seg:96,n:8,up:[0,1,0]}),L=[T(.40,.0016),T(.31,.0008)];for(let k=0;k<4;k++)L.push(tube(Array.from({length:12},(_,i)=>hx([.30+i*.032,c[1]-.03+k*.028+.008*Math.sin(i*1.3),c[2]+.09-k*.045+.012*Math.sin(i*1.3)])),()=>[.0008,.0006],{seg:40,n:6,up:[0,1,0]}));const m=merge(L);m.skin=m.p.map(()=>HS);add(col(m,'#35b6e6'),E)}
return{bald:st.ms.filter((_,i)=>i<HAIR0),face:setFace,faces:Object.keys(FACE),faceTex,browTex,overBangs,faceMat,headRest:hx([0,0,-.05]),chains:CHAINS,
 // 사슬이 뚫고 들어가지 못하는 공과 캡슐: [뼈, T포즈의 시작점, 반지름, 끝점]
 colliders:{head:[['head',hx([0,-.02,-.04]),.38*Z],['neck',Body.bones[BI.neck].p,.028,Body.bones[BI.head].p]],legs:['left','right'].map(s=>[s+'UpperLeg',V.add(Body.bones[BI[s+'UpperLeg']].p,[0,0,.008]),.054,V.add(Body.bones[BI[s+'LowerLeg']].p,[0,0,.010])])/* 앞 허벅지 살까지 덮어야 무릎을 굽힐 때 치마를 뚫지 않는다 */},letter:LET,hands:HANDS,handPose:{1:Hand.POSES.letter,[-1]:Hand.POSES.strap},joint:b=>G[BI[b]].t,grip:GRIP.p,G,B,BM,head:V.mul(BM('head',hx([0,0,-.05])),KS),bag:V.mul(BC,KS),K:KS}}
