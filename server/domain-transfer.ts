import {createHash} from 'node:crypto';
import type {Router} from 'express';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {transaction} from './db.js';
import {deny,id,user} from './http.js';
import {HttpError} from './mail.js';
import type {DomainTransferInput,DomainTransferPlan} from '../shared/domain-transfer.js';

const input=z.object({name:z.string().trim().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/).max(253),fromOrg:id,org:id});
async function snapshot(c:PoolClient,x:DomainTransferInput,write:boolean){
  const {rows:[domain]}=await c.query('select * from domains where name=$1 '+(write?'for update':'for share'),[x.name]);
  if(!domain)throw new HttpError(404,'Domena nije pronađena.');
  if(domain.org!==x.fromOrg)throw new HttpError(409,'Organizacija domene se promijenila. Osvježite zapis i ponovno pripremite prijenos.');
  if(x.org===x.fromOrg)throw new HttpError(400,'Odaberite drugu organizaciju.');
  const {rows:organizations}=await c.query('select id,name from organizations where id=any($1::int[]) order by id for share',[[x.fromOrg,x.org]]);
  const from=organizations.find(o=>o.id===x.fromOrg),to=organizations.find(o=>o.id===x.org);
  if(!from||!to)throw new HttpError(400,'Odaberite postojeću organizaciju.');
  if(write){
    // Freeze the ownership graph during validation and updates. Message bodies, attachments
    // and delivery history are not rewritten; their existing user/mailbox/sender IDs persist.
    await c.query(`lock table users,mailboxes,grants,aliases,senders,events,
      schools,directory_schools,directory_identities,directory_mailboxes,directory_school_memberships,school_mail_identities
      in share row exclusive mode`);
  }
  const {rows:users}=await c.query(`select u.id,u.org,u.name,u.email,u.role,u.school,u.active,u.auth_kind,u.source_project,u.source_user_id,
    exists(select 1 from directory_identities d where d.uid=u.id)
      or exists(select 1 from school_mail_identities s where s.uid=u.id) as managed
    from users u where split_part(u.email,'@',2)=$1 order by u.id`,[x.name]);
  const {rows:boxes}=await c.query(`select m.id,m.org,m.address,m.label,m.shared,m.active,m.storage_kind,
    exists(select 1 from directory_mailboxes d where d.box=m.id) as managed
    from mailboxes m where split_part(m.address,'@',2)=$1 order by m.id`,[x.name]);
  const uids=users.map(u=>u.id),boxIds=boxes.map(b=>b.id);
  const {rows:grants}=await c.query(`select g.*,u.org user_org,m.org box_org from grants g
    join users u on u.id=g.uid join mailboxes m on m.id=g.box
    where g.uid=any($1::int[]) or g.box=any($2::int[]) order by g.uid,g.box`,[uids,boxIds]);
  const {rows:aliases}=await c.query(`select a.*,m.org box_org,d.org domain_org from aliases a
    join mailboxes m on m.id=a.box left join domains d on d.name=split_part(a.address,'@',2)
    where split_part(a.address,'@',2)=$1 or a.box=any($2::int[]) order by a.address`,[x.name,boxIds]);
  const {rows:senders}=await c.query(`select s.*,m.id reply_box,m.org reply_org from senders s
    left join mailboxes m on m.address=s.reply_to
    where split_part(s.address,'@',2)=$1 or m.id=any($2::int[]) order by s.id`,[x.name,boxIds]);
  const {rows:events}=await c.query(`select e.id,e.uid,e.box,u.org user_org,m.org box_org from events e
    join users u on u.id=e.uid left join mailboxes m on m.id=e.box
    where e.uid=any($1::int[]) or e.box=any($2::int[]) order by e.id`,[uids,boxIds]);
  const schoolProject=process.env.EDNEVNIK_SUPABASE_PROJECT_ID?.trim()||'';
  const schoolMode=x.name==='skolehr.xyz'&&!!schoolProject&&schoolProject!==process.env.FORMAPOINT_SUPABASE_PROJECT_ID?.trim()
    &&(process.env.SCHOOL_SYNC_TOKEN?.length??0)>=32&&!['ednevnik','both'].includes(process.env.WEBMAIL_DIRECTORY_SYNC||'');
  const {rows:sourceIdentities}=await c.query('select project,subject,uid from directory_identities where uid=any($1::int[]) order by uid',[uids]);
  const {rows:schoolIdentities}=await c.query('select uid,project,subject,source_login,person_kind from school_mail_identities where uid=any($1::int[]) order by uid',[uids]);
  const {rows:managedBoxes}=await c.query('select box,uid,ready from directory_mailboxes where box=any($1::int[]) order by box',[boxIds]);
  const {rows:memberSchools}=await c.query('select uid,school from directory_school_memberships where uid=any($1::int[]) order by uid,school',[uids]);
  // The school bridge owns one mail domain. Include even currently empty source schools
  // so the next source registration continues using the same school IDs in the new org.
  const {rows:sourceSchools}=await c.query('select project,subject,school from directory_schools where project=$1 and $2::boolean order by school',[schoolProject,x.name==='skolehr.xyz'&&!!schoolProject]);
  const schoolIds=[...new Set([...users.map(u=>u.school).filter(s=>s!==null),...memberSchools.map(s=>s.school),...sourceSchools.map(s=>s.school)])].sort((a,b)=>a-b);
  const {rows:schools}=await c.query('select id,org,name from schools where id=any($1::int[]) order by id',[schoolIds]);
  const {rows:schoolBindings}=await c.query('select project,subject,school from directory_schools where school=any($1::int[]) order by school,project,subject',[schoolIds]);
  const {rows:schoolUsers}=await c.query('select id,org,school,email from users where school=any($1::int[]) order by id',[schoolIds]);
  const {rows:schoolMembers}=await c.query(`select sm.uid,sm.school,u.org,u.email from directory_school_memberships sm
    join users u on u.id=sm.uid where sm.school=any($1::int[]) order by sm.uid,sm.school`,[schoolIds]);
  const {rows:nameConflicts}=await c.query('select id,name from schools where org=$1 and name=any($2::text[]) and not(id=any($3::int[])) order by id',[x.org,schools.map(s=>s.name),schoolIds]);
  const movingSenders=senders.filter(s=>s.address.split('@')[1]===x.name);
  const userSet=new Set(uids),boxSet=new Set(boxIds),blockers:string[]=[];
  const userOrg=(uid:number,org:number)=>userSet.has(uid)?x.org:org;
  const boxOrg=(box:number,org:number)=>boxSet.has(box)?x.org:org;
  if([...users,...boxes,...movingSenders].some(r=>r.org!==x.fromOrg&&r.org!==x.org))blockers.push('Dio zapisa već pripada trećoj organizaciji. Potrebna je provjera prije prijenosa.');
  if(users.some(u=>u.role==='root'))blockers.push('Račun glavnog administratora ne prenosi se ovom radnjom.');
  const hasManaged=users.some(u=>u.school!==null||u.managed)||boxes.some(b=>b.managed)||!!schoolIds.length;
  if(hasManaged&&!schoolMode)blockers.push(x.name==='skolehr.xyz'
    ?'Za prijenos škola mora biti uključena postojeća školska sinkronizacija preko WebmailHR mosta, bez stare Mailcow sinkronizacije.'
    :'Domena ima školske ili sinkronizirane zapise koji zahtijevaju usklađivanje izvornog sustava.');
  if(schoolMode){
    if(schools.some(s=>s.org!==x.fromOrg&&s.org!==x.org))blockers.push('Povezana škola već pripada trećoj organizaciji. Potrebna je provjera.');
    const foreignSchoolUsers=[...schoolUsers.filter(u=>!userSet.has(u.id)&&u.org!==x.org),...schoolMembers.filter(u=>!userSet.has(u.uid)&&u.org!==x.org)];
    if(foreignSchoolUsers.length)blockers.push('Povezane škole koriste i računi drugih domena: '+[...new Set(foreignSchoolUsers.map(u=>u.email))].slice(0,5).join(', ')+'. Prvo uskladite te račune.');
    if(nameConflicts.length||new Set(schools.map(s=>s.name)).size!==schools.length)blockers.push('Odredišna organizacija već ima drugu školu istoga naziva. Prvo uskladite popis škola.');
    if(schoolBindings.some(s=>s.project!==schoolProject)||sourceIdentities.some(s=>s.project!==schoolProject)||schoolIdentities.some(s=>s.project!==schoolProject))blockers.push('Školski zapisi povezani su i s drugim izvornim projektom. Potrebna je provjera tih veza.');
    if(sourceIdentities.some(d=>{const si=schoolIdentities.find(s=>s.uid===d.uid);return !si||si.subject!==d.subject;})||managedBoxes.some(b=>!userSet.has(b.uid)||!schoolIdentities.some(s=>s.uid===b.uid)))blockers.push('Dio starih sinkroniziranih zapisa još nije potvrđen u školskoj sinkronizaciji. Prvo pokrenite „Sinkroniziraj škole”.');
    if(schoolIdentities.some(si=>{const u=users.find(u=>u.id===si.uid);return u?.auth_kind==='ednevnik'&&(u.source_project!==schoolProject||u.source_user_id!==si.subject);}))blockers.push('Izvorni identitet učenika ili roditelja ne odgovara postojećoj školskoj vezi. Potrebna je provjera.');
  }

  if(grants.some(g=>userOrg(g.uid,g.user_org)!==boxOrg(g.box,g.box_org)))blockers.push('Korisnici ili sandučići imaju ovlasti povezane s drugom organizacijom. Prvo uredite te ovlasti.');
  if(aliases.some(a=>boxOrg(a.box,a.box_org)!==(a.address.split('@')[1]===x.name?x.org:a.domain_org)))blockers.push('Alias je povezan sa sandučićem druge organizacije. Prvo uredite taj alias.');
  if(senders.some(s=>(s.address.split('@')[1]===x.name?x.org:s.org)!==boxOrg(s.reply_box,s.reply_org)))blockers.push('Automatski pošiljatelj ima adresu za odgovor u drugoj organizaciji. Prvo uredite pošiljatelja.');
  if(events.some(e=>e.box!==null&&userOrg(e.uid,e.user_org)!==boxOrg(e.box,e.box_org)))blockers.push('Kalendar ima poveznicu s korisnikom ili sandučićem druge organizacije. Prvo uredite tu poveznicu.');
  const token=createHash('sha256').update(JSON.stringify({x,domain,organizations,users,boxes,grants,aliases,senders,events,schoolMode,schoolProject,sourceIdentities,schoolIdentities,managedBoxes,schools,schoolBindings,schoolUsers,schoolMembers,nameConflicts})).digest('hex');
  const plan:DomainTransferPlan={...x,fromName:from.name,toName:to.name,token,
    users:users.map(({id,name,email,role})=>({id,name,email,role})),mailboxes:boxes.map(({id,address})=>({id,address})),
    schools:schools.map(({id,name})=>({id,name})),aliases:aliases.length,senders:movingSenders.length,blockers};
  return {plan,uids,boxIds,senderIds:movingSenders.map(s=>s.id),schoolIds,schoolAssignments:users.map(u=>({uid:u.id,school:u.school}))};
}
async function guarded<T>(work:()=>Promise<T>){
  try{return await work();}
  catch(error){
    if(['40P01','55P03','57014'].includes((error as {code?:string})?.code||''))throw new HttpError(409,'Podaci se trenutačno mijenjaju. Ponovno pripremite prijenos i pokušajte još jednom.');
    throw error;
  }
}
export function setupDomainTransfers(api:Router){
  api.post('/admin/domains/transfer-preview',async(req,res)=>{
    if(user(req).role!=='root')return deny();
    const x=input.strict().parse(req.body);
    res.json(await guarded(()=>transaction(async c=>{
      await c.query("set local lock_timeout='8s'");
      return (await snapshot(c,x,false)).plan;
    })));
  });
  api.post('/admin/domains/transfer',async(req,res)=>{
    const actor=user(req);if(actor.role!=='root')return deny();
    const {token,...x}=input.extend({token:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);
    res.json(await guarded(()=>transaction(async c=>{
      await c.query("set local lock_timeout='8s'");
      const {plan,uids,boxIds,senderIds,schoolIds,schoolAssignments}=await snapshot(c,x,true);
      if(plan.token!==token)throw new HttpError(409,'Podaci su se promijenili nakon pregleda. Ponovno pripremite prijenos.');
      if(plan.blockers.length)throw new HttpError(409,plan.blockers.join(' '));
      if(schoolIds.length){
        // Composite (org,school) FK is immediate: detach within this transaction,
        // move the same school IDs, then restore each original assignment.
        await c.query('update users set school=null where id=any($1::int[])',[uids]);
        await c.query('update schools set org=$1 where id=any($2::int[])',[x.org,schoolIds]);
      }
      await c.query('update users set org=$1 where id=any($2::int[])',[x.org,uids]);
      if(schoolIds.length)await c.query(`update users u set school=a.school from
        jsonb_to_recordset($1::jsonb) as a(uid int,school int) where u.id=a.uid`,[JSON.stringify(schoolAssignments)]);
      await c.query('update mailboxes set org=$1 where id=any($2::int[])',[x.org,boxIds]);
      await c.query('update senders set org=$1 where id=any($2::int[])',[x.org,senderIds]);
      await c.query('update domains set org=$1 where name=$2',[x.org,x.name]);
      await c.query('delete from sessions where uid=any($1::int[])',[uids]);
      await c.query('delete from resets where uid=any($1::int[])',[uids]);
      await c.query("insert into audits(uid,action,target) values($1,'domains.organization.transfer',$2)",
        [actor.id,JSON.stringify({name:x.name,from:x.fromOrg,to:x.org,users:uids.length,mailboxes:boxIds.length,senders:senderIds.length,aliases:plan.aliases,schools:schoolIds.length})]);
      return {ok:true,users:uids.length,mailboxes:boxIds.length,aliases:plan.aliases,senders:senderIds.length,schools:schoolIds.length};
    })));
  });
}
