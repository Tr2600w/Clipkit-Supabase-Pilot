import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadCloud(extra = {}) {
  const context = {
    URL,
    Date,
    Map,
    Set,
    console,
    structuredClone,
    navigator: {onLine: true},
    ...extra
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'data/cloud.js'), 'utf8'), context, {filename: 'data/cloud.js'});
  return context;
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  };
}

test('cloud mapping normalizes publication rates and preserves entry PR snapshots', () => {
  const x = loadCloud();
  const rows = x.ClipKitCloudFactory.buildCloudRows({
    projects: [{id:'default',name:'MMAD',clientName:'MMAD',settings:{},recordVersion:1,createdAt:'2026-01-01T00:00:00Z'}],
    platforms: [
      {id:'instagram',name:'Instagram',dbCode:'IG',fileCode:'IG',recordVersion:1},
      {id:'tiktok',name:'TikTok',dbCode:'Tiktok',fileCode:'Tiktok',recordVersion:1}
    ],
    media: [
      {id:'media-ig',publication:'Whathap.bkk',platform:'Instagram',prValue:150000,source:'custom',recordVersion:2},
      {id:'media-tt',publication:' whathap.bkk ',platform:'TikTok',prValue:210000,source:'custom',recordVersion:1}
    ],
    entries: [{id:'entry-1',projectId:'default',publicationId:'media-tt',platformId:'tiktok',publishedDate:'2026-11-25',prValueSnapshot:180000,workflowStatus:'captured',recordVersion:3}],
    auditEvents: []
  }, '11111111-1111-1111-1111-111111111111');

  assert.equal(rows.publications.length, 1);
  assert.equal(rows.publication_rates.length, 2);
  assert.equal(rows.news_entries[0].publication_id, rows.publications[0].id);
  assert.equal(rows.news_entries[0].pr_value_snapshot, 180000);
  assert.equal(rows.publication_rates.find(row => row.platform_id === 'tiktok').pr_value, 210000);
  assert.equal(rows.news_entries[0].local_file_manifest.availableOnThisDevice, true);
});

test('cloud migration snapshot includes the built-in media catalog and platform registry without duplicates', () => {
  const x = loadCloud();
  const snapshot = x.ClipKitCloudFactory.includeCatalogInSnapshot({
    projects: [{id:'default',name:'Pilot'}],
    platforms: [{id:'website',name:'Website',builtin:true}],
    media: [{id:'custom-1',publication:'Example News',platform:'Website',prValue:999000,source:'custom'}],
    entries: [],
    auditEvents: []
  }, [
    {pub:'Example News',platform:'Website',value:150000,_src:'builtin'},
    {pub:'Example News',platform:'Facebook',value:210000,_src:'builtin'},
    {pub:'Another Outlet',platform:'Web',value:150000,_src:'builtin'}
  ], [
    {id:'website',name:'Website',builtin:true},
    {id:'facebook',name:'Facebook',builtin:true}
  ]);

  assert.equal(snapshot.media.length, 3);
  assert.equal(snapshot.media.find(row => row.id === 'custom-1').prValue, 999000);
  assert.equal(snapshot.media.filter(row => row.publication === 'Example News').length, 2);
  assert.equal(snapshot.platforms.length, 2);

  const repeated = x.ClipKitCloudFactory.includeCatalogInSnapshot(snapshot, [
    {pub:'Another Outlet',platform:'Web',value:150000,_src:'builtin'}
  ], snapshot.platforms);
  assert.equal(repeated.media.length, 3);
  assert.equal(repeated.media.find(row => row.publication === 'Another Outlet').id,
    snapshot.media.find(row => row.publication === 'Another Outlet').id);
});

test('cloud configuration accepts only a public Supabase publishable key', () => {
  const x = loadCloud();
  assert.throws(() => x.ClipKitCloudFactory.validateConfig({
    url:'https://example.supabase.co',
    publishableKey:'service_role_secret'
  }), /Publishable Key/);

  const config = x.ClipKitCloudFactory.validateConfig({
    url:'https://example.supabase.co/',
    publishableKey:'sb_publishable_example',
    workspaceName:'ClipKit Pilot'
  });
  assert.equal(config.url, 'https://example.supabase.co');
  assert.equal(config.enabled, true);
});

test('retry snapshot reads pending audits from IndexedDB rather than the adapter cache', async () => {
  const x=loadCloud();
  const adapter={getRecords:name=>name==='auditEvents'?[]:name==='projects'?[{id:'default',name:'Pilot'}]:[]};
  const database={request:async value=>value,run:async (_store,_mode,work)=>work({objectStore:()=>({getAll:()=>[{id:'pending-1',entityType:'media',entityId:'media-1',action:'updated'}]})})};
  const snapshot=await x.ClipKitCloudFactory.collectPersistedSnapshot(adapter,database);
  assert.equal(snapshot.auditEvents.length,1);
  assert.equal(snapshot.auditEvents[0].id,'pending-1');
});

test('implicit retry uploads persisted audits before Cloud refresh replaces the cache', async () => {
  const workspaceId='11111111-1111-1111-1111-111111111111';
  const localAudit={id:'pending-1',entityType:'media',entityId:'media-1',action:'updated',source:'user',createdAt:'2026-11-26T01:00:00Z'};
  const localStores={auditEvents:[localAudit],projects:[{id:'default',name:'Pilot',recordVersion:1}],media:[],platforms:[],entries:[],captures:[]};
  const database={
    request:async value=>value,
    run:async (_stores,_mode,work)=>work({objectStore:name=>({
      getAll:()=>localStores[name]||[],
      clear:()=>{localStores[name]=[];},
      put:row=>{(localStores[name] ||= []).push(row);}
    })})
  };
  const adapter={getRecords:name=>name==='auditEvents'?[]:localStores[name]||[]};
  const remote=Object.fromEntries(['projects','platforms','publications','publication_rates','news_entries','audit_events'].map(name=>[name,[]]));
  const client={
    auth:{getSession:async()=>({data:{session:{user:{id:'owner'}}},error:null}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})},
    rpc:async()=>({data:workspaceId,error:null}),
    from(table){let ids=null;return{
      select(){return this;},eq(){return this;},order(){return this;},in(_field,values){ids=values;return this;},
      then(resolve){return Promise.resolve({data:remote[table].filter(row=>!ids||ids.includes(row.id)),error:null}).then(resolve);},
      range:async(start,end)=>({data:remote[table].slice(start,end+1),error:null}),
      upsert:async batch=>{remote[table].push(...batch);return{error:null};},
      insert:async batch=>{remote[table].push(...batch);return{error:null};}
    };}
  };
  const x=loadCloud({ClipKitDB:database,ClipKitLegacyAdapter:adapter});
  const controller=x.ClipKitCloudFactory.createController({storage:memoryStorage(),createClient:()=>client});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example',migratedAt:'2026-11-26T00:00:00Z'});
  await controller.pushLocalSnapshot();
  assert.equal(remote.audit_events.length,1);
  const records=await controller.pullCloudSnapshot();
  await controller.replaceBusinessCache(records,database);
  assert.equal(controller.getState().pendingCount,0);
  assert.equal(localStores.auditEvents[0].id,'pending-1');
});

test('Supabase schema enables RLS, denies browser deletes, and keeps audit append-only', () => {
  const sql = fs.readFileSync(path.join(root, 'supabase/schema.sql'), 'utf8');
  for (const table of ['workspaces','workspace_members','projects','platforms','publications','publication_rates','news_entries','audit_events']) {
    assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security`, 'i'));
  }
  assert.doesNotMatch(sql, /create\s+policy\s+\S+\s+on\s+public\.\S+\s+for\s+delete/i);
  assert.match(sql, /grant select, insert on table public\.audit_events to authenticated/i);
  assert.match(sql, /if table_name <> 'audit_events' then/i);
});

test('migration uploads normalized tables in dependency order and marks config migrated', async () => {
  const writes = [];
  const mockClient = {
    auth: {
      getSession: async () => ({data:{session:{user:{id:'user-1',email:'owner@example.test'}}},error:null}),
      onAuthStateChange: () => ({data:{subscription:{unsubscribe(){}}}}),
      signOut: async () => ({error:null})
    },
    rpc: async () => ({data:'11111111-1111-1111-1111-111111111111',error:null}),
    from(table) {
      return {
        upsert: async rows => { writes.push({table, rows}); return {error:null}; }
      };
    }
  };
  const x = loadCloud();
  const storage = memoryStorage();
  const controller = x.ClipKitCloudFactory.createController({storage,createClient:() => mockClient});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example',workspaceName:'ClipKit Pilot'});
  const result = await controller.pushLocalSnapshot({migration:true,snapshot:{
    projects:[{id:'default',name:'Pilot',recordVersion:1}],
    platforms:[{id:'website',name:'Website',recordVersion:1}],
    media:[{id:'media-1',publication:'Example',platform:'Website',prValue:150000,recordVersion:1}],
    entries:[{id:'entry-1',projectId:'default',publicationId:'media-1',platformId:'website',publishedDate:'2026-11-25',workflowStatus:'draft',recordVersion:1}],
    auditEvents:[]
  }});

  assert.equal(result.ok, true);
  assert.deepEqual(writes.map(write => write.table), ['projects','platforms','publications','publication_rates','news_entries']);
  assert.ok(controller.getConfig().migratedAt);
});

test('repeated edits upload only changed rates and append each audit event once', async () => {
  const workspaceId = '11111111-1111-1111-1111-111111111111';
  const tables = Object.fromEntries(['projects','platforms','publications','publication_rates','news_entries','audit_events'].map(name => [name, []]));
  const writes = [];
  const client = {
    auth: {getSession:async()=>({data:{session:{user:{id:'owner'}}},error:null}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})},
    rpc: async()=>({data:workspaceId,error:null}),
    from(table) {
      let ids = null;
      return {
        select() { return this; }, eq() { return this; }, order() { return this; }, in(_field,values) { ids=values; return this; },
        then(resolve) { return Promise.resolve({data:tables[table].filter(row=>!ids||ids.includes(row.id)),error:null}).then(resolve); },
        range: async(start,end)=>({data:tables[table].slice(start,end+1),error:null}),
        upsert: async batch=>{writes.push({table,kind:'upsert',count:batch.length});for(const row of batch){const index=tables[table].findIndex(old=>old.id===row.id);if(index<0)tables[table].push(row);else tables[table][index]=row;}return{error:null};},
        insert: async batch=>{writes.push({table,kind:'insert',count:batch.length});if(batch.some(row=>tables[table].some(old=>old.id===row.id)))return{error:new Error('duplicate audit')};tables[table].push(...batch);return{error:null};}
      };
    }
  };
  const x=loadCloud(),controller=x.ClipKitCloudFactory.createController({storage:memoryStorage(),createClient:()=>client});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example'});
  const base={projects:[{id:'default',name:'Pilot',recordVersion:1}],platforms:[{id:'website',name:'Website',recordVersion:1}],entries:[],auditEvents:[]};
  await controller.pushLocalSnapshot({migration:true,snapshot:{...base,media:[{id:'media-1',publication:'Example',platform:'Website',prValue:150000,recordVersion:1}]}});
  writes.length=0;
  tables.projects[0]={...tables.projects[0],record_version:4,updated_at:'2026-11-26T00:30:00Z'};
  const first={...base,media:[{id:'media-1',publication:'Example',platform:'Website',prValue:210000,recordVersion:2,updatedAt:'2026-11-26T01:00:00Z'}],auditEvents:[{id:'audit-1',entityType:'media',entityId:'media-1',action:'updated'}]};
  await controller.pushLocalSnapshot({snapshot:first});
  const second={...first,media:[{...first.media[0],prValue:360000,recordVersion:3,updatedAt:'2026-11-26T02:00:00Z'}],auditEvents:[...first.auditEvents,{id:'audit-2',entityType:'media',entityId:'media-1',action:'updated'}]};
  await controller.pushLocalSnapshot({snapshot:second});
  let current=second;
  for(let number=3;number<=10;number++){
    current={...current,media:[{...current.media[0],prValue:360000+number*1000,recordVersion:number+1,updatedAt:`2026-11-26T${String(number).padStart(2,'0')}:00:00Z`}],
      auditEvents:[...current.auditEvents,{id:`audit-${number}`,entityType:'media',entityId:'media-1',action:'updated'}]};
    await controller.pushLocalSnapshot({snapshot:current});
  }
  assert.deepEqual(tables.audit_events.map(row=>row.id),Array.from({length:10},(_,index)=>`audit-${index+1}`));
  assert.equal(tables.publication_rates[0].pr_value,370000);
  assert.equal(writes.filter(write=>write.table==='publication_rates').length,10);
  assert.equal(writes.filter(write=>write.table==='audit_events'&&write.kind==='insert').length,10);
  assert.equal(writes.some(write=>write.table==='projects'),false);
  assert.equal(writes.some(write=>write.table==='publications'),false);
});

test('cloud sync rejects a same-version edit made on another device', async () => {
  const remote = [{id:'default',record_version:2,updated_at:'2026-11-26T02:00:00.000Z'}];
  const mockClient = {
    auth: {
      getSession: async () => ({data:{session:{user:{id:'user-1'}}},error:null}),
      onAuthStateChange: () => ({data:{subscription:{unsubscribe(){}}}})
    },
    rpc: async () => ({data:'11111111-1111-1111-1111-111111111111',error:null}),
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        order() { return this; },
        range: async () => ({data:remote,error:null}),
        in: async () => ({data:remote,error:null}),
        upsert: async () => ({error:null})
      };
    }
  };
  const x = loadCloud();
  const storage = memoryStorage();
  const controller = x.ClipKitCloudFactory.createController({storage,createClient:() => mockClient});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example',workspaceName:'ClipKit Pilot'});
  await assert.rejects(() => controller.pushLocalSnapshot({snapshot:{
    projects:[{id:'default',name:'Pilot',recordVersion:2,updatedAt:'2026-11-26T01:00:00.000Z'}],
    platforms:[],media:[],entries:[],auditEvents:[{id:'project-audit',entityType:'project',entityId:'default',action:'updated'}]
  }}), error => error.code === 'REVISION_CONFLICT');
  assert.equal(controller.getState().conflict.table,'projects');
});

test('remote edits cannot be overwritten by a higher local revision without explicit review', async () => {
  const workspaceId='11111111-1111-1111-1111-111111111111';
  const x=loadCloud();
  const base={projects:[{id:'default',name:'Pilot',recordVersion:1}],platforms:[{id:'website',name:'Website',recordVersion:1}],entries:[],auditEvents:[]};
  const remoteMedia={id:'media-1',publication:'Example',platform:'Website',prValue:300000,recordVersion:3,updatedAt:'2026-11-26T03:00:00Z'};
  const localMedia={...remoteMedia,prValue:400000,recordVersion:4,updatedAt:'2026-11-26T04:00:00Z'};
  const tables=x.ClipKitCloudFactory.buildCloudRows({...base,media:[remoteMedia]},workspaceId);
  const client={
    auth:{getSession:async()=>({data:{session:{user:{id:'owner'}}},error:null}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})},
    rpc:async()=>({data:workspaceId,error:null}),
    from(table){let ids=null;return{
      select(){return this;},eq(){return this;},order(){return this;},in(_field,values){ids=values;return this;},
      then(resolve){return Promise.resolve({data:tables[table].filter(row=>!ids||ids.includes(row.id)),error:null}).then(resolve);},
      range:async(start,end)=>({data:tables[table].slice(start,end+1),error:null}),
      upsert:async batch=>{for(const row of batch){const index=tables[table].findIndex(old=>old.id===row.id);if(index<0)tables[table].push(row);else tables[table][index]=row;}return{error:null};},
      insert:async batch=>{tables[table].push(...batch);return{error:null};}
    };}
  };
  const controller=x.ClipKitCloudFactory.createController({storage:memoryStorage(),createClient:()=>client});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example',migratedAt:'2026-11-26T00:00:00Z'});
  const staleEdit={id:'audit-1',entityType:'media',entityId:'media-1',action:'updated',before:{recordVersion:1},after:{recordVersion:4,updatedAt:localMedia.updatedAt},revision:4};
  await assert.rejects(()=>controller.pushLocalSnapshot({snapshot:{...base,media:[localMedia],auditEvents:[staleEdit]}}),error=>error.code==='REVISION_CONFLICT');
  const resolution={id:'audit-2',entityType:'media',entityId:'media-1',action:'conflict-keep-local',before:{recordVersion:3,updatedAt:remoteMedia.updatedAt},after:localMedia,revision:4};
  await controller.pushLocalSnapshot({snapshot:{...base,media:[localMedia],auditEvents:[staleEdit,resolution]}});
  assert.equal(tables.publication_rates[0].pr_value,400000);
});

test('logout and disabling cloud keep local data when an audit is still pending', async () => {
  let signOuts=0;
  const database={
    request:async value=>value,
    run:async (_store,_mode,work)=>work({objectStore:()=>({getAll:()=>[{id:'local-audit',entityId:'media-1'}]})})
  };
  const client={
    auth:{getSession:async()=>({data:{session:{user:{id:'owner'}}},error:null}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}),signOut:async()=>{signOuts++;return{error:null};}},
    rpc:async()=>({data:'11111111-1111-1111-1111-111111111111',error:null}),
    from:()=>({select(){return this;},eq(){return this;},order(){return this;},range:async()=>({data:[],error:null})})
  };
  const x=loadCloud({ClipKitDB:database});
  const controller=x.ClipKitCloudFactory.createController({storage:memoryStorage(),createClient:()=>client});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example',migratedAt:'2026-11-26T00:00:00Z'});
  await assert.rejects(()=>controller.signOut(),error=>error.code==='PENDING_SYNC');
  await assert.rejects(()=>controller.disable(),error=>error.code==='PENDING_SYNC');
  assert.equal(signOuts,0);
  assert.equal(controller.getState().pendingCount,1);
});

test('a second device detects existing cloud data as the source of truth', async () => {
  const workspaceId = '11111111-1111-1111-1111-111111111111';
  const rows = {
    projects: [{workspace_id:workspaceId,id:'default',name:'Pilot',client_name:'Pilot',settings:{},payload:{},record_version:1,created_at:'2026-11-26T00:00:00.000Z',updated_at:'2026-11-26T00:00:00.000Z'}],
    platforms: [], publications: [], publication_rates: [], news_entries: [], audit_events: []
  };
  const mockClient = {
    auth: {
      getSession: async () => ({data:{session:{user:{id:'user-1'}}},error:null}),
      onAuthStateChange: () => ({data:{subscription:{unsubscribe(){}}}})
    },
    rpc: async () => ({data:workspaceId,error:null}),
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        order() { return this; },
        range: async () => ({data:rows[table],error:null})
      };
    }
  };
  const x = loadCloud();
  const controller = x.ClipKitCloudFactory.createController({storage:memoryStorage(),createClient:() => mockClient});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example',workspaceName:'ClipKit Pilot'});
  const pulled = await controller.pullCloudSnapshot();
  assert.equal(pulled.projects[0].name, 'Pilot');
  assert.ok(controller.getConfig().migratedAt);
});

test('cloud pull reads every page beyond the first 1,000 rates', async () => {
  const workspaceId = '11111111-1111-1111-1111-111111111111';
  const rates = Array.from({length:1285}, (_, index) => ({
    id:`rate-${String(index).padStart(4,'0')}`,workspace_id:workspaceId,
    platform_id:'website',pr_value:150000,payload:{id:`media-${index}`,publication:`Outlet ${index}`,platform:'Website'}
  }));
  const rows = {projects:[],platforms:[],publications:[],publication_rates:rates,news_entries:[],audit_events:[]};
  const pages = [];
  const client = {
    auth:{getSession:async()=>({data:{session:{user:{id:'owner'}}},error:null}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})},
    rpc:async()=>({data:workspaceId,error:null}),
    from(table) {
      return {
        select() {return this;},eq() {return this;},order() {return this;},
        async range(start,end) {pages.push({table,start,end});return{data:rows[table].slice(start,end+1),error:null};}
      };
    }
  };
  const x=loadCloud(),controller=x.ClipKitCloudFactory.createController({storage:memoryStorage(),createClient:()=>client});
  await controller.configure({url:'https://example.supabase.co',publishableKey:'sb_publishable_example'});
  const result=await controller.pullCloudSnapshot();
  assert.equal(result.media.length,1285);
  assert.deepEqual(pages.filter(page=>page.table==='publication_rates').map(page=>page.start),[0,1000]);
});
