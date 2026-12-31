import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function createAccess(c) {
  const {db,one,all,run,fail,text,id,now,audit,exists,role}=c;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_versions(version TEXT PRIMARY KEY,applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_branches(user_id TEXT NOT NULL REFERENCES users(id),branch_id TEXT NOT NULL REFERENCES branches(id),PRIMARY KEY(user_id,branch_id));`);
  const columns=all('PRAGMA table_info(users)').map(x=>x.name);
  if(!columns.includes('enabled'))db.exec('ALTER TABLE users ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1');
  if(!columns.includes('auth_version'))db.exec('ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0');
  if(!one("SELECT version FROM schema_versions WHERE version='access-v1'")) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for(const u of all('SELECT id,role FROM users')) for(const b of all('SELECT id FROM branches')) {
        if(u.role!=='viewer'||b.id==='amman')run('INSERT OR IGNORE INTO user_branches VALUES(?,?)',u.id,b.id);
      }
      run('INSERT INTO schema_versions VALUES(?,?)','access-v1',now());db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  const branches=u=>u.role==='admin'?all('SELECT * FROM branches ORDER BY rowid'):all('SELECT b.* FROM branches b JOIN user_branches s ON s.branch_id=b.id WHERE s.user_id=? ORDER BY b.rowid',u.id);
  const can=(u,bid)=>u.role==='admin'||!!one('SELECT 1 FROM user_branches WHERE user_id=? AND branch_id=?',u.id,bid);
  const requireBranch=(u,bid)=>{exists('branches',bid);if(!can(u,bid))fail('هذا الفرع خارج صلاحياتك',403);return bid;};
  const placeholders=u=>{const ids=branches(u).map(b=>b.id);return {ids,sql:ids.length?ids.map(()=>'?').join(','):'NULL'};};
  function authorize(u,method,url,b) {
    const route=url.pathname;
    if(u.enabled===0)fail('الحساب معطل',401);
    if(url.searchParams.get('branch_id'))requireBranch(u,url.searchParams.get('branch_id'));
    if(method==='GET')return;
    if(route.startsWith('/api/users'))role(u,['admin']);
    else if(route==='/api/account/password')return;
    else if(/^\/api\/(parts|vehicles|fitments|import)(\/|$)/.test(route)) {
      if(/\/(review|withdraw)$/.test(route))role(u,['admin']);else role(u,['admin','catalog']);
    }else if(route.startsWith('/api/branches'))role(u,['admin']);
    else if(route.startsWith('/api/inventory')||route.startsWith('/api/transfers')){
      role(u,/\/approve$/.test(route)?['admin']:['admin','warehouse']);
      if(b.branch_id)requireBranch(u,b.branch_id);
      if(b.source_id)requireBranch(u,b.source_id);
      if(b.destination_id)requireBranch(u,b.destination_id);
      if(/^\/api\/inventory\/documents\/[^/]+\//.test(route))requireBranch(u,exists('documents',route.split('/')[4]).branch_id);
      if(/^\/api\/transfers\/[^/]+\//.test(route)){const t=exists('transfers',route.split('/')[3]);requireBranch(u,t.source_id);requireBranch(u,t.destination_id);}
    }
  }
  const password=(value)=>{if(typeof value!=='string'||value.length<12||value.length>200)fail('كلمة المرور من 12 إلى 200 محرف');return value;};
  function action(method,url,b,u) {
    const route=url.pathname;
    if(method==='POST'&&route==='/api/account/password'){
      if(typeof b.current!=='string'||b.current.length>200||!timingSafeEqual(scryptSync(b.current,u.salt,32),u.password))fail('كلمة المرور الحالية غير صحيحة',403);
      const salt=randomBytes(16).toString('hex');run('UPDATE users SET salt=?,password=?,auth_version=auth_version+1 WHERE id=?',salt,scryptSync(password(b.password),salt,32),u.id);audit(u,'account.password',u.id);return {ok:true,reauthenticate:true};
    }
    if(!route.startsWith('/api/users'))return undefined;
    role(u,['admin']);
    if(method==='GET'&&route==='/api/users')return {items:all('SELECT id,name,username,role,enabled FROM users ORDER BY name').map(x=>({...x,branches:all('SELECT branch_id FROM user_branches WHERE user_id=?',x.id).map(b=>b.branch_id)})),branches:branches(u)};
    if((method==='POST'&&route==='/api/users')||(method==='PATCH'&&/^\/api\/users\/[^/]+$/.test(route))) {
      const uid=method==='POST'?id():route.split('/')[3];
      if(!['admin','catalog','warehouse','viewer','sales','accountant'].includes(b.role))fail('دور غير صالح');
      if(!Array.isArray(b.branches)||b.branches.length>100||b.branches.some(x=>typeof x!=='string'))fail('حدد صلاحيات الفروع');
      for(const bid of b.branches)exists('branches',bid);
      const name=text(b.name,'الاسم',100),username=text(b.username,'اسم الدخول',60);
      if(!/^[a-zA-Z0-9_.-]{3,60}$/.test(username))fail('اسم المستخدم بحروف إنجليزية وأرقام، 3–60 محرفاً');
      if(method==='POST'){
        const salt=randomBytes(16).toString('hex');
        run('INSERT INTO users(id,name,username,role,salt,password,enabled,auth_version) VALUES(?,?,?,?,?,?,1,0)',uid,name,username,b.role,salt,scryptSync(password(b.password),salt,32));
      }else{
        exists('users',uid);
        if(uid===u.id&&(b.role!=='admin'||b.enabled===false))fail('لا يمكنك تعطيل حسابك الإداري أو إزالة دورك');
        const target=exists('users',uid);
        if(target.role==='admin'&&(b.role!=='admin'||b.enabled===false)&&one("SELECT COUNT(*) n FROM users WHERE role='admin' AND enabled=1").n<=1)fail('يلزم بقاء مدير مفعّل');
        run('UPDATE users SET name=?,username=?,role=?,enabled=?,auth_version=auth_version+1 WHERE id=?',name,username,b.role,b.enabled===false?0:1,uid);
      }
      run('DELETE FROM user_branches WHERE user_id=?',uid);for(const bid of new Set(b.branches))run('INSERT INTO user_branches VALUES(?,?)',uid,bid);
      audit(u,method==='POST'?'user.create':'user.update',uid,{role:b.role,branches:b.branches,enabled:b.enabled!==false});return {id:uid};
    }
    return undefined;
  }
  return {branches,can,requireBranch,placeholders,authorize,action};
}
