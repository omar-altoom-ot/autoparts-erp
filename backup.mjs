import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.dirname(fileURLToPath(import.meta.url));
const source=process.env.ERP_DB||path.join(root,'data','erp.sqlite');
if(!existsSync(source))throw Error('شغّل التطبيق أولاً لإنشاء قاعدة البيانات');
mkdirSync(path.join(root,'backups'),{recursive:true});
const target=path.join(root,'backups',`${path.basename(source,'.sqlite')}-${new Date().toISOString().replaceAll(':','-')}-${process.pid}.sqlite`);
const db=new DatabaseSync(source);
try{db.prepare('VACUUM INTO ?').run(target);}finally{db.close();}
console.log(`Backup saved: ${target}`);
