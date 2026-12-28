// 자세: 정면으로 그린 부위 레이어를 뼈대에 맞춰 휜다. 좌표는 일러스트와 같은 1400×2200.
// 몸통은 척추 곡선이 정한다: 높이마다 단면의 기울기 θ(y)를 주면 가운데 선은 그 기울기를 쌓은 자리로 저절로 간다
(function(){
const {lerp,clamp,sm}=K,W=1400,H=2200,X0=694;
// 오른다리(화면 왼쪽)에 무게. 골반은 그쪽이 들리고, 어깨는 반대로 기울고, 머리는 다시 반대로 눕는다
const TP=.115,TS=-.15,PEL=[X0-34,1057];
const th=y=>y<575?lerp(0,TS,sm((y-480)/95)):lerp(TS,TP,sm((y-790)/180));
const STEP=5,CL=[];{let x=PEL[0],y=PEL[1];CL[PEL[1]/STEP|0]=[x,y];for(let i=(PEL[1]/STEP|0)-1;i>=0;i--){const t=th((i+.5)*STEP);x+=Math.sin(t)*STEP;y-=Math.cos(t)*STEP;CL[i]=[x,y]}x=PEL[0];y=PEL[1];for(let i=(PEL[1]/STEP|0)+1;i<=H/STEP+2;i++){x-=Math.sin(TP)*STEP;y+=Math.cos(TP)*STEP;CL[i]=[x,y]}}
const cl=y=>{const k=clamp(y/STEP,0,H/STEP),i=Math.floor(k);return[0,1].map(j=>lerp(CL[i][j],CL[i+1][j],k-i))};
const at=(c,t,x)=>[c[0]+(x-X0)*Math.cos(t),c[1]+(x-X0)*Math.sin(t)];
// 가슴을 화면 오른쪽으로 튼다: 원통 앞면의 무늬만 옆으로 밀리고 옆 윤곽은 남는다
const yaw=(x,y)=>24*Math.max(0,1-Math.pow((x-X0)/150,2))*sm((y-535)/60)*(1-sm((y-800)/110));
const torso=(x,y)=>at(cl(y),th(y),x+yaw(x,y));
// 갈비뼈에 붙은 것(두 팔)은 가슴과 한 덩어리로 돈다
const C7=cl(700),chest=(x,y)=>{const c=Math.cos(TS),s=Math.sin(TS),u=x-X0,v=y-700;return[C7[0]+u*c-v*s,C7[1]+u*s+v*c]};
const rot=(x,y,o,a)=>{const c=Math.cos(a),s=Math.sin(a),u=x-o[0],v=y-o[1];return[o[0]+u*c-v*s,o[1]+u*s+v*c]};
const mix=(a,b,t)=>[lerp(a[0],b[0],t),lerp(a[1],b[1],t)];
// 뼈 하나: 원래 토막 a→b를 a'→b'로 옮긴다. 길이는 줄고(단축) 굵기는 남는다
const bone=(a,b,a1,b1)=>{const d=[b[0]-a[0],b[1]-a[1]],l=Math.hypot(...d),u=[d[0]/l,d[1]/l],e=[b1[0]-a1[0],b1[1]-a1[1]],m=Math.hypot(...e),v=[e[0]/m,e[1]/m];return(x,y)=>{const p=x-a[0],q=y-a[1],t=(p*u[0]+q*u[1])/l,s=-p*u[1]+q*u[0];return[a1[0]+e[0]*t-v[1]*s,a1[1]+e[1]*t+v[0]*s,t]}};
const GRIP=yaw(630,740),fix=(o,f)=>{const q=f(...o);return(x,y)=>[x+q[0]-o[0],y+q[1]-o[1]]};
// 무게를 실은 다리는 골반에서 목 바로 아래 발까지 곧게, 푼 다리는 무릎을 안으로 모으고 뒤꿈치를 든다
const hS=fix([590,1090],torso),FS=[-34,0],dS=[hS(0,0)[0],hS(0,0)[1]];
const legS=(x,y)=>{const t=clamp((y-1090)/850);return[x+lerp(dS[0],FS[0],t),y+lerp(dS[1],FS[1],t)]};
const A=[745,1090],N=[790,1480],B=[905,1965],A1=torso(...A),N1=[735,1486],B1=[926,1886],thigh=bone(A,N,A1,N1),shin=bone(N,B,N1,B1),SHOE=.50;
const shoe=(x,y)=>{const q=rot(x,y,B,SHOE);return[q[0]+B1[0]-B[0],q[1]+B1[1]-B[1]]};
const legF=(x,y)=>{const a=thigh(x,y),b=shin(x,y),c=shoe(x,y);return mix(mix(a,b,sm((b[2]+.18)/.36)),c,sm((b[2]-.94)/.07))};
// 고개. 옆으로 늘어진 머리 끝은 고개보다 덜 돌아 아래로 처진다
const CH=[692,505],TURN=.19,HC=(q=>[q[0]+7,q[1]+3])(torso(...CH)),tilt=k=>(x,y)=>{const q=rot(x,y,CH,TURN*k);return[q[0]+HC[0]-CH[0],q[1]+HC[1]-CH[1]]},head=tilt(1);
const hair=(x,y)=>tilt(1-.6*sm((y-380)/200)*sm((Math.abs(x-CH[0])-80)/70))(x,y);
// 팽팽한 끈은 몸이 휘어도 곧다: 쥔 손과 고리를 잇는 뼈로 옮기고, 손 위쪽만 가슴을 따른다
const bag=fix([495,1010],torso),G0=[632,735],R0=[542,993],low=bone(G0,R0,torso(...G0),bag(...R0)),strap=(x,y)=>{const b=low(x,y);return mix(torso(x,y),b,sm((b[2]+.25)/.25))},K0=[572,707],Q0=[421,1021],back=bone(K0,Q0,torso(...K0),bag(...Q0));
const F={back,strap,body:torso,col:torso,legS,legF,bag,armR:(x,y)=>chest(x+GRIP*sm((x-400)/130),y),armL:(x,y)=>chest(...rot(x,y,[822,618],-.11)),face:head,eyes:head,hair,hairB:hair};
// ── 격자로 나눠 그래픽 카드로 옮긴다
let gl,pr;function init(w,h){const cv=document.createElement('canvas');cv.width=w;cv.height=h;gl=cv.getContext('webgl',{premultipliedAlpha:true,preserveDrawingBuffer:true,antialias:false});const sh=(t,s)=>{const o=gl.createShader(t);gl.shaderSource(o,s);gl.compileShader(o);return o};pr=gl.createProgram();gl.attachShader(pr,sh(gl.VERTEX_SHADER,`attribute vec4 a;varying vec2 u;void main(){u=a.zw;gl_Position=vec4(a.xy,0.,1.);}`));gl.attachShader(pr,sh(gl.FRAGMENT_SHADER,'precision highp float;varying vec2 u;uniform sampler2D t;void main(){gl_FragColor=texture2D(t,u);}'));gl.linkProgram(pr);gl.useProgram(pr);gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true)}
// w×h는 나올 그림의 픽셀(2100×3300 안), h0는 원본 좌표의 높이
function warp(src,name,w,h,h0=H){if(!gl)init(2100,3300);const f=F[name],nx=140,ny=Math.round(h0/10),v=[],g=(i,j)=>{const q=f(i/nx*W,j/ny*h0);return[q[0]/W*2-1,1-q[1]/h0*2,i/nx,j/ny]};let up=Array.from({length:nx+1},(_,i)=>g(i,0));for(let j=1;j<=ny;j++){const dn=Array.from({length:nx+1},(_,i)=>g(i,j));for(let i=0;i<nx;i++)v.push(...up[i],...up[i+1],...dn[i],...up[i+1],...dn[i+1],...dn[i]);up=dn}
 gl.viewport(0,0,w,h);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,src);for(const[k,x]of[[gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE],[gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE],[gl.TEXTURE_MIN_FILTER,gl.LINEAR],[gl.TEXTURE_MAG_FILTER,gl.LINEAR]])gl.texParameteri(gl.TEXTURE_2D,k,x);
 const b=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,b);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(v),gl.STATIC_DRAW);const l=gl.getAttribLocation(pr,'a');gl.enableVertexAttribArray(l);gl.vertexAttribPointer(l,4,gl.FLOAT,false,0,0);gl.drawArrays(gl.TRIANGLES,0,v.length/4);gl.deleteTexture(t);gl.deleteBuffer(b);
 const o=document.createElement('canvas');o.width=w;o.height=h;o.getContext('2d').drawImage(gl.canvas,0,0);return o}
window.Pose={warp,F,turn:TURN,head:[HC[0]-CH[0],HC[1]-CH[1]],chin:CH,look:{wink:1},floor:[[660,2128,62,8],[1000,2036,30,5]],glow:[[700,2112,140,15],[1010,2044,90,10]]};
})();
