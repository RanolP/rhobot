// 내보낸 VRM을 남의 뷰어(three-vrm)로 다시 연다. 우리 셰이더를 거치지 않으니 파일에 든 것만 보인다
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {VRMLoaderPlugin} from '@pixiv/three-vrm';
export async function view(cv,out){
 const loader=new GLTFLoader();loader.register(p=>new VRMLoaderPlugin(p));
 const g=await loader.parseAsync(out.glb.buffer,''),vrm=g.userData.vrm,r=new THREE.WebGLRenderer({canvas:cv,antialias:true,preserveDrawingBuffer:true}),sc=new THREE.Scene(),sun=new THREE.DirectionalLight(0xffffff,Math.PI);
 r.setSize(cv.width,cv.height,false);r.autoClear=false;r.setClearColor('#e6f1fa');r.clear();sc.add(vrm.scene,sun);vrm.scene.traverse(o=>o.frustumCulled=false);
 const hips=vrm.scene.getObjectByName('hips'),h0=hips.position.clone(),pose=on=>{out.pose.forEach(([n,q])=>vrm.scene.getObjectByName(n).quaternion.fromArray(on?q:[0,0,0,1]));if(on)hips.position.fromArray(out.hips);else hips.position.copy(h0)};
 const shot=([x,y,w,h],yaw,at,size)=>{const c=new THREE.PerspectiveCamera(20,w/h,.1,30),d=size/2/Math.tan(Math.PI/18),a=yaw*Math.PI/180;c.position.set(at[0]+Math.sin(a)*d,at[1]+.02*d,at[2]+Math.cos(a)*d);c.lookAt(...at);sun.position.set(Math.sin(a-.62)*.8,.75,Math.cos(a-.62)*.8);vrm.scene.updateMatrixWorld(true);vrm.expressionManager.update();vrm.materials.forEach(m=>m.update&&m.update(0));r.setViewport(x,y,w,h);r.setScissor(x,y,w,h);r.setScissorTest(true);r.render(sc,c)};
 pose(true);shot([0,0,1000,1800],-36,[.04,.80,0],1.75);
 pose(false);vrm.scene.getObjectByName('Letter').visible=false;shot([1000,900,1400,900],0,[0,.80,0],1.75);
 const hd=vrm.humanoid.getRawBoneNode('head').getWorldPosition(new THREE.Vector3());
 ['happy','surprised','sad'].forEach((e,i)=>{vrm.expressionManager.setValue(e,1);shot([1000+i*467,0,466,900],[-22,0,20][i],[hd.x,hd.y+.07,hd.z],.62);vrm.expressionManager.setValue(e,0)});
}
