const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");

function load(name, deps = {}) {
  const src = fs.readFileSync(path.join(__dirname, "../src", name + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(src, {compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
  }});
  const exports = {};
  new Function("require", "exports", outputText)(id => deps[id] || {}, exports);
  return exports;
}

test("editing text preserves uncached remote photos", async () => {
  const {resolveSubmittedPinPhotos} = load("utils/spaceLock");
  const paths = ["attachments/remote.jpg"];
  const actual = await resolveSubmittedPinPhotos("s", paths, {
    maxPhotos: 5, isSafeRelativePath: () => true, storedFileExists: async () => false
  });
  assert.deepEqual(actual, paths);
});

test("two nodes never address each other's cached demo_scene", () => {
  const {ApiClient} = load("services/apiClient");
  const clients = ["a", "b"].map(nodeId => new ApiClient({nodeId, baseUrl: "http://node", token:""}));
  const id = clients[0].localId("demo_scene");
  assert.equal(clients[0].remoteId(id), "demo_scene");
  assert.throws(() => clients[1].remoteId(id));
  assert.equal(clients[1].owns("demo_scene"), false);
});

test("pin snapshot plus acknowledgement keeps an edit saved during PATCH", async () => {
  const lock = load("utils/spaceLock");
  const api = load("services/apiClient");
  let local = {pins:[{id:"p",title:"v1",photos:[]}],base_pins:[]};
  let log = [{pinId:"p",op:"upsert",rev:1}];
  let dirty = [{spaceId:"s",kind:"pins",rev:2}];
  const db = {
    listPendingSync:async()=>[...dirty], dirtySpaceIds:async()=>new Set(["s"]),
    listPendingAttachments:async()=>[], listPinChanges:async()=>[...log],
    clearPinChanges:async(_,rev)=>{log=log.filter(r=>r.rev>rev)},
    clearDirty:async(_,k,rev)=>{dirty=dirty.filter(r=>r.rev>rev)}
  };
  const sync = load("services/syncService",{
    "react-native":{AppState:{currentState:"active"}}, "../state/store":load("state/store"),
    "../utils/spaceLock":lock, "../storage/database":db, "./apiClient":api,
    "../storage/localVault":{readManifest:async()=>structuredClone(local), updateManifest:async(_,fn)=>local=fn(local)}
  });
  const client = {owns:()=>true,getSpace:async()=>({pins:[],revision:0}),
    patchPins:async(_,args)=>{
      await lock.withSpaceLock("s",async()=>{
        log=[{pinId:"p",op:"upsert",rev:3}]; dirty=[{spaceId:"s",kind:"pins",rev:4}];
        local.pins[0].title="v2";
      });
      return {pins:[args.changes[0].after],revision:1};
    }};
  assert.equal((await sync.pushDirty(client)).pushed,1);
  assert.equal(local.pins[0].title,"v2");
  assert.equal(log.length,1);
  client.getSpace=async()=>{throw new api.ApiError(404,"ERR_BAD_RESPONSE","gateway")};
  assert.equal((await sync.pushDirty(client)).failures.length,1);
  assert.equal(dirty.length,1);
});

test("receipt recovery uses exact upload ID and never looks up a title", async () => {
  const store = load("state/store");
  let removed = 0;
  let receipts = 0;
  const client = {nodeId:"node",uploadStatus:async()=>({status:"completed",received_chunks:[0]}),
    completeUpload:async id=>{receipts++;return {archived:true,upload_id:id,sha256:"test",job_id:"ours",space_id:"space"}}};
  const queue = load("services/uploadQueue", {
    "./apiClient":load("services/apiClient"), "../state/store":store, "../storage/database":{updateUploadTask:async()=>{}},
    "expo-keep-awake":{activateKeepAwakeAsync:async()=>{},deactivateKeepAwake:async()=>{}},
    "expo-file-system":{getInfoAsync:async()=>({exists:true}),deleteAsync:async()=>{removed++}},
    "./nodeService":{getClient:()=>client,isOnline:()=>true,isOnHomeNetwork:()=>true,nodeStore:store.createStore({activeKind:"usb"})}
  });
  const task = {id:"t",nodeId:"node",uploadId:"upl_ours",sha256:"test",totalSize:10,totalChunks:1,chunkSize:10,status:"completing"};
  queue.uploadStore.set({tasks:[task,{...task,id:"other",nodeId:"other"}]});
  await queue.pump();
  assert.equal(receipts,1);
  assert.equal(removed,1);
  assert.equal(queue.uploadStore.get().tasks[0].jobId,"ours");
  assert.equal(queue.uploadStore.get().tasks[1].status,"completing");
  client.completeUpload=async()=>({archived:false});
  queue.uploadStore.set({tasks:[task]});
  await queue.pump();
  assert.equal(removed,1);
});

test("portable archives omit raw video, precise location, node prefix and sync base", () => {
  const {shareManifest} = load("services/shareSpace");
  const m = shareManifest({id:"a~demo",base_pins:[{title:"old"}],assets:{raw_video:"raw/test.mp4"},location:{name:"A",lat:1,lng:2}});
  assert.equal(m.id,"demo");
  assert.equal(m.assets.raw_video,null);
  assert.equal(m.base_pins,undefined);
  assert.equal(m.location.lat,null);
});

test("disk pressure during format change keeps previous offline scene", async () => {
  const fs = {getFreeDiskStorageAsync:async()=>1, deleteAsync:async()=>{throw Error("old model removed")}};
  const base={id:"s",model_version:"v1",assets:{splat:"scene.ply"},pins:[],reconstruction:{created_at:"a"}};
  const sync=load("services/syncService",{
    "react-native":{AppState:{currentState:"active"}}, "../state/store":load("state/store"),
    "./apiClient":load("services/apiClient"),"expo-file-system":fs,
    "../storage/localVault":{readManifest:async()=>base,toManifest:x=>x,ensureDir:async()=>{},spaceDir:()=>"",spaceFileUri:(_,p)=>p,
      isSafeRelativePath:()=>true,fileExists:async p=>p==="scene.ply"}
  });
  sync.syncStore.set({deferredSplatBytes:{s:80000}});
  await assert.rejects(sync.downloadSpace({getSpace:async()=>({...base,model_version:"v2",assets:{splat:"scene.spz"},urls:{splat:"s"}})},
    "s",{splat:"always"}), /存储空间不足/);
});

test("ZIP round trip includes all referenced files without capture or private sync data", async () => {
  const z = require("fflate");
  const source = {id:"a~desk",title:"书桌",base_pins:[],revision:4,pins:[{photos:["attachments/p.jpg"]}],
    assets:{splat:"versions/v1/scene.spz",cover:"cover.jpg",ambient_audio:"ambient.m4a",raw_video:"raw/test.mp4"}};
  const chunks=[];
  const bytes=Buffer.alloc(530000, 42);
  let shared;
  class File {
    constructor(uri){this.uri=uri}
    create(){}
    open(){let off=0; return {writeBytes:b=>chunks.push(Buffer.from(b)), readBytes:n=>{let pos=off;off+=n;return bytes.slice(pos,off)},close(){}}}
  }
  const service=load("services/shareSpace",{
    fflate:z,"expo-file-system":{cacheDirectory:"memory://", readDirectoryAsync:async()=>[],getFreeDiskStorageAsync:async()=>1e9},
    "expo-file-system/next":{File}, "expo-sharing":{shareAsync:async()=>shared=z.unzipSync(Buffer.concat(chunks))},
    "../utils/spaceLock":load("utils/spaceLock"),"../storage/localVault":{readManifest:async()=>source,spaceFileUri:(_,p)=>p,fileSize:async()=>bytes.length}
  });
  await service.shareSpace("a~desk");
  assert.deepEqual(Object.keys(shared).sort(), ["desk/ambient.m4a","desk/attachments/p.jpg","desk/cover.jpg","desk/manifest.json","desk/versions/v1/scene.spz"]);
  assert.equal(JSON.parse(z.strFromU8(shared["desk/manifest.json"])).title,source.title);
  assert.deepEqual(Buffer.from(shared["desk/versions/v1/scene.spz"]),bytes);
});

test("camera crash recovery isolates unknown files and never auto-uploads them", async () => {
  let inserted;
  const store=load("state/store");
  const queue=load("services/uploadQueue",{
    "../state/store":store,"../utils/format":load("utils/format"),"../types/contracts":load("types/contracts"),
    "@react-native-community/netinfo":{default:{addEventListener(){}}},
    "../storage/database":{listUploadTasks:async()=>[],insertUploadTask:async t=>{inserted=t}},
    "expo-file-system":{documentDirectory:"file:///test/",readDirectoryAsync:async()=>["orphan.mp4","orphan.mp4.part"],getInfoAsync:async uri=>({exists:true,isDirectory:uri.endsWith("/"),size:4096})},
    "./nodeService":{prefsStore:store.createStore({}),onNodeOnline(){},onNodeUnpair(){},onNodeHealthy(){}}
  });
  await queue.initUploadQueue();
  assert.equal(inserted.id,"orphan");
  assert.equal(inserted.status,"paused");
  assert.equal(inserted.nodeId,null);
});

test("v4 migration and upload binding survive SQLite reopen", {skip:Number(process.versions.node.split(".")[0]) < 22}, async () => {
  const {DatabaseSync} = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const shim = {execAsync:async sql=>db.exec(sql), getFirstAsync:async(sql,...args)=>db.prepare(sql).get(...args),
    getAllAsync:async(sql,...args)=>db.prepare(sql).all(...args),runAsync:async(sql,...args)=>db.prepare(sql).run(...args.flat()),
    withExclusiveTransactionAsync:async fn=>{db.exec("BEGIN");try{await fn(shim);db.exec("COMMIT")}catch(e){db.exec("ROLLBACK");throw e}}};
  const open=()=>load("storage/database",{"expo-sqlite":{openDatabaseAsync:async()=>shim}});
  try {
    const a=open();
    await a.getDb();
    await a.insertUploadTask({id:"one",nodeId:"our-node",fileUri:"file:///take",filename:"test.mp4",totalSize:4096,chunkSize:1024,sha256:null,
      title:"test",capturedAt:"2026-12-24",location:null,extractAudio:false,preset:"balanced",engine:"brush",durationSec:10,
      uploadId:null,totalChunks:4,receivedChunks:[],hashedBytes:0,sha256State:null,sha256Chunks:0,status:"paused",jobId:null,spaceId:null,
      error:null,createdAt:"2026-12-24",updatedAt:"2026-12-24"});
    const b=open();
    assert.equal((await b.listUploadTasks())[0].nodeId,"our-node");
    await b.recordPinChange("a~s","p","upsert");
    await b.markDirty("a~s","pins");
    await b.recordPinChange("b~s","p","delete");
    await b.markDirty("b~s","pins");
    await b.clearAllForSpace("a~s");
    assert.equal((await b.listPendingSync())[0].spaceId,"b~s");
  }finally{db.close()}
});
