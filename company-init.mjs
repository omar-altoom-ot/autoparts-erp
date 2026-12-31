import { createApp } from './server.mjs';
import { randomBytes,randomUUID,scryptSync } from 'node:crypto';
import { openSync,closeSync,mkdirSync } from 'node:fs';
import path from 'node:path';

export function prepareCompany(target,name){
  if(typeof name!=='string'||!name.trim()||name.trim().length>200)throw Error('اسم الشركة مطلوب، حتى 200 محرف');
  mkdirSync(path.dirname(target),{recursive:true});
  const handle=openSync(target,'wx');closeSync(handle);
  let app;
  try{
    app=createApp(target,{seedDemo:false});app.db.exec('BEGIN IMMEDIATE');
    const uid=randomUUID(),salt=randomBytes(16).toString('hex'),password=randomBytes(18).toString('base64url');
    app.db.prepare('INSERT INTO users(id,name,username,role,salt,password,enabled,auth_version) VALUES(?,?,?,?,?,?,1,0)').run(uid,'مدير الشركة','owner','admin',salt,scryptSync(password,salt,32));
    app.db.prepare("INSERT INTO branches VALUES('main','الفرع الرئيسي',0)").run();
    app.db.prepare('INSERT INTO user_branches VALUES(?,?)').run(uid,'main');
    app.db.prepare('UPDATE company_settings SET name=? WHERE id=1').run(name.trim());
    app.db.exec('COMMIT');
    return {username:'owner',password,filename:target};
  }catch(e){
    if(app)try{app.db.exec('ROLLBACK');}catch{}
    throw new Error('تعذر إكمال التهيئة؛ ملف القاعدة محفوظ للفحص: '+target,{cause:e});
  }finally{app?.db.close();}
}
