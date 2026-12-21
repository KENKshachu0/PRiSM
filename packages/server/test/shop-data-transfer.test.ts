import { describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { decryptSecret, encryptSecret, sha256 } from "../src/crypto.js";
import { fullBusinessTables } from "../src/routes/shops/data/shop-data-v2-format.js";
import { applyPricingChange } from "../src/pricing-changes.js";
import type { Env } from "../src/bindings.js";

const migrationDir=resolve(import.meta.dir,"../../../migrations");
const KEY="transfer-encryption-key";
type Tables=Record<string,Array<Record<string,string|number|null>>>;
const newInV8=["identity_groups","shop_nodes","self_service_gift_offers","self_service_gift_order_proofs","pricing_changes"];
/** The tables of a v13 export of the same shop: standalone shop_bots came with v14. */
function v13Tables(current:Tables):Tables{
  const {shop_bots:_bots,...tables}=current;
  return tables;
}
/** The tables of a v12 export of the same shop: no counted stock yet. */
function v12Tables(current:Tables):Tables{
  const {resource_shop_stock:_stock,...tables}=v13Tables(current);
  return tables;
}
/** The tables of a v11 export of the same shop: cashier payments and checkout archive flags in separate tables. */
function v11Tables(current:Tables):Tables{
  const tables=Object.fromEntries(Object.entries(v12Tables(current)).map(([table,rows])=>table==="player_checkouts"
    ?[table,rows.map(({cashier_staff_id:_s,cashier_method:_m,cashier_collected_at:_c,...row})=>row)]
    :[table,rows]));
  return {...tables,...(current.players?{cashier_payments:[],checkout_report_states:[]}:{})};
}
/** The tables of a v10 export of the same shop: events under their older table name. */
function v10Tables(current:Tables):Tables{
  return Object.fromEntries(Object.entries(v11Tables(current)).map(([table,rows])=>table==="shop_events"?["device_events",rows]:[table,rows]));
}
/** The tables of a v9 export of the same shop: claims of presents under their older name. */
function v9Tables(current:Tables):Tables{
  return Object.fromEntries(Object.entries(v10Tables(current)).map(([table,rows])=>table==="present_claims"
    ?["redeem_records",rows.map(({claimed_at,...row})=>({...row,redeemed_at:claimed_at!}))]
    :[table,rows]));
}
/** The tables of a v8 export of the same shop: the asset history in two tables of its own, and events that did not say what changed. */
function v8Tables(current:Tables):Tables{
  const tables=v9Tables(current);
  return {...tables,
    ...(current.players?{asset_transactions:[],asset_ledger_entries:[]}:{}),
    ...(tables.device_events?{device_events:tables.device_events.map(({effects_json:_effects,...row})=>row)}:{})};
}
/** The tables of a v7 export of the same shop: v8 added some, and one column to seats. */
function v7Tables(current:Tables):Tables{
  const tables=Object.fromEntries(Object.entries(v8Tables(current)).filter(([table])=>!newInV8.includes(table)));
  if(tables.table_seats)tables.table_seats=tables.table_seats.map(({entry_owned:_owned,...row})=>row);
  return tables;
}

async function transferFixture() {
  const sqlite=new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  for(const filename of readdirSync(migrationDir).filter(name=>name.endsWith(".sql")).sort()) {
    for(const statement of splitD1MigrationStatements(readFileSync(resolve(migrationDir,filename),"utf8"))) {
      sqlite.run(statement);
    }
  }
  sqlite.run("PRAGMA foreign_keys=ON");
  const now=new Date().toISOString();
  const userId="transfer-owner";
  const token="transfer-owner-session";
  sqlite.run(
    "INSERT INTO users(id,role,created_at,updated_at) VALUES (?, 'user',?,?)",
    [userId,now,now],
  );
  sqlite.run(
    "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('transfer-session',?,?,?)",
    [userId,await sha256(token),new Date(Date.now()+86_400_000).toISOString()],
  );
  for(const id of ["source","destination"]) {
    sqlite.run(
      "INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES (?,?,?,31.23,121.47,80,?)",
      [id,id,id,userId],
    );
    sqlite.run(
      "INSERT INTO shop_members(id,shop_id,user_id,role) VALUES (?, ?, ?, 'owner')",
      [`member-${id}`,id,userId],
    );
  }
  sqlite.run(
    "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('source','venue.operations',?,?)",
    [JSON.stringify({timeZone:"UTC",coinCooldownMs:42_000}),now],
  );
  const d1=createD1DatabaseFromSqlite(sqlite);
  const limiter={limit:async()=>({success:true})};
  const env={DB:d1,SESSION_SECRET:"transfer-secret",URL_ENCRYPTION_KEY:KEY,RATE_LIMIT_10:limiter} as unknown as Env;
  return {sqlite,env,app:createApp(),headers:{authorization:`Bearer ${token}`}};
}

describe("pre-fork shop data restore on migrated D1 schema",()=>{
  it("imports a v6 backup with mahjong_seats and mahjong capability/session metadata into table schema",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now="2026-01-01T00:00:00.000Z";
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','p1','active',?)",[now]);
    sqlite.run(
      "INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled,created_at,updated_at,kind,aliases_json,capacity) VALUES ('source','m1','m1-pub','Table 1','',1,?,?,'machine','[]',4)",
      [now,now],
    );
    sqlite.run(
      "INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at) VALUES ('source','m1','table','{\"pricingConfigIds\":[],\"startWhen\":\"first\"}','{}',NULL,?,?)",
      [now,now],
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,pricing_config_ids_json,payment_status,label,metadata_json) VALUES ('source','s1','p1',?,?,'closed','[]','paid',NULL,?)",
      [now,now,JSON.stringify({tableDeviceId:"m1"})],
    );
    sqlite.run(
      "INSERT INTO table_seats(shop_id,player_id,machine_id,session_id,entry_session_id,joined_at) VALUES ('source','p1','m1','s1',NULL,?)",
      [now],
    );
    sqlite.run(
      "INSERT INTO device_operations(shop_id,id,device_id,capability,action,parent_id,player_id,staff_id,status,counts_as_play,failure,payload_json,requested_at,settled_at) VALUES ('source','op1','m1','table','table.seat',NULL,'p1',NULL,'succeeded',0,NULL,'{}',?,?)",
      [now,now],
    );
    sqlite.run(
      "INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,operation_id,parent_operation_id,origin,player_id,staff_id,payload_json,occurred_at,via,via_resource_id) VALUES ('source','ev1','m1','table','change','table.seat','op1',NULL,'player','p1',NULL,'{}',?,'page','m1')",
      [now],
    );
    sqlite.run(
      "INSERT INTO device_state(shop_id,device_id,capability,key,value_json,authority,event_id,changed_at) VALUES ('source','m1','table','seats','[\"p1\"]','derived','ev1',?)",
      [now],
    );

    const url="https://prism.test/api/v1/shops";
    const exported=await app.fetch(new Request(`${url}/source/data/export?scope=business`,{headers}),env);
    expect(exported.status).toBe(200);
    const current=await exported.json() as {version:number;tables:Tables;[key:string]:unknown};
    expect(current.version).toBe(15);

    const {table_seats:tableSeats,...restTables}=v7Tables(current.tables);
    const v6={
      ...current,
      version:6,
      tables:{
        ...restTables,
        mahjong_seats:tableSeats??[],
        device_capabilities:(restTables.device_capabilities??[]).map(row=>({
          ...row,
          capability:row.capability==="table"?"mahjong":row.capability,
        })),
        device_operations:(restTables.device_operations??[]).map(row=>({
          ...row,
          capability:row.capability==="table"?"mahjong":row.capability,
          action:typeof row.action==="string"&&row.action.startsWith("table.")?`mahjong.${row.action.slice(6)}`:row.action,
        })),
        device_events:(restTables.device_events??[]).map(row=>({
          ...row,
          capability:row.capability==="table"?"mahjong":row.capability,
          name:typeof row.name==="string"&&row.name.startsWith("table.")?`mahjong.${row.name.slice(6)}`:row.name,
        })),
        device_state:(restTables.device_state??[]).map(row=>({
          ...row,
          capability:row.capability==="table"?"mahjong":row.capability,
        })),
        sessions:(restTables.sessions??[]).map(row=>({
          ...row,
          metadata_json:JSON.stringify({mahjongDeviceId:"m1"}),
        })),
      },
    };

    await restore(app,env,headers,"destination",v6);

    const seat=sqlite.query("SELECT machine_id, player_id, session_id FROM table_seats WHERE shop_id='destination'").get() as {machine_id:string;player_id:string;session_id:string}|null;
    expect(seat).not.toBeNull();
    expect(seat?.player_id).toBe("p1");
    const cap=sqlite.query("SELECT capability FROM device_capabilities WHERE shop_id='destination' AND device_id=?").get(seat!.machine_id) as {capability:string}|null;
    expect(cap?.capability).toBe("table");
    const op=sqlite.query("SELECT capability, action FROM device_operations WHERE shop_id='destination' AND id='op1'").get() as {capability:string;action:string}|null;
    expect(op).toEqual({capability:"table",action:"table.seat"});
    const ev=sqlite.query("SELECT capability, name FROM shop_events WHERE shop_id='destination' AND id='ev1'").get() as {capability:string;name:string}|null;
    expect(ev).toEqual({capability:"table",name:"table.seat"});
    const st=sqlite.query("SELECT capability FROM device_state WHERE shop_id='destination' AND key='seats'").get() as {capability:string}|null;
    expect(st?.capability).toBe("table");
    const sess=sqlite.query("SELECT metadata_json FROM sessions WHERE shop_id='destination' AND id=?").get(seat!.session_id) as {metadata_json:string}|null;
    const meta=JSON.parse(sess?.metadata_json??"{}") as Record<string,unknown>;
    expect(meta.tableDeviceId).toBe(seat!.machine_id);
    expect(meta.mahjongDeviceId).toBeUndefined();
    sqlite.close();
  });

  it("streams a full business backup, records completion and enforces the export quota",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','player-v2','active',?)",
      [new Date().toISOString()],
    );
    const endpoint="https://prism.test/api/v1/shops/source/data";
    const response=await app.fetch(new Request(`${endpoint}/export?scope=business`,{headers}),env);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("attachment;");
    const backup=await response.json() as {
      format:string;version:number;scope:string;tables:{players:Array<{id:string}>};
    };
    expect(backup.format).toBe("prism-shop-data");
    expect(backup.version).toBe(15);
    expect(backup.scope).toBe("business");
    expect(backup.tables.players.some(player=>player.id==="player-v2")).toBe(true);

    const exportJob=sqlite.query(
      "SELECT status FROM shop_data_exports WHERE shop_id='source' ORDER BY created_at DESC LIMIT 1",
    ).get() as {status:string}|null;
    expect(exportJob?.status).toBe("completed");

    const quota=await app.fetch(new Request(`${endpoint}/export-status`,{headers}),env);
    expect(quota.status).toBe(200);
    const quotaBody=await quota.json() as {data:{used:number;remaining:number}};
    expect(quotaBody.data.used).toBe(1);
    expect(quotaBody.data.remaining).toBe(0);

    const second=await app.fetch(new Request(`${endpoint}/export?scope=business`,{headers}),env);
    expect(second.status).toBe(429);
    const secondBody=await second.json() as {error:{code:string}};
    expect(secondBody.error.code).toBe("EXPORT_MONTHLY_LIMIT");
    sqlite.close();
  });

  it("restores a full business backup through staged parts and an atomic import",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','staged-player','active',?)",
      [new Date().toISOString()],
    );
    const source="https://prism.test/api/v1/shops/source/data";
    const destination="https://prism.test/api/v1/shops/destination/data";
    const exported=await app.fetch(new Request(`${source}/export?scope=business`,{headers}),env);
    expect(exported.status).toBe(200);
    const backup=await exported.json() as {
      version:number;
      tables:Record<string,Array<Record<string,string|number|null>>>;
      [key:string]:unknown;
    };
    expect(backup.version).toBe(15);
    const {tables,...header}=backup;
    const post=async(url:string,payload:unknown)=>{
      return app.fetch(new Request(url,{
        method:"POST",headers:{...headers,"content-type":"application/json"},
        body:JSON.stringify(payload),
      }),env);
    };
    const created=await post(`${destination}/imports`,header);
    expect(created.status).toBe(200);
    const {jobId}=((await created.json()) as {data:{jobId:string}}).data;
    expect(jobId).toBeTruthy();
    let part=0;
    for(const [table,rows] of Object.entries(tables)){
      if(!rows.length)continue;
      const response=await post(`${destination}/imports/${jobId}/parts`,{table,part,rows});
      expect(response.status).toBe(200);
      part++;
    }
    const counts=Object.fromEntries(Object.entries(tables).map(([table,rows])=>[table,rows.length]));
    const checked=await post(`${destination}/imports/${jobId}/preview`,{counts,parts:part});
    expect(checked.status).toBe(200);
    const preview=((await checked.json()) as {data:{canImport:boolean;errors:string[];fingerprint:string}}).data;
    expect(preview.errors).toEqual([]);
    expect(preview.canImport).toBe(true);

    // The target must remain unchanged between preview and apply; a stale
    // fingerprint cannot overwrite a store that has acquired business rows.
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES ('destination','concurrent-player','active',?)",
      [new Date().toISOString()],
    );
    const stale=await post(`${destination}/imports/${jobId}/apply`,{
      fingerprint:preview.fingerprint,operationId:crypto.randomUUID(),
    });
    expect(stale.status).toBe(409);
    expect(sqlite.query("SELECT id FROM players WHERE shop_id='destination' AND id='staged-player'").get()).toBeNull();
    sqlite.run("DELETE FROM players WHERE shop_id='destination' AND id='concurrent-player'");
    // The 0036 revision triggers intentionally keep a stale import locked until a fresh preview.
    const refreshed=await post(`${destination}/imports/${jobId}/preview`,{counts,parts:part});
    expect(refreshed.status).toBe(200);
    const freshPreview=((await refreshed.json()) as {data:{canImport:boolean;fingerprint:string}}).data;
    expect(freshPreview.canImport).toBe(true);
    const freshFingerprint=freshPreview.fingerprint;

    const operationId=crypto.randomUUID();
    const applied=await post(`${destination}/imports/${jobId}/apply`,{
      fingerprint:freshFingerprint,operationId,
    });
    expect(applied.status).toBe(200);
    const repeated=await post(`${destination}/imports/${jobId}/apply`,{
      fingerprint:freshFingerprint,operationId,
    });
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(await applied.json());
    const conflicting=await post(`${destination}/imports/${jobId}/apply`,{
      fingerprint:freshFingerprint,operationId:crypto.randomUUID(),
    });
    expect(conflicting.status).toBe(409);
    expect(((await conflicting.json()) as {error:{code:string}}).error.code).toBe("OPERATION_CONFLICT");
    const migrated=sqlite.query(
      "SELECT id FROM players WHERE shop_id='destination' AND id='staged-player'",
    ).get() as {id:string}|null;
    expect(migrated?.id).toBe("staged-player");
    const job=sqlite.query("SELECT status FROM shop_data_jobs WHERE id=?").get(jobId) as {status:string}|null;
    expect(job?.status).toBe("completed");
    sqlite.close();
  });

  it("restores a v4 business backup whose operations still record when they were confirmed",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    sqlite.run(
      `INSERT INTO device_operations(shop_id,id,device_id,capability,action,status,counts_as_play,payload_json,requested_at)
       VALUES ('source','old-scan',NULL,'hinata_io','aime.scan','succeeded',1,'{}','2026-01-01T00:00:00.000Z')`,
    );
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const backup=await exported.json() as {version:number;tables:Record<string,Array<Record<string,string|number|null>>>;[key:string]:unknown};
    // What a v4 export of the same shop looked like: one more column per operation and `mahjong_seats`.
    backup.version=4;
    backup.tables.device_operations=backup.tables.device_operations!.map((row)=>({...row,confirmed_at:"2026-01-01T00:00:02.000Z"}));
    const {table_seats:v4Seats,...v4Tables}=v7Tables(backup.tables);
    backup.tables={...v4Tables,mahjong_seats:v4Seats??[]};
    expect(backup.tables.device_operations).toHaveLength(1);
    const {tables,...header}=backup;
    const destination="https://prism.test/api/v1/shops/destination/data";
    const post=(url:string,payload:unknown)=>app.fetch(new Request(url,{
      method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify(payload),
    }),env);
    const {jobId}=((await (await post(`${destination}/imports`,header)).json()) as {data:{jobId:string}}).data;
    let part=0;
    for(const [table,rows] of Object.entries(tables)){
      if(!rows.length)continue;
      expect((await post(`${destination}/imports/${jobId}/parts`,{table,part,rows})).status).toBe(200);
      part++;
    }
    const counts=Object.fromEntries(Object.entries(tables).map(([table,rows])=>[table,rows.length]));
    const preview=((await (await post(`${destination}/imports/${jobId}/preview`,{counts,parts:part})).json()) as {
      data:{canImport:boolean;errors:string[];fingerprint:string};
    }).data;
    expect(preview.errors).toEqual([]);
    const applied=await post(`${destination}/imports/${jobId}/apply`,{fingerprint:preview.fingerprint,operationId:crypto.randomUUID()});
    expect(applied.status).toBe(200);
    expect(sqlite.query("SELECT action,status FROM device_operations WHERE shop_id='destination' AND id='old-scan'").get())
      .toEqual({action:"aime.scan",status:"succeeded"});
    sqlite.close();
  });

  it("carries where an event came from, and restores a v5 backup that never said",async()=>{
    const restore=async(asV5:boolean)=>{
      const {sqlite,env,app,headers}=await transferFixture();
      sqlite.run(
        `INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,operation_id,origin,payload_json,occurred_at,via,via_resource_id)
         VALUES ('source','bot-asked',NULL,'power','request','power.on','op-1','platform','{}','2026-01-01T00:00:00.000Z','bot','bot-1')`,
      );
      const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
      const backup=await exported.json() as {version:number;tables:Record<string,Array<Record<string,string|number|null>>>;[key:string]:unknown};
      expect(backup.tables.shop_events).toEqual([expect.objectContaining({id:"bot-asked",via:"bot",via_resource_id:"bot-1"})]);
      if(asV5){
        // What a v5 export of the same shop looked like: events without the two columns and `mahjong_seats`.
        backup.version=5;
        backup.tables.shop_events=backup.tables.shop_events!.map(({via:_via,via_resource_id:_resource,...row})=>row);
        const {table_seats:v5Seats,...v5Tables}=v7Tables(backup.tables);
        backup.tables={...v5Tables,mahjong_seats:v5Seats??[]};
      }
      const {tables,...header}=backup;
      const destination="https://prism.test/api/v1/shops/destination/data";
      const post=(url:string,payload:unknown)=>app.fetch(new Request(url,{
        method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify(payload),
      }),env);
      const {jobId}=((await (await post(`${destination}/imports`,header)).json()) as {data:{jobId:string}}).data;
      let part=0;
      for(const [table,rows] of Object.entries(tables)){
        if(!rows.length)continue;
        expect((await post(`${destination}/imports/${jobId}/parts`,{table,part,rows})).status).toBe(200);
        part++;
      }
      const counts=Object.fromEntries(Object.entries(tables).map(([table,rows])=>[table,rows.length]));
      const preview=((await (await post(`${destination}/imports/${jobId}/preview`,{counts,parts:part})).json()) as {
        data:{canImport:boolean;errors:string[];fingerprint:string};
      }).data;
      expect(preview.errors).toEqual([]);
      const applied=await post(`${destination}/imports/${jobId}/apply`,{fingerprint:preview.fingerprint,operationId:crypto.randomUUID()});
      expect(applied.status).toBe(200);
      const row=sqlite.query("SELECT via,via_resource_id FROM shop_events WHERE shop_id='destination' AND id='bot-asked'").get();
      sqlite.close();
      return row;
    };
    expect(await restore(false)).toEqual({via:"bot",via_resource_id:"bot-1"});
    expect(await restore(true)).toEqual({via:null,via_resource_id:null});
  });

  it("round-trips a full configuration backup with the original settings and shop profile",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const manual = { name: "source", timeZone: "America/New_York", manualTimeZone: true };
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('source','store.profile',?,?)",
      [JSON.stringify(manual), new Date().toISOString()]);
    const source="https://prism.test/api/v1/shops/source/data";
    const dest="https://prism.test/api/v1/shops/destination/data";
    const call=async(url:string,body:unknown)=>app.fetch(new Request(url,{
      method:"POST",headers:{...headers,"content-type":"application/json"},
      body:JSON.stringify(body),
    }),env);
    const exp=await app.fetch(new Request(`${source}/export?scope=configuration`,{headers}),env);
    expect(exp.status).toBe(200);
    const backup=await exp.json() as {
      format:string; version:number;scope:string;
      tables:Record<string,Array<Record<string,string|number|null>>>;
      [key:string]:unknown;
    };
    expect(backup.version).toBe(15);
    expect(backup.scope).toBe("configuration");
    const {tables,...header}=backup;
    const created=await call(`${dest}/imports`,header);
    expect(created.status).toBe(200);
    const {jobId}=((await created.json()) as {data:{jobId:string}}).data;
    let part=0;
    for(const [table,rows] of Object.entries(tables)){
      if(!rows.length)continue;
      const uploaded=await call(`${dest}/imports/${jobId}/parts`,{table,part,rows});
      expect(uploaded.status).toBe(200);
      part++;
    }
    const counts=Object.fromEntries(Object.entries(tables).map(([name,rows])=>[name,rows.length]));
    const checked=await call(`${dest}/imports/${jobId}/preview`,{counts,parts:part});
    expect(checked.status).toBe(200);
    const preview=((await checked.json()) as {data:{canImport:boolean;errors:string[];fingerprint:string}}).data;
    expect(preview.canImport).toBe(true);
    expect(preview.errors).toEqual([]);
    const input = { fingerprint: preview.fingerprint, operationId: crypto.randomUUID() };
    const apply = () => call(`${dest}/imports/${jobId}/apply`, input);
    // A profile edit holds the destination lease. A busy restore must be safe to retry.
    sqlite.run(
      `INSERT INTO operation_locks(shop_id,scope,resource_id,lock_id,acquired_at,expires_at)
       VALUES ('destination','shop.profile','destination','editing',?,?)`,
      [new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()],
    );
    const busy = await apply();
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: { code: "OPERATION_IN_PROGRESS" } });
    expect(sqlite.query("SELECT 1 FROM app_settings WHERE shop_id='destination' AND key='store.profile'").get()).toBeNull();
    sqlite.run("DELETE FROM operation_locks WHERE lock_id='editing'");
    const applied = await apply();
    expect(applied.status).toBe(200);
    const settings=sqlite.query(
      "SELECT value_json FROM app_settings WHERE shop_id='destination' AND key='venue.operations'",
    ).get() as {value_json:string}|null;
    expect(JSON.parse(settings?.value_json??"{}").coinCooldownMs).toBe(42_000);
    const profile = sqlite.query("SELECT value_json FROM app_settings WHERE shop_id='destination' AND key='store.profile'").get() as {value_json:string};
    expect(JSON.parse(profile.value_json)).toEqual(manual);
    expect((sqlite.query("SELECT name FROM shops WHERE id='destination'").get() as {name:string}).name).toBe("source");
    sqlite.close();
  });
  it("requires explicit confirmation to overwrite live business records while preserving platform credentials",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now=new Date().toISOString();
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','replacement-player','active',?)",
      [now],
    );
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES ('destination','old-player','active',?)",
      [now],
    );
    const beforeSessions=sqlite.query("SELECT COUNT(*) AS count FROM auth_sessions").get() as {count:number};
    const request=async(url:string,payload:unknown)=>app.fetch(new Request(url,{
      method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify(payload),
    }),env);
    const source="https://prism.test/api/v1/shops/source/data";
    const target="https://prism.test/api/v1/shops/destination/data";
    const exportResult=await app.fetch(new Request(source+"/export?scope=business",{headers}),env);
    expect(exportResult.status).toBe(200);
    const backup=await exportResult.json() as {
      tables:Record<string,Array<Record<string,string|number|null>>>;
      [key:string]:unknown;
    };
    const {tables,...manifest}=backup;
    const created=await request(target+"/imports",manifest);
    expect(created.status).toBe(200);
    const jobId=((await created.json()) as {data:{jobId:string}}).data.jobId;
    let part=0;
    for(const [table,rows] of Object.entries(tables)){
      if(!rows.length)continue;
      const uploaded=await request(target+`/imports/${jobId}/parts`,{table,part,rows});
      expect(uploaded.status).toBe(200);
      part++;
    }
    const counts=Object.fromEntries(Object.entries(tables).map(([name,rows])=>[name,rows.length]));
    const previewed=await request(target+`/imports/${jobId}/preview`,{counts,parts:part});
    expect(previewed.status).toBe(200);
    const preview=((await previewed.json()) as {data:{
      canImport:boolean;fingerprint:string;target:{records:number;mode:string}
    }}).data;
    expect(preview.canImport).toBe(true);
    expect(preview.target.mode).toBe("replace");
    expect(preview.target.records).toBeGreaterThan(0);
    const operationId=crypto.randomUUID();
    const denied=await request(target+`/imports/${jobId}/apply`,{
      fingerprint:preview.fingerprint,operationId,
    });
    expect(denied.status).toBe(409);
    expect(((await denied.json()) as {error:{code:string}}).error.code).toBe("IMPORT_OVERWRITE_REQUIRED");
    const unchanged = sqlite.query("SELECT id FROM players WHERE shop_id='destination' AND id='old-player'").get() as {id:string}|null;
    expect(unchanged?.id).toBe("old-player");
    const applied=await request(target+`/imports/${jobId}/apply`,{
      fingerprint:preview.fingerprint,operationId,overwrite:true,
    });
    expect(applied.status).toBe(200);
    const records=sqlite.query(
      "SELECT id FROM players WHERE shop_id='destination' ORDER BY id",
    ).all() as Array<{id:string}>;
    expect(records).toEqual([{id:"replacement-player"}]);
    const afterSessions=sqlite.query("SELECT COUNT(*) AS count FROM auth_sessions").get() as {count:number};
    expect(afterSessions).toEqual(beforeSessions);
    const repeated=await request(target+`/imports/${jobId}/apply`,{
      fingerprint:preview.fingerprint,operationId,overwrite:true,
    });
    expect(repeated.status).toBe(200);
    expect(sqlite.query("SELECT id FROM players WHERE shop_id='destination' ORDER BY id").all()).toEqual(records);
    sqlite.close();
  });

  it("accounts for every shop table: in the backup, or left out for a stated reason",async()=>{
    const {sqlite}=await transferFixture();
    // A new table with shop data must join the backup, or say here why it does not.
    const leftOut:Record<string,string>={
      admin_sessions:"login sessions",
      ha_event_connections:"which Home Assistant connections are watched right now",
      live_activity_tokens:"push tokens of players' phones",
      mcp_grants:"authorised clients",
      mcp_refresh_tokens:"authorised clients",
      mcp_tokens:"authorised clients",
      operation_locks:"short-lived locks",
      page_reports:"network diagnostics of scanned pages",
      payment_proof_uploads:"temporary player-owned uploads, expired after 24 hours",
      platform_binding_codes:"short-lived binding codes",
      player_cards:"sealed with the platform key; bound again at the next swipe",
      player_operations:"request deduplication",
      player_sessions:"login sessions",
      resource_occupancies:"who is on a resource right now",
      resource_shop_receipts:"a kiosk receipt kept for 10 minutes",
      shop_data_export_allowances:"the transfer's own records",
      shop_data_exports:"the transfer's own records",
      shop_data_import_attempts:"the transfer's own records",
      shop_data_jobs:"the transfer's own records",
      shop_bot_state:"runtime bot state (QQ panel hashes, chat directories, idle reminders); rebuilt at runtime",
      shop_imported_accounts:"carried as account_links",
      shop_members:"carried as account_links",
      shop_staff_accounts:"carried as account_links",
      verified_payment_receipts:"replay guard for transfer receipts, which pass only within 30 minutes of payment",
    };
    const tables=(sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string}[])
      .map(row=>row.name)
      .filter(name=>(sqlite.query(`PRAGMA table_info(${name})`).all() as {name:string}[]).some(column=>column.name==="shop_id"));
    const carried=new Set<string>(fullBusinessTables);
    expect(tables.filter(name=>!carried.has(name)&&!(name in leftOut))).toEqual([]);
    expect(Object.keys(leftOut).filter(name=>carried.has(name)||!tables.includes(name))).toEqual([]);
    // Every table in the backup is locked while exporting, and a change to it voids a checked import.
    const triggers=new Set((sqlite.query("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(row=>row.name));
    const missing=fullBusinessTables.filter(name=>name!=="account_links").flatMap(name=>["insert","update","delete"]
      .flatMap(event=>[`shop_export_${name}_${event}`,`shop_import_target_${name}_${event}`]).filter(trigger=>!triggers.has(trigger)));
    expect(missing).toEqual([]);
    sqlite.close();
  });

  /** A launcher whose games open to a group, its nodes, the gift store and an open table seat. */
  async function gamesAndGifts(sqlite:Database){
    const now="2026-01-01T00:00:00.000Z";
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','p1','active',?)",[now]);
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled,created_at,updated_at,kind,aliases_json) VALUES ('source','m1','pub-m1','Cabinet','',1,?,?,'machine','[]')",[now,now]);
    for(const [id,kind,channel,hash] of [["io_m1","hinata_io","m_source","hash-io"],["ln_m1","launcher","ln_source","hash-ln"],["spare","iot","iot_source","hash-iot"]])
      sqlite.run("INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at) VALUES ('source',?,?,?,1,?,?,'{}',?,?)",[id!,kind!,`node ${id}`,channel!,hash!,now,now]);
    const host={nodeId:"ln_m1",defaultProgram:null,programs:[{name:"g-1",path:"C:/maimai.exe",title:"maimai",access:{mode:"groups",groupIds:["staff"]}},{name:"g-2",path:"C:/chat.exe",title:"Chat",controls:"text"}]};
    for(const [capability,config] of [["host",host],["hinata_io",{transport:"embedded",nodeId:"io_m1",channel:"m_source",keys:[]}]] as const)
      sqlite.run("INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at) VALUES ('source','m1',?,?,'{}',NULL,?,?)",[capability,JSON.stringify(config),now,now]);
    sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('source','staff','员工',?,?,?)",[JSON.stringify([{type:"item",code:"staff-card"}]),now,now]);
    sqlite.run("INSERT INTO presents(shop_id,id,name,grants_json,status) VALUES ('source','gift-1','Gift','[]','active')");
    sqlite.run("INSERT INTO self_service_gift_offers(shop_id,present_id,enabled,price,section,sort_order) VALUES ('source','gift-1',1,500,'Top up',2)");
    sqlite.run("INSERT INTO self_service_gift_order_proofs(shop_id,order_id,position,part,data) VALUES ('source','order-1',0,0,'proof')");
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json,payment_status) VALUES ('source','s1','p1',?,'closed','[]','paid')",[now]);
    sqlite.run("INSERT INTO table_seats(shop_id,player_id,machine_id,session_id,entry_session_id,entry_owned,joined_at) VALUES ('source','p1','m1','s1','s1',1,?)",[now]);
    return host;
  }
  const newTables=["identity_groups","shop_nodes","self_service_gift_offers","self_service_gift_order_proofs"] as const;
  const exportBackup=async(app:ReturnType<typeof createApp>,env:Env,headers:Record<string,string>,scope:"business"|"configuration"="business")=>{
    const response=await app.fetch(new Request(`https://prism.test/api/v1/shops/source/data/export?scope=${scope}`,{headers}),env);
    expect(response.status).toBe(200);
    return await response.json() as {version:number;scope:string;tables:Tables;[key:string]:unknown};
  };
  const rowsOf=(sqlite:Database,table:string,shop:string)=>
    (sqlite.query(`SELECT * FROM ${table} WHERE shop_id=? ORDER BY 2`).all(shop) as Record<string,unknown>[]).map(({shop_id:_shop,...row})=>row);

  it("restores identity groups, game lists, nodes, the gift store and seat ownership into another database",async()=>{
    const from=await transferFixture(),to=await transferFixture();
    const host=await gamesAndGifts(from.sqlite);
    const backup=await exportBackup(from.app,from.env,from.headers);
    expect(backup.version).toBe(15);
    await restore(to.app,to.env,to.headers,"destination",backup);
    for(const table of newTables)expect(rowsOf(to.sqlite,table,"destination")).toEqual(rowsOf(from.sqlite,table,"source"));
    // The same nodes with the same channels and tokens: deployed machines connect without new ones.
    expect(rowsOf(to.sqlite,"shop_nodes","destination").map(node=>[node.id,node.channel,node.credential_hash]))
      .toEqual([["io_m1","m_source","hash-io"],["ln_m1","ln_source","hash-ln"],["spare","iot_source","hash-iot"]]);
    const restored=to.sqlite.query("SELECT config_json FROM device_capabilities WHERE shop_id='destination' AND capability='host'").get() as {config_json:string};
    expect(JSON.parse(restored.config_json)).toEqual(host);
    expect(to.sqlite.query("SELECT entry_owned FROM table_seats WHERE shop_id='destination'").get()).toEqual({entry_owned:1});
    from.sqlite.close();to.sqlite.close();
  });

  async function exportTieredBackup(
    { sqlite, app, env, headers }: Awaited<ReturnType<typeof transferFixture>>,
    dateTimeRange?: { start: string; end: string },
  ) {
    const now = new Date().toISOString();
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','player','active',?)", [now]);
    sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('source','members','Members','[]',?,?)", [now, now]);
    const rule = { id: "hour", label: "All day", priority: 0,
      pricing: { unitMinutes: 60, unitPrice: 1200, roundGraceMinutes: 0, priceCap: 0 } };
    const timeRange = { start: "00:00", end: "00:00" };
    const tierRule = { ...rule, ...(dateTimeRange ? { dateTimeRange } : { timeRange }) };
    const tiers = [{ id: "member", name: "Monthly", identityGroupIds: ["members"], rules: [tierRule] }];
    const provider = { id: "time", timeZone: "UTC", rules: [{ ...rule, timeRange }], identityTiers: tiers };
    sqlite.run(`INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
      VALUES ('source','plan','time.priority','Play',1,'active',?,?,?)`, [JSON.stringify(provider), now, now]);
    const version = sqlite.query<{ version_id: string }, [number]>(
      "SELECT version_id FROM pricing_config_versions WHERE shop_id='source' AND config_id='plan' AND version=?",
    );
    const metadata = JSON.stringify({ pricingTierId: "member", pricingTierVersionId: version.get(1)!.version_id });
    const startSession = sqlite.query(`INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json,payment_status,metadata_json)
      VALUES ('source',?,'player',?,'active','["plan"]','unpaid',?)`);
    startSession.run("paid-visit", now, metadata);
    sqlite.run("UPDATE sessions SET status='closed',payment_status='paid',ended_at=? WHERE shop_id='source' AND id='paid-visit'", [now]);
    startSession.run("visit", now, metadata);
    sqlite.run(`UPDATE pricing_configs SET provider_json=json_set(provider_json,'$.identityTiers[0].rules[0].pricing.unitPrice',1600)
      WHERE shop_id='source' AND id='plan'`);
    return { backup: await exportBackup(app, env, headers), newestVersionId: version.get(2)!.version_id };
  }

  it("restores pinned pricing for paid and unpaid sessions using indexed lookups", async () => {
    const from = await transferFixture(), to = await transferFixture();
    const prepare = spyOn(to.env.DB, "prepare");
    try {
      const { backup } = await exportTieredBackup(from);
      expect(backup.version).toBe(15);
      const old = "2026-12-01T00:00:00.000Z";
      to.sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('destination','old-members','Old members','[]',?,?)", [old, old]);
      to.sqlite.run(`INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
        VALUES ('destination','old-plan','time.priority','Old plan',1,'active',
          json_set(?, '$.identityTiers[0].identityGroupIds', json_array('old-members')),?,?)`,
      [String(backup.tables.pricing_configs![0]!.provider_json), old, old]);
      const { call, jobId, preview } = await previewBackup(to.app, to.env, to.headers, "destination", backup);
      expect(preview).toMatchObject({ canImport: true, errors: [] });
      const sql = prepare.mock.calls.find(([query]) => query.startsWith("WITH pinned AS ("))?.[0];
      expect(sql).toBeDefined();
      const plan = to.sqlite.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`).all(jobId)
        .map(({ detail }) => detail).join("\n");
      for (const index of ["shop_data_rows_pricing_binding", "shop_data_rows_pricing_release", "shop_data_rows_pricing_version"]) {
        expect(plan).toContain(`${index} (job_id=? AND <expr>=?)`);
      }

      const applied = await call(`/imports/${jobId}/apply`, { fingerprint: preview.fingerprint, operationId: crypto.randomUUID(), overwrite: true });
      expect(applied.status).toBe(200);
      expect(rowsOf(to.sqlite, "identity_groups", "destination")).toEqual(rowsOf(from.sqlite, "identity_groups", "source"));
      expect(rowsOf(to.sqlite, "pricing_configs", "destination")).toEqual(rowsOf(from.sqlite, "pricing_configs", "source"));
      expect(rowsOf(to.sqlite, "sessions", "destination")).toEqual(rowsOf(from.sqlite, "sessions", "source"));
      expect(rowsOf(to.sqlite, "session_pricing_releases", "destination")).toEqual(rowsOf(from.sqlite, "session_pricing_releases", "source"));
    } finally {
      prepare.mockRestore();
      from.sqlite.close();
      to.sqlite.close();
    }
  });

  it.each(["identity", "standard"])("restores only the tables carried by the %s v14 backup", async (variant) => {
    const fixture = await transferFixture();
    const { sqlite, app, env, headers } = fixture;
    try {
      const legacy = variant === "identity";
      const backup = legacy ? (await exportTieredBackup(fixture)).backup : await exportBackup(app, env, headers);
      const now = new Date().toISOString();
      sqlite.run(`INSERT INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at)
        VALUES ('destination','keep','pub-keep','Bot',1,'koishi',NULL,'{}','{}',?,?)`, [now, now]);
      await restore(app, env, headers, "destination", {
        ...backup, version: 14,
        ...(legacy && { legacyIdentityPricing: true, tables: v13Tables(backup.tables) }),
      });
      expect(rowsOf(sqlite, "shop_bots", "destination").map(row => row.id)).toEqual(legacy ? ["keep"] : []);
      expect(rowsOf(sqlite, "sessions", "destination")).toEqual(rowsOf(sqlite, "sessions", "source"));
    } finally { sqlite.close(); }
  });

  it("requires v15 for tiered pricing in standard backups and rejects the legacy flag on v15", async () => {
    const fixture = await transferFixture();
    try {
      const { backup } = await exportTieredBackup(fixture);
      const { tables, ...header } = backup;
      const post = backupPost(fixture.app, fixture.env, fixture.headers, "destination");
      expect((await post("/imports", { ...header, legacyIdentityPricing: true })).status).toBe(400);
      const { data } = await (await post("/imports", { ...header, version: 14 })).json() as { data: { jobId: string } };
      const upload = await post(`/imports/${data.jobId}/parts`, { table: "pricing_configs", part: 0, rows: tables.pricing_configs });
      expect(upload.status).toBe(400);
      expect(await upload.text()).toContain("身份计费档位需要 v15 备份");
    } finally { fixture.sqlite.close(); }
  });

  it.each(["direct", "scheduled"] as const)("saves an imported absolute-date tier through a %s edit", async (mode) => {
    const { sqlite, app, env, headers } = await transferFixture();
    const dateTimeRange = { start: "2026-12-01T02:00:00.000Z", end: "2026-12-01T03:00:00.000Z" };
    const base = "https://prism.test/api/v1/shops/destination/staff/pricing-configs";
    const call = (method: string, path: string, body?: unknown) => app.fetch(new Request(`${base}/${path}`, {
      method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    }), env);
    try {
      const { backup } = await exportTieredBackup({ sqlite, app, env, headers }, dateTimeRange);
      await restore(app, env, headers, "destination", backup);
      const readPlan = async () => {
        const response = await call("GET", "plan");
        expect(response.status).toBe(200);
        return ((await response.json()) as {
          data: { pricingConfig: { name: string; provider: { identityTiers: [{ rules: [{ dateTimeRange: typeof dateTimeRange }] }] } } };
        }).data.pricingConfig;
      };
      const edited = { ...await readPlan(), name: "Renamed" };
      const rule = edited.provider.identityTiers[0].rules[0];
      expect(rule.dateTimeRange).toEqual(dateTimeRange);
      const effectiveAt = new Date(Date.now() + 3_600_000).toISOString();
      const save = () => mode === "direct"
        ? call("PATCH", "plan", edited)
        : call("POST", "changes", { effectiveAt, plans: [edited] });

      rule.dateTimeRange = { ...dateTimeRange, end: "2026-12-01T04:00:00.000Z" };
      const rejected = await save();
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "PRICING_RULE_DATE_TIME_RANGE_RETIRED" } });

      rule.dateTimeRange = dateTimeRange;
      const saved = await save();
      expect(saved.status).toBe(mode === "direct" ? 200 : 201);
      if (mode === "scheduled") {
        const { data } = (await saved.json()) as { data: { id: string; status: string } };
        expect(data.status).toBe("pending");
        const applied = await call("POST", `changes/${data.id}/apply-now`);
        expect(await applied.json()).toMatchObject({ data: { status: "applied" } });
      }
      const current = await readPlan();
      expect(current.name).toBe("Renamed");
      expect(current.provider.identityTiers[0].rules[0].dateTimeRange).toEqual(dateTimeRange);
    } finally { sqlite.close(); }
  });

  it("rejects a pending price change with unreadable tier rules during upload", async () => {
    const fixture = await transferFixture();
    const { sqlite, app, env, headers } = fixture;
    try {
      const { backup } = await exportTieredBackup(fixture);
      const { tables, ...header } = backup;
      const plan = tables.pricing_configs![0]!;
      const provider = JSON.parse(String(plan.provider_json));
      provider.identityTiers[0].rules = null;
      const target = { configs: [{ ...plan, provider_json: JSON.stringify(provider) }], bindings: {} };
      const now = new Date().toISOString();
      sqlite.run(`INSERT INTO pricing_changes(shop_id,id,status,source,effective_at,target_json,created_at,updated_at)
        VALUES ('source','next','pending','schedule','2999-01-01T00:00:00.000Z',?,?,?)`, [JSON.stringify(target), now, now]);
      const rows = rowsOf(sqlite, "pricing_changes", "source");
      const post = backupPost(app, env, headers, "destination");
      const { data } = await (await post("/imports", header)).json() as { data: { jobId: string } };
      const upload = await post(`/imports/${data.jobId}/parts`, { table: "pricing_changes", part: 0, rows });
      expect(upload.status).toBe(400);
      expect(await upload.json()).toMatchObject({ error: { code: "INVALID_BACKUP" } });
    } finally { sqlite.close(); }
  });

  it.each(["version", "tier", "null-version"] as const)("rejects mismatched session pricing on import (%s)", async (field) => {
    const fixture = await transferFixture();
    try {
      const { backup, newestVersionId } = await exportTieredBackup(fixture);
      const session = backup.tables.sessions!.find(({ id }) => id === (field === "null-version" ? "visit" : "paid-visit"))!;
      const metadata = JSON.parse(String(session.metadata_json));
      if (field === "tier") metadata.pricingTierId = "unknown-tier";
      else metadata.pricingTierVersionId = field === "version" ? newestVersionId : null;
      session.metadata_json = JSON.stringify(metadata);

      const { preview } = await previewBackup(fixture.app, fixture.env, fixture.headers, "destination", backup);
      expect(preview).toMatchObject({ canImport: false, errors: ["会话的计费档位与锁定版本不符"] });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("gives nodes copied beside their source shop channels of their own and no tokens",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    await gamesAndGifts(sqlite);
    await restore(app,env,headers,"destination",await exportBackup(app,env,headers));
    const nodes=rowsOf(sqlite,"shop_nodes","destination");
    expect(nodes.map(node=>node.id)).toEqual(["io_m1","ln_m1","spare"]);
    expect(nodes.map(node=>node.credential_hash)).toEqual([null,null,null]);
    expect(nodes.map(node=>String(node.channel).split("_")[0])).toEqual(["m","ln","iot"]);
    for(const node of nodes)expect(String(node.channel)).not.toContain("source");
    const io=sqlite.query("SELECT config_json FROM device_capabilities WHERE shop_id='destination' AND capability='hinata_io'").get() as {config_json:string};
    expect(JSON.parse(io.config_json)).toMatchObject({nodeId:"io_m1",channel:nodes[0]!.channel});
    // The source shop keeps what it had.
    expect(rowsOf(sqlite,"shop_nodes","source").map(node=>node.credential_hash)).toEqual(["hash-io","hash-ln","hash-iot"]);
    sqlite.close();
  });

  it("replaces what a new backup carries, and keeps it for a file from before it did",async()=>{
    const from=await transferFixture(),to=await transferFixture();
    await gamesAndGifts(from.sqlite);
    const backup=await exportBackup(from.app,from.env,from.headers);
    const seed=(sqlite:Database)=>{
      const now="2026-01-01T00:00:00.000Z";
      sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('destination','old','旧身份组','[]',?,?)",[now,now]);
      sqlite.run("INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at) VALUES ('destination','old','iot','Old',1,'iot_old',NULL,'{}',?,?)",[now,now]);
      sqlite.run("INSERT INTO self_service_gift_offers(shop_id,present_id,enabled,price) VALUES ('destination','old-gift',1,1)");
      sqlite.run("INSERT INTO self_service_gift_order_proofs(shop_id,order_id,position,part,data) VALUES ('destination','old-order',0,0,'')");
    };
    seed(to.sqlite);
    await restore(to.app,to.env,to.headers,"destination",backup);
    for(const table of newTables)expect(rowsOf(to.sqlite,table,"destination")).toEqual(rowsOf(from.sqlite,table,"source"));

    // A v7 file knows none of these tables, nor who a seat's entry belongs to.
    const old=await transferFixture();
    seed(old.sqlite);
    await restore(old.app,old.env,old.headers,"destination",{...backup,version:7,tables:v7Tables(backup.tables)});
    for(const table of newTables)expect(rowsOf(old.sqlite,table,"destination")).toHaveLength(1);
    expect(old.sqlite.query("SELECT entry_owned FROM table_seats WHERE shop_id='destination'").get()).toEqual({entry_owned:0});
    from.sqlite.close();to.sqlite.close();old.sqlite.close();
  });

  it("carries the price history, and a scheduled change still applies to resources a copy renumbered",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now="2026-01-01T00:00:00.000Z";
    const provider=JSON.stringify({id:"night",timeZone:"UTC",rules:[{id:"night-rule",label:"全天",priority:0,timeRange:{start:"00:00",end:"00:00"},pricing:{unitMinutes:60,unitPrice:8,roundGraceMinutes:0,priceCap:0}}]});
    sqlite.run("INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at) VALUES ('source','night','time.priority','夜场',1,'active',?,?,?)",[provider,now,now]);
    for(const code of ["paid","free"])sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('source','currency',?,?,1,'active')",[code,code]);
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled,created_at,updated_at,kind,aliases_json) VALUES ('source','m1','pub-m1','Cabinet','',1,?,?,'machine','[]')",[now,now]);
    const bindings={groups:{},resources:{m1:null},tables:{}};
    const target={configs:[{id:"night",kind:"time.priority",name:"夜场",enabled:1,status:"active",provider_json:provider,created_at:now,updated_at:now}],bindings:{groups:{},resources:{m1:"night"},tables:{}}};
    sqlite.run("INSERT INTO pricing_changes(shop_id,id,status,source,applied_at,bindings_json,created_at,updated_at) VALUES ('source','past','applied','edit',?,?,?,?)",[now,JSON.stringify(bindings),now,now]);
    sqlite.run("INSERT INTO pricing_changes(shop_id,id,status,source,effective_at,target_json,note,actor_id,actor_name,created_at,updated_at) VALUES ('source','next','pending','schedule','2999-01-01T00:00:00.000Z',?,'涨价','user:transfer-owner','店长',?,?)",[JSON.stringify(target),now,now]);
    const backup=await exportBackup(app,env,headers);
    expect(backup.tables.pricing_changes!.map(row=>row.id).sort()).toEqual(["next","past"]);

    // Into another database the records arrive as they were.
    const to=await transferFixture();
    await restore(to.app,to.env,to.headers,"destination",backup);
    expect(rowsOf(to.sqlite,"pricing_changes","destination")).toEqual(rowsOf(sqlite,"pricing_changes","source"));

    // Beside the source shop the resource gets a new id, and the records follow it.
    await restore(app,env,headers,"destination",backup);
    const copy=(sqlite.query("SELECT id FROM machines WHERE shop_id='destination' AND name='Cabinet'").get() as {id:string}).id;
    expect(copy).not.toBe("m1");
    const stored=sqlite.query("SELECT id,bindings_json,target_json FROM pricing_changes WHERE shop_id='destination' ORDER BY id").all() as {id:string;bindings_json:string|null;target_json:string|null}[];
    expect(JSON.parse(stored.find(row=>row.id==="past")!.bindings_json!).resources).toEqual({[copy]:null});
    expect(JSON.parse(stored.find(row=>row.id==="next")!.target_json!).bindings.resources).toEqual({[copy]:"night"});
    expect(await applyPricingChange({db:env.DB,env,shopId:"destination"},"next")).toBe("applied");
    expect(sqlite.query("SELECT pricing_config_override_id AS plan FROM machines WHERE shop_id='destination' AND id=?").get(copy)).toEqual({plan:"night"});
    expect(sqlite.query("SELECT status FROM pricing_changes WHERE shop_id='source' AND id='next'").get()).toEqual({status:"pending"});

    // A v7 file has no history to bring, and the history it replaces would point at nothing.
    const old=await transferFixture();
    old.sqlite.run("INSERT INTO pricing_changes(shop_id,id,status,source,applied_at,created_at,updated_at) VALUES ('destination','stale','applied','edit',?,?,?)",[now,now,now]);
    await restore(old.app,old.env,old.headers,"destination",{...backup,version:7,tables:v7Tables(backup.tables)});
    expect(rowsOf(old.sqlite,"pricing_changes","destination")).toEqual([]);
    sqlite.close();to.sqlite.close();old.sqlite.close();
  });

  it("carries a kiosk's counted stock, and leaves it alone for a file from before there was any",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('m1','pub-m1','source','Cabinet','')");
    sqlite.run("INSERT INTO resource_shop_stock(shop_id,resource_id,product_id,quantity) VALUES ('source','m1','cola',7)");
    const backup=await exportBackup(app,env,headers,"business");
    expect(backup.tables.resource_shop_stock).toEqual([{resource_id:"m1",product_id:"cola",quantity:7}]);
    // Copied to another shop, the kiosk gets a new id there and its stock goes with it.
    await restore(app,env,headers,"destination",backup);
    const copy=(sqlite.query("SELECT id FROM machines WHERE shop_id='destination' AND name='Cabinet'").get() as {id:string}).id;
    expect(copy).not.toBe("m1");
    expect(sqlite.query("SELECT resource_id,product_id,quantity FROM resource_shop_stock WHERE shop_id='destination'").all())
      .toEqual([{resource_id:copy,product_id:"cola",quantity:7}]);

    const old=await transferFixture();
    old.sqlite.run("INSERT INTO resource_shop_stock(shop_id,resource_id,product_id,quantity) VALUES ('destination','m9','tea',2)");
    await restore(old.app,old.env,old.headers,"destination",{...backup,version:12,tables:v12Tables(backup.tables)});
    expect(old.sqlite.query("SELECT quantity FROM resource_shop_stock WHERE shop_id='destination'").all()).toEqual([{quantity:2}]);
    sqlite.close();old.sqlite.close();
  });

  it("copies identity groups, nodes and gift offers with the configuration, but no orders",async()=>{
    const from=await transferFixture(),to=await transferFixture();
    await gamesAndGifts(from.sqlite);
    const backup=await exportBackup(from.app,from.env,from.headers,"configuration");
    // Nor the source shop's price history: its scheduled changes are whole price lists of that shop.
    expect(Object.keys(backup.tables)).not.toContain("pricing_changes");
    await restore(to.app,to.env,to.headers,"destination",backup);
    expect(rowsOf(to.sqlite,"identity_groups","destination")).toHaveLength(1);
    expect(rowsOf(to.sqlite,"shop_nodes","destination")).toHaveLength(3);
    expect(rowsOf(to.sqlite,"self_service_gift_offers","destination")).toHaveLength(1);

    // A group of the same name under another id cannot be merged: say which, before applying.
    const clash=await transferFixture();
    const now="2026-01-01T00:00:00.000Z";
    clash.sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('destination','other','员工','[]',?,?)",[now,now]);
    await expect(restore(clash.app,clash.env,clash.headers,"destination",backup)).rejects.toThrow("员工");
    from.sqlite.close();to.sqlite.close();clash.sqlite.close();
  });

  /** Upload a backup through the staged job API and apply it. */
  async function restore(
    app:ReturnType<typeof createApp>,env:Env,headers:Record<string,string>,
    shop:string,backup:{tables:Tables;[key:string]:unknown},
  ){
    const {call,jobId,preview}=await previewBackup(app,env,headers,shop,backup);
    expect(preview.errors).toEqual([]);
    const applied=await call(`/imports/${jobId}/apply`,{fingerprint:preview.fingerprint,operationId:crypto.randomUUID(),overwrite:true});
    expect(applied.status).toBe(200);
  }

  function backupPost(app: ReturnType<typeof createApp>, env: Env, headers: Record<string, string>, shop: string) {
    return async(path:string,body:unknown)=>app.fetch(new Request(`https://prism.test/api/v1/shops/${shop}/data${path}`,{
      method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify(body),
    }),env);
  }

  async function previewBackup(
    app:ReturnType<typeof createApp>,env:Env,headers:Record<string,string>,
    shop:string,backup:{tables:Tables;[key:string]:unknown},
  ){
    const call = backupPost(app, env, headers, shop);
    const {tables:carried,...header}=backup;
    const created=await call("/imports",header);
    expect(created.status).toBe(200);
    const {jobId,ignoredTables}=((await created.json()) as {data:{jobId:string;ignoredTables:string[]}}).data;
    // As the web client: tables the platform has removed are not uploaded.
    const tables=Object.fromEntries(Object.entries(carried).filter(([name])=>!ignoredTables.includes(name)));
    let part=0;
    for(const [table,rows] of Object.entries(tables)){
      if(!rows.length)continue;
      const uploaded=await call(`/imports/${jobId}/parts`,{table,part,rows});
      expect(uploaded.status).toBe(200);
      part++;
    }
    const counts=Object.fromEntries(Object.entries(tables).map(([name,rows])=>[name,rows.length]));
    const checked=await call(`/imports/${jobId}/preview`,{counts,parts:part});
    expect(checked.status).toBe(200);
    const preview=((await checked.json()) as {data:{canImport:boolean;errors:string[];fingerprint:string}}).data;
    return {call,jobId,preview};
  }

  it("keeps who had which present, from a current file and from one that called it redeem_records",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const at="2026-01-02T00:00:00.000Z";
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','p1','active',?)",[at]);
    sqlite.run("INSERT INTO presents(shop_id,id,name,once_per_player,status,grants_json) VALUES ('source','gift','礼包',0,'active','[]')");
    sqlite.run("INSERT INTO redeem_codes(shop_id,id,code,present_id,max_use_count) VALUES ('source','c1','SUMMER','gift',5)");
    sqlite.run("INSERT INTO present_claims(shop_id,id,player_id,present_id,code_id,claimed_at) VALUES ('source','by-code','p1','gift','c1',?),('source','bought','p1','gift',NULL,?)",[at,at]);
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const current=await exported.json() as {tables:Tables;[key:string]:unknown};
    const claims=(shop:string)=>sqlite.query("SELECT id,code_id AS code,claimed_at AS at FROM present_claims WHERE shop_id=? ORDER BY id").all(shop);
    await restore(app,env,headers,"destination",current);
    // A claim that came by no code says so.
    expect(claims("destination")).toEqual([{id:"bought",code:null,at},{id:"by-code",code:"c1",at}]);

    // An older file has only coded claims: its rows land in the same table.
    const old=await transferFixture();
    const coded={...current.tables,present_claims:current.tables.present_claims!.filter(row=>row.code_id!==null)};
    await restore(old.app,old.env,old.headers,"destination",{...current,version:9,tables:v9Tables(coded)});
    expect(old.sqlite.query("SELECT id,code_id AS code,claimed_at AS at FROM present_claims WHERE shop_id='destination'").all())
      .toEqual([{id:"by-code",code:"c1",at}]);
    sqlite.close();
    old.sqlite.close();
  });

  it("carries device capabilities, secrets and history, and gives a copy its own relay identity",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now=new Date().toISOString();
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','p1','active',?)",[now]);
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('m1','pub-m1','source','Cabinet','')");
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at)
       VALUES ('source','m1','hinata_io',?, '{}','hash-1',?,?),('source','m1','power','{}',?,NULL,?,?)`,
      [JSON.stringify({transport:"embedded",coinKey:32,coinAfterSwipe:false,channel:"m_source"}),now,now,
        JSON.stringify({binding:await encryptSecret(JSON.stringify({url:"https://ha",token:"t",entityId:"switch.x"}),KEY)}),now,now],
    );
    sqlite.run(
      `INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,payload_json,requested_at)
       VALUES ('source','op1','m1','hinata_io','coin','p1','pending',1,'{}',?)`,[now],
    );
    sqlite.run(
      `INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,operation_id,origin,payload_json,occurred_at)
       VALUES ('source','op1.request','m1','hinata_io','request','coin','op1','platform','{}',?)`,[now],
    );
    sqlite.run(
      `INSERT INTO device_state(shop_id,device_id,capability,key,value_json,authority,changed_at)
       VALUES ('source','m1','hinata_io','link','"online"','owned',?)`,[now],
    );

    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const backup=await exported.json() as {tables:Tables;[key:string]:unknown};
    const [capability]=backup.tables.device_capabilities!.filter(row=>row.capability==="power");
    // Inside the file secrets are readable; at rest they are encrypted again.
    expect(JSON.parse(String(capability!.secret_json)).binding).toContain("switch.x");
    await restore(app,env,headers,"destination",backup);

    const devices=sqlite.query("SELECT id FROM machines WHERE shop_id='destination'").all() as {id:string}[];
    expect(devices).toHaveLength(1);
    const copy=devices[0]!.id;
    // The id is taken by the source shop, so the copy is a new device.
    expect(copy).not.toBe("m1");
    const io=sqlite.query("SELECT config_json,credential_hash FROM device_capabilities WHERE shop_id='destination' AND capability='hinata_io'").get() as {config_json:string;credential_hash:string|null};
    expect(JSON.parse(io.config_json).channel).not.toBe("m_source");
    expect(io.credential_hash).toBeNull();
    const power=sqlite.query("SELECT secret_json FROM device_capabilities WHERE shop_id='destination' AND capability='power'").get() as {secret_json:string};
    expect(JSON.parse(await decryptSecret(JSON.parse(power.secret_json).binding,KEY))).toEqual({url:"https://ha",token:"t",entityId:"switch.x"});
    expect(sqlite.query("SELECT device_id,status FROM device_operations WHERE shop_id='destination'").all()).toEqual([{device_id:copy,status:"pending"}]);
    expect(sqlite.query("SELECT device_id FROM shop_events WHERE shop_id='destination'").all()).toEqual([{device_id:copy}]);
    expect(sqlite.query("SELECT value_json FROM device_state WHERE shop_id='destination'").all()).toEqual([{value_json:'"offline"'}]);
    sqlite.close();
  });

  it("carries a shop Home Assistant connection, re-sealing its tokens",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now=new Date().toISOString();
    const connection={id:"ha_1",url:"https://ha",internalUrl:"http://ha.local:8123",
      token:await encryptSecret("control",KEY),readToken:await encryptSecret("reader",KEY),
      readUserId:"u1",readAccess:"ready",readError:null,updatedAt:now};
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('source','devices.ha_connection:ha_1',?,?)",[JSON.stringify(connection),now]);
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('m1','pub-m1','source','Cabinet','')");
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('source','m1','power','{"connectionId":"ha_1","entityId":"switch.x"}','{}',?,?)`,[now,now],
    );
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const backup=await exported.json() as {tables:Tables;[key:string]:unknown};
    const row=backup.tables.app_settings!.find(item=>item.key==="devices.ha_connection:ha_1")!;
    expect(JSON.parse(String(row.value_json))).toMatchObject({token:"control",readToken:"reader"});
    await restore(app,env,headers,"destination",backup);
    const restored=sqlite.query("SELECT value_json FROM app_settings WHERE shop_id='destination' AND key='devices.ha_connection:ha_1'").get() as {value_json:string};
    const sealed=JSON.parse(restored.value_json);
    expect(sealed.token).not.toBe("control");
    expect(await decryptSecret(sealed.token,KEY)).toBe("control");
    expect(await decryptSecret(sealed.readToken,KEY)).toBe("reader");
    sqlite.close();
  });

  it("carries resource groups and each resource's billing binding",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now=new Date().toISOString();
    sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('source','rest','休息区',1,NULL,?,?)",[now,now]);
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,resource_group_id) VALUES ('rest-door','rest-door-pub','source','休息区入口','','rest')");
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const backup=await exported.json() as {tables:Tables;[key:string]:unknown};
    expect(backup.tables.resource_groups).toEqual([expect.objectContaining({id:"rest",name:"休息区"})]);
    await restore(app,env,headers,"destination",backup);
    // The destination also gets its default group: the file's shop never stored one.
    expect(sqlite.query("SELECT name FROM resource_groups WHERE shop_id='destination' ORDER BY id='default' DESC").all()).toEqual([{name:"默认资源组"},{name:"休息区"}]);
    expect(sqlite.query("SELECT resource_group_id AS g FROM machines WHERE shop_id='destination' AND name='休息区入口'").get()).toEqual({g:"rest"});
    sqlite.close();
  });

  it("refuses a file whose resource names a group it does not carry",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,resource_group_id) VALUES ('orphan','orphan-pub','source','Orphan','','missing')");
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const backup=await exported.json() as {tables:Tables;[key:string]:unknown};
    await expect(restore(app,env,headers,"destination",backup)).rejects.toThrow("resource_groups");
    sqlite.close();
  });

  it("turns the asset history of a v8 file into events, which still explain its checkouts",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now="2026-11-01T10:00:00.000Z";
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','p1','active',?)",[now]);
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable) VALUES ('source','currency','paid','余额',1)");
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const current=await exported.json() as {tables:Tables;[key:string]:unknown};
    const line=(id:string,transaction:string|null,delta:number)=>({id,player_id:"p1",transaction_id:transaction,asset_type:"currency",asset_code:"paid",delta,reason:"session.settlement",ref_id:"s1",created_at:now});
    const v8={...current,version:8,tables:{...v8Tables(current.tables),
      asset_transactions:[{id:"asset-tx:session.settlement:s1",player_id:"p1",kind:"session.settlement",ref_id:"s1",created_at:now,metadata_json:'{"walletBalanceAfter":500}'}],
      asset_ledger_entries:[line("l1","asset-tx:session.settlement:s1",-1500),line("l2",null,300)],
    }};

    await restore(app,env,headers,"destination",v8);

    expect((sqlite.query("SELECT id,name,player_id,payload_json,effects_json FROM shop_events WHERE shop_id='destination' ORDER BY id").all() as Array<Record<string,string>>)
      .map(({payload_json,effects_json,...row})=>({...row,payload:JSON.parse(payload_json!),effects:JSON.parse(effects_json!)}) as Record<string,unknown>)).toEqual([
      {id:"asset-tx:session.settlement:s1",name:"assets.recorded",player_id:"p1",payload:{walletBalanceAfter:500,kind:"session.settlement",refId:"s1"},
        effects:[{kind:"asset",assetType:"currency",assetCode:"paid",delta:-1500,reason:"session.settlement"}]},
      {id:"ledger:l2",name:"assets.recorded",player_id:"p1",payload:{kind:"session.settlement",refId:"s1"},
        effects:[{kind:"asset",assetType:"currency",assetCode:"paid",delta:300,reason:"session.settlement"}]},
    ]);
    sqlite.close();
  });

  it("still restores a v3 file, which predates resource groups",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('m3','m3-pub','source','Cabinet','')");
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const current=await exported.json() as {tables:Tables;[key:string]:unknown};
    const {resource_groups:_g,table_seats:v3Seats,...tables}=v7Tables(current.tables);
    const v3={...current,version:3,tables:{
      ...tables,
      mahjong_seats:v3Seats??[],
      machines:tables.machines!.map(({resource_group_id:_r,pricing_config_override_id:_o,capacity:_c,occupancy_minutes:_m,...row})=>row),
    }};
    await restore(app,env,headers,"destination",v3);
    expect(sqlite.query("SELECT resource_group_id AS g, capacity, occupancy_minutes AS minutes FROM machines WHERE shop_id='destination' AND name='Cabinet'").get())
      .toEqual({g:null,capacity:0,minutes:15});
    sqlite.close();
  });

  it("converts a v2 file's machine columns and command history into the device model",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now=new Date().toISOString();
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('source','p1','active',?)",[now]);
    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    const current=await exported.json() as {tables:Tables;[key:string]:unknown};
    const {device_capabilities:_c,device_operations:_o,device_events:_e,device_state:_s,resource_groups:_g,table_seats:v2Seats,...tables}=v7Tables(current.tables);
    const v2={
      ...current,
      version:2,
      tables:{
        ...tables,
        mahjong_seats:v2Seats??[],
        machines:[{
          id:"legacy-m",public_id:"legacy-pub",name:"Old Cabinet",enabled:1,created_at:now,updated_at:now,kind:"machine",
          aliases_json:"[]",hinata_url:"https://relay.example/old",hinata_password:"pw",
          ha_binding_json:JSON.stringify({url:"https://ha",token:"t",entityId:"switch.old"}),
          ttlock_lock_id:null,coin_key:40,coin_after_swipe:1,mahjong_config_json:null,
        }],
        device_commands:[
          {id:"c1",type:"coin",device_id:"legacy-m",target_kind:"game_machine",executor_kind:"hinata_io",player_id:"p1",staff_id:null,
            status:"acked",payload_json:"{}",requested_at:now,acked_at:now,expired_at:null},
          {id:"c2",type:"aime.scan",device_id:"legacy-m",target_kind:"game_machine",executor_kind:"hinata_io",player_id:"p1",staff_id:null,
            status:"pending",payload_json:null,requested_at:now,acked_at:null,expired_at:null},
        ],
        device_states:[{device_id:"legacy-m",type:"power.on",target_kind:"facility",executor_kind:"home_assistant",label:"Old",
          status:"online",state:"on",metadata_json:null,reported_at:now,reported_by:"sync"}],
        machine_connections:[],
      },
    };
    await restore(app,env,headers,"destination",v2);

    const capabilities=sqlite.query("SELECT capability,config_json,secret_json FROM device_capabilities WHERE shop_id='destination' ORDER BY capability").all() as {capability:string;config_json:string;secret_json:string}[];
    // The old coin key becomes the IO's key 投币, which a coin of its own presses; an external relay has no coin after a swipe.
    expect(capabilities.map(row=>row.capability)).toEqual(["coin","hinata_io","power"]);
    expect(JSON.parse(capabilities[0]!.config_json)).toEqual({method:"key",keyId:"coin",cap:null,afterSwipe:false});
    const io=capabilities[1]!;
    expect(JSON.parse(io.config_json)).toEqual({transport:"external",keys:[{id:"coin",name:"投币",key:40}]});
    const secrets=JSON.parse(io.secret_json) as Record<string,string>;
    expect(await decryptSecret(secrets.url!,KEY)).toBe("https://relay.example/old");
    expect(await decryptSecret(secrets.password!,KEY)).toBe("pw");
    expect(sqlite.query("SELECT id,action,status,counts_as_play FROM device_operations WHERE shop_id='destination' ORDER BY id").all()).toEqual([
      {id:"c1",action:"coin",status:"succeeded",counts_as_play:1},
      {id:"c2",action:"aime.scan",status:"pending",counts_as_play:1},
    ]);
    expect((sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE shop_id='destination'").get() as {n:number}).n).toBe(3);
    expect(sqlite.query("SELECT value_json,authority FROM device_state WHERE shop_id='destination'").all()).toEqual([{value_json:'"on"',authority:"observed"}]);
    sqlite.close();
  });

  it("preserves player privacy_mode and shop player.privacy setting on backup export/import and defaults missing privacy_mode to 0",async()=>{
    const {sqlite,env,app,headers}=await transferFixture();
    const now=new Date().toISOString();
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('source','p-priv','active',1,?)",[now]);
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('source','player.privacy',?,?)",[JSON.stringify({enabled:true}),now]);

    const exported=await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=business",{headers}),env);
    expect(exported.status).toBe(200);
    const current=await exported.json() as {tables:Tables;[key:string]:unknown};
    expect((current.tables.players!.find(p=>p.id==="p-priv") as {privacy_mode?:number}).privacy_mode).toBe(1);

    await restore(app,env,headers,"destination",current);
    expect(sqlite.query("SELECT privacy_mode FROM players WHERE shop_id='destination' AND id='p-priv'").get()).toEqual({privacy_mode:1});
    const destPrivacy=sqlite.query("SELECT value_json FROM app_settings WHERE shop_id='destination' AND key='player.privacy'").get() as {value_json:string}|null;
    expect(JSON.parse(destPrivacy?.value_json??"{}")).toEqual({enabled:true});

    // Legacy backup omitting privacy_mode defaults players.privacy_mode to 0 cleanly.
    const legacyBackup={
      ...current,
      tables:{
        ...current.tables,
        players:current.tables.players!.map(({privacy_mode:_pm,...rest})=>rest),
      },
    };
    const dest2="destination-legacy";
    sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES (?,?,?,31.23,121.47,80,'transfer-owner')",[dest2,dest2,dest2]);
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('member-dest2',?, 'transfer-owner', 'owner')",[dest2]);
    await restore(app,env,headers,dest2,legacyBackup);
    expect(sqlite.query("SELECT privacy_mode FROM players WHERE shop_id=? AND id='p-priv'").get(dest2)).toEqual({privacy_mode:0});
    sqlite.close();
  });

  it("preserves player.binding_policy app_settings across shop export and restore", async () => {
    const { sqlite, env, app, headers } = await transferFixture();
    const now = new Date().toISOString();
    const policy = { providers: ["qqbot", "discord"], mode: "all" };
    sqlite.run(
      "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('source','player.binding_policy',?,?)",
      [JSON.stringify(policy), now],
    );

    const exported = await app.fetch(new Request("https://prism.test/api/v1/shops/source/data/export?scope=configuration", { headers }), env);
    expect(exported.status).toBe(200);
    const current = (await exported.json()) as { tables: Tables; [key: string]: unknown };

    await restore(app, env, headers, "destination", current);
    const destRow = sqlite
      .query("SELECT value_json FROM app_settings WHERE shop_id='destination' AND key='player.binding_policy'")
      .get() as { value_json: string } | null;
    expect(JSON.parse(destRow?.value_json ?? "{}")).toEqual(policy);
    sqlite.close();
  });

  it("carries shop_bots and secrets in v15 and v14, avoids public_id collisions on copy, and leaves shop_bots untouched for v13", async () => {
    const from = await transferFixture();
    const to = await transferFixture();
    const now = new Date().toISOString();
    const botCfg = JSON.stringify({
      version: 2,
      connection: { adapter: "qq_official", qqOfficial: { appId: "102030", sandbox: false } },
      access: { chats: {} },
    });
    const sealed = JSON.stringify({ qqOfficialSecret: await encryptSecret("qq-top-secret", KEY) });
    from.sqlite.run(
      `INSERT INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at)
       VALUES ('source','b1','pub-bot-unique','测试官方Bot',1,'qq_official',NULL,?,?,?,?)`,
      [botCfg, sealed, now, now],
    );

    const backup = await exportBackup(from.app, from.env, from.headers, "configuration");
    expect(backup.version).toBe(15);
    expect(backup.tables.shop_bots).toHaveLength(1);
    // Secret is plaintext inside the portable backup file.
    expect(JSON.parse(String(backup.tables.shop_bots![0]!.secret_json))).toEqual({ qqOfficialSecret: "qq-top-secret" });

    // Restoring into an empty DB preserves public_id and re-seals secret_json at rest.
    await restore(to.app, to.env, to.headers, "destination", backup);
    const isolated = to.sqlite
      .query("SELECT id, public_id, name, adapter, secret_json FROM shop_bots WHERE shop_id='destination'")
      .get() as { id: string; public_id: string; name: string; adapter: string; secret_json: string };
    expect(isolated.public_id).toBe("pub-bot-unique");
    expect(isolated.adapter).toBe("qq_official");
    const destSecrets = JSON.parse(isolated.secret_json) as Record<string, string>;
    expect(destSecrets.qqOfficialSecret).not.toBe("qq-top-secret");
    expect(await decryptSecret(destSecrets.qqOfficialSecret!, KEY)).toBe("qq-top-secret");

    // Copying beside the source shop in the same DB regenerates public_id cleanly without violating UNIQUE(public_id).
    await restore(from.app, from.env, from.headers, "destination", { ...backup, version: 14 });
    const copied = from.sqlite
      .query("SELECT id, public_id, secret_json FROM shop_bots WHERE shop_id='destination'")
      .get() as { id: string; public_id: string; secret_json: string };
    expect(copied.id).toBe("b1");
    expect(copied.public_id).not.toBe("pub-bot-unique");
    expect(await decryptSecret(JSON.parse(copied.secret_json).qqOfficialSecret, KEY)).toBe("qq-top-secret");

    // Importing a v13 file leaves destination's existing shop_bots alone.
    const old = await transferFixture();
    old.sqlite.run(
      `INSERT INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at)
       VALUES ('destination','keep-bot','pub-keep','保留Bot',1,'koishi',NULL,'{}','{}',?,?)`,
      [now, now],
    );
    await restore(old.app, old.env, old.headers, "destination", {
      ...backup,
      version: 13,
      tables: v13Tables(backup.tables),
    });
    expect(rowsOf(old.sqlite, "shop_bots", "destination").map((r) => r.id)).toEqual(["keep-bot"]);

    from.sqlite.close();
    to.sqlite.close();
    old.sqlite.close();
  });
});
