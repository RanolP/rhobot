// 작은 모델링 엔진(외부 라이브러리 없음): 링 로프트·튜브로 쿼드 메시를 만들고 WebGL2로 툰 셰이딩·외곽선·그림자를 그린다.
(function(){
const V={add:(a,b)=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]],sub:(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]],mul:(a,s)=>[a[0]*s,a[1]*s,a[2]*s],dot:(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2],cross:(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],len:a=>Math.hypot(a[0],a[1],a[2]),norm:a=>{const l=Math.hypot(a[0],a[1],a[2])||1;return[a[0]/l,a[1]/l,a[2]/l]},lerp:(a,b,t)=>a.map((x,i)=>x+(b[i]-x)*t)};
const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),lerp=(a,b,t)=>a+(b-a)*t,sm=t=>{t=clamp(t);return t*t*(3-2*t)};
const hex=h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16)/255);
// 임의 차원 캣멀롬
function cr(p,t){const n=p.length-1,x=clamp(t)*n,i=Math.min(n-1,Math.floor(x)),u=x-i,b=p[i],c=p[i+1],a=p[i-1]||b.map((v,k)=>2*v-c[k]),d=p[i+2]||c.map((v,k)=>2*v-b[k]);return b.map((_,k)=>.5*(2*b[k]+(-a[k]+c[k])*u+(2*a[k]-5*b[k]+4*c[k]-d[k])*u*u+(-a[k]+3*b[k]-3*c[k]+d[k])*u*u*u))}
// 키 표 [[key, ...값]]을 key로 보간(단조 에르미트라 부풀지 않는다)
function table(rows){const n=rows.length,X=rows.map(r=>r[0]),m=k=>{const d=[],s=[];for(let i=0;i<n-1;i++)d.push((rows[i+1][k]-rows[i][k])/(X[i+1]-X[i]));for(let i=0;i<n;i++)s.push(i===0?d[0]:i===n-1?d[n-2]:d[i-1]*d[i]<=0?0:2*d[i-1]*d[i]/(d[i-1]+d[i]));return s},S=rows[0].map((_,k)=>k?m(k):null);
  return x=>{x=clamp(x,X[0],X[n-1]);let i=0;while(i<n-2&&x>X[i+1])i++;const h=X[i+1]-X[i],t=(x-X[i])/h,t2=t*t,t3=t2*t;return rows[0].slice(1).map((_,j)=>{const k=j+1;return(2*t3-3*t2+1)*rows[i][k]+(t3-2*t2+t)*h*S[k][i]+(-2*t3+3*t2)*rows[i+1][k]+(t3-t2)*h*S[k][i+1]})}}
// rings: 같은 개수의 점을 가진 닫힌 고리들. 양 끝은 부채꼴로 막는다.
function loft(rings,{cap=[true,true],color,uv}={}){const M=rings[0].length,N=rings.length,p=[],t=[],idx=[];
  rings.forEach((r,j)=>r.forEach((q,i)=>{p.push(q);t.push([i/M,j/(N-1)])}));
  for(let j=0;j<N-1;j++)for(let i=0;i<M;i++){const a=j*M+i,b=j*M+(i+1)%M,c=a+M,d=b+M;idx.push(a,b,d,a,d,c)}
  [[0,0],[N-1,1]].forEach(([j,e])=>{if(!cap[e])return;const c=rings[j].reduce((s,q)=>V.add(s,q),[0,0,0]).map(x=>x/M),k=p.length;p.push(c);t.push([.5,e]);for(let i=0;i<M;i++){const a=j*M+i,b=j*M+(i+1)%M;e?idx.push(a,b,k):idx.push(b,a,k)}});
  return finish({p,t,idx,color,uv,quads:(N-1)*M})}
function finish(m){let vol=0;for(let i=0;i<m.idx.length;i+=3){const[a,b,c]=[m.p[m.idx[i]],m.p[m.idx[i+1]],m.p[m.idx[i+2]]];vol+=V.dot(a,V.cross(b,c))}
  // 부피 부호는 원점에서 먼 열린 면에선 못 믿으니 중심 기준으로 다시 잰다
  const o=m.p.reduce((s,q)=>V.add(s,q),[0,0,0]).map(x=>x/m.p.length);vol=0;for(let i=0;i<m.idx.length;i+=3){const[a,b,c]=[0,1,2].map(k=>V.sub(m.p[m.idx[i+k]],o));vol+=V.dot(a,V.cross(b,c))}
  if(vol<0)for(let i=0;i<m.idx.length;i+=3){const x=m.idx[i+1];m.idx[i+1]=m.idx[i+2];m.idx[i+2]=x}
  m.n=m.p.map(()=>[0,0,0]);for(let i=0;i<m.idx.length;i+=3){const[a,b,c]=[m.idx[i],m.idx[i+1],m.idx[i+2]],f=V.cross(V.sub(m.p[b],m.p[a]),V.sub(m.p[c],m.p[a]));[a,b,c].forEach(k=>m.n[k]=V.add(m.n[k],f))}
  m.n=m.n.map(V.norm);const col=m.color||'#ffffff';m.c=m.p.map((q,i)=>typeof col==='function'?col(q,m.t[i],m.n[i]):hex(col));if(m.uv)m.t=m.p.map((q,i)=>m.uv(q,m.n[i],m.t[i]));return m}
// 경로를 따라가는 타원 단면. rad(t)->[폭, 두께], up: 두께 방향(벡터나 함수). pow>2면 각진 단면
function tube(path,rad,{seg=16,n=12,up=null,pow=2,...o}={}){const P=[],R=[];for(let i=0;i<=seg;i++)P.push(cr(path,i/seg));let u0=null;
  for(let i=0;i<=seg;i++){const d=V.norm(V.sub(P[Math.min(seg,i+1)],P[Math.max(0,i-1)]));let u=typeof up==='function'?up(i/seg,P[i]):up||u0||(Math.abs(d[1])<.9?[0,1,0]:[0,0,1]);u=V.norm(V.sub(u,V.mul(d,V.dot(u,d))));u0=u;const s=V.cross(d,u),[a,b]=rad(i/seg);
    R.push(Array.from({length:n},(_,k)=>{const q=k/n*6.28318,c=Math.cos(q),z=Math.sin(q),e=2/pow,X=Math.sign(c)*Math.pow(Math.abs(c),e)*a,Y=Math.sign(z)*Math.pow(Math.abs(z),e)*b;return V.add(P[i],V.add(V.mul(s,X),V.mul(u,Y)))}))}
  return loft(R,o)}
// 세로축 회전체·타원 몸통: rows [y, rx, rz, cz?]
function lathe(rows,{n=32,at=[0,0,0],mod=null,sub=1,...o}={}){const R=[],N=(rows.length-1)*sub;for(let j=0;j<=N;j++){const[y,rx,rz=rx,cz=0]=sub>1?cr(rows.map(r=>[r[0],r[1],r[2]??r[1],r[3]??0]),j/N):rows[j];R.push(Array.from({length:n},(_,k)=>{const a=k/n*6.28318,f=mod?mod(a,y,j/N):1;return[at[0]+Math.sin(a)*rx*f,at[1]+y,at[2]+cz+Math.cos(a)*rz*f]}))}return loft(R,o)}
const ball=(c,r,o={})=>lathe(Array.from({length:9},(_,i)=>{const a=(i/8-.5)*3.1415;const s=Array.isArray(r)?r:[r,r,r];return[Math.sin(a)*s[1],Math.max(.0005,Math.cos(a)*s[0]),Math.max(.0005,Math.cos(a)*s[2])]}),{n:16,at:c,...o});
function mix4(a,b){const o=new Float32Array(16);for(let c=0;c<4;c++)for(let r=0;r<4;r++)for(let k=0;k<4;k++)o[c*4+r]+=a[k*4+r]*b[c*4+k];return o}
const persp=(f,a,n,z)=>{const t=1/Math.tan(f/2);return new Float32Array([t/a,0,0,0,0,t,0,0,0,0,(z+n)/(n-z),-1,0,0,2*z*n/(n-z),0])};
const ortho=(w,h,n,z)=>new Float32Array([1/w,0,0,0,0,1/h,0,0,0,0,-2/(z-n),0,0,0,-(z+n)/(z-n),1]);
const look=(e,c,u=[0,1,0])=>{const z=V.norm(V.sub(e,c)),x=V.norm(V.cross(u,z)),y=V.cross(z,x);return new Float32Array([x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,-V.dot(x,e),-V.dot(y,e),-V.dot(z,e),1])};
const VS=`#version 300 es
layout(location=0)in vec3 p;layout(location=1)in vec3 n;layout(location=2)in vec2 t;layout(location=3)in vec3 c;uniform mat4 VP,LP;uniform float ow,over;uniform vec3 eye;uniform vec2 res;out vec3 P,N,C;out vec2 T;out vec4 S;
void main(){P=p;N=n;C=c;T=t;S=LP*vec4(p,1.);gl_Position=VP*vec4(p,1.);if(over>0.){vec4 f=VP*vec4(p+normalize(eye-p)*.02,1.);gl_Position.z=f.z/f.w*gl_Position.w;}if(ow>0.){vec2 d=(VP*vec4(n,0.)).xy;float l=length(d);d=normalize(d*res+1e-6)*min(1.,l/1.2);gl_Position.xy+=d*ow*2./res*gl_Position.w;}}`;
const FS=`#version 300 es
precision highp float;in vec3 P,N,C;in vec2 T;in vec4 S;out vec4 o;uniform vec3 L,eye,sh,line,rimc,hc,stc,glow;uniform float ow,over,th,recv,hair,useMap,emit,soft;uniform vec4 st;uniform sampler2D map;uniform highp sampler2D sm;
float shadow(){vec3 q=S.xyz*.5+.5;float s=0.;for(int i=0;i<4;i++){vec2 d=vec2(float(i%2),float(i/2))-.5;s+=texture(sm,q.xy+d/4096.).r<q.z-.004?0.:1.;}return s/4.;}
void main(){if(over>0.){vec4 t=texture(map,T);o=vec4(t.rgb/max(t.a,.01),t.a*over);return;}vec3 b=useMap>.5?texture(map,T).rgb*(hair>.5?C:vec3(1.)):C;if(ow>0.){o=vec4(mix(line,b*line*1.6,.35),1.);return;}
if(st.y>st.x&&((T.y>st.x&&T.y<st.y)||(T.y>st.z&&T.y<st.w)))b=stc;
vec3 n=normalize(N),v=normalize(eye-P);float d=dot(n,L)*.5+.5;float k=smoothstep(th-soft,th+soft,d);if(recv>.5&&d>th-.1)k*=smoothstep(.3,.7,shadow());
vec3 c=mix(b*sh,b,k);
if(hair>.5){vec3 r=normalize(P-hc);float az=atan(r.x,r.z);float w=max(max(1.-pow((az+.62)/.60,2.),.7-pow((az-.62)/.46,2.)),.8-pow((abs(az)-2.35)/.60,2.));float hb=.56+.16*dot(v,vec3(0,1,0));/* 아래 경계는 매끈한 초승달, 위로는 녹아 사라진다 */float e=(r.y-hb+.10*w)/(.17*max(w,.001));if(w>0.&&e>0.&&e<1.)c=mix(c,stc,.85*(1.-e)*(1.-e*.3)*mix(.45,1.,k));}
float ndv=1.-max(dot(n,v),0.);c+=rimc*smoothstep(.62,.72,ndv)*clamp(dot(n,normalize(vec3(.8,.5,-.5))),0.,1.);
float gd=length(P-glow);c+=vec3(1.,.55,.2)*.28*exp(-gd*gd*3.5)*clamp(dot(n,normalize(glow-P))+.35,0.,1.);
c=mix(c,C,emit);o=vec4(c,1.);}`;
class Stage{constructor(cv){const g=this.g=cv.getContext('webgl2',{antialias:true,stencil:true,preserveDrawingBuffer:true,alpha:true,premultipliedAlpha:false});this.cv=cv;const sh=(t,s)=>{const x=g.createShader(t);g.shaderSource(x,s);g.compileShader(x);if(!g.getShaderParameter(x,g.COMPILE_STATUS))throw new Error(g.getShaderInfoLog(x));return x};const pr=this.pr=g.createProgram();g.attachShader(pr,sh(g.VERTEX_SHADER,VS));g.attachShader(pr,sh(g.FRAGMENT_SHADER,FS));g.linkProgram(pr);if(!g.getProgramParameter(pr,g.LINK_STATUS))throw new Error(g.getProgramInfoLog(pr));this.u=n=>g.getUniformLocation(pr,n);this.ms=[];
  this.st=g.createTexture();g.bindTexture(g.TEXTURE_2D,this.st);g.texImage2D(g.TEXTURE_2D,0,g.DEPTH_COMPONENT24,4096,4096,0,g.DEPTH_COMPONENT,g.UNSIGNED_INT,null);[[g.TEXTURE_MIN_FILTER,g.NEAREST],[g.TEXTURE_MAG_FILTER,g.NEAREST],[g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE],[g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE]].forEach(([a,b])=>g.texParameteri(g.TEXTURE_2D,a,b));this.fb=g.createFramebuffer();g.bindFramebuffer(g.FRAMEBUFFER,this.fb);g.framebufferTexture2D(g.FRAMEBUFFER,g.DEPTH_ATTACHMENT,g.TEXTURE_2D,this.st,0);g.drawBuffers([g.NONE]);g.bindFramebuffer(g.FRAMEBUFFER,null);this.white=this.tex(Object.assign(document.createElement('canvas'),{width:1,height:1}))}
 tex(cv){const g=this.g,t=g.createTexture();t.cv=cv;g.bindTexture(g.TEXTURE_2D,t);g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL,true);g.texImage2D(g.TEXTURE_2D,0,g.RGBA,g.RGBA,g.UNSIGNED_BYTE,cv);g.generateMipmap(g.TEXTURE_2D);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.LINEAR_MIPMAP_LINEAR);const e=g.getExtension('EXT_texture_filter_anisotropic');if(e)g.texParameterf(g.TEXTURE_2D,e.TEXTURE_MAX_ANISOTROPY_EXT,8);return t}
 add(m,mat={}){const g=this.g,va=g.createVertexArray();g.bindVertexArray(va);const d=new Float32Array(m.p.length*11);m.p.forEach((q,i)=>d.set([...q,...m.n[i],...m.t[i],...m.c[i]],i*11));g.bindBuffer(g.ARRAY_BUFFER,g.createBuffer());g.bufferData(g.ARRAY_BUFFER,d,g.STATIC_DRAW);[[0,3,0],[1,3,12],[2,2,24],[3,3,32]].forEach(([l,s,o])=>{g.enableVertexAttribArray(l);g.vertexAttribPointer(l,s,g.FLOAT,false,44,o)});g.bindBuffer(g.ELEMENT_ARRAY_BUFFER,g.createBuffer());g.bufferData(g.ELEMENT_ARRAY_BUFFER,new Uint32Array(m.idx),g.STATIC_DRAW);
  this.ms.push({va,n:m.idx.length,src:m,mat:{sh:[.62,.6,.82],line:[.16,.13,.28],ow:1,th:.52,soft:.012,recv:1,hair:0,emit:0,cast:1,st:[0,0,0,0],stc:[1,1,1],rim:.22,...mat}});return m}
 get tris(){return this.ms.reduce((s,m)=>s+m.n/3,0)}
 draw({yaw=0,pitch=.05,dist=12,target=[0,2,0],fov=.38,vp=null,clear=true,lw=2.2,glow=[9,9,9],hc=[0,0,0]}){const g=this.g,u=this.u,[x,y,w,h]=vp||[0,0,this.cv.width,this.cv.height];g.useProgram(this.pr);const f=(n,...a)=>g['uniform'+a.length+'f'](u(n),...a);
  const Lx=yaw-.62,L=V.norm([Math.sin(Lx)*.8,.75,Math.cos(Lx)*.8]);const LP=mix4(ortho(2.6,2.6,.1,12),look(V.add([0,2.1,0],V.mul(L,6)),[0,2.1,0]));const eye=V.add(target,[Math.sin(yaw)*Math.cos(pitch)*dist,Math.sin(pitch)*dist,Math.cos(yaw)*Math.cos(pitch)*dist]);const VP=mix4(persp(fov,w/h,Math.max(.5,dist-6),dist+8),look(eye,target));
  g.enable(g.DEPTH_TEST);g.uniformMatrix4fv(u('LP'),false,LP);f('ow',0);g.bindFramebuffer(g.FRAMEBUFFER,this.fb);g.viewport(0,0,4096,4096);g.disable(g.SCISSOR_TEST);g.clear(g.DEPTH_BUFFER_BIT);g.uniformMatrix4fv(u('VP'),false,LP);g.uniform1i(u('map'),0);g.uniform1i(u('sm'),1);g.activeTexture(g.TEXTURE1);g.bindTexture(g.TEXTURE_2D,this.white);g.activeTexture(g.TEXTURE0);g.bindTexture(g.TEXTURE_2D,this.white);g.disable(g.CULL_FACE);for(const m of this.ms)if(m.mat.cast){g.bindVertexArray(m.va);g.drawElements(g.TRIANGLES,m.n,g.UNSIGNED_INT,0)}
  g.bindFramebuffer(g.FRAMEBUFFER,null);g.activeTexture(g.TEXTURE1);g.bindTexture(g.TEXTURE_2D,this.st);g.activeTexture(g.TEXTURE0);g.viewport(x,y,w,h);g.enable(g.SCISSOR_TEST);g.scissor(x,y,w,h);if(clear){g.clearColor(0,0,0,0);g.clear(g.COLOR_BUFFER_BIT|g.DEPTH_BUFFER_BIT|g.STENCIL_BUFFER_BIT)}g.enable(g.STENCIL_TEST);g.stencilOp(g.KEEP,g.KEEP,g.REPLACE);
  g.uniformMatrix4fv(u('VP'),false,VP);f('res',w,h);f('L',...L);f('eye',...eye);f('glow',...glow);f('hc',...hc);g.enable(g.CULL_FACE);
  for(const m of this.ms){const a=m.mat;if(a.ghost||a.over)continue;/* ghost: 그늘만 떨구는 대역 */g.stencilFunc(g.ALWAYS,a.see?1:0,255);/* see: 뒤의 over가 비쳐 보이는 것(앞머리) */g.bindVertexArray(m.va);g.bindTexture(g.TEXTURE_2D,a.map||this.white);f('useMap',a.map?1:0);f('sh',...a.sh);f('line',...a.line);f('th',a.th);f('soft',a.soft);f('recv',a.recv);f('hair',a.hair);f('emit',a.emit);f('st',...a.st);f('stc',...a.stc);f('rimc',a.rim,a.rim,a.rim*.9);
   g.cullFace(g.BACK);if(a.two)g.disable(g.CULL_FACE);else g.enable(g.CULL_FACE);f('ow',0);g.drawElements(a.lines?g.LINES:g.TRIANGLES,m.n,g.UNSIGNED_INT,0);if(a.ow>0){g.enable(g.CULL_FACE);g.cullFace(g.FRONT);f('ow',a.ow*lw);g.drawElements(g.TRIANGLES,m.n,g.UNSIGNED_INT,0)}}
  // over: 반투명하게 덧그리는 그림(눈썹). 맨 앞이 see인 화소에서는 깊이를 안 보고, 나머지에서는 가려지면 안 그린다
  g.stencilOp(g.KEEP,g.KEEP,g.KEEP);
  g.enable(g.BLEND);g.blendFuncSeparate(g.SRC_ALPHA,g.ONE_MINUS_SRC_ALPHA,g.ONE,g.ONE);g.enable(g.CULL_FACE);g.cullFace(g.BACK);f('ow',0);for(const m of this.ms)if(m.mat.over){f('over',m.mat.over);g.bindVertexArray(m.va);g.bindTexture(g.TEXTURE_2D,m.mat.map);for(const see of[0,1]){g.stencilFunc(g.EQUAL,see,255);g.depthFunc(see?g.ALWAYS:g.LESS);g.drawElements(g.TRIANGLES,m.n,g.UNSIGNED_INT,0)}}g.depthFunc(g.LESS);g.disable(g.STENCIL_TEST);f('over',0);g.disable(g.BLEND)}}
window.M={V,cr,table,loft,tube,lathe,ball,Stage,hex,clamp,lerp,sm};
})();
