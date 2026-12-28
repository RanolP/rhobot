// 내보낸 VRM을 남의 뷰어(three-vrm)로 다시 연다. 우리 셰이더를 거치지 않으니 파일에 든 것만 보인다
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {VRMLoaderPlugin} from '@pixiv/three-vrm';
const DT=1/60,D=Math.PI/180,UP=new THREE.Vector3(0,1,0);
// 흔들림을 보는 동작: 고개를 양쪽으로 돌리고, 한 바퀴 돌고, 뛴다. [초, 값] 사이는 부드럽게 잇는다
const key=(l,t)=>{for(let i=1;i<l.length;i++)if(t<l[i][0]){const[a,x]=l[i-1],[b,y]=l[i],u=Math.max(0,(t-a)/(b-a));return x+(y-x)*u*u*(3-2*u)}return l[l.length-1][1]};
const HEAD=[[.4,0],[.7,32],[1.2,32],[1.55,-32],[2.1,-32],[2.4,0]],SPIN=[[2.4,0],[3.9,360]],hop=t=>{const u=(t-4.2)/.42;return u>0&&u<1?.16*4*u*(1-u):0};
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
 ['happy','surprised','sad'].forEach((e,i)=>{vrm.expressionManager.setValue(e,1);shot(r,[1000+i*467,0,466,900],[-22,0,20][i],[hd.x,hd.y+.07,hd.z],.62);vrm.expressionManager.setValue(e,0)});
 // 동작 t초까지 물리를 한 칸씩 돌린다. 뒤로 감으면 처음부터 다시 돌리므로 어느 초를 찍어도 같은 그림이다
 node('Letter').visible=true;let now=-1,q0=null;const q=new THREE.Quaternion();
 const put=t=>{head.quaternion.copy(q0).multiply(q.setFromAxisAngle(UP,key(HEAD,t)*D));vrm.scene.rotation.y=key(SPIN,t)*D;vrm.scene.position.y=hop(t)};
 const seek=t=>{const n=Math.round(t/DT);if(now<0||n<now){pose(true);q0=head.quaternion.clone();put(0);settle();now=0}while(now<n){now++;put(now*DT);step(1)}};
 const rs=open(cs);
 return{seek,sheet(){[.4,.6,.78,1.4,1.62,3,3.2,3.75,4.45,4.65].forEach((t,i)=>{seek(t);shot(rs,[i%5*480,i<5?900:0,480,900],-14,i<5?[0,1.22,0]:[0,.86,0],i<5?.95:1.9)})},play(t){seek(t);shot(rs,[0,0,cs.width,cs.height],-14,[0,.84,0],1.85)}}
}
