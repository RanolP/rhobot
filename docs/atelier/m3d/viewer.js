// 내보낸 VRM을 남의 뷰어(three-vrm)로 다시 연다. 우리 셰이더를 거치지 않으니 파일에 든 것만 보인다
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {VRMLoaderPlugin} from '@pixiv/three-vrm';
const DT=1/60,D=Math.PI/180,UP=new THREE.Vector3(0,1,0);
// 흔들림을 보는 동작(8.4초): 고개를 양쪽으로 돌리고, 걸음을 디디며 한 바퀴 돌고, 무릎을 굽혔다 뛴 뒤 말을 한다. [초, 값] 사이는 부드럽게 잇는다
const key=(l,t)=>{for(let i=1;i<l.length;i++)if(t<l[i][0]){const[a,x]=l[i-1],[b,y]=l[i],u=Math.max(0,(t-a)/(b-a));return x+(y-x)*u*u*(3-2*u)}return l[l.length-1][1]};
const HEAD=[[.4,0],[.7,32],[1.2,32],[1.55,-32],[2.1,-32],[2.5,16],[3.8,12],[4.4,0]],SPIN=[[2.35,0],[4.4,360]],UPT=5.16,AIR=.42,hop=t=>{const u=(t-UPT)/AIR;return u>0&&u<1?.16*4*u*(1-u):0};
// 골반 높이(m), 앞으로 숙임, 뒤꿈치 들기(도), 공중에서 다리 접기(0~1), 편지 든 팔 올리기(도)
const DIP=[[2.2,0],[2.45,-.03],[4.25,-.03],[4.5,0],[4.72,0],[4.98,-.12],[5.16,.035],[5.58,.02],[5.72,-.11],[6.05,0]],LEAN=[[4.72,0],[4.98,16],[5.2,-3],[5.5,2],[5.72,13],[6.05,0]],HEEL=[[5.02,0],[5.16,48],[5.42,48],[5.58,16],[5.64,0]],TUCK=[[5.16,0],[5.34,1],[5.42,1],[5.58,0]],ARM=[[4.72,0],[4.98,-14],[5.26,24],[5.45,24],[5.74,-8],[6.05,0]];
// 불쾌한 골짜기를 피한다: 그림은 만화인데 움직임만 매끈하면 인형처럼 보인다. 인물은 초당 12장만 새로 그리고(카메라는 매끈하게), 몸짓은 빠르게 옮긴 뒤 멈춘다(snap). 반쯤 감은 눈은 멍해 보여 깜빡임에 쓰지 않는다
const ON=12,hold=t=>Math.floor(t*ON+1e-3)/ON,snap=(l,t)=>{for(let i=1;i<l.length;i++)if(t<l[i][0]){const[a,x]=l[i-1],[b,y]=l[i],u=Math.max(0,(t-a)/(b-a));return x+(y-x)*(1-(1-u)**3)}return l[l.length-1][1]};
// 얼굴: 고개를 돌리기 시작할 때와 말을 꺼내기 전에 깜빡이고, 뛰는 동안 웃고, 내려와서 "편지 왔어요" 하고 웃는다. [초, 표정]은 다음 줄까지 이어진다
const at=(l,t)=>l.reduce((r,[a,x])=>t>=a?x:r,0),BLINK=[.44,1.26,2.42,3.5,4.6,6.17],MOOD=[[5.08,'happy'],[6.08,0],[7.5,'happy']],TALK=[[6.42,'ee'],[6.58,0],[6.66,'ih'],[6.83,'aa'],[7.08,0],[7.16,'oh'],[7.41,0]],lid=t=>BLINK.some(b=>t>=b&&t<b+.16)?'blink':0;
// 말할 때의 고갯짓(도): 편지를 내밀며 한 번 들고, 웃으며 갸웃한다. 그 사이에는 멈춘다
const NOD=[[6.38,0],[6.55,6],[6.6,6],[6.85,-4],[7.5,-4],[7.75,5]],TILT=[[7.5,0],[7.75,11]];
// 말할 때의 몸짓: 숨(말하기 직전과 뛰기 직전에만 크게), 편지 내밀기(살짝 당겼다가), 웃을 때 어깨 으쓱(도), 골반 옮기기(m)와 기울기(도)
const BREATH=[[4.72,0],[4.98,.9],[5.4,0],[6.2,0],[6.45,1.4],[6.6,1.4],[6.85,0]],GIVE=[[6.42,0],[6.58,-.22],[6.6,-.22],[6.85,1.08],[7,1]],SHRUG=[[7.5,0],[7.72,7],[7.95,4]],SWAY=[[6.58,0],[6.85,.014],[7.5,.014],[7.8,-.016]],ROLL=[[6.58,0],[6.85,-2],[7.5,-2],[7.8,3]];
// 말할 때 다가가는 카메라: 보는 자리의 옆과 높이, 담는 높이(m)
const LOOK=[[5.95,.84],[6.5,1.13]],ASIDE=[[5.95,0],[6.5,.06]],SIZE=[[5.95,1.85],[6.5,1.12]];
// 돌 때는 여덟 걸음: 디딘 발은 바닥에 멈춰 있고 몸이 그 위를 지나간다. 발은 다음에 디딜 동안의 몸 방향 가운데로 옮긴다
const STEP0=2.4,STEP=.25,SWING=.8,stride=(f,t)=>{let yaw=0,up=0;for(let k=f;k<8;k+=2){const a=STEP0+k*STEP,b=a+SWING*STEP;if(t<=a)break;const to=k>5?360:(key(SPIN,b)+key(SPIN,a+2*STEP))/2,u=Math.min(1,(t-a)/(b-a));yaw+=(to-yaw)*u*u*(3-2*u);up=u<1?Math.sin(Math.PI*u):0}return{yaw,up}};
// 두 마디 다리: 발목 자리와 발 방향을 주면 엉덩이와 무릎을 푼다. 처음 자세의 뼈 방향을 기준으로 삼아 살의 비틀림은 그대로 둔다
const V3=THREE.Vector3,Q=THREE.Quaternion,wp=n=>n.getWorldPosition(new V3()),wq=n=>n.getWorldQuaternion(new Q()),frame=(d,pole)=>{const y=d.clone().normalize(),x=pole.clone().cross(y).normalize();return new Q().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x,y,x.clone().cross(y)))};
function leg(node,S){const[U,L,F,T]=['UpperLeg','LowerLeg','Foot','Toes'].map(n=>node(S+n)),h=wp(U),k=wp(L),a=wp(F),b=wp(T),f0=wq(F),t0=T.quaternion.clone(),fwd=new V3(0,0,1).applyQuaternion(f0).setY(0).normalize(),side=UP.clone().cross(fwd),l1=k.distanceTo(h),l2=a.distanceTo(k),fix=(n,d)=>frame(d,fwd).invert().multiply(wq(n)),ku=fix(U,k.clone().sub(h)),kl=fix(L,a.clone().sub(k));
 const set=(n,w)=>{n.quaternion.copy(wq(n.parent).invert().multiply(w));n.updateMatrixWorld(true)};
 // yaw: 몸에 대한 발의 방향, heel: 뒤꿈치 들기, up·back: 발을 들고 뒤로 빼는 거리, flat: 발가락이 바닥에 남는 몫
 return({yaw,heel,up,back,flat})=>{const y=new Q().setFromAxisAngle(UP,yaw*D),p=new Q().setFromAxisAngle(side,heel*D),to=a.clone().sub(b).applyQuaternion(p).add(b).addScaledVector(fwd,-back).applyQuaternion(y);to.y+=up;
  const pole=fwd.clone().applyQuaternion(y),H=wp(U),v=to.clone().sub(H),d=Math.min(v.length(),(l1+l2)*.9997),u=v.normalize(),c=(l1*l1+d*d-l2*l2)/(2*l1*d),out=pole.clone().addScaledVector(u,-pole.dot(u)).normalize(),kn=u.clone().multiplyScalar(c*l1).addScaledVector(out,Math.sqrt(Math.max(0,1-c*c))*l1);
  set(U,frame(kn,pole).multiply(ku));set(L,frame(u.clone().multiplyScalar(d).sub(kn),pole).multiply(kl));set(F,y.multiply(p).multiply(f0));T.quaternion.copy(t0).multiply(new Q().setFromAxisAngle(new V3(1,0,0),-heel*flat*D))}}
export async function view(cv,cs,out){
 const loader=new GLTFLoader();loader.register(p=>new VRMLoaderPlugin(p));
 const g=await loader.parseAsync(out.glb.buffer,''),vrm=g.userData.vrm,sc=new THREE.Scene(),sun=new THREE.DirectionalLight(0xffffff,Math.PI),sb=vrm.springBoneManager;
 const open=c=>{const r=new THREE.WebGLRenderer({canvas:c,antialias:true,preserveDrawingBuffer:true});r.setSize(c.width,c.height,false);r.autoClear=false;r.setClearColor('#e6f1fa');r.clear();r.setScissorTest(true);return r};
 sc.add(vrm.scene,sun);vrm.scene.traverse(o=>o.frustumCulled=false);
 const node=n=>vrm.scene.getObjectByName(n),hips=node('hips'),head=node('head'),h0=hips.position.clone(),pose=on=>{out.pose.forEach(([n,q])=>node(n).quaternion.fromArray(on?q:[0,0,0,1]));if(on)hips.position.fromArray(out.hips);else hips.position.copy(h0)};
 const step=n=>{for(let i=0;i<n;i++){vrm.scene.updateMatrixWorld(true);sb.update(DT)}},settle=()=>{vrm.scene.updateMatrixWorld(true);sb.reset();step(90)};
 const shot=(r,[x,y,w,h],yaw,at,size)=>{const c=new THREE.PerspectiveCamera(20,w/h,.1,30),d=size/2/Math.tan(10*D),a=yaw*D;c.position.set(at[0]+Math.sin(a)*d,at[1]+.02*d,at[2]+Math.cos(a)*d);c.lookAt(...at);sun.position.set(Math.sin(a-.62)*.8,.75,Math.cos(a-.62)*.8);vrm.scene.updateMatrixWorld(true);vrm.expressionManager.update();vrm.materials.forEach(m=>m.update&&m.update(0));r.setViewport(x,y,w,h);r.setScissor(x,y,w,h);r.clear();r.render(sc,c)};
 const r=open(cv);pose(true);settle();shot(r,[0,0,1000,1800],-36,[.04,.80,0],1.75);
 pose(false);node('Letter').visible=false;settle();shot(r,[1000,900,1400,900],0,[0,.80,0],1.75);
 const hd=head.getWorldPosition(new THREE.Vector3());
 const em=vrm.expressionManager,wear=(...on)=>em.expressions.forEach(e=>e.weight=on.includes(e.expressionName)?1:0);
 ['happy','surprised','sad','angry','relaxed','blink','blinkLeft','aa','ih','ou','ee','oh'].forEach((e,i)=>{wear(e);shot(r,[1000+i%4*350,600-(i>>2)*300,350,300],[-22,0,20][i%3],[hd.x,hd.y+.085,hd.z],.31)});wear();
 // 동작 t초까지 물리를 한 칸씩 돌린다. 뒤로 감으면 처음부터 다시 돌리므로 어느 초를 찍어도 같은 그림이다
 node('Letter').visible=true;let now=-1,base=null,legs=null;const q=new Q(),AX=new V3(1,0,0),AZ=new V3(0,0,1),turn=(n,ax,deg,q0)=>n.quaternion.copy(q.setFromAxisAngle(ax,deg*D)).multiply(q0),arm=node('leftUpperArm'),neck=node('neck'),spine=node('spine'),chest=node('chest'),shL=node('leftShoulder'),shR=node('rightShoulder'),fore=node('leftLowerArm'),hand=node('leftHand'),armR=node('rightUpperArm');
 // 몸을 먼저 제자리에서 풀고(발 자리가 몸 기준이라) 도는 각도와 뛴 높이는 마지막에 통째로 얹는다
 const put=t=>{const m=at(MOOD,t);wear(...(m?[m]:[lid(t),at(TALK,t)]));const s=vrm.scene,yaw=key(SPIN,t),lean=key(LEAN,t),tk=key(TUCK,t),L=stride(0,t),R=stride(1,t);s.rotation.y=0;s.position.y=0;hips.position.fromArray(out.hips);hips.position.y+=key(DIP,t);hips.position.z-=lean*.0035;hips.position.x+=.018*(R.up-L.up);hips.position.x+=snap(SWAY,t);turn(hips,AX,lean,base.hips);const b=snap(BREATH,t),g=snap(GIVE,t),roll=snap(ROLL,t),sh=2.2*b+snap(SHRUG,t);
	  hips.quaternion.premultiply(q.setFromAxisAngle(AZ,roll*D));turn(spine,AZ,-roll*1.6,base.spine);turn(chest,AX,-1.6*b+3*g,base.chest);chest.quaternion.premultiply(q.setFromAxisAngle(UP,-5*g*D));turn(neck,AX,-lean*.7+1.2*b-2*g,base.neck);turn(shL,AZ,sh,base.shL);turn(shR,AZ,-sh,base.shR);armR.quaternion.copy(shR.quaternion).invert().multiply(base.shR).multiply(base.armR); // 어깨가 들려도 끈 쥔 팔은 돌지 않는다
	  // 편지 내밀기: 위팔을 앞으로 돌리고 팔꿈치를 편 만큼 손목을 되돌려 편지가 계속 앞을 본다
	  turn(arm,AZ,key(ARM,t),base.arm);arm.quaternion.premultiply(q.setFromAxisAngle(UP,-34*g*D));fore.quaternion.copy(base.fore).slerp(q.identity(),.22*Math.max(0,g));s.updateMatrixWorld(true);hand.quaternion.copy(base.hand).slerp(wq(fore).invert().multiply(base.handW),.8*Math.min(1,Math.abs(g)));head.quaternion.copy(base.head).multiply(q.setFromAxisAngle(UP,key(HEAD,t)*D)).multiply(q.setFromAxisAngle(AZ,snap(TILT,t)*D)).multiply(q.setFromAxisAngle(AX,snap(NOD,t)*D));s.updateMatrixWorld(true);
  [L,R].forEach((f,i)=>legs[i]({yaw:f.yaw-yaw,heel:key(HEEL,t)+22*f.up,up:.045*f.up+tk*(i?.10:.05),back:tk*(i?.13:.06),flat:hop(t)>0?0:.8}));s.rotation.y=yaw*D;s.position.y=hop(t)};
 const seek=t=>{const n=Math.round(t/DT);if(now<0||n<now){pose(true);vrm.scene.rotation.y=0;vrm.scene.position.y=0;vrm.scene.updateMatrixWorld(true);base={handW:wq(hand)};Object.entries({hips,neck,arm,head,spine,chest,shL,shR,armR,fore,hand}).forEach(([k,n])=>base[k]=n.quaternion.clone());legs=['left','right'].map(S=>leg(node,S));put(0);settle();now=0}while(now<n){now++;put(now*DT);step(1)}};
 const rs=open(cs);
 return{seek,sheet(){[.52,1.45,2.7,3,3.9,4.98,5.18,5.37,5.72,6.86].forEach((t,i)=>{const near=i<2||i>8;seek(t);shot(rs,[i%5*480,i<5?900:0,480,900],-14,near?[0,1.22,0]:[0,.86,0],near?.95:1.9)})},play(t){seek(hold(t));shot(rs,[0,0,cs.width,cs.height],-14,[key(ASIDE,t),key(LOOK,t),0],key(SIZE,t))}}
}
