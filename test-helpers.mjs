import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from './server.mjs';
export async function setup(t,filename=':memory:') {
  const app=createApp(filename);app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  t.after(async()=>{await new Promise(r=>app.server.close(r));app.db.close();});
  async function login(username='admin',password='Demo@2026!'){
    const response=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username,password})});
    assert.equal(response.status,200);const data=await response.json();
    const cookie=response.headers.get('set-cookie').split(';')[0];
    return async(route,body,method=body===undefined?'GET':'POST',key=crypto.randomUUID(),extra={})=>{
      const res=await fetch(origin+'/api'+route,{method,headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':data.csrf,'Idempotency-Key':key,...extra},body:body===undefined?undefined:JSON.stringify(body)});
      return {status:res.status,data:await res.json()};
    };
  }
  return {app,login,origin};
}
