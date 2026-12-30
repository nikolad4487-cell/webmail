import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import worker from '../../cloudflare/email-worker.mjs';

const url=process.env.TEST_PROVISION_DATABASE_URL;
if(!url||!['127.0.0.1','localhost'].includes(new URL(url).hostname))throw new Error('Use an empty disposable local TEST_PROVISION_DATABASE_URL.');
process.env.DATABASE_URL=url;process.env.NODE_ENV='test';process.env.DEMO_MODE='1';process.env.ADMIN_ORIGIN='';delete process.env.APP_ORIGIN;
process.env.CLOUDFLARE_INBOUND_SECRET='local-provisioning-only-secret-01234567890123456789';
process.env.MAILJET_API_KEY='local';process.env.MAILJET_SECRET_KEY='local';
process.env.NATIVE_ENABLED_ADDRESSES='demo@skolehr.xyz';
let db,server,base,root,admin,org,foreign,alice,bob,viktor,hash,attach,demoBox;
const userCookies=new Map();
async function request(path,{session=root,body,method=body?'POST':'GET',status=200}={}){
  const r=await fetch(base+'/api'+path,{method,headers:{...(session?{cookie:session}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const output=await r.text();assert.equal(r.status,status,path+' '+output);
  return r.headers.get('content-type')?.includes('application/json')?JSON.parse(output):output;
}
async function createUser(address,organization=org,extra={}){
  const u=(await db.query(`insert into users(org,email,name,password,auth_kind,role,active)
    values($1,$2,$2,$3,'staff',$4,$5) returning *`,[organization,address,hash,extra.role??'user',extra.active??true])).rows[0];
  const key=randomBytes(32).toString('hex'),digest=createHash('sha256').update(key).digest('hex');
  await db.query("insert into sessions values($1,$2,now()+interval '1 hour')",[digest,u.id]);
  userCookies.set(u.id,'wm_session='+key);return u;
}
const boxInput=address=>({org,address,label:address,shared:false,active:true,target_quota_gb:15});
const migrate=async()=>db.query(await readFile(new URL('../../migrations/003-mailbox-provisioning.sql',import.meta.url),'utf8'));
before(async()=>{
  ({db}=await import('../../server/db.ts'));
  assert.equal((await db.query("select to_regclass('users') name")).rows[0].name,null);
  for(const file of ['server/schema.sql','migrations/001-native-mail.sql','migrations/002-mail-passwords.sql'])await db.query(await readFile(new URL('../../'+file,import.meta.url),'utf8'));
  hash=await (await import('../../server/db.ts')).hashPassword('12345678');
  org=(await db.query("insert into organizations(name) values('School') returning id")).rows[0].id;
  foreign=(await db.query("insert into organizations(name) values('Zoho org') returning id")).rows[0].id;
  await db.query("insert into domains(name,org) values('skolehr.xyz',$1),('formapoint.online',$2)",[org,foreign]);
  const demo=await createUser('demo@skolehr.xyz');
  demoBox=(await db.query("insert into mailboxes(org,address,label,storage_kind) values($1,$2,'Demo','native') returning id",[org,demo.email])).rows[0].id;
  await db.query('insert into grants(uid,box,can_send) values($1,$2,true)',[demo.id,demoBox]);
  viktor=await createUser('viktor.beljan@skolehr.xyz');
  const old=(await db.query("insert into mailboxes(org,address,label) values($1,$2,'Old IMAP') returning id",[org,viktor.email])).rows[0].id;
  await db.query('insert into grants(uid,box,can_send) values($1,$2,true)',[viktor.id,old]);
  const rootUser=await createUser('root@skolehr.xyz',org,{role:'root'});root=userCookies.get(rootUser.id);
  const orgAdmin=await createUser('admin@skolehr.xyz',org,{role:'admin'});admin=userCookies.get(orgAdmin.id);
  // Existing admin mailbox avoids including the administrator in candidate assertions.
  await db.query("insert into mailboxes(org,address,label) values($1,$2,'Admin IMAP')",[org,orgAdmin.email]);
  await db.query('insert into grants(uid,box) select $1,id from mailboxes where address=$2',[orgAdmin.id,orgAdmin.email]);
  alice=await createUser('alice@skolehr.xyz');bob=await createUser('bob@skolehr.xyz');
  await createUser('disabled@skolehr.xyz',org,{active:false});
  await createUser('zoho@formapoint.online',foreign);
  const alias=await createUser('alias@skolehr.xyz');
  await db.query('insert into aliases values($1,$2,false)',[alias.email,demoBox]);
  const reserved=await createUser('reserved@skolehr.xyz');
  await db.query("insert into senders(org,address,reply_to,kind) values($1,$2,'demo@skolehr.xyz','order')",[org,reserved.email]);
  const managed=await createUser('managed@skolehr.xyz');
  await db.query("insert into directory_identities values('local','managed',$1)",[managed.id]);
  await migrate();await migrate();
  await db.query(await readFile(new URL('../../migrations/006-school-mailboxes.sql',import.meta.url),'utf8'));
  const {default:app}=await import('../../server/app.ts');
  server=app.listen(0,'127.0.0.1');await once(server,'listening');base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{server?.close();await db?.end();});

test('One-time migration infers existing native domain and preserves Zoho and explicit later choices',async()=>{
  const rows=(await db.query('select name,mailbox_backend from domains order by name')).rows;
  assert.deepEqual(rows,[{name:'formapoint.online',mailbox_backend:'imap'},{name:'skolehr.xyz',mailbox_backend:'native'}]);
  await db.query("update domains set mailbox_backend='imap' where name='skolehr.xyz'");await migrate();
  assert.equal((await db.query("select mailbox_backend from domains where name='skolehr.xyz'")).rows[0].mailbox_backend,'imap');
  await db.query("update domains set mailbox_backend='native' where name='skolehr.xyz'");
});
test('Creating a personal mailbox automatically enables native storage and grants only its active owner',async()=>{
  await request('/admin/mailboxes',{body:{...boxInput(alice.email),storage_kind:'imap'}});
  const m=(await db.query('select * from mailboxes where address=$1',[alice.email])).rows[0];assert.equal(m.storage_kind,'native');
  assert.deepEqual((await db.query('select uid,can_send,can_calendar from grants where box=$1',[m.id])).rows,[{uid:alice.id,can_send:true,can_calendar:true}]);
  await request('/admin/mailboxes',{body:boxInput('missing@skolehr.xyz'),status:409});
  await request('/admin/mailboxes',{body:boxInput('disabled@skolehr.xyz'),status:409});
  await request('/admin/mailboxes',{body:boxInput('managed@skolehr.xyz'),status:409});
  assert.equal((await db.query("select count(*)::int n from mailboxes where address in ('missing@skolehr.xyz','disabled@skolehr.xyz','managed@skolehr.xyz')")).rows[0].n,0);
  await request('/admin/mailboxes',{body:{...boxInput('shared@skolehr.xyz'),shared:true}});
  assert.equal((await db.query("select storage_kind from mailboxes where address='shared@skolehr.xyz'")).rows[0].storage_kind,'imap');
});
test('Bulk preview is scoped and excludes existing, inactive, alias, reserved and directory users',async()=>{
  const plan=await request('/admin/mailboxes/provision');assert.deepEqual(plan.users.map(u=>u.email),[bob.email]);
  assert.deepEqual((await request('/admin/mailboxes/provision',{session:admin})).users.map(u=>u.email),[bob.email]);
  await request('/admin/mailboxes/provision?org='+foreign,{session:admin,status:403});
  await request('/admin/mailboxes/provision',{session:userCookies.get(alice.id),status:403});
  const other=(await db.query("select id from users where email='zoho@formapoint.online'")).rows[0].id;
  await request('/admin/mailboxes/provision',{session:admin,body:{org:null,uids:[other]},status:403});
  await request('/admin/domains',{session:admin,body:{key:'skolehr.xyz',org,name:'skolehr.xyz',inbound:true,outbound:true,mailbox_backend:'imap'},status:403});
});
test('Concurrent repeated bulk requests create one mailbox and preserve every existing IMAP mailbox',async()=>{
  const results=await Promise.all(Array.from({length:4},()=>request('/admin/mailboxes/provision',{session:admin,body:{org:null,uids:[bob.id]}})));
  assert.equal(results.reduce((n,r)=>n+r.created,0),1);
  assert.equal((await db.query('select count(*)::int n from mailboxes where address=$1',[bob.email])).rows[0].n,1);
  assert.equal((await db.query('select storage_kind from mailboxes where address=$1',[viktor.email])).rows[0].storage_kind,'imap');
  assert.equal((await db.query('select count(*)::int n from grants g join mailboxes m on m.id=g.box where m.address=$1 and g.uid=$2',[bob.email,bob.id])).rows[0].n,1);
  assert.equal((await request('/admin/mailboxes/provision')).users.length,0);
});
test('Domain-policy recipients work without address env edits; unknown addresses are never provisioned by delivery',async()=>{
  const {mime}=await import('../../server/mail.ts');
  const raw=await mime({from:'sender@example.test',to:[bob.email],subject:'Auto-created mailbox',text:'Personal mail',attachments:[{filename:'personal.txt',content:Buffer.from('Bob private file')}]});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{assert.equal(url,'https://webmailhr.com/api/inbound/cloudflare');return originalFetch(base+'/api/inbound/cloudflare',options);};
  try{
    let rejected;
    await worker.email({from:'sender@example.test',to:bob.email,rawSize:raw.length,raw:new Blob([raw]).stream(),setReject:r=>{rejected=r;}},{INBOUND_URL:'https://webmailhr.com/api/inbound/cloudflare',INBOUND_SECRET:process.env.CLOUDFLARE_INBOUND_SECRET,ENABLED_RECIPIENTS:'*'});
    assert.equal(rejected,undefined);
    await worker.email({from:'sender@example.test',to:'unknown@skolehr.xyz',rawSize:raw.length,raw:new Blob([raw]).stream(),setReject:r=>{rejected=r;}},{INBOUND_URL:'https://webmailhr.com/api/inbound/cloudflare',INBOUND_SECRET:process.env.CLOUDFLARE_INBOUND_SECRET,ENABLED_RECIPIENTS:'*'});
    assert.match(rejected,/HTTP_404/);
    assert.equal((await db.query("select count(*)::int n from mailboxes where address='unknown@skolehr.xyz'")).rows[0].n,0);
  }finally{globalThis.fetch=originalFetch;}
  const me=await request('/me',{session:userCookies.get(bob.id)});assert.equal(me.boxes.length,1);
  const m=me.boxes[0],row=(await request('/mail/'+m.id,{session:userCookies.get(bob.id)}))[0];
  attach='/mail/'+m.id+'/attachment?'+new URLSearchParams({path:row.path,id:row.id})+'&index=0';
  assert.equal(await request(attach,{session:userCookies.get(bob.id)}),'Bob private file');
  await request(attach,{session:userCookies.get(alice.id),status:403});
});
test('Batch rechecks stale users and enforces configured mail services before changing anything',async()=>{
  const stale=await createUser('stale@skolehr.xyz');
  assert.ok((await request('/admin/mailboxes/provision')).users.some(u=>u.id===stale.id));
  await db.query('update users set active=false where id=$1',[stale.id]);
  assert.deepEqual(await request('/admin/mailboxes/provision',{body:{org,uids:[stale.id]}}),{created:0,skipped:1});
  const pending=await createUser('pending@skolehr.xyz');
  const key=process.env.MAILJET_API_KEY;delete process.env.MAILJET_API_KEY;
  try{await request('/admin/mailboxes/provision',{body:{org,uids:[pending.id]},status:503});}finally{process.env.MAILJET_API_KEY=key;}
  assert.equal((await db.query('select count(*)::int n from mailboxes where address=$1',[pending.email])).rows[0].n,0);
  await request('/admin/mailboxes/provision',{body:{org,uids:[pending.id]}});
});
test('Root can explicitly opt a second supported domain in; Zoho stays unchanged until that choice',async()=>{
  assert.equal((await request('/admin/mailboxes/provision?org='+foreign)).users.length,0);
  await request('/admin/domains',{body:{key:'formapoint.online',org:foreign,name:'formapoint.online',inbound:true,outbound:true,mailbox_backend:'native'}});
  const plan=await request('/admin/mailboxes/provision?org='+foreign);assert.deepEqual(plan.users.map(u=>u.email),['zoho@formapoint.online']);
  await request('/admin/domains',{body:{key:'formapoint.online',org:foreign,name:'formapoint.online',inbound:true,outbound:true,mailbox_backend:'imap'}});
  assert.equal((await request('/admin/mailboxes/provision?org='+foreign)).users.length,0);
});
test('Preview batches are bounded and advance past existing mailboxes',async()=>{
  const ids=[];
  for(let i=0;i<101;i++)ids.push((await createUser('batch'+i+'@skolehr.xyz')).id);
  const first=await request('/admin/mailboxes/provision');assert.equal(first.users.length,100);assert.equal(first.hasMore,true);
  await request('/admin/mailboxes/provision',{body:{org,uids:ids},status:400});
  assert.equal((await request('/admin/mailboxes/provision',{body:{org,uids:first.users.map(u=>u.id)}})).created,100);
  const last=await request('/admin/mailboxes/provision');assert.equal(last.users.length,1);assert.equal(last.hasMore,false);
});
test('A third registered domain supports automatic and bulk mailboxes without code or env changes',async()=>{
  const name='newschool.example';
  await request('/admin/domains',{body:{org,name,inbound:true,outbound:true,mailbox_backend:'native'}});
  const first=await createUser('first@'+name),second=await createUser('second@'+name);
  await request('/admin/mailboxes',{body:boxInput(first.email)});
  const firstBox=(await db.query('select id,storage_kind from mailboxes where address=$1',[first.email])).rows[0];
  assert.equal(firstBox.storage_kind,'native');
  assert.ok((await request('/admin/mailboxes/provision?org='+org)).users.some(u=>u.id===second.id));
  assert.equal((await request('/admin/mailboxes/provision',{body:{org,uids:[second.id]}})).created,1);
  const {mime}=await import('../../server/mail.ts');
  const raw=await mime({from:'sender@example.test',to:[first.email],subject:'Third domain',text:'Registered domain only'});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{assert.equal(url,'https://webmailhr.com/api/inbound/cloudflare');return originalFetch(base+'/api/inbound/cloudflare',options);};
  try{
    let rejected;
    await worker.email({from:'sender@example.test',to:first.email,rawSize:raw.length,raw:new Blob([raw]).stream(),setReject:r=>{rejected=r;}},{INBOUND_URL:'https://webmailhr.com/api/inbound/cloudflare',INBOUND_SECRET:process.env.CLOUDFLARE_INBOUND_SECRET,ENABLED_RECIPIENTS:'*'});
    assert.equal(rejected,undefined);
  }finally{globalThis.fetch=originalFetch;}
  assert.equal((await request('/mail/'+firstBox.id,{session:userCookies.get(first.id)}))[0].subject,'Third domain');
  await request('/mail/'+firstBox.id,{session:userCookies.get(second.id),status:403});
});
test('Universal routing rejects unregistered and non-native domains even with a valid delivery signature',async()=>{
  async function deliverTo(to){
    const raw=Buffer.from('From: sender@example.test\r\n\r\nMust not be stored');
    const timestamp=String(Date.now()),sender='sender@example.test',hash=createHash('sha256').update(raw).digest('hex');
    const signature=createHmac('sha256',process.env.CLOUDFLARE_INBOUND_SECRET).update([timestamp,sender,to,hash].join('\n')).digest('hex');
    return fetch(base+'/api/inbound/cloudflare',{method:'POST',headers:{'Content-Type':'message/rfc822','x-webmail-timestamp':timestamp,'x-webmail-from':sender,'x-webmail-to':to,'x-webmail-sha256':hash,'x-webmail-signature':signature},body:raw});
  }
  assert.equal((await deliverTo('unknown@unregistered.example')).status,403);
  assert.equal((await deliverTo('zoho@formapoint.online')).status,403);
  assert.equal((await deliverTo('unknown@newschool.example')).status,404);
  await db.query("update domains set inbound=false where name='newschool.example'");
  assert.equal((await deliverTo('first@newschool.example')).status,403);
  await db.query("update domains set inbound=true where name='newschool.example'");
  assert.equal((await db.query("select count(*)::int n from mailboxes where address='unknown@unregistered.example'")).rows[0].n,0);
});
test('Wildcard Worker delivers both MojFilm addresses into separate provisioned inboxes',async()=>{
  const name='mojfilm.hr';
  await request('/admin/domains',{body:{org,name,inbound:true,outbound:true,mailbox_backend:'native'}});
  await db.query(await readFile(new URL('../../migrations/007-mojfilm-account-kind.sql',import.meta.url),'utf8'));
  const users=await Promise.all(['info','zelje'].map(local=>createUser(local+'@'+name)));
  await db.query("update users set auth_kind='mojfilm' where id=any($1::int[])",[users.map(u=>u.id)]);
  await request('/admin/mailboxes/provision',{body:{org,uids:users.map(u=>u.id)}});
  const {mime}=await import('../../server/mail.ts');
  for(const u of users){
    const raw=await mime({from:'sender@example.test',to:[u.email],subject:u.email,text:'Test'});
    const originalFetch=globalThis.fetch;
    globalThis.fetch=async(url,options)=>{
      assert.equal(url,'https://webmailhr.com/api/inbound/cloudflare');
      return originalFetch(base+'/api/inbound/cloudflare',options);
    };
    try{
      let reason;
      await worker.email({from:'sender@example.test',to:u.email,rawSize:raw.length,raw:new Blob([raw]).stream(),setReject:r=>{reason=r;}},
        {INBOUND_URL:'https://webmailhr.com/api/inbound/cloudflare',INBOUND_SECRET:process.env.CLOUDFLARE_INBOUND_SECRET,ENABLED_RECIPIENTS:'*'});
      assert.equal(reason,undefined);
    }finally{globalThis.fetch=originalFetch;}
    const session=userCookies.get(u.id);
    const {boxes}=await request('/me',{session});
    assert.equal(boxes.length,1);
    const route='/mail/'+boxes[0].id;
    let [message]=await request(route,{session});
    assert.equal(message.subject,u.email);
    for(const [action,folder,field,expected] of [
      ['read','inbox','read',true],['unread','inbox','read',false],
      ['star','inbox','star',true],['unstar','inbox','star',false],
      ['junk','junk','path','Junk'],['inbox','inbox','path','INBOX'],
      ['trash','trash','path','Trash'],['inbox','inbox','path','INBOX'],
    ]){
      const messages=[{id:message.id,path:message.path}];
      const result=await request(route+'/bulk',{session,body:{action,messages}});
      assert.equal(result.affected,1);
      [message]=await request(route+'?folder='+folder,{session});
      assert.equal(message[field],expected,action);
      assert.equal(message.subject,u.email);
    }
  }
});


test('Root can reassign an unused domain and preserve its mail settings',async()=>{
  await db.query("insert into domains(name,org,inbound,outbound,mailbox_backend) values('move.test',$1,false,true,'imap')",[org]);
  await request('/admin/domains',{body:{key:'move.test',name:'move.test',org:foreign,inbound:false,outbound:true}});
  assert.deepEqual((await db.query("select org,inbound,outbound,mailbox_backend from domains where name='move.test'")).rows[0],{org:foreign,inbound:false,outbound:true,mailbox_backend:'imap'});
  assert.equal((await db.query("select count(*)::int n from audits where action='domains.organization.change' and target=$1",['move.test:'+org+'->'+foreign])).rows[0].n,1);
  assert.equal((await request('/admin/domains',{session:admin})).some(x=>x.name==='move.test'),false);
  await request('/admin/domains',{body:{key:'move.test',name:'move.test',org:999999,inbound:true,outbound:false},status:400});
  assert.equal((await db.query("select org from domains where name='move.test'")).rows[0].org,foreign);
});
test('Organization administrators cannot move domains or modify another organization domain',async()=>{
  await db.query("insert into domains(name,org) values('admin-move.test',$1)",[org]);
  await request('/admin/domains',{session:admin,body:{key:'admin-move.test',name:'admin-move.test',org:foreign,inbound:true,outbound:true},status:403});
  await request('/admin/domains',{session:admin,body:{key:'move.test',name:'move.test',org,inbound:true,outbound:true},status:403});
  await request('/admin/domains',{session:admin,body:{key:'admin-move.test',name:'admin-move.test',org,inbound:false,outbound:true}});
  assert.equal((await db.query("select org from domains where name='admin-move.test'")).rows[0].org,org);
});
test('Used domains stay in their organization, including inactive users, mailboxes, aliases and senders',async()=>{
  const names=['used-user.test','used-box.test','used-alias.test','used-sender.test'];
  for(const name of names)await db.query('insert into domains(name,org) values($1,$2)',[name,org]);
  await createUser('disabled@used-user.test',org,{active:false});
  await db.query("insert into mailboxes(org,address,label) values($1,'box@used-box.test','Box')",[org]);
  await db.query("insert into aliases values('alias@used-alias.test',$1,false)",[demoBox]);
  await db.query("insert into senders(org,address,reply_to,kind) values($1,'sender@used-sender.test','demo@skolehr.xyz','order')",[org]);
  for(const name of names){
    const result=await request('/admin/domains',{body:{key:name,name,org:foreign,inbound:false,outbound:false},status:409});
    assert.match(result.error,/povezane/);
    assert.deepEqual((await db.query('select org,inbound,outbound from domains where name=$1',[name])).rows[0],{org,inbound:true,outbound:true});
  }
  assert.equal((await db.query("select count(*)::int n from audits where action='domains.organization.change' and target like 'used-%'")).rows[0].n,0);
});
test('A domain transfer waits for an in-flight writer and then rejects the newly used domain',async()=>{
  await db.query("insert into domains(name,org) values('concurrent-move.test',$1)",[org]);
  const writer=await db.connect();
  try{
    await writer.query('begin');
    await writer.query("select 1 from domains where name='concurrent-move.test' for share");
    await writer.query("insert into users(org,email,name,password,auth_kind) values($1,'writer@concurrent-move.test','Writer',$2,'staff')",[org,hash]);
    const moving=request('/admin/domains',{body:{key:'concurrent-move.test',name:'concurrent-move.test',org:foreign,inbound:true,outbound:true},status:409});
    // Observe the database lock rather than assuming an HTTP timing window.
    let waiting=false;
    for(let i=0;i<80;i++){
      waiting=(await db.query("select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'select * from domains%') as waiting")).rows[0].waiting;
      if(waiting)break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    await writer.query('commit');
    await moving;
    assert.equal(waiting,true);
    assert.equal((await db.query("select org from domains where name='concurrent-move.test'")).rows[0].org,org);
  }finally{await writer.query('rollback');writer.release();}
});

let transferUsers,transferBoxes,transferSender,transferMessage,transferBefore;
const transferInput={name:'transfer.test',fromOrg:0,org:0};
async function previewTransfer(x=transferInput,session=root){return request('/admin/domains/transfer-preview',{session,body:x});}
const confirmTransfer=(plan,extra={})=>request('/admin/domains/transfer',{body:{name:plan.name,fromOrg:plan.fromOrg,org:plan.org,token:plan.token},...extra});
test('Transfer preview is root-only and lists domain users, inboxes, aliases and senders without mutating anything',async()=>{
  transferInput.fromOrg=org;transferInput.org=foreign;
  await db.query("insert into domains(name,org,mailbox_backend) values('transfer.test',$1,'native')",[org]);
  transferUsers=[await createUser('ana@transfer.test'),await createUser('inactive@transfer.test',org,{active:false})];
  await db.query("update users set auth_kind='mojfilm' where id=any($1::int[])",[transferUsers.map(u=>u.id)]);
  transferBoxes=[];
  for(const u of transferUsers){
    const b=(await db.query("insert into mailboxes(org,address,label,storage_kind) values($1,$2,'Transfer box','native') returning id",[org,u.email])).rows[0].id;
    transferBoxes.push(b);await db.query('insert into grants(uid,box,can_send,can_calendar) values($1,$2,true,true)',[u.id,b]);
  }
  await db.query("insert into aliases values('alias@transfer.test',$1,true)",[transferBoxes[0]]);
  transferSender=(await db.query("insert into senders(org,address,reply_to,kind) values($1,'news@transfer.test','ana@transfer.test','promotion') returning id",[org])).rows[0].id;
  await db.query("insert into subscriptions values($1,'news','recipient@example.test',true)",[transferSender]);
  await db.query("insert into deliveries(sender,external_id,recipient,status) values($1,'old-delivery','recipient@example.test','submitted')",[transferSender]);
  transferMessage=(await db.query("insert into native_messages(box,path,raw,subject,text_body,sent_at,bytes) values($1,'INBOX',$2,'Kept message','Kept body',now(),100) returning id",[transferBoxes[0],Buffer.from('Original message')])).rows[0].id;
  await db.query("insert into native_attachments values($1,0,'kept.txt','text/plain',$2)",[transferMessage,Buffer.from('Original attachment')]);
  await db.query("insert into contacts(uid,name,email) values($1,'Kept contact','contact@example.test')",[transferUsers[0].id]);
  await db.query("insert into events(uid,box,title,starts,ends) values($1,$2,'Kept event',now(),now()+interval '1 hour')",[transferUsers[0].id,transferBoxes[0]]);
  await db.query("insert into resets values('transfer-test-reset',$1,now()+interval '1 hour')",[transferUsers[0].id]);
  transferBefore=(await db.query('select id,email,name,password,password_scheme,auth_kind,source_user_id from users where id=any($1::int[]) order by id',[transferUsers.map(u=>u.id)])).rows;
  await request('/admin/domains/transfer-preview',{session:null,body:transferInput,status:401});
  await request('/admin/domains/transfer-preview',{session:admin,body:transferInput,status:403});
  const plan=await previewTransfer();
  assert.equal(plan.users.length,2);assert.equal(plan.mailboxes.length,2);assert.equal(plan.aliases,1);assert.equal(plan.senders,1);assert.deepEqual(plan.blockers,[]);
  assert.equal(plan.users.some(u=>'password' in u),false);
  assert.equal((await db.query("select org from domains where name='transfer.test'")).rows[0].org,org);
  await confirmTransfer(plan,{session:admin,status:403});
});
test('Stale transfer review is rejected; cross-domain permissions, aliases, senders and calendars require review',async()=>{
  const plan=await previewTransfer();
  await db.query("update users set name='Updated name' where id=$1",[transferUsers[0].id]);
  await confirmTransfer(plan,{status:409});
  await db.query('update users set name=$2 where id=$1',[transferUsers[0].id,transferBefore[0].name]);
  for(const [insert,remove,params,reason] of [
    ['insert into grants(uid,box) values($1,$2)','delete from grants where uid=$1 and box=$2',[transferUsers[0].id,demoBox],/ovlasti/],
    ["insert into aliases values('cross@skolehr.xyz',$1,false)","delete from aliases where address='cross@skolehr.xyz'",[transferBoxes[0]],/Alias/],
    ["insert into senders(org,address,reply_to,kind) values($1,'cross@skolehr.xyz','ana@transfer.test','order')","delete from senders where address='cross@skolehr.xyz'",[org],/pošiljatelj/],
    ["insert into events(uid,box,title,starts,ends) values($1,$2,'Cross',now(),now()+interval '1 hour')","delete from events where title='Cross'",[transferUsers[0].id,demoBox],/Kalendar/],
  ]){
    await db.query(insert,params);
    try{const blocked=await previewTransfer();assert(blocked.blockers.some(x=>reason.test(x)));await confirmTransfer(blocked,{status:409});}
    finally{await db.query(remove,remove.includes('$')?params:[]);}
  }
  await db.query("insert into school_mail_identities(uid,project,subject,source_login,person_kind) values($1,'transfer-school','subject','login','teacher')",[transferUsers[0].id]);
  try{const blocked=await previewTransfer();assert(blocked.blockers.some(x=>/sinkronizirane/.test(x)));await confirmTransfer(blocked,{status:409});}
  finally{await db.query('delete from school_mail_identities where uid=$1',[transferUsers[0].id]);}
});
test('Confirmed domain transfer preserves account IDs, passwords, private mail, attachments, aliases and delivery history',async()=>{
  const plan=await previewTransfer();const result=await confirmTransfer(plan);
  assert.deepEqual(result,{ok:true,users:2,mailboxes:2,aliases:1,senders:1,schools:0});
  assert.equal((await db.query("select org from domains where name='transfer.test'")).rows[0].org,foreign);
  assert((await db.query('select org from users where id=any($1::int[])',[transferUsers.map(u=>u.id)])).rows.every(u=>u.org===foreign));
  assert.deepEqual((await db.query('select id,email,name,password,password_scheme,auth_kind,source_user_id from users where id=any($1::int[]) order by id',[transferUsers.map(u=>u.id)])).rows,transferBefore);
  assert((await db.query('select org,storage_kind from mailboxes where id=any($1::int[])',[transferBoxes])).rows.every(b=>b.org===foreign&&b.storage_kind==='native'));
  assert.equal((await db.query('select org from senders where id=$1',[transferSender])).rows[0].org,foreign);
  assert.equal((await db.query('select raw from native_messages where id=$1',[transferMessage])).rows[0].raw.toString(),'Original message');
  assert.equal((await db.query('select content from native_attachments where message=$1',[transferMessage])).rows[0].content.toString(),'Original attachment');
  assert.equal((await db.query("select box from aliases where address='alias@transfer.test'")).rows[0].box,transferBoxes[0]);
  assert.equal((await db.query('select count(*)::int n from grants where uid=any($1::int[])',[transferUsers.map(u=>u.id)])).rows[0].n,2);
  for(const table of ['contacts','events'])assert.equal((await db.query('select count(*)::int n from '+table+' where uid=$1',[transferUsers[0].id])).rows[0].n,1);
  for(const table of ['subscriptions','deliveries'])assert.equal((await db.query('select count(*)::int n from '+table+' where sender=$1',[transferSender])).rows[0].n,1);
  for(const table of ['sessions','resets'])assert.equal((await db.query('select count(*)::int n from '+table+' where uid=any($1::int[])',[transferUsers.map(u=>u.id)])).rows[0].n,0);
  assert.equal((await db.query("select count(*)::int n from audits where action='domains.organization.transfer'")).rows[0].n,1);
  assert.equal((await request('/admin/users',{session:admin})).some(u=>u.id===transferUsers[0].id),false);
  await request('/me',{session:userCookies.get(transferUsers[0].id),status:401});
  const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:transferUsers[0].email,password:'12345678'})});
  assert.equal(login.status,200);
  const newSession=login.headers.get('set-cookie').split(';')[0];
  const me=await request('/me',{session:newSession});assert(me.boxes.some(b=>b.id===transferBoxes[0]));
  await confirmTransfer(plan,{status:409});
});
test('A late database failure rolls back the entire transfer',async()=>{
  await db.query("insert into domains(name,org) values('failed-transfer.test',$1)",[org]);
  const u=await createUser('user@failed-transfer.test');
  const b=(await db.query("insert into mailboxes(org,address,label) values($1,$2,'Rollback') returning id",[org,u.email])).rows[0].id;
  await db.query('insert into grants(uid,box) values($1,$2)',[u.id,b]);
  const plan=await previewTransfer({name:'failed-transfer.test',fromOrg:org,org:foreign});
  await db.query("create function reject_transfer() returns trigger language plpgsql as $$ begin if old.name='failed-transfer.test' and old.org<>new.org then raise check_violation; end if;return new;end $$;create trigger reject_transfer before update on domains for each row execute function reject_transfer()");
  try{await confirmTransfer(plan,{status:409});}
  finally{await db.query('drop trigger reject_transfer on domains;drop function reject_transfer()');}
  assert.equal((await db.query('select org from users where id=$1',[u.id])).rows[0].org,org);
  assert.equal((await db.query('select org from mailboxes where id=$1',[b])).rows[0].org,org);
  assert.equal((await db.query("select org from domains where name='failed-transfer.test'")).rows[0].org,org);
  assert.equal((await db.query('select count(*)::int n from sessions where uid=$1',[u.id])).rows[0].n,1);
});


test('A concurrent new user invalidates the reviewed transfer instead of moving unreviewed records',async()=>{
  const x={name:'concurrent-transfer.test',fromOrg:org,org:foreign};
  await db.query('insert into domains(name,org) values($1,$2)',[x.name,org]);
  const plan=await previewTransfer(x),writer=await db.connect();
  try{
    await writer.query('begin');await writer.query('select 1 from domains where name=$1 for share',[x.name]);
    await writer.query("insert into users(org,email,name,password,auth_kind) values($1,'new@concurrent-transfer.test','New',$2,'staff')",[org,hash]);
    const moving=confirmTransfer(plan,{status:409});
    let waiting=false;
    for(let i=0;i<80;i++){
      waiting=(await db.query("select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'select * from domains%') as waiting")).rows[0].waiting;
      if(waiting)break;await new Promise(r=>setTimeout(r,25));
    }
    await writer.query('commit');await moving;assert.equal(waiting,true);
    assert.equal((await db.query('select org from domains where name=$1',[x.name])).rows[0].org,org);
    assert.equal((await db.query("select org from users where email='new@concurrent-transfer.test'")).rows[0].org,org);
  }finally{await writer.query('rollback');writer.release();}
});
