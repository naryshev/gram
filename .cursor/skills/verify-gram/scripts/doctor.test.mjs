#!/usr/bin/env node
// Self-check for doctor.sh; does not need a running Gram instance or database.
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root=mkdtempSync(join(tmpdir(),"gram-doctor-test-"));
try{
 const scripts=dirname(fileURLToPath(import.meta.url));
 const target=join(root,".cursor/skills/verify-gram/scripts");
 const bin=join(root,"bin");
 const migrations=join(root,"apps/api/migrations");
 const run=join(root,"run");
 for(const dir of [target,bin,migrations,run])mkdirSync(dir,{recursive:true});
 for(const name of ["doctor.sh","lib.sh"])cpSync(join(scripts,name),join(target,name));
 const stub=(name,body)=>{const p=join(bin,name);writeFileSync(p,"#!/usr/bin/env bash\n"+body+"\n");chmodSync(p,0o755);};
 stub("lsof","echo \"$DOCTOR_TEST_PID\"");
 stub("psql",'case "$*" in *count*) echo 24;; *) printf "%s" "$*" > "$DOCTOR_TEST_QUERY"; echo "$DOCTOR_TEST_LATEST";; esac');
 stub("pg_ctl","exit 0");
 stub("initdb","exit 0");
 stub("git","echo test-commit");
 stub("curl","echo 'Gram'; echo '{\"ok\":true}'");
 writeFileSync(join(run,"state.env"),[
  "API_PID="+process.pid,"WEB_PID="+process.pid,"PG_PID="+process.pid,
  "COMMIT=test-commit","API_PORT=1","WEB_PORT=2","PGPORT=3",
  "API_URL=http://127.0.0.1:1","WEB_URL=http://127.0.0.1:2","DATABASE_URL=unused"
 ].join("\n"));
 function doctor(latest){
   return spawnSync("bash",[resolve(target,"doctor.sh")],{
    encoding:"utf8",
    env:{...process.env,DOCTOR_TEST_PID:String(process.pid),PATH:bin+":"+process.env.PATH,PG_BIN:bin,GRAM_VERIFY_ROOT:run,DOCTOR_TEST_LATEST:latest,DOCTOR_TEST_QUERY:join(root,"query.txt")}
   });
 }
 function expect(latest,code,text){
   const r=doctor(latest);
   const out=r.stdout+r.stderr;
   assert.equal(r.status,code,out);
   assert.ok(out.includes(text),out);
 }
 writeFileSync(join(migrations,"0000_init.sql"),"");
 writeFileSync(join(migrations,"0023_current.sql"),"");
 writeFileSync(join(migrations,"README.md"),"");
 mkdirSync(join(migrations,"nested"));
 expect("0023_current.sql",0,"DOCTOR OK");
 writeFileSync(join(migrations,"0024_next.sql"),"");
 expect("0023_current.sql",1,"latest migration is 0023_current.sql (expected 0024_next.sql)");
 expect("0024_next.sql",0,"DOCTOR OK");
 expect("0025_unknown.sql",1,"expected 0024_next.sql");
 // Byte order: '_' < 'b', so 0029b_* is latest in JS; the SQL must use the C collation to agree.
 writeFileSync(join(migrations,"0029_x.sql"),"");
 writeFileSync(join(migrations,"0029b_y.sql"),"");
 expect("0029b_y.sql",0,"DOCTOR OK");
 expect("0029_x.sql",1,"expected 0029b_y.sql");
 assert.match(readFileSync(join(root,"query.txt"),"utf8"),/ORDER BY id COLLATE "C" DESC/);
 rmSync(migrations,{recursive:true});
 mkdirSync(migrations);
 expect("",1,"no SQL migrations found");
 rmSync(migrations,{recursive:true});
 expect("",1,"could not read apps/api/migrations");
 console.log("doctor migration self-check: 8 passed");
}finally{
 rmSync(root,{recursive:true,force:true});
}
