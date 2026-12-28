// 이어진 메시 하나짜리 소체. 키=1, 바닥 y=0, +X 캐릭터 왼쪽, +Z 앞, VRM 1.0 본 이름과 T포즈.
// 몸통 고리 32, 다리 24, 팔 20, 손가락 8. 갈래(어깨·가랑이·손가락)는 고리의 점을 나눠 써서 잇는다.
(function(){
const {V,table,lerp,sm,clamp}=M,PI=Math.PI;
const ARM={y:.786,z:-.014};
// [이름, 부모, x, y, z] 왼쪽만 적고 오른쪽은 뒤집는다
const J=[['hips',null,0,.572,.002],['spine','hips',0,.604,.010],['chest','spine',0,.671,.012],['upperChest','chest',0,.737,.003],['neck','upperChest',0,.825,-.020],['head','neck',0,.866,-.015],
['S:Shoulder','upperChest',.014,.796,-.014],['S:UpperArm','S:Shoulder',.067,.786,-.012],['S:LowerArm','S:UpperArm',.208,.786,-.014],['S:Hand','S:LowerArm',.344,.786,-.016],
['S:UpperLeg','hips',.049,.548,0],['S:LowerLeg','S:UpperLeg',.049,.317,-.005],['S:Foot','S:LowerLeg',.049,.054,-.021],['S:Toes','S:Foot',.049,.0145,.050]];
const FING=[['Index',.0155,.046,.05],['Middle',.0052,.052,.01],['Ring',-.0052,.047,-.03],['Little',-.0152,.037,-.08]];// z, 길이, 벌림
const KN=[.3885,.391,.3885,.3835],HZ=-.017;
FING.forEach(([n,z,l,s],f)=>['Proximal','Intermediate','Distal'].forEach((p,k)=>{const d=[-.002,.42*l,.70*l][k];J.push([`S:${n}${p}`,k?`S:${n}${['Proximal','Intermediate'][k-1]}`:'S:Hand',KN[f]+d,.786,HZ+z+s*d])}));
const TH=[[.352,.784,-.006],[.3715,.782,.0125],[.3845,.7815,.0245],[.3965,.781,.0355]];
['Metacarpal','Proximal','Distal'].forEach((p,k)=>J.push([`S:Thumb${p}`,k?`S:Thumb${['Metacarpal','Proximal'][k-1]}`:'S:Hand',...TH[k]]));
const bones=[];for(const s of['',1,-1])for(const[n,p,x,y,z]of J){const sd=n.startsWith('S:');if(!!s!==sd)continue;const f=q=>q&&q.replace('S:',s===1?'left':'right');bones.push({name:f(n),parent:f(p),p:[x*(s||1),y,z]})}
const BI=Object.fromEntries(bones.map((b,i)=>[b.name,i]));

function build(){const p=[],w=[],relax=[],faces=[];
 const add=(q,wt,r=0)=>{p.push(q);w.push(wt);relax.push(r);return p.length-1};
 const bridge=(A,B)=>{for(let i=0;i<A.length;i++){const k=(i+1)%A.length;faces.push([A[i],A[k],B[k],B[i]])}};
 const step=(x,c,h)=>sm((x-(c-h))/(2*h));
 const norm=o=>{let s=0;for(const k in o)s+=o[k];for(const k in o)o[k]/=s;return o};
 // ── 몸통 ──
 const chain=[['hips',0],['spine',.604],['chest',.671],['upperChest',.737],['neck',.829],['head',.862]];
 const torsoW=(q)=>{const o={},[x,y]=q,ax=Math.abs(x),s=x>0?'left':'right';let rest=1;for(let i=chain.length-1;i>0;i--){const a=rest*step(y,chain[i][1],i>3?.012:.026);o[chain[i][0]]=a;rest-=a}o.hips=rest;
  const sh=.8*sm((ax-.018)/.04)*sm((y-.755)/.035)*(y>.83?0:1);if(sh>0){for(const k in o)o[k]*=1-sh;const ua=sm((ax-.045)/.035);o[s+'Shoulder']=sh*(1-ua);o[s+'UpperArm']=sh*ua}
  const lg=.75*sm((.590-y)/.065)*sm((ax-.005)/.05);if(lg>0){for(const k in o)o[k]*=1-lg;o[s+'UpperLeg']=lg}return o};
 // y, 반폭, 뒤 z, 앞 z
 const T=table([[.53,.0945,-.051,.050],[.548,.0925,-.053,.053],[.575,.0850,-.051,.060],[.599,.0755,-.042,.0655],[.62,.0665,-.031,.066],[.64,.0585,-.023,.0645],[.657,.0555,-.020,.063],[.675,.0570,-.022,.062],[.70,.0625,-.029,.060],[.722,.0665,-.037,.058],[.745,.0675,-.044,.0545]]);
 const rows=[.550,.566,.582,.598,.613,.628,.642,.656,.670,.683,.695,.706,.717,.728,.740].map(y=>{const[rx,b,f]=T(y);return[y,y,y,rx,b,f]});
 const lo=T(.535);rows.unshift([.552,.527,.521,lo[0]-.001,lo[1],lo[2]-.004]);rows[1][1]=.543;rows[1][2]=.540;
 const hole0=rows.length;
 rows.push([.757,.752,.752,.067,-.046,.052],[.7705,.764,.766,.067,-.047,.0465],[.784,.776,.780,.066,-.047,.039],[.7975,.787,.794,.063,-.046,.031],[.809,.796,.807,.057,-.044,.022],
  [.8155,.803,.817,.045,-.0415,.0135],[.8205,.808,.8245,.0335,-.040,.0075],[.8265,.813,.831,.0250,-.0385,.0035],[.836,.8235,.839,.0202,-.0375,.0025],[.847,.8375,.848,.0188,-.0360,.0035],[.858,.852,.860,.0188,-.034,.007],[.872,.866,.874,.0185,-.0335,.008],[.888,.882,.888,.018,-.0335,.008]);
 const N=32,R=rows.map(([ys,yf,yb,rx,zb,zf],j)=>Array.from({length:N},(_,i)=>{const a=i/N*2*PI,s=Math.sin(a),c=Math.cos(a),e=.9;let x=Math.sign(s)*Math.pow(Math.abs(s),e)*rx,z=(zb+zf)/2+(zf-zb)/2*Math.sign(c)*Math.pow(Math.abs(c),e),y=ys*s*s+(c>0?yf:yb)*c*c;const ax=Math.abs(x);
   if(c>0){const dy=y-.718,g=Math.exp(-Math.pow((ax-.034)/.021,2)-Math.pow(dy/(dy<0?.023:.032),2));z+=.0185*g;x+=Math.sign(x)*.003*g}
   else{z+=.007*Math.exp(-Math.pow(x/.011,2))*sm((.585-y)/.04);z+=.004*Math.exp(-Math.pow(x/.012,2))*sm((y-.62)/.03)*sm((.80-y)/.04);z-=.004*Math.exp(-Math.pow((ax-.036)/.016,2)-Math.pow((y-.765)/.03,2))}
   const q=[x,y,z];return add(q,torsoW(q),j>=hole0-1&&j<=hole0+6&&Math.abs(s)>.5?.6:j<2?.6:0)}));
 for(let j=0;j<R.length-1;j++)for(let i=0;i<N;i++){const hole=j>=hole0&&j<hole0+4&&((i>=5&&i<11)||(i>=21&&i<27));if(!hole){const k=(i+1)%N;faces.push([R[j][i],R[j][k],R[j+1][k],R[j+1][i]])}}
 // ── 가랑이: 두 다리가 함께 쓰는 점 7개(뒤→앞) ──
 const cb=p[R[0][16]],cf=p[R[0][0]];const crotch=Array.from({length:7},(_,k)=>{const t=(k+1)/8,q=[0,lerp(cb[1],cf[1],t)-.012*Math.sin(t*PI),lerp(cb[2],cf[2],t)];return add(q,{hips:1},.5)});
 for(const s of[1,-1]){const S=s>0?'left':'right',idx=i=>s>0?i:(N-i)%N;
  // ── 다리 ── y, 안쪽 x, 바깥 x, 뒤 z, 앞 z. 바깥 최고점이 안쪽보다 위에 온다
  let ring=[...Array.from({length:17},(_,k)=>R[0][idx(k)]),...crotch];
  const L=table([[.045,.0345,.0640,-.0475,.001],[.075,.0350,.0635,-.0435,-.0015],[.11,.0355,.0635,-.0440,-.002],[.155,.0325,.0680,-.0490,-.001],[.205,.0265,.0755,-.0560,.003],[.235,.0240,.0785,-.0580,.0065],[.265,.0240,.0790,-.0545,.0115],[.292,.0255,.0755,-.0455,.0175],[.317,.0245,.0725,-.0385,.0235],[.345,.0220,.0745,-.0370,.0285],[.385,.0170,.0815,-.0395,.0355],[.43,.0110,.0895,-.0435,.0420],[.47,.0060,.0945,-.0475,.0465],[.505,.0030,.0965,-.0505,.0485]]);
  const legW=y=>{const k=1-step(y,.317,.020),f=1-step(y,.056,.014),h=.45*sm((y-.47)/.07);return{hips:h,[S+'UpperLeg']:(1-h)*(1-k),[S+'LowerLeg']:k*(1-f),[S+'Foot']:k*f}};
  const mk=(f,wt,r=0)=>Array.from({length:24},(_,k)=>{const a=PI/2+(k-8)*PI/12,q=f(Math.sin(a),Math.cos(a));q[0]*=s;return add(q,wt(q),r)});
  [.512,.497,.478,.455,.43,.405,.38,.36,.344,.332,.322,.312,.302,.290,.275,.258,.238,.216,.192,.166,.14,.115,.094,.076,.064].forEach((y,j)=>{const[xi,xo,zb,zf]=L(Math.min(y,.505)),up=j===0?.02:j===1?.010:j===2?.004:0;const nr=mk((sx,cz)=>[(xi+xo)/2+(xo-xi)/2*sx,y+up*Math.max(0,sx+.2),(zb+zf)/2+(zf-zb)/2*cz],q=>legW(q[1]),j<3?.6:0);bridge(ring,nr);ring=nr});
  // ── 발 ── [앞위 y,z], [뒤아래 y,z], 안 x, 바깥 x
  [[.0600,.004,.0430,-.0470,.0345,.0640],[.0565,.012,.0270,-.0530,.0345,.0645],[.0505,.022,.0110,-.0530,.0340,.0655],[.0440,.032,.0015,-.0440,.0330,.0670],[.0375,.042,0,-.0220,.0320,.0690],[.0310,.053,0,.0080,.0305,.0710],[.0250,.064,0,.0350,.0300,.0715],[.0205,.075,0,.0580,.0310,.0705],[.0165,.085,0,.0760,.0335,.0680],[.0115,.092,.0015,.0880,.0375,.0630]].forEach(([ty,tz,by,bz,xi,xo],j)=>{const tw=j>5?sm((j-5)/2):0,nr=mk((sx,c)=>{const e=.8,v=Math.sign(c)*Math.pow(Math.abs(c),e),u=Math.sign(sx)*Math.pow(Math.abs(sx),.9);return[(xi+xo)/2+(xo-xi)/2*u*(j>2&&c>0?1-.25*c*c:1),Math.max(by*.98,(ty+by)/2+(ty-by)/2*v),(tz+bz)/2+(tz-bz)/2*v]},()=>j<1?{[S+'LowerLeg']:.35,[S+'Foot']:.65}:{[S+'Foot']:1-tw,[S+'Toes']:tw});bridge(ring,nr);ring=nr});
  const cap=(r,o,wt)=>{const c=r.reduce((a,i)=>V.add(a,p[i]),[0,0,0]).map(x=>x/r.length),k=add(V.add(c,o),wt);r.forEach((_,i)=>faces.push([r[i],r[(i+1)%r.length],k]))};
  cap(ring,[0,0,.003],{[S+'Toes']:1});
  // ── 팔 ── 구멍 둘레 20점: 앞 가운데 → 위 → 뒤 → 아래
  const h=(j,i)=>R[hole0+j][idx(i)];ring=[h(2,5),h(3,5),...[5,6,7,8,9,10,11].map(i=>h(4,i)),h(3,11),h(2,11),h(1,11),...[11,10,9,8,7,6,5].map(i=>h(0,i)),h(1,5)];
  // x, 위 반두께, 아래 반두께, 앞뒤 반두께, 중심 z
  const A=table([[.067,.0240,.0275,.0250,-.010],[.085,.0235,.0240,.0235,-.012],[.105,.0220,.0215,.0220,-.0135],[.139,.0195,.0205,.0205,-.014],[.175,.0170,.0180,.0190,-.014],[.208,.0155,.0155,.0182,-.0145],[.232,.0172,.0170,.0190,-.014],[.255,.0172,.0172,.0186,-.014],[.30,.0135,.0140,.0160,-.015],[.334,.0098,.0100,.0140,-.016],[.344,.0095,.0095,.0142,-.0165],[.354,.0098,.0098,.0160,-.0165],[.366,.0100,.0108,.0195,-.017],[.379,.0095,.0104,.0212,-.017],[.3885,.0078,.0082,.0205,-.017]]);
  const armW=x=>{const u=step(x,.069,.022),l=step(x,.208,.016),d=step(x,.345,.011);return{upperChest:.25*(1-u),[S+'Shoulder']:.75*(1-u),[S+'UpperArm']:u*(1-l),[S+'LowerArm']:l*(1-d),[S+'Hand']:d}};
  const AR=[];
  [.069,.078,.089,.103,.120,.139,.158,.176,.190,.200,.208,.216,.226,.240,.257,.276,.296,.316,.330,.338,.345,.353,.361,.370,.380,.3885].forEach((x,j)=>{const[u,d,rz,cz]=A(x),b=sm((x-.345)/.03),nr=Array.from({length:20},(_,k)=>{const a=k*PI/10,c=Math.cos(a),sn=Math.sin(a);let zz=c,yy=sn;
     if(b){const m=k%10,top=k<10?1:-1,lin=m===0?(k?-1:1):top*(1-(m-1)/4),box=m===0?0:top*(m===1||m===9?.78:1);zz=lerp(c,lin*(m===0?1.08:1),b);yy=lerp(sn,box,b)}
     let xx=x;if(b){const zr=zz*rz;xx-=b*sm((x-.36)/.028)*(zr<0?.0055*Math.pow(-zr/rz,2):.002*Math.pow(zr/rz,2))}
     if(j<2)xx-=.006*Math.max(0,sn)*(1-j*.5);
     return add([s*xx,ARM.y+(yy>0?u:d)*yy,cz+zz*rz],armW(x),j<4?.5:0)});
    if(j===23){}// 엄지 구멍은 고리 21~23 사이
    if(ring.length){for(let i=0;i<20;i++){const k=(i+1)%20;if((j===22||j===23)&&(i===19||i===0))continue;faces.push([ring[i],ring[k],nr[k],nr[i]])}}ring=nr;AR.push(nr)});
  // 엄지: 구멍 둘레 8점
  const tube8=(start,pts,wts)=>{let r=start;pts.forEach((c,j)=>{r=c.map(q=>add([s*q[0],q[1],q[2]],wts(j)));bridge(r0,r);r0=r});return r};let r0;
  {const g=AR;r0=[g[21][0],g[22][1]&&g[21][1],g[22][1],g[23][1],g[23][0],g[23][19],g[22][19],g[21][19]];
   // 둘레 순서: 위쪽(손등)으로 갔다가 손끝, 아래(손바닥)
   const d=V.norm(V.sub(TH[3],TH[0])),up=V.norm([-.05,1,-.05]),sd=V.norm(V.cross(d,up));// sd: 손끝 쪽(+)/몸 쪽
   const ang=[PI,PI*.75,PI*.5,PI*.25,0,-PI*.25,-PI*.5,-PI*.75];const len=V.len(V.sub(TH[3],TH[0]));
   const pts=[.40,.48,.54,.60,.68,.74,.80,.90,.97].map((t,j)=>{const c=t<.545?V.lerp(TH[0],TH[1],t/.50):t<.755?V.lerp(TH[1],TH[2],(t-.5)/.255):V.lerp(TH[2],TH[3],(t-.755)/.245),r=[.0085,.0074,.0069,.0066,.0062,.0062,.0061,.0052,.0030][j];const sgn=sd[0]>0?1:-1;return ang.map(a=>V.add(c,V.add(V.mul(sd,sgn*Math.cos(a)*r),V.mul(up,Math.sin(a)*r*.88))))});
   const e=tube8(r0,pts,j=>{const a=sm((j+.5)/3),b=sm((j-3.5)/3);return norm({[S+'Hand']:j<1?.3:0,[S+'ThumbMetacarpal']:1-a+1e-6,[S+'ThumbProximal']:a*(1-b),[S+'ThumbDistal']:b})});cap(e,V.mul([s*d[0],d[1],d[2]],.0015),{[S+'ThumbDistal']:1})}
  // 손가락 넷: 손바닥 끝 고리를 나눠 쓴다
  const E=ring,web=[1,2,3].map(f=>add(p[E[1+2*f]].map((v,k)=>(v+p[E[19-2*f]][k])/2+(k===0?s*.0005:0)),{[S+'Hand']:1})),mid=[E[0],...web,E[10]];
  FING.forEach(([n,z,l,spr],f)=>{r0=[E[1+2*f],E[2+2*f],E[3+2*f],mid[f+1],E[17-2*f],E[18-2*f],E[19-2*f],mid[f]];
   const an=[PI*.25,PI*.5,PI*.75,PI,PI*1.25,PI*1.5,PI*1.75,0];const fr=[.10,.24,.36,.42,.48,.61,.70,.77,.90,.975];const th=n==='Little'?.86:1;
   const e=tube8(r0,fr.map((t,j)=>{const r=[.0054,.0052,.0050,.0050,.0048,.0045,.0045,.0043,.0036,.0019][j]*th,c=[KN[f]+t*l,ARM.y-.0002,HZ+z+spr*t*l];return an.map(a=>[c[0],c[1]+Math.sin(a)*r*1.02,c[2]+Math.cos(a)*r])}),j=>{const a=sm((j-1.5)/3),b=sm((j-4.6)/3);return{[S+n+'Proximal']:j<1?.75:1-a,[S+'Hand']:j<1?.25:0,[S+n+'Intermediate']:j<1?0:a*(1-b),[S+n+'Distal']:b}});cap(e,[s*.0012,0,0],{[S+n+'Distal']:1})})}
 // ── 이음매 펴기: 갈래 둘레만 ──
 const nb=p.map(()=>new Set());faces.forEach(f=>f.forEach((a,i)=>{const b=f[(i+1)%f.length];nb[a].add(b);nb[b].add(a)}));const NB=nb.map(s=>[...s]);
 for(let it=0;it<8;it++){const d=p.map((q,i)=>{if(!relax[i])return null;const c=NB[i].reduce((a,k)=>V.add(a,p[k]),[0,0,0]).map(x=>x/NB[i].length);return V.sub(c,q)});// 줄어들지 않게 이웃 평균을 뺀다
  d.forEach((v,i)=>{if(!v)return;const m=NB[i].reduce((a,k)=>V.add(a,d[k]||[0,0,0]),[0,0,0]).map(x=>x/NB[i].length);p[i]=V.add(p[i],V.mul(V.sub(v,V.mul(m,.75)),relax[i]))})}
 // ── 웨이트: 이웃과 번지게 한 뒤 큰 것 넷만 ──
 let W=w.map(o=>{const a=new Float32Array(bones.length);for(const k in o){if(!(k in BI))throw new Error('본 없음 '+k);a[BI[k]]+=o[k]}return a});
 for(let it=0;it<4;it++)W=W.map((a,i)=>{if(Math.abs(p[i][0])>.33)return a;const o=a.map(x=>x*.5);NB[i].forEach(k=>W[k].forEach((x,b)=>o[b]+=x*.5/NB[i].length));return o});
 const skin=W.map(a=>{const t=[...a].map((x,i)=>[i,x]).filter(x=>x[1]>.004).sort((x,y)=>y[1]-x[1]).slice(0,4),s=t.reduce((q,x)=>q+x[1],0);return t.map(([i,x])=>[i,x/s])});
 // ── 면 방향 통일 ──
 const em=new Map();faces.forEach((f,i)=>f.forEach((a,k)=>{const b=f[(k+1)%f.length],e=a<b?a+'_'+b:b+'_'+a;(em.get(e)||em.set(e,[]).get(e)).push([i,a<b])}));
 const seen=new Uint8Array(faces.length),flip=new Uint8Array(faces.length),st=[0];seen[0]=1;let bad=0,open=0;while(st.length){const i=st.pop(),f=faces[i];f.forEach((a,k)=>{const b=f[(k+1)%f.length],e=a<b?a+'_'+b:b+'_'+a;const me=a<b;for(const[o,d]of em.get(e))if(o!==i&&!seen[o]){seen[o]=1;flip[o]=(d===me)?1-flip[i]:flip[i];st.push(o)}})}
 for(const l of em.values()){if(l.length===1)open++;if(l.length>2)bad++}
 faces.forEach((f,i)=>flip[i]&&f.reverse());let vol=0;const tri=()=>faces.flatMap(f=>f.length===4?[f[0],f[1],f[2],f[0],f[2],f[3]]:f);let idx=tri();const O=[0,.5,0];for(let i=0;i<idx.length;i+=3){const[a,b,c]=[0,1,2].map(k=>V.sub(p[idx[i+k]],O));vol+=V.dot(a,V.cross(b,c))}if(vol<0){faces.forEach(f=>f.reverse());idx=tri()}
 return{p,faces,idx,skin,info:{verts:p.length,tris:idx.length/3,open,bad,parts:seen.every(x=>x)?1:'끊김'}}}

// ── 자세 ── {본: [x도,y도,z도]} 앞에서부터 z·y·x 순으로 곱한다
const rot=([x,y,z])=>{const r=PI/180,[a,b,c]=[x*r,y*r,z*r],[sa,ca,sb,cb,sc,cc]=[Math.sin(a),Math.cos(a),Math.sin(b),Math.cos(b),Math.sin(c),Math.cos(c)];return[[cc*cb,cc*sb*sa-sc*ca,cc*sb*ca+sc*sa],[sc*cb,sc*sb*sa+cc*ca,sc*sb*ca-cc*sa],[-sb,cb*sa,cb*ca]]};
const mm=(A,B)=>A.map(r=>[0,1,2].map(k=>r[0]*B[0][k]+r[1]*B[1][k]+r[2]*B[2][k])),mv=(A,v)=>A.map(r=>V.dot(r,v));
function solve(pose={}){const G=[];bones.forEach((b,i)=>{const pr=b.parent?G[BI[b.parent]]:null,q=pose[b.name],W=q&&q.W,R0=W?null:rot(q||[0,0,0]),o=pr?V.sub(b.p,bones[BI[b.parent]].p):V.add(b.p,pose.move||[0,0,0]);G[i]=pr?{R:W||mm(pr.R,R0),t:V.add(pr.t,mv(pr.R,o))}:{R:R0,t:o};if(q&&q.tw!==undefined){G[i].tw=q.tw;G[i].up=q.up}});return G}
// 비틀림은 한 관절에서 꺾이지 않고 뼈를 따라 퍼진다: 아래팔은 팔꿈치 0→손목 1, 위팔은 어깨에서 풀리고 팔꿈치에서 다 돈다
const twist=(v,g)=>{const t=clamp(Math.abs(v[0])/(g.up?.141:.136)),a=g.tw*(g.up?1-t:t),c=Math.cos(a),s=Math.sin(a);return[v[0],c*v[1]-s*v[2],s*v[1]+c*v[2]]};
function skinPts(pts,skin,G){return pts.map((q,i)=>{let o=[0,0,0];for(const[b,w]of skin[i]){let v=V.sub(q,bones[b].p);if(G[b].tw!==undefined)v=twist(v,G[b]);o=V.add(o,V.mul(V.add(mv(G[b].R,v),G[b].t),w))}return o})}
const both=(o)=>{const r={};for(const k in o){r['left'+k]=o[k];r['right'+k]=[o[k][0],-o[k][1],-o[k][2]]}return r};
// 스테이지에 올릴 메시. 크기 K배
function posed(m,pose,K,color){const p=skinPts(m.p,m.skin,solve(pose)).map(q=>V.mul(q,K)),n=p.map(()=>[0,0,0]);for(let i=0;i<m.idx.length;i+=3){const t=[m.idx[i],m.idx[i+1],m.idx[i+2]],f=V.cross(V.sub(p[t[1]],p[t[0]]),V.sub(p[t[2]],p[t[0]]));t.forEach(k=>n[k]=V.add(n[k],f))}const c=M.hex(color);return{p,n:n.map(V.norm),t:p.map(()=>[0,0]),c:p.map(()=>c),idx:m.idx}}
function wire(m,s,color){const c=M.hex(color),e=new Set(),idx=[];m.faces.forEach(f=>f.forEach((a,i)=>{const b=f[(i+1)%f.length],k=a<b?a+'_'+b:b+'_'+a;if(!e.has(k)){e.add(k);idx.push(a,b)}}));return{p:s.p.map((q,i)=>V.add(q,V.mul(s.n[i],.006))),n:s.n,t:s.t,c:s.p.map(()=>c),idx}}
// ── 팔: 관절 각도로 되돌려 재고 한계 안에서만 자세를 고른다 ──
const fr=(x,y)=>{const z=V.cross(x,y);return[0,1,2].map(i=>[x[i],y[i],z[i]])},T_=A=>[0,1,2].map(i=>A.map(r=>r[i])),map=(x0,y0,x,y)=>mm(fr(x,y),T_(fr(x0,y0))),pp=(v,x)=>V.norm(V.sub(v,V.mul(x,V.dot(v,x)))),DG=180/PI;
const shortest=(a,b,v)=>{const x=V.cross(a,b),c=V.dot(a,b);if(c<-.9999)return V.mul(v,-1);return V.add(V.add(v,V.cross(x,v)),V.mul(V.cross(x,V.cross(x,v)),1/(1+c)))};
// 든 각도의 한계는 방위마다 다르다: 뒤 60, 옆 180, 앞 172, 몸 앞을 가로질러 40(사이 값은 보간한 추정)
const EL=table([[-90,60],[-45,110],[0,180],[90,172],[135,120],[180,40],[270,60]]);
// 팔꿈치·엎침·뒤침은 CDC 20~44세 여성 평균, 손목·어깨 돌림은 AAOS
const LIM={elbow:[-5,150],rot:[-90,80],pro:[-90.6,82],flex:[-70,80],dev:[-30,20]},REST={elev:15,elbow:70,rot:10,pro:10,flex:-8,dev:-4};
// 엎침 0 = 엄지가 팔오금 쪽(중립), +엎침 −뒤침. 손목 flex +굽힘 −폄, dev +노쪽(엄지) −자쪽. rot +안쪽 돌림
function angles(side,Rt,D1,b1,D2,b2,f,n){const q=v=>[v[0]*side,v[1],v[2]],Ti=T_(Rt),d=q(mv(Ti,D1)),b=q(mv(Ti,b1)),b0=shortest([0,-1,0],d,[0,0,1]);[D1,b1,D2,b2,f,n]=[D1,b1,D2,b2,f,n].map(q);
 let az=Math.atan2(d[2],d[0])*DG;if(az<-90)az+=360;const np=pp(shortest(f,D2,n),D2),y2=V.cross(b2,D2),th=Math.atan2(-V.dot(np,b2),-V.dot(np,y2))*DG;let pro=90+th;if(pro>180)pro-=360;
 return{elev:Math.acos(clamp(-d[1],-1,1))*DG,az,rot:Math.atan2(V.dot(V.cross(b0,b),d),V.dot(b0,b))*DG,elbow:Math.acos(clamp(V.dot(D1,D2),-1,1))*DG*(V.dot(D2,b1)<-.01?-1:1),pro,flex:Math.atan2(V.dot(f,np),V.dot(f,D2))*DG,dev:Math.asin(clamp(V.dot(f,V.cross(D2,V.mul(np,-1))),-1,1))*DG}}
function over(a){const o=[],r=x=>Math.round(x);if(a.elev>EL(a.az)[0])o.push(`어깨 들기 ${r(a.elev)}>${r(EL(a.az)[0])}`);for(const[k,l]of Object.entries(LIM))if(a[k]<l[0]-.5||a[k]>l[1]+.5)o.push(`${{elbow:'팔꿈치',rot:'어깨 돌림',pro:'엎침/뒤침',flex:'손목 굽힘/폄',dev:'손목 편위'}[k]} ${r(a[k])} (${l[0]}~${l[1]})`);return o}
const measure=(pose,side)=>{const S=side>0?'left':'right',G=solve(pose),R=n=>G[BI[n]].R,X=[side,0,0],Z=[0,0,1];return angles(side,R('upperChest'),mv(R(S+'UpperArm'),X),mv(R(S+'UpperArm'),Z),mv(R(S+'LowerArm'),X),mv(R(S+'LowerArm'),Z),mv(R(S+'Hand'),X),mv(R(S+'Hand'),[0,-1,0]))};
// 몸통과 겹친 깊이(가슴 기준 타원)
const TB=table([[.53,.0945,-.051,.05],[.60,.0755,-.042,.0655],[.66,.0555,-.02,.063],[.69,.060,-.026,.070],[.72,.0665,-.037,.076],[.75,.0675,-.044,.064],[.79,.064,-.046,.034]]);
const inTorso=(q,m)=>{if(q[1]>.80||q[1]<.5)return 0;const[r,b,f]=TB(q[1]),v=Math.hypot(q[0]/(r+m),(q[2]-(f+b)/2)/((f-b)/2+m));return Math.max(0,1-v)};
const sq=(v,l,rest)=>{const h=v>rest?l[1]-rest:rest-l[0],x=(v-rest)/h;return x*x+(Math.abs(x)>.85?40*Math.pow(Math.abs(x)-.85,2)*10:0)};
// 손목 자리와 손 방향(f 손가락, n 손바닥이 보는 쪽)을 받아, 팔꿈치가 도는 자리를 관절이 가장 편한 곳으로 고른다
function arm(pose,side,{wrist,f,n},all=true){const S=side>0?'left':'right',G=solve(pose),a=G[BI[S+'UpperArm']].t,Rt=G[BI.upperChest].R,gc=G[BI.chest],l1=.141,l2=.136,to=V.sub(wrist,a),far=V.len(to)-(l1+l2-.004),d=Math.min(V.len(to),l1+l2-.004),u=V.norm(to),c=(l1*l1+d*d-l2*l2)/(2*l1*d);
 f=V.norm(f);n=pp(n,f);const p0=pp(Math.abs(u[1])<.9?[0,1,0]:[1,0,0],u),p1=V.cross(u,p0),loc=q=>V.add(mv(T_(gc.R),V.sub(q,gc.t)),bones[BI.chest].p);let best=null;
 for(let k=0;k<60;k++){const w=k/60*2*PI,pv=V.add(V.mul(p0,Math.cos(w)),V.mul(p1,Math.sin(w))),e=V.add(V.mul(u,c*l1),V.mul(pv,Math.sqrt(1-c*c)*l1)),D1=V.norm(e),D2=V.norm(V.sub(V.mul(u,d),e)),b1=pp(D2,D1),kk=V.dot(D2,D1),b2=V.norm(V.sub(V.mul(b1,kk),V.mul(D1,Math.sqrt(1-kk*kk))));
  const g=angles(side,Rt,D1,b1,D2,b2,f,n);let s=7*sq(g.elev,[0,EL(g.az)[0]+1],REST.elev)+(far>0?far*far*4e4:0);for(const x in LIM)s+=(x==='flex'?2:1)*sq(g[x],LIM[x],REST[x]);
  const E=V.add(a,V.mul(D1,l1));for(const t of[0,.35,.7,1])s+=60*inTorso(loc(V.add(E,V.mul(D2,l2*t))),.020);s+=60*inTorso(loc(V.add(a,V.mul(D1,l1*.75))),.012);
  if(!best||s<best.s)best={s,g,D1,D2,b1,b2,E}}
 if(!all)return best;const{D1,D2,b1,b2,g}=best,X=[side,0,0],Z=[0,0,1],W1=map(X,Z,D1,b1),l=mv(T_(W1),shortest(X,D1,Z));
 return{pose:{...pose,[S+'UpperArm']:{W:W1,tw:Math.atan2(-l[1],l[2]),up:1},[S+'LowerArm']:{W:map(X,Z,D2,b2),tw:(g.pro-90)/DG},[S+'Hand']:{W:map(X,[0,-1,0],f,n)}},...best,over:over(g)}}
// gen(변수들)이 내는 손 자리 가운데 팔이 가장 편한 것을 찾는다
function reach(pose,side,gen,x0,lim,step){const cost=x=>{const h=gen(x);return arm(pose,side,h,false).s+(h.cost||0)};let b=x0.slice(),c=cost(b);for(const m of[1,.5,.25,.12])for(let it=0;it<10;it++){let g=false;for(let i=0;i<b.length;i++)for(const s of[1,-1]){const y=b.slice();y[i]=clamp(y[i]+s*step[i]*m,...lim[i]);const e=cost(y);if(e<c-1e-6){b=y;c=e;g=true}}if(!g)break}return{...arm(pose,side,gen(b)),x:b}}
// 팔꿈치 쪽(pole)을 못 박은 자세를 재기만 한다
function probe(pose,side,wrist,pole,f,n){const S=side>0?'left':'right',G=solve(pose),a=G[BI[S+'UpperArm']].t,l1=.141,l2=.136,to=V.sub(wrist,a),d=Math.min(V.len(to),l1+l2-.002),u=V.norm(to),c=(l1*l1+d*d-l2*l2)/(2*l1*d),e=V.add(V.mul(u,c*l1),V.mul(pp(pole,u),Math.sqrt(1-c*c)*l1)),D1=V.norm(e),D2=V.norm(V.sub(V.mul(u,d),e)),b1=pp(D2,D1);f=V.norm(f);return angles(side,G[BI.upperChest].R,D1,b1,D2,V.mul(pp(D1,D2),-1),f,pp(n,f))}
window.Body={arm,probe,reach,measure,over,map,mt:T_,mm,mv,build,bones,BI,solve,skinPts,posed,wire,both};
})();
