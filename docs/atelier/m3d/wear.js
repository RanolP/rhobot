// 옷·소품을 만드는 도구: 몸에서 껍질 뜨기, 면 위에 덧대기, 얇은 판, 땀, 합치기. 단위는 키=1
(function(){
const {V,hex,sm,lerp,clamp}=M;
// 광선이 메시를 처음 뚫고 나가는 자리
function hit(m,o,d,far){let best=null;const I=m.idx,P=m.p;for(let i=0;i<I.length;i+=3){const a=P[I[i]],b=P[I[i+1]],c=P[I[i+2]],e1=V.sub(b,a),e2=V.sub(c,a),h=V.cross(d,e2),det=V.dot(e1,h);if(Math.abs(det)<1e-14)continue;const f=1/det,s=V.sub(o,a),u=f*V.dot(s,h);if(u<-1e-6||u>1+1e-6)continue;const q=V.cross(s,e1),v=f*V.dot(d,q);if(v<-1e-6||u+v>1+1e-6)continue;const t=f*V.dot(e2,q);if(t<1e-6)continue;if(!best||(far?t>best.t:t<best.t))best={t,i,u,v}}
 if(!best)return null;const k=[0,1,2].map(j=>I[best.i+j]),w=[1-best.u-best.v,best.u,best.v];let n=[0,0,0];const N=normals(m);k.forEach((x,j)=>n=V.add(n,V.mul(N[x],w[j])));let sk;if(m.skin){const o={};k.forEach((x,j)=>m.skin[x].forEach(([b,s])=>o[b]=(o[b]||0)+s*Math.max(0,w[j])));sk=top4(o)}
 n=V.norm(n);if(V.dot(n,d)<0)n=V.mul(n,-1);return{p:V.add(o,V.mul(d,best.t)),n,skin:sk,t:best.t}}
const top4=o=>{const t=Object.entries(o).map(([b,s])=>[+b,s]).sort((a,b)=>b[1]-a[1]).slice(0,4),s=t.reduce((q,x)=>q+x[1],0)||1;return t.map(([b,x])=>[b,x/s])};
function normals(m){if(m.N)return m.N;const n=m.p.map(()=>[0,0,0]);for(let i=0;i<m.idx.length;i+=3){const[a,b,c]=[m.idx[i],m.idx[i+1],m.idx[i+2]],f=V.cross(V.sub(m.p[b],m.p[a]),V.sub(m.p[c],m.p[a]));n[a]=V.add(n[a],f);n[b]=V.add(n[b],f);n[c]=V.add(n[c],f)}return m.N=n.map(V.norm)}
const tris=f=>f.flatMap(f=>f.length===4?[f[0],f[1],f[2],f[0],f[2],f[3]]:f);
function orient(m){let v=0;const o=m.p[0];for(let i=0;i<m.idx.length;i+=3){const[a,b,c]=[0,1,2].map(k=>V.sub(m.p[m.idx[i+k]],o));v+=V.dot(a,V.cross(b,c))}if(v<0)for(let i=0;i<m.idx.length;i+=3){const x=m.idx[i+1];m.idx[i+1]=m.idx[i+2];m.idx[i+2]=x}m.N=null;return m}
// 몸 메시에서 면을 골라 부풀린 껍질. off(점)=띄움, it=매끈하게 펴는 횟수
function shell(b,keep,off,it=0,uv){const N=normals(b),map=new Map(),p=[],t=[],skin=[],src=[],faces=[];b.faces.forEach(f=>{const c=f.reduce((s,i)=>V.add(s,b.p[i]),[0,0,0]).map(x=>x/f.length);if(!keep(c,f.map(i=>b.p[i])))return;faces.push(f.map(i=>{if(!map.has(i)){map.set(i,p.length);p.push(V.add(b.p[i],V.mul(N[i],off(b.p[i]))));t.push(uv?uv(b.p[i]):[0,0]);skin.push(b.skin[i]);src.push(i)}return map.get(i)}))});
 const cnt={},nb=p.map(()=>new Set());faces.forEach(f=>f.forEach((a,i)=>{const c=f[(i+1)%f.length],k=a<c?a+'_'+c:c+'_'+a;cnt[k]=(cnt[k]||0)+1;nb[a].add(c);nb[c].add(a)}));const bd=new Map();for(const k in cnt)if(cnt[k]===1){const[a,c]=k.split('_').map(Number);(bd.get(a)||bd.set(a,[]).get(a)).push(c);(bd.get(c)||bd.set(c,[]).get(c)).push(a)}
 for(let i=0;i<it;i++){const q=p.map((x,k)=>{const n=bd.get(k)||[...nb[k]],m=n.reduce((s,j)=>V.add(s,p[j]),[0,0,0]).map(v=>v/n.length);return V.lerp(x,m,.5)});q.forEach((x,k)=>p[k]=x)}
 return{p,faces,idx:tris(faces),t,skin,edge:bd}}
// 닫힌 얇은 판: fo/fi(u,v) → 겉과 속의 자리
function slab(nu,nv,fo,fi,{closed=false,skin}={}){const p=[],t=[],R=[],sk=[];const N=closed?nu:nu+1;for(let i=0;i<N;i++){const u=i/nu,r=[];for(let j=0;j<=nv;j++){const o=fo(u,j/nv);r.push(p.length);p.push(o.p||o);t.push([u,j/nv]);sk.push(o.skin||skin)}for(let j=nv;j>=0;j--){const o=fi(u,j/nv);r.push(p.length);p.push(o.p||o);t.push([u,j/nv]);sk.push(o.skin||skin)}R.push(r)}
 const f=[],L=2*nv+2;for(let i=0;i<(closed?N:N-1);i++){const A=R[i],B=R[(i+1)%N];for(let k=0;k<L;k++){const q=(k+1)%L;f.push([A[k],A[q],B[q],B[k]])}}if(!closed)for(const[r,e]of[[R[0],0],[R[N-1],1]])for(let j=0;j<nv;j++){const q=[r[j],r[j+1],r[L-2-j],r[L-1-j]];f.push(e?q:q.reverse())}
 return orient({p,t,idx:tris(f),skin:sk[0]?sk:null})}
// ref 면 위에 붙는 판. ray(u,v)→[o,d]
function patch(ref,nu,nv,ray,off,th,o={}){let last;const memo={},H=(u,v)=>{const k=u.toFixed(5)+v.toFixed(5);if(!memo[k]){const[a,d]=ray(u,v);memo[k]=hit(ref,a,d,o.far)||last;if(!memo[k])throw new Error('면을 못 만남 '+k);last=memo[k]}return memo[k]};const f=typeof off==='function'?off:()=>off;
 return slab(nu,nv,(u,v)=>{const h=H(u,v);return{p:V.add(h.p,V.mul(h.n,f(u,v)+th)),skin:h.skin}},(u,v)=>{const h=H(u,v);return{p:V.add(h.p,V.mul(h.n,f(u,v)-.0006)),skin:h.skin}},o)}
// 모서리가 선 상자. 반지름 벡터 셋
function box(c,x,y,z){const p=[],idx=[],t=[];for(const[a,b,n]of[[x,y,z],[y,z,x],[z,x,y]])for(const s of[1,-1]){const k=p.length;[[-1,-1],[1,-1],[1,1],[-1,1]].forEach(([i,j])=>{p.push(V.add(c,V.add(V.mul(n,s),V.add(V.mul(a,i),V.mul(b,j)))));t.push([(i+1)/2,(j+1)/2])});idx.push(k,k+1,k+2,k,k+2,k+3)}
 for(let i=0;i<idx.length;i+=3){const[a,b,d]=[0,1,2].map(k=>p[idx[i+k]]),f=V.cross(V.sub(b,a),V.sub(d,a)),m=V.sub(V.mul(V.add(V.add(a,b),d),1/3),c);if(V.dot(f,m)<0){const q=idx[i+1];idx[i+1]=idx[i+2];idx[i+2]=q}}return{p,idx,t}}
const bar=(a,b,r,up=[0,0,1])=>{const d=V.sub(b,a),l=V.len(d),D=V.norm(d),s=V.norm(V.cross(D,Math.abs(V.dot(D,up))>.95?[1,0,0]:up)),u=V.cross(s,D);return box(V.lerp(a,b,.5),V.mul(D,l/2+r*.6),V.mul(s,r),V.mul(u,r))};
// 땀: 점들을 따라 짧은 조각을 놓는다. nor(점)→겉쪽
function stitch(pts,nor,{on=.0024,gap=.0018,w=.00045,h=.0005}={}){const L=[0];for(let i=1;i<pts.length;i++)L.push(L[i-1]+V.len(V.sub(pts[i],pts[i-1])));const at=s=>{let i=0;while(i<L.length-2&&s>L[i+1])i++;return V.lerp(pts[i],pts[i+1],clamp((s-L[i])/(L[i+1]-L[i]||1)))},o=[];for(let s=gap/2;s+on<L[L.length-1];s+=on+gap){const a=at(s),b=at(s+on),n=V.norm(nor(a)),d=V.norm(V.sub(b,a));o.push(box(V.lerp(a,b,.5),V.mul(d,on/2),V.mul(V.norm(V.cross(d,n)),w),V.mul(n,h)))}return merge(o)}
function merge(l){const o={p:[],idx:[],t:[],c:[],skin:[],n:[]};let sk=true;l.forEach(m=>{const k=o.p.length;const n=normals(m);m.p.forEach((q,i)=>{o.p.push(q);o.n.push(n[i]);o.t.push(m.t?m.t[i]:[0,0]);o.c.push(m.c?m.c[i]:[1,1,1]);if(m.skin)o.skin.push(m.skin[i]);else sk=false});m.idx.forEach(i=>o.idx.push(i+k))});if(!sk)o.skin=null;return o}
const col=(m,c)=>{const h=typeof c==='function'?null:hex(c);m.c=m.p.map((q,i)=>h||c(q,m.t[i]));return m};
const xf=(m,f)=>orient({...m,p:m.p.map(f)});
const rigid=(m,b)=>{m.skin=m.p.map(()=>[[Body.BI[b],1]]);return m};
// 뼈대 자세를 입혀 무대에 올릴 꼴로. 뼈가 없으면 그대로 둔다
function put(m,G,K){const p=(m.skin&&G?Body.skinPts(m.p,m.skin,G):m.p),q={p,idx:m.idx},n=normals(q);return{p:p.map(x=>V.mul(x,K)),n,t:m.t||p.map(()=>[0,0]),c:m.c||p.map(()=>[1,1,1]),idx:m.idx}}
const canvas=(w,h,fn)=>{const c=Object.assign(document.createElement('canvas'),{width:w,height:h});fn(c.getContext('2d'),w,h);return c};
window.W={hit,normals,shell,slab,patch,box,bar,stitch,merge,col,xf,rigid,put,canvas,orient};
})();
