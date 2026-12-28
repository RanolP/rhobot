// VRM 1.0 내보내기: Stage에 올린 부품을 T포즈의 스킨 메시와 MToon 재질로 옮긴다.
// 부품은 셋 중 하나로 T포즈에 되돌린다: 자세 전 점이 있으면 그대로(rig.p), 웨이트만 있으면 섞은 행렬의 역으로(rig.skin), 붙는 뼈만 있으면 그 뼈로(rig.on)
(function(){
const {V,clamp}=M,H=1.5/* 키 1 = 1.5m */,TW=3,BI=Body.BI,B=Body.bones;
const lin=x=>x<=.04045?x/12.92:Math.pow((x+.055)/1.055,2.4),T=A=>[0,1,2].map(i=>A.map(r=>r[i])),mm=(A,Q)=>A.map(r=>[0,1,2].map(k=>r[0]*Q[0][k]+r[1]*Q[1][k]+r[2]*Q[2][k]));
const inv=m=>{const c=[V.cross(m[1],m[2]),V.cross(m[2],m[0]),V.cross(m[0],m[1])],d=V.dot(m[0],c[0]);return T(c).map(r=>r.map(x=>x/d))};
const rx=a=>[[1,0,0],[0,Math.cos(a),-Math.sin(a)],[0,Math.sin(a),Math.cos(a)]];
const quat=m=>{const t=m[0][0]+m[1][1]+m[2][2];let q;if(t>0){const s=2*Math.sqrt(t+1);q=[(m[2][1]-m[1][2])/s,(m[0][2]-m[2][0])/s,(m[1][0]-m[0][1])/s,s/4]}else{const i=[0,1,2].sort((a,b)=>m[b][b]-m[a][a])[0],j=(i+1)%3,k=(i+2)%3,s=2*Math.sqrt(1+m[i][i]-m[j][j]-m[k][k]);q=[];q[i]=s/4;q[j]=(m[j][i]+m[i][j])/s;q[k]=(m[k][i]+m[i][k])/s;q[3]=(m[k][j]-m[j][k])/s}const l=Math.hypot(...q);return q.map(x=>x/l)};

// 관절 = 소체의 뼈 + 비틀림 뼈. 표준 스키닝에는 뼈를 따라 퍼지는 비틀림이 없어서, 팔마다 셋으로 나눠 돌린다
function joints(G){const J=B.map((b,i)=>({name:b.name,parent:b.parent?BI[b.parent]:-1,p:b.p,R:G[i].R,t:G[i].t,L:b.parent?mm(T(G[BI[b.parent]].R),G[i].R):G[i].R})),tw={};
 B.forEach((b,i)=>{if(!/(Upper|Lower)Arm$/.test(b.name))return;tw[i]=[i];for(let k=1;k<=TW;k++){const L=rx((G[i].tw||0)*k/TW);tw[i].push(J.length);J.push({name:b.name+'Twist'+k,parent:i,p:b.p,R:mm(G[i].R,L),t:G[i].t,L})}});return{J,tw}}
const spread=(sk,q,tw)=>{const o={};for(const[b,w]of sk){if(!tw[b]){o[b]=(o[b]||0)+w;continue}const up=/Upper/.test(B[b].name),t=clamp(Math.abs(q[0]-B[b].p[0])/(up?.141:.136)),s=(up?1-t:t)*TW,i=Math.min(TW-1,Math.floor(s)),f=s-i;o[tw[b][i]]=(o[tw[b][i]]||0)+w*(1-f);o[tw[b][i+1]]=(o[tw[b][i+1]]||0)+w*f}
 const l=Object.entries(o).map(([b,w])=>[+b,w]).filter(x=>x[1]>1e-4).sort((a,b)=>b[1]-a[1]).slice(0,4),s=l.reduce((a,x)=>a+x[1],0);return l.map(([b,w])=>[b,w/s])};
const blend=(sk,J)=>{const R=[[0,0,0],[0,0,0],[0,0,0]];let t=[0,0,0];for(const[b,w]of sk){const j=J[b],c=V.sub(j.t,Body.mv(j.R,j.p));for(let r=0;r<3;r++)for(let k=0;k<3;k++)R[r][k]+=w*j.R[r][k];t=V.add(t,V.mul(c,w))}return{I:inv(R),t}};

// 흔들리는 사슬(VRMC_springBone): 사슬마다 노드를 줄줄이 달고, 마지막 노드는 끝자리만 알린다. ids[0]은 부모 뼈
function chainJoints(J,chains){for(const c of chains){c.ids=[BI[c.parent]];c.pts.forEach((p,k)=>c.ids.push(J.push({name:c.name+'_'+k,parent:c.ids[k],p,L:[[1,0,0],[0,1,0],[0,0,1]]})-1))}}
function springs(C){const colliders=[],colliderGroups=[],gi={},at=(q,b)=>V.mul(V.sub(q,B[BI[b]].p),H);
 for(const[name,l]of Object.entries(C.colliders)){gi[name]=colliderGroups.length;colliderGroups.push({name,colliders:l.map(([b,p,r,e])=>colliders.push({node:BI[b],shape:e?{capsule:{offset:at(p,b),radius:r*H,tail:at(e,b)}}:{sphere:{offset:at(p,b),radius:r*H}}})-1)})}
 return{specVersion:'1.0',colliders,colliderGroups,springs:C.chains.map(c=>({name:c.name,joints:c.ids.slice(1).map((node,k,a)=>k<a.length-1?{node,hitRadius:c.radius*H,stiffness:c.stiffness,gravityPower:c.gravity,gravityDir:[0,-1,0],dragForce:c.drag}:{node}),...(c.hit.length&&{colliderGroups:c.hit.map(g=>gi[g])})}))}}

function rest(e,K,{J,tw},chains){const g=e.src,r=e.rig;if(!r)throw new Error('뼈가 정해지지 않은 부품');const on=r.on!==undefined&&[[BI[r.on],1]],skin=[],p=[],n=[];
 g.p.forEach((q,i)=>{const sk=r.p?spread(r.skin[i],r.p[i],tw):on||r.skin[i].filter(x=>x[1]>1e-4),m=blend(sk,J);skin.push(sk);p.push(r.p?r.p[i]:Body.mv(m.I,V.sub(V.mul(q,1/K),m.t)));n.push(V.norm(Body.mv(m.I,g.n[i])));if(r.sway){const o={};for(const[c,k,w]of r.sway(p[i])){const b=chains[c].ids[k+1];o[b]=(o[b]||0)+w}skin[i]=Object.entries(o).map(([b,w])=>[+b,w]).filter(x=>x[1]>1e-4)}});return{p,n,skin,idx:g.idx,t:g.t.map(([u,v])=>[u,1-v]),c:g.c}}

// 손: 그림의 손은 쥔 모양 그대로 뽑은 살이라 펼 수 없다. 편 손을 따로 뽑아 마디마다 웨이트를 주고, 쥔 각도는 뼈의 회전으로 옮긴다
const HN=[...['Index','Middle','Ring','Little'].map(f=>['Proximal','Intermediate','Distal'].map(k=>f+k)),['Metacarpal','Proximal','Distal'].map(k=>'Thumb'+k)],CM=Hand.CM;
const chains=p=>[...Hand.F.map(([n],f)=>Hand.finger(f,p[n],p.spread?p.spread[f]:0)),Hand.thumb(p.thumb)],FLAT=Hand.POSES.flat;
function handJoints(J,s,pose){const S=s>0?'left':'right',h=J[BI[S+'Hand']],mir=v=>[s*v[0],v[1],v[2]],a=chains(FLAT),b=chains(pose),basis=(g,k)=>T([g.dir[k],g.pad[k],V.cross(g.dir[k],g.pad[k])]);
 HN.forEach((l,f)=>{let pr=h;l.forEach((n,k)=>{const j=J[BI[S+n]],R=mm(basis(b[f],k),T(basis(a[f],k))).map((r,y)=>r.map((x,z)=>(y===0?s:1)*(z===0?s:1)*x));j.p=V.add(h.p,V.mul(mir(a[f].P[k]),CM));j.t=V.add(h.t,V.mul(Body.mv(h.R,mir(b[f].P[k])),CM));j.R=mm(h.R,R);j.L=mm(T(pr.R),j.R);pr=j})})}
let FH=null;
function handParts(J,tw,s,mats){const S=s>0?'left':'right',H=FH=FH||Hand.build(FLAT,{h:.11}),h=J[BI[S+'Hand']],g=chains(FLAT),at=(P,d,k,q,b)=>M.sm(V.dot(V.sub(q,P[k]),d[k])/(2*b)+.5);
 // 마디 k의 앞뒤로 b cm에 걸쳐 옮아간다. 손목 뒤는 아래팔을 따른다
 const wt=(q,f)=>{const o={},{P,dir}=g[f],th=f===4,a=[0,1,2].map(k=>at(P,dir,k,q,k?.45:.7));let m=a[0];if(th){const d=Math.min(...dir.map((e,k)=>V.len(V.sub(q,V.lerp(P[k],P[k+1],clamp(V.dot(V.sub(q,P[k]),e)/V.len(V.sub(P[k+1],P[k]))))))));m=1-M.sm((d-1)/1.5)}
  const w=[1-m,m*(1-a[1]),m*a[1]*(1-a[2]),m*a[1]*a[2]],e=1-M.sm((q[0]+.8)/1.6);['Hand',...HN[f]].forEach((n,k)=>o[BI[S+n]]=w[k]*(1-e));o[BI[S+'LowerArm']]=e;return o};
 const near=q=>{let b=0,m=9;for(let f=0;f<4;f++){const{P}=g[f],u=clamp((q[0]-P[0][0])/(P[3][0]-P[0][0])),d=Math.abs(q[2]-M.lerp(P[0][2],P[3][2],u));if(d<m){m=d;b=f}}return b};
 const palm=q=>{const o=wt(q,near(q)),t=wt(q,4),b=HN[4].map(n=>BI[S+n]),k=b.reduce((s,i)=>s+t[i],0);for(const i in o)o[i]*=1-k;b.forEach(i=>o[i]=t[i]);return o};
 const mk=(m,f,mat)=>{const p=m.p.map(q=>V.add(h.p,V.mul([s*q[0],q[1],q[2]],CM))),idx=m.idx.slice();if(s<0)for(let i=0;i<idx.length;i+=3)[idx[i+1],idx[i+2]]=[idx[i+2],idx[i+1]];return{mat,rest:{p,n:m.n.map(q=>[s*q[0],q[1],q[2]]),skin:m.p.map((q,i)=>spread(Object.entries(f(q)).filter(x=>x[1]>1e-3).map(([b,w])=>[+b,w]),p[i],tw)),idx,t:m.t,c:m.c}}};
 return[mk(H.skin[0],palm,mats[0]),...H.skin.slice(1).map((m,f)=>mk(m,q=>wt(q,f),mats[0])),...H.nails.map((m,f)=>mk(m,q=>wt(q,f),mats[1]))]/* 손금은 뺀다. 굽히면 살에서 떠 실오라기로 보인다 */}

// 두 색 사이로 번지는 정점색은 가로로 긴 색띠와 u 좌표로 옮긴다(MToon은 정점색을 안 읽는다)
const ramps=new Map();
function ramp(m,mk){const far=a=>m.c.reduce((b,c)=>V.len(V.sub(c,a))>V.len(V.sub(b,a))?c:b),a=far(m.c[0]),b=far(a),d=V.sub(b,a),l=V.dot(d,d),css=c=>`rgb(${c.map(v=>Math.round(v*255))})`,k=css(a)+css(b);if(!ramps.has(k)){const cv=mk(64,1),x=cv.getContext('2d');for(let i=0;i<64;i++){x.fillStyle=css(V.lerp(a,b,i/63));x.fillRect(i,0,1,1)}cv.smp=2;ramps.set(k,cv)}m.t=m.c.map(c=>[(clamp(V.dot(V.sub(c,a),d)/l)*63+.5)/64,.5]);return ramps.get(k)}

// 머리 판: 결 그림 × 위아래 색 × 정수리의 윤기를 한 장에 굽는다. 윤기 식은 mold.js의 셰이더와 같고 시선만 수평으로 둔다
function bakeHair(cx,X,Y,S,m,map,stc,hc){const s=cx.canvas.ownerDocument.createElement('canvas');s.width=s.height=S;const c=s.getContext('2d',{willReadFrequently:true});c.drawImage(map,0,0,S,S);const im=c.getImageData(0,0,S,S),d=im.data,done=new Uint8Array(S*S);
 const px=(i,a)=>{if(done[i])return;done[i]=1;const P=[0,1,2].map(k=>a.reduce((s,[j,w])=>s+m.p[j][k]*w,0)),C=[0,1,2].map(k=>a.reduce((s,[j,w])=>s+m.c[j][k]*w,0)),r=V.norm(V.sub(P,hc)),az=Math.atan2(r[0],r[2]),w=Math.max(1-Math.pow((az+.62)/.60,2),.7-Math.pow((az-.62)/.46,2),.8-Math.pow((Math.abs(az)-2.35)/.60,2)),e=(r[1]-.56+.10*w)/(.17*Math.max(w,.001)),h=w>0&&e>0&&e<1?.85*(1-e)*(1-e*.3):0;for(let k=0;k<3;k++)d[i*4+k]=255*M.lerp(d[i*4+k]/255*C[k],stc[k],h)};
 for(let i=0;i<m.idx.length;i+=3){const f=[m.idx[i],m.idx[i+1],m.idx[i+2]],[a,b,q]=f.map(k=>m.t[k].map(x=>x*S-.5)),D=(b[0]-a[0])*(q[1]-a[1])-(q[0]-a[0])*(b[1]-a[1]);if(Math.abs(D)<1e-6)continue;const R=k=>[Math.max(0,Math.floor(Math.min(a[k],b[k],q[k]))),Math.min(S-1,Math.ceil(Math.max(a[k],b[k],q[k])))],[x0,x1]=R(0),[y0,y1]=R(1);
  for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){const v=((x-a[0])*(q[1]-a[1])-(q[0]-a[0])*(y-a[1]))/D,w=((b[0]-a[0])*(y-a[1])-(x-a[0])*(b[1]-a[1]))/D;if(v>-.02&&w>-.02&&v+w<1.02)px(y*S+x,[[f[0],1-v-w],[f[1],v],[f[2],w]])}}
 c.putImageData(im,0,0);cx.drawImage(s,X,Y)}

// 표정: 얼굴을 코 아래 가로줄에서 눈 띠와 입 띠로 갈라 재질을 따로 준다. 그래야 말하면서 눈을 깜빡인다.
// 그림 바꾸기는 uv 옮김이라 겹치면 더해지므로, 모든 띠를 쓰는 기분 표정은 깜빡임과 입 모양을 막는다. 첫 칸은 평소 얼굴
const MOODS=[['웃음','happy'],['놀람','surprised'],['시무룩','sad'],['화남','angry'],['편안','relaxed']],SEAM=.6804/.9/* 머리 메시의 열여덟째 고리 */,EYES=[['기본'],...MOODS,['깜빡','blink'],['왼눈','blinkLeft'],['오른눈','blinkRight'],['반쯤','halfBlink']],BANDS=[
 {name:'eyes',y:600,h:960,cells:EYES,tex:(C,e)=>C.faceTex(e,'기본',false),pick:v=>v<=SEAM},
 {name:'mouth',y:1540,h:360,cells:[['기본'],...MOODS,['아','aa'],['이','ih'],['우','ou'],['에','ee'],['오','oh']],tex:(C,e)=>C.faceTex('기본',e),pick:v=>v>SEAM},
 // 눈썹은 앞머리 앞에 뜬 반투명한 막. 눈 띠와 같은 칸을 쓴다
 {name:'brow',y:600,h:960,cells:EYES,tex:(C,e)=>C.browTex(e),pick:(v,u,z)=>v>.295&&v<.45&&Math.abs(u-.5)<.33&&z>.1,mat:{over:.72,sh:[1,1,1],line:[0,0,0],ow:0,th:.36,soft:.02,rim:0}}],CX=184,CW=1680,rowsOf=b=>Math.ceil(b.cells.length/2);
function faceBand(C,m,b,mk){const R=rowsOf(b),img=mk(CW*2,b.h*R),x=img.getContext('2d'),idx=[];b.cells.forEach(([e],i)=>{const t=b.tex(C,e),k=t.width/2048;x.drawImage(t,CX*k,b.y*k,CW*k,b.h*k,i%2*CW,(i>>1)*b.h,CW,b.h)});
 for(let i=0;i<m.idx.length;i+=3){const f=m.idx.slice(i,i+3),mid=g=>f.reduce((s,k)=>s+g(k),0)/3;if(b.pick(mid(k=>m.t[k][1]),mid(k=>m.t[k][0]),mid(k=>m.n[k][2])))idx.push(...f)}
 return{img,m:{...m,idx,...(b.mat&&{p:m.p.map(C.overBangs)}),t:m.t.map(([u,v])=>[(clamp(u*2048-CX,8,CW-8))/img.width,clamp(v*2048-b.y,8,b.h-8)/img.height])}}}
function expressions(mats){const preset={},custom={};BANDS.forEach(b=>b.cells.forEach(([,n],i)=>{if(!n)return;const to=n==='halfBlink'?custom:preset,mood=MOODS.some(x=>x[1]===n);(to[n]=to[n]||{isBinary:true,...(mood&&{overrideBlink:'block',overrideMouth:'block'}),textureTransformBinds:[]}).textureTransformBinds.push({material:mats[b.name],scale:[1,1],offset:[i%2/2,(i>>1)/rowsOf(b)]})}));return{preset,custom}}
function build(st,C){const doc=st.cv.ownerDocument,mk=(w,h)=>Object.assign(doc.createElement('canvas'),{width:w,height:h}),rig=joints(C.G),fists=[1,-1].flatMap(s=>C.hands[s]()),parts=st.ms.filter(e=>!e.mat.ghost&&!e.mat.over&&!fists.includes(e)),groups=new Map(),ids=new Map(),id=o=>ids.get(o)||ids.set(o,ids.size+1).get(o);
 const plates=parts.filter(e=>e.mat.hair&&e.mat.map),N=Math.ceil(Math.sqrt(plates.length)),CELL=512,hair=mk(N*CELL,Math.ceil(plates.length/N)*CELL),hx=hair.getContext('2d');chainJoints(rig.J,C.chains);
 for(const s of[1,-1]){handJoints(rig.J,s,C.handPose[s]);const m=C.hands[s]().map(e=>e.mat);parts.push(...handParts(rig.J,rig.tw,s,[m[0],m[6]]))}
 const jobs=parts.flatMap(e=>{const m=e.rest||rest(e,C.K,rig,C.chains);return e.mat===C.faceMat?BANDS.map(b=>({e:{...e,mat:b.mat||e.mat},band:b.name,...faceBand(C,m,b,mk)})):[{e,m,img:e.mat.map&&e.mat.map.cv}]});
 for(let{e,m,img,band}of jobs){const a=e.mat,held=e===C.letter;
  const pi=plates.indexOf(e);if(pi>=0){const x=pi%N,y=(pi/N)|0;bakeHair(hx,x*CELL,y*CELL,CELL,m,img,a.stc,C.headRest);img=hair;m.t=m.t.map(([u,v])=>[(x+clamp(u,.004,.996))/N,(y+clamp(v,.004,.996))*CELL/hair.height])}
  // 텍스처 없는 부품의 색: 면마다 한 색이면 색표, 번지면 색띠
  if(!img){const q=m.c.map(x=>x.join());if(m.idx.some((v,i)=>i%3&&q[v]!==q[m.idx[i-i%3]]))img=ramp(m,mk)}
  const key=[held,a.sh,a.line,a.ow,a.th,a.soft,a.rim,a.two,a.emit,img?id(img):0].join('|'),g=groups.get(key)||groups.set(key,{mat:a,img,held,band,p:[],n:[],t:[],c:[],skin:[],idx:[]}).get(key),k=g.p.length;
  for(const f of['p','n','t','c','skin'])for(const x of m[f])g[f].push(x);for(const i of m.idx)g.idx.push(i+k)}
 // ── glTF ──
 const bin=[],views=[],acc=[],images=[],textures=[],materials=[],prims=[],prop=[]/* 손에 든 편지는 끌 수 있게 노드를 나눈다 */;let off=0;
 const view=(u8,target)=>{views.push({buffer:0,byteOffset:off,byteLength:u8.length,...(target&&{target})});bin.push([off,u8]);off+=u8.length+3&~3;return views.length-1};
 const put=(arr,type,comp,n,target,extra)=>{acc.push({bufferView:view(new Uint8Array(arr.buffer),target),componentType:comp,count:arr.length/n,type,...extra});return acc.length-1};
 const f32=(l,type,n,x)=>put(new Float32Array(l.flat()),type,5126,n,34962,x),VT=34962;
 const tex=(cv,s)=>{const b=atob(cv.toDataURL('image/png').split(',')[1]),u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);images.push({bufferView:view(u),mimeType:'image/png'});textures.push({sampler:s,source:images.length-1});return textures.length-1},tid=new Map(),faceMats={};
 for(const g of groups.values()){const a=g.mat;let img=g.img,base=[1,1,1],s=img&&img.smp||0;
  if(!img){const u=[...new Set(g.c.map(c=>c.join()))];if(u.length===1)base=g.c[0];else{img=mk(u.length,1);const x=img.getContext('2d');u.forEach((c,i)=>{x.fillStyle=`rgb(${c.split(',').map(v=>Math.round(v*255))})`;x.fillRect(i,0,1,1)});g.t=g.c.map(c=>[(u.indexOf(c.join())+.5)/u.length,.5]);s=1}}
  if(img&&!tid.has(img))tid.set(img,tex(img,s));const map=img&&{index:tid.get(img)},bl=base.map(lin);if(g.band)faceMats[g.band]=materials.length;
  materials.push({name:g.band||'m'+materials.length,pbrMetallicRoughness:{baseColorFactor:[...bl,a.over||1],metallicFactor:0,roughnessFactor:1,...(map&&{baseColorTexture:map})},...(a.over&&{alphaMode:'BLEND'}),doubleSided:!!a.two&&!a.lined/* 안감이 따로 있으면 겉만 */,extensions:a.emit?{KHR_materials_unlit:{}}:{VRMC_materials_mtoon:{specVersion:'1.0',shadeColorFactor:bl.map((x,i)=>x*lin(a.sh[i])),...(map&&{shadeMultiplyTexture:map}),shadingShiftFactor:1-2*a.th,shadingToonyFactor:1-2*a.soft,giEqualizationFactor:.9,parametricRimColorFactor:a.rim>.1?[a.rim*.4,a.rim*.4,a.rim*.36]:[0,0,0],parametricRimFresnelPowerFactor:5,rimLightingMixFactor:1,...(a.ow>0?{outlineWidthMode:'worldCoordinates',outlineWidthFactor:.0011*H*a.ow,outlineColorFactor:a.line.map(lin),outlineLightingMixFactor:0}:{outlineWidthMode:'none'})}}});
  const P=g.p.map(q=>q.map(x=>Math.fround(x*H))),mm_=f=>[0,1,2].map(k=>P.reduce((o,q)=>f(o,q[k]),P[0][k])),jo=new Uint8Array(P.length*4),we=new Float32Array(P.length*4);g.skin.forEach((l,i)=>l.forEach(([b,w],k)=>{jo[i*4+k]=b;we[i*4+k]=w}));
  (g.held?prop:prims).push({attributes:{POSITION:f32(P,'VEC3',3,{min:mm_(Math.min),max:mm_(Math.max)}),NORMAL:f32(g.n,'VEC3',3),TEXCOORD_0:f32(g.t,'VEC2',2),JOINTS_0:put(jo,'VEC4',5121,4,VT),WEIGHTS_0:put(we,'VEC4',5126,4,VT)},indices:put(new Uint32Array(g.idx),'SCALAR',5125,1,34963),material:materials.length-1})}
 const{J}=rig,nodes=J.map(j=>({name:j.name,translation:(j.parent<0?j.p:V.sub(j.p,J[j.parent].p)).map(x=>x*H)}));J.forEach((j,i)=>{if(j.parent>=0)(nodes[j.parent].children=nodes[j.parent].children||[]).push(i)});
 const ibm=put(new Float32Array(J.flatMap(j=>[1,0,0,0,0,1,0,0,0,0,1,0,...j.p.map(x=>-x*H),1])),'MAT4',5126,16),body=nodes.push({name:'Courier',mesh:0,skin:0})-1,held=nodes.push({name:'Letter',mesh:1,skin:0})-1,root=nodes.push({name:'root',children:[BI.hips]})-1;
 const json={asset:{version:'2.0',generator:'rhobot atelier'},extensionsUsed:['VRMC_vrm','VRMC_springBone','VRMC_materials_mtoon','KHR_materials_unlit'],scene:0,scenes:[{nodes:[root,body,held]}],nodes,meshes:[{name:'Courier',primitives:prims},{name:'Letter',primitives:prop}],skins:[{joints:J.map((_,i)=>i),inverseBindMatrices:ibm,skeleton:BI.hips}],materials,textures,images,samplers:[{magFilter:9729,minFilter:9987,wrapS:10497,wrapT:10497},{magFilter:9728,minFilter:9728,wrapS:33071,wrapT:33071},{magFilter:9729,minFilter:9729,wrapS:33071,wrapT:33071}],accessors:acc,bufferViews:views,buffers:[{byteLength:off}],
  extensions:{VRMC_springBone:springs(C),VRMC_vrm:{specVersion:'1.0',meta:{name:'우편배달부',version:'1',authors:['rhobot'],licenseUrl:'https://vrm.dev/licenses/1.0/'},humanoid:{humanBones:Object.fromEntries(B.map((b,i)=>[b.name,{node:i}]))},expressions:expressions(faceMats)}}};
 const js=new TextEncoder().encode(JSON.stringify(json)),jl=js.length+3&~3,out=new Uint8Array(12+8+jl+8+off),dv=new DataView(out.buffer);out.fill(32,20,20+jl);out.set(js,20);[[0,0x46546C67],[4,2],[8,out.length],[12,jl],[16,0x4E4F534A],[20+jl,off],[24+jl,0x004E4942]].forEach(([o,x])=>dv.setUint32(o,x,true));bin.forEach(([o,u])=>out.set(u,28+jl+o));
 return{glb:out,pose:J.map(j=>[j.name,quat(j.L)]),hips:J[BI.hips].t.map(x=>x*H),info:{MB:+(out.length/1048576).toFixed(1),verts:prims.reduce((s,p)=>s+acc[p.attributes.POSITION].count,0),materials:materials.length,joints:J.length}}}
window.Vrm={build,H};
})();
