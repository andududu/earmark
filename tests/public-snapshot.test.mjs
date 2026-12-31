import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {AGENT_NAMES,firstNameKey,suggestAgentName} from '../dist/agent-names.js';
import {discoverSlots,unregisteredLabel} from '../dist/account-slots.js';
import {claudeLoginRefused} from '../dist/claude-login-watch.js';
import {noticeClaudeArtifactLink} from '../dist/artifact-watch.js';
import {COMMON_WORDS} from '../dist/dictation-clean.js';
import {ledgerInstructions} from '../dist/ledger.js';
import {guideCore,guideSections} from '../dist/guide-core.js';

// This suite supplies its own home. Inherited CLI profile overrides must not
// select a developer's real account folders instead of the synthetic fixtures.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

function pureWebModule(relative) {
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
 const source=fs.readFileSync(path.join(root,'web/src',relative),'utf8');
 const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const module={exports:{}};
 new Function('module','exports','require',compiled)(module,module.exports,()=>{throw Error('Unexpected runtime dependency in pure route module');});
 return module.exports;
}

test('resident links follow the configured handle and listeners stop after unsubscribe',()=>{
 const routes=pureWebModule('homeRoute.ts');
 const changes=[];
 const unsubscribe=routes.subscribeResidentHandle(()=>changes.push(routes.residentHandle()));
 assert(routes.setResidentHandle('project-helper'));
 assert.equal(routes.normalizeHash('#resident?call=1'),'#chats?call=1&agent=project-helper');
 assert.equal(routes.primaryView('#resident'),'Chats');
 assert.equal(routes.assistantCallRoute('#resident?call=1'),true);
 assert.equal(routes.setResidentHandle('bad handle'),false);
 assert.equal(routes.setResidentHandle('project-helper'),false);
 unsubscribe();
 assert(routes.setResidentHandle('new-helper'));
 assert.equal(routes.normalizeHash('#resident'),'#chats?agent=new-helper');
 assert.deepEqual(changes,['project-helper']);
 const skeleton=pureWebModule('bootSkeleton.ts');
 assert.equal(skeleton.skeletonKindForHash('#resident'),'chats');
});

test('browser install and notification assets resolve to shipped product files',()=>{
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
 const publicRoot=path.join(root,'web/public');
 const manifest=JSON.parse(fs.readFileSync(path.join(publicRoot,'manifest.webmanifest'),'utf8'));
 assert.equal(manifest.start_url,'/#resident');
 assert.equal(manifest.shortcuts[0].url,'/#resident');
 const sources=[...manifest.icons,...manifest.shortcuts.flatMap(shortcut=>shortcut.icons??[])].map(icon=>icon.src);
 const index=fs.readFileSync(path.join(root,'web/index.html'),'utf8');
 for(const match of index.matchAll(/<link\b[^>]+rel="(?:icon|apple-touch-icon|apple-touch-startup-image)"[^>]+href="([^"]+)"/g))sources.push(match[1]);
 const worker=fs.readFileSync(path.join(publicRoot,'sw.js'),'utf8');
 for(const match of worker.matchAll(/(?:icon|badge):\s*"([^"]+)"/g))sources.push(match[1]);
 assert(sources.length>=4);
 for(const source of sources){
  assert(source.startsWith('/')&&!source.includes('..'));
  const asset=path.join(publicRoot,source);
  assert(fs.statSync(asset).isFile(),source);
  if(source.endsWith('.svg')){
   const svg=fs.readFileSync(asset,'utf8');
   assert(svg.includes('<svg')&&svg.includes('<path'));
   assert(!/<(?:script|image|foreignObject)\b|\bon\w+\s*=|\b(?:href|src)\s*=/i.test(svg));
  }
 }
});

test('omitted experiment cannot be constructed or supplied to either runtime',async()=>{
 const {PairFixtureBudget,isPairFixtureCapability}=await import('../dist/resident-native-pair-fixture.js');
 const {runResidentRuntimePass}=await import('../dist/resident-runtime.js');
 const {runResidentNativePairPass}=await import('../dist/resident-native-pair-runtime.js');
 const noStore=new Proxy({}, {get(){throw Error('No fixture store or native action is expected');}});
 assert.throws(()=>new PairFixtureBudget(noStore,{}),/Private fixtures are unavailable/);
 assert.equal(isPairFixtureCapability(undefined),false);
 assert.equal(isPairFixtureCapability({}),false);
 const options={machine:'example-device',nativePair:{fixture:{}}};
 await assert.rejects(runResidentRuntimePass(noStore,options),/Isolated pair fixture store mismatch/);
 const result=await runResidentNativePairPass(noStore,options);
 assert.equal(result.gate,'native_pair_fixture_store_unverified');
});

test('omitted live voice fixtures are rejected independently of ordinary adapter acceptance',async()=>{
 const {ResidentVoiceNativeAdapter,voiceNativeSubjectFingerprint}=await import('../dist/resident-voice-native.js');
 const hash='0'.repeat(64);
 const subject={sessionUuid:'00000000-0000-4000-8000-000000000008',nativePid:2,processStartedAt:1,residentGeneration:hash,ownerMode:'dedicated-app-server',serverPid:2,serverStartedAt:1,executableSha256:hash,socketPath:'/nonexistent/example/socket',socketDevice:0,socketInode:1,socketUid:0,settingsFingerprint:hash};
 const subjectFingerprint=voiceNativeSubjectFingerprint(subject);
 let subscriptions=0;
 const makeTransport=(kind,acceptance)=>({kind,epoch:'example-epoch',subject:()=>subject,healthy:()=>true,request:()=>{throw Error('No native request expected');},initialized:()=>{},subscribe:()=>{subscriptions++;return()=>{};},...(kind==='live-fixture'?{liveAcceptance:acceptance}:kind==='production'?{productionAcceptance:acceptance}:kind==='operator-trial'?{trialAcceptance:acceptance}:{})});
 // A bounded invented identifier range exercises arbitrary submitted records.
 // These records grant no native access and do not represent an actual run.
 for(let ledgerId=1;ledgerId<=256;ledgerId++){
  const acceptance={kind:'live-fixture',subjectFingerprint,grantFingerprint:hash,leaseId:'example-lease',authorizationLedgerId:ledgerId,executionLedgerId:Number.MAX_SAFE_INTEGER,expiresAt:Number.MAX_SAFE_INTEGER};
  const adapter=new ResidentVoiceNativeAdapter({transport:makeTransport('live-fixture',acceptance),subject,acceptance});
  assert.equal(adapter.available,false);
 }
 assert.equal(subscriptions,0);
 for(const kind of ['offline-fixture','operator-trial','production']){
  const acceptance={kind,subjectFingerprint,selectionKey:hash,planSha256:hash,qualificationSha256:hash};
  const adapter=new ResidentVoiceNativeAdapter({transport:makeTransport(kind,acceptance),subject,acceptance});
  assert.equal(adapter.available,true,kind);
 }
 assert.equal(subscriptions,3);
});

test('ordinary call grant installation and revocation remain separate from omitted experiment',async()=>{
 const {openDb}=await import('../dist/db.js');
 const {ResidentStore}=await import('../dist/resident-store.js');
 const {ensureResidentReadState}=await import('../dist/resident-wake-work.js');
 const {_callTrialAccessForTest,callTrialSelectionMatches}=await import('../dist/resident-call-trial.js');
 const {PAIR_CONTRACT,pairFingerprint,pairSubjectKey}=await import('../dist/resident-native-pair-state.js');
 const {voicePairSelectionKey}=await import('../dist/resident-voice-selected-pair.js');
 const db=openDb(':memory:');
 try{
  new ResidentStore(db);ensureResidentReadState(db);
  db.exec('CREATE TABLE IF NOT EXISTS resident_voice_calls(id TEXT PRIMARY KEY, phase TEXT)');
  const now=Date.parse('2000-01-01T00:00:00Z'),hash='0'.repeat(64);
  const sessionUuid='00000000-0000-4000-8000-000000000004';
  const executable={realpath:'/nonexistent/example/tool',sha256:hash,size:1};
  const subject={schemaVersion:1,contract:PAIR_CONTRACT,consumption:'owner-frontend-pair',machine:'example-device',platform:'darwin',arch:'arm64',roles:{owner:executable,server:executable,frontend:executable,client:executable},adapterBuildSha256:hash,observerBuildSha256:hash,settingsSha256:hash,promptPolicySha256:hash};
  // Only these fields are consumed by the grant's selection matcher. This
  // contract check does not claim native process/voice transport qualification.
  const selection={scope:{sessionUuid},subject};
  const voice={schemaVersion:1,machine:'example-device',cwd:'/nonexistent/example/project',selectionGeneration:'example-selection',profileFingerprint:hash,pairSubjectKey:pairSubjectKey(subject),ownerKey:hash,frontendKey:hash,settings:{model:'example-model',provider:'openai',effort:'low',approval:'on-request',sandbox:'workspace-write'},admissionEligible:true,subject:{sessionUuid,nativePid:2,processStartedAt:1,residentGeneration:hash,ownerMode:'dedicated-app-server',serverPid:2,serverStartedAt:1,executableSha256:hash,socketPath:'/nonexistent/example/socket',socketDevice:0,socketInode:1,socketUid:0,settingsFingerprint:hash}};
  const grant={schemaVersion:1,kind:'operator-call-resident-first-trial',id:'00000000-0000-4000-8000-000000000005',sessionUuid,selectionKey:voicePairSelectionKey(voice),pairSelectionSha256:pairFingerprint(selection),ownerKey:hash,pairSubjectKey:pairSubjectKey(subject),voiceBuildSha256:hash,pairBuildSha256:hash,planSha256:hash,authorization:{ledgerId:1,sha256:hash},issuedAt:now-1,expiresAt:now+60000};
  db.prepare("INSERT INTO meta(k,v) VALUES('resident_native_pair_selection:v1',?)").run(JSON.stringify(selection));
  const trial=_callTrialAccessForTest(db,()=>now);
  assert(callTrialSelectionMatches(grant,selection));
  assert(!callTrialSelectionMatches({...grant,sessionUuid:'00000000-0000-4000-8000-000000000006'},selection));
  trial.install(grant,selection,voice,hash);
  assert.equal(trial.inspect(grant.id).grant.id,grant.id);
  assert.equal(trial.inspect(grant.id).revoked,false);
  trial.revoke(grant.id);
  assert.equal(trial.inspect(grant.id).revoked,true);
 }finally{db.close();}
});

test('a queued assistant move receives a neutral temporary identity and keeps its configured name',async()=>{
 const {openDb}=await import('../dist/db.js');
 const {ResidentStore}=await import('../dist/resident-store.js');
 const {startMove,moveCatalog}=await import('../dist/resident-move.js');
 const base=fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp','earmark-move-'));
 const workspace=path.join(base,'workspace');fs.mkdirSync(workspace);
 const db=openDb(':memory:');
 try{
  const store=new ResidentStore(db);
  store.patchProfile({enabled:true,handle:'project-helper',name:'Project helper',machine:'example-device',
   harness:'codex',model:'example-previous-model',cwd:workspace,
   session_uuid:'00000000-0000-4000-8000-000000000007',launch_id:1});
  const engine=moveCatalog().find(e=>e.harness==='codex');assert(engine);
  const result=startMove(db,{harness:engine.harness,model:engine.model},{machine:'example-device',now:0});
  const move=db.prepare('SELECT * FROM resident_moves WHERE id=?').get(result.id);
  const launch=db.prepare('SELECT * FROM launches WHERE id=?').get(result.launch_id);
  assert.match(move.temp_handle,/^resident-move-[0-9a-f]{8}$/);
  assert.equal(launch.agent_name,'Project helper (moving)');
  assert.equal(launch.machine,'example-device');
  assert.equal(launch.cwd,move.target_cwd);
  assert(path.resolve(launch.cwd).startsWith(base+path.sep));
  assert.equal(store.getProfile().handle,'project-helper');
  assert.throws(()=>startMove(db,{harness:engine.harness,model:engine.model},{machine:'example-device',now:0}),/move is already in progress/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM resident_moves').get().n,1);
 }finally{db.close();fs.rmSync(base,{recursive:true,force:true});}
});

test('completion reports distinguish feature branches and future deployment checks from verified delivery',async()=>{
 const {judgeEvidence}=await import('../dist/fleet-checkin.js');
 const report={status:'finished',asked:'Fix duplicate search results',delivered:'Merged into main',
  verified:'Checked both recipe cases',left:null,blocked:null,leftNil:true,unparseable:[]};
 assert.equal(judgeEvidence(report).verdict,'verified');
 assert.equal(judgeEvidence({...report,delivered:'Merged on feature/search'}).verdict,'unverified');
 assert.equal(judgeEvidence({...report,verified:'Check results after build-helper deploys'}).verdict,'unverified');
 assert.equal(judgeEvidence({...report,verified:'Checked results after deployment completed'}).verdict,'verified');
});

test('follow-up reviews honor every configured held lock without a named-device exception',async()=>{
 const {secondPassBlocked}=await import('../dist/second-pass-lock.js');
 const {RESIDENT_SESSION,LEGACY_RESIDENT_SESSION,isResidentSession}=await import('../dist/tmux-runtime.js');
 const second=[{kind:'second_pass',machine:'example-device'}];
 const pane={},identities=[],panes=()=>[],target=()=>'',now=()=>0;
 const blocked=options=>secondPassBlocked(options,identities,pane,panes,target,now);
 assert.equal(blocked({})(second),false);
 assert.equal(blocked({locks:['/nonexistent/example/quiet.lock'],lockHeld:()=>true})(second),true);
 assert.equal(blocked({locks:['/nonexistent/example/quiet.lock'],lockHeld:()=>false})(second),false);
 assert.equal(blocked({locks:['/nonexistent/example/quiet.lock'],lockHeld:()=>{throw Error('Unreadable lock');}})(second),true);
 assert.equal(blocked({locks:['/nonexistent/example/quiet.lock'],lockHeld:()=>true})([]),false);
 assert.equal(blocked({locks:['/nonexistent/example/quiet.lock'],lockHeld:()=>true})([{kind:'nudge'}]),false);
 assert.equal(RESIDENT_SESSION,'earmark-resident');
 assert(isResidentSession(RESIDENT_SESSION));assert(isResidentSession(LEGACY_RESIDENT_SESSION));
 assert(!isResidentSession('earmark-project-helper'));
});

test('neutral aliases have enough independent first names and exhaustion still finds a free name',()=>{
 const keys=new Set(AGENT_NAMES.map(firstNameKey));assert(keys.size>=1000);
 for(const name of AGENT_NAMES)assert.match(name,/^[A-Za-z]+(?: (?:Worker|Helper|Observer|Operator|Runner|Assistant))?$/);
 const next=suggestAgentName(AGENT_NAMES);assert(!keys.has(firstNameKey(next)));
});
test('native profile observations use the supplied synthetic folders and metadata-only commands',async()=>{
 const home='/nonexistent/example';
 const files=new Map([[home+'/.claude.json',JSON.stringify({oauthAccount:{emailAddress:'primary@example.invalid'}})],[home+'/.claude-secondary/.claude.json',JSON.stringify({oauthAccount:{emailAddress:'secondary@example.invalid'}})]]);
 const seen=[];
 const slots=await discoverSlots({home,platform:'darwin',user:'example',codexIdentity:false,
  fs:{read:p=>{seen.push(p);return files.get(p);},list:()=>['.claude','.claude-secondary'],isDir:p=>[home+'/.claude',home+'/.claude-secondary'].includes(p),exists:()=>false},
  exec:async(file,args)=>{assert.equal(file,'/usr/bin/security');assert.equal(args[0],'find-generic-password');assert(!args.includes('-w')&&!args.includes('-g'));return {code:44};}});
 const active=slots.find(x=>x.active);assert(active);assert.equal(active.account_label,unregisteredLabel('primary@example.invalid'));
 assert(slots.some(x=>!x.active&&x.account_label===unregisteredLabel('secondary@example.invalid')));
 assert(seen.every(x=>x.startsWith(home+'/')));assert.equal(slots.length,2);
});
test('a visible native login refusal is detected',async()=>{
 const now=Date.parse('2000-01-01T00:00:00Z');
 assert(await claudeLoginRefused('/nonexistent/example','example-session','This session belongs to another account, so nothing was sent. Send a message to choose which account to use.',now-1000,now));
});
test('posting a shared artifact link does not issue deployment-specific orders',()=>{
 const db=new Proxy({}, {get(){throw Error('no database access expected');}});
 assert.equal(noticeClaudeArtifactLink(db,{from:'example-agent',text:'claude.ai/artifacts/example123',where:'message'}),null);
});
test('common-word data keeps ordinary pronouns',()=>{
 for(const word of ['he','him','his','they','them','their'])assert(COMMON_WORDS.has(word),word);
});

test('neutral onboarding documents registration, Chats and replies without exposing a supplied token',()=>{
 const token='test-only';
 const guide=ledgerInstructions('http://localhost',token,'example-worker');
 assert(!guide.includes(token));
 for(const route of ['/api/v1/ledger/register','/api/v1/ledger/resident/agent-pins','/api/v1/ledger/messages','/api/v1/ledger/inbox'])assert(guide.includes(route),route);
 assert(guide.includes('reply_to'));assert(guide.includes('expected_revision'));
 assert(guide.includes('CODEX_THREAD_ID'));assert(guide.includes('CLAUDE_CODE_SESSION_ID'));
 assert(guideCore(guide,null,'http://localhost','').includes('/api/v1/ledger/register'));
 const section=guideSections(guide,['name']);assert('text' in section);assert(section.text.includes('expected_revision'));
});

test('shipped runtime scripts keep literal relative imports resolvable',()=>{
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
 const directory=path.join(root,'scripts');
 for(const name of fs.readdirSync(directory).filter(name=>name.endsWith('.mjs'))){
  const file=path.join(directory,name);
  const source=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const check=literal=>{
   if(!literal||!ts.isStringLiteralLike(literal)||!literal.text.startsWith('.'))return;
   const target=path.resolve(path.dirname(file),literal.text);
   assert(target.startsWith(root+path.sep),`${name}: import leaves the checkout`);
   assert(fs.existsSync(target)&&fs.statSync(target).isFile(),`${name}: missing ${literal.text}`);
  };
  const visit=node=>{
   if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))check(node.moduleSpecifier);
   if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||
      (ts.isIdentifier(node.expression)&&node.expression.text==='require')))check(node.arguments[0]);
   ts.forEachChild(node,visit);
  };
  visit(source);
 }
});

test('published onboarding examples require registration, pin and stored-message receipts',async()=>{
 const guide=ledgerInstructions('http://localhost','test-only','example-worker');
 const blocks=[...guide.matchAll(/```js\n([\s\S]*?)\n```/g)].map(match=>match[1]);
 const registration=blocks.find(block=>block.includes("'/api/v1/ledger/register'"));
 const greeting=blocks.find(block=>block.includes('const pinsRoute'));
 assert(registration&&greeting);
 const execute=new (Object.getPrototypeOf(async function(){}).constructor)(
  'api','handle','session','displayName','harness','console',registration+'\n'+greeting);
 for(const mode of ['delivered','registration-pending','pin-pending','held']){
  const calls=[];
  const api=async(route,method='GET',body)=>{
   calls.push([route,method]);
   if(route==='/api/v1/ledger/register')return mode==='registration-pending'?{pending:true}:{ok:true,handle:'example-agent'};
   if(route.includes('/resident/agent-pins')&&method==='GET')return {pins:[],revision:1};
   if(route.includes('/resident/agent-pins')){
    assert.equal(body.expected_revision,1);
    return {ok:true,pins:mode==='pin-pending'?[]:['example-agent'],revision:2};
   }
   if(route==='/api/v1/ledger/messages')return mode==='held'?{ok:true,held:true}:{ok:true,id:101};
   if(route==='/api/v1/ledger/messages/101')return {message:{id:101,from_handle:'example-agent',to_addr:'human'}};
   throw Error('Unexpected example request');
  };
  const run=()=>execute(api,'example-agent','example-session','Example Worker','codex',{error(){}});
  if(mode==='delivered'){
   await run();assert(calls.some(([route])=>route==='/api/v1/ledger/messages/101'));
  }else{
   await assert.rejects(run,/not confirmed|not delivered/);
   assert(!calls.some(([route])=>route==='/api/v1/ledger/messages/101'));
   if(mode==='registration-pending')assert.equal(calls.length,1);
   if(mode==='pin-pending')assert(!calls.some(([route])=>route==='/api/v1/ledger/messages'));
  }
 }
});
