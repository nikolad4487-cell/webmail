import {migrationFailureMessage} from './migration-diagnostics.js';
if(['1','identity','mojfilm','niksxp'].includes(process.env.WEBMAIL_MIGRATE_ON_BUILD||'')){
  if(process.env.VERCEL_ENV!=='production'){
    console.log('WebmailHR: migracija je preskočena izvan produkcijske objave.');
  }else{
    const migrationUrl=process.env.MIGRATION_DATABASE_URL?.trim();
    if(migrationUrl) process.env.DATABASE_URL=migrationUrl;
    if(!process.env.DATABASE_URL?.trim()){
      console.error('WebmailHR: postavite DATABASE_URL ili MIGRATION_DATABASE_URL za migraciju.');
      process.exitCode=1;
    }else{
      try{
        if(['identity','mojfilm','niksxp'].includes(process.env.WEBMAIL_MIGRATE_ON_BUILD||'')){
          const {readFile}=await import('node:fs/promises');
          const {db}=await import('../server/db.js');
          try{
            const path=process.env.WEBMAIL_MIGRATE_ON_BUILD==='niksxp'?'../migrations/008-niksxp-account-kind.sql':process.env.WEBMAIL_MIGRATE_ON_BUILD==='mojfilm'?'../migrations/007-mojfilm-account-kind.sql':'../server/migrations/20261120-electronic-identity.sql';
            const sql=await readFile(new URL(path,import.meta.url),'utf8');
            const {transaction}=await import('../server/db.js');
            await transaction(async client=>{
              await client.query("select pg_advisory_xact_lock(hashtext('webmailhr.schema'))");
              await client.query(sql);
            });
          }
          finally{await db.end();}
        }else await import('./database.js');
        console.log('WebmailHR: migracije su primijenjene.');
      }catch(error){
        console.error(migrationFailureMessage(error));
        process.exitCode=1;
      }
    }
  }
}

export {};
