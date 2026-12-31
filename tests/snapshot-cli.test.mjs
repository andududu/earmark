// Snapshot CLI checks use a disposable HOME and a doubled runtime. They never
// start a hub, native coding tool, installer, updater or service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'earmark-snapshot-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), dist = path.join(root, 'dist');
  fs.mkdirSync(home); fs.mkdirSync(dist);
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
  fs.copyFileSync(new URL('../dist/cli.js', import.meta.url), path.join(dist, 'cli.js'));
  fs.writeFileSync(path.join(dist, 'cli-runtime.js'), 'console.log("RUNTIME IMPORTED"); export function runCommand(){console.log(JSON.stringify(process.argv.slice(2)));process.exitCode=73;}');
  const env = { HOME: home, TMPDIR: root, PATH: '/usr/bin:/bin' };
  const before = () => [home, ...fs.readdirSync(home, { recursive: true }).sort().map(n => path.join(home, n))]
    .map(p => { const s = fs.statSync(p); return [p, s.mode, s.mtimeMs, s.isFile() ? fs.readFileSync(p).toString('hex') : null]; });
  const run = (args, status, expected) => {
    const snapshot = before();
    const r = spawnSync(process.execPath, ['dist/cli.js', ...args], { cwd: root, env, encoding: 'utf8' });
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, expected);
    assert.deepEqual(before(), snapshot, 'CLI must preserve the disposable home');
    if (status !== 73) assert.doesNotMatch(r.stdout + r.stderr, /RUNTIME IMPORTED/);
    return r;
  };
  return { root, home, run };
}

test('snapshot help, version and unavailable commands do not import or alter an installation', t => {
  const { root, home, run } = fixture(t);
  for (const populated of [false, true]) {
    if (populated) {
      const state = path.join(home, '.earmark'); fs.mkdirSync(state);
      for (const [name, data] of [['repo-path', '/example/keep-this-install'], ['config.json', '{}'], ['earmark.db', 'synthetic database']])
        fs.writeFileSync(path.join(state, name), data);
    }
    for (const args of [[], ['help'], ['--help'], ['start', '--help'], ['ledger', 'install', '-h']]) {
      const result = run(args, 0, /usage:/);
      assert.doesNotMatch(result.stdout, /^  earmark (?:update|menubar|meeting|dictate)\b/m);
      assert.doesNotMatch(result.stdout, /Using the vault/);
      assert.match(result.stdout, /earmark wiki init/);
      assert.match(result.stdout, /docs\/privacy\.md#credentials-and-the-vault/);
    }
    for (const args of [['version'], ['-v'], ['--version'], ['start', '--version']]) run(args, 0, /\S/);
    for (const args of [['new', '--help'], ['new', 'codex', '-h'], ['help', 'new']]) {
      const result = run(args, 0, /usage: earmark new/);
      assert.match(result.stdout, /Fresh installations keep approval prompts enabled\./);
      assert.doesNotMatch(result.stdout, /Both bypass permissions|working preview bypasses native approval prompts/);
    }
    run(['attach', '--help'], 0, /usage: earmark attach/);
    run(['setup', '--help'], 0, /earmark setup/);
    for (const cmd of ['update', 'menubar', 'meeting', 'dictate'])
      for (const option of ['--help', '--from-hub', 'install', 'remove', 'status']) run([cmd, option], 1, /unavailable in this source snapshot/);
    run(['unknown-command'], 1, /unknown command/);
    for (const args of [['start', '--agent'], ['new', 'codex'], ['ask', 'example topic'], ['new', '--', '--help'],
      ['setup', '--port', '4848'], ['setup', '--stop'], ['setup', '--undo-integration'], ['setup', '--no-integration'], ['wiki', 'init']]) {
      const r = run(args, 73, /RUNTIME IMPORTED/);
      assert.ok(r.stdout.includes(JSON.stringify(args)), 'supported arguments reach the doubled runtime unchanged');
    }
  }
  run(['doctor'], 1, /Missing/);
  fs.mkdirSync(path.join(root, 'web/dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web/dist/index.html'), '<!doctype html>');
  for (const cmd of ['doctor', 'status']) run([cmd], 0, /Snapshot build files only/);
});

test('snapshot worker update entry points refuse without reading installation inputs', t => {
  const { root, home } = fixture(t);
  const hub = new URL('../dist/hub-update.js', import.meta.url).href;
  const auto = new URL('../dist/auto-update.js', import.meta.url).href;
  const script = `import assert from 'node:assert/strict';
    import {hubUpdateStatus,startHubUpdate} from ${JSON.stringify(hub)};
    import {runAutoUpdatePass} from ${JSON.stringify(auto)};
    const unavailable=new Proxy({}, {get(){throw Error('Installation input was read');}});
    assert.equal(hubUpdateStatus(),null);
    assert.throws(()=>startHubUpdate(unavailable,unavailable),/unavailable in this source snapshot/);
    assert.deepEqual(await runAutoUpdatePass(unavailable,unavailable,unavailable),{holdJobs:false,restart:false});`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, env: { HOME: home, TMPDIR: root, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('snapshot deployment watch refuses before reads, subprocesses or timers', async t => {
  const {readDeployPreview,runDeployWatchPass,scheduleDeployWatch}=await import('../dist/deploy-watch.js');
  const unreadable=new Proxy({}, {get(){throw Error('Database input was read');}});
  let reads=0;
  await assert.rejects(()=>readDeployPreview('/example/absent-checkout'),/unavailable in this source snapshot/);
  assert.equal(await runDeployWatchPass(unreadable,{enabled:false,read:async()=>{reads++;throw Error('read called');}}),null);
  await assert.rejects(()=>runDeployWatchPass(unreadable,{enabled:true,read:async()=>{reads++;throw Error('read called');}}),/unavailable in this source snapshot/);
  assert.doesNotThrow(()=>scheduleDeployWatch(unreadable,{enabled:false,cwd:'/example/absent-checkout'}));
  assert.throws(()=>scheduleDeployWatch(unreadable,{enabled:true,cwd:'/example/absent-checkout'}),/unavailable in this source snapshot/);
  assert.equal(reads,0);
});

test('only matching explicit setup creates a private checkout record and existing records stay intact', async t => {
  const {recordSetupCheckout}=await import('../dist/snapshot-setup-checkout.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'earmark-checkout-record-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const state=path.join(root,'setup.json'),marker=path.join(root,'repo-path'),checkout='/example/source';
  const record=(run='example-run',command='start',port=4848)=>recordSetupCheckout(root,checkout,port,run,command);
  assert.equal(record(),false);assert(!fs.existsSync(marker));
  fs.writeFileSync(state,JSON.stringify({run:'example-run',port:4848}));
  assert.equal(recordSetupCheckout(root,checkout,4848,undefined,'start'),false);
  assert.equal(record(undefined,'new'),false);assert.equal(record('other-run'),false);
  assert.equal(record('example-run','start',4849),false);assert(!fs.existsSync(marker));
  assert.equal(record(),true);assert.equal(fs.readFileSync(marker,'utf8'),checkout);
  assert.equal(fs.statSync(marker).mode&0o777,0o600);
  const before=fs.statSync(marker);assert.equal(record(),true);
  assert.equal(fs.statSync(marker).ino,before.ino);assert.equal(fs.statSync(marker).mtimeMs,before.mtimeMs);
  fs.writeFileSync(marker,'/example/existing-install');
  assert.throws(()=>record(),/left unchanged/);assert.equal(fs.readFileSync(marker,'utf8'),'/example/existing-install');
  fs.rmSync(marker);const target=path.join(root,'preserve-this');fs.writeFileSync(target,'untouched');
  fs.symlinkSync(target,marker);assert.throws(()=>record(),/left unchanged/);
  assert.equal(fs.readFileSync(target,'utf8'),'untouched');assert.equal(fs.readlinkSync(marker),target);
  fs.rmSync(marker);fs.mkdirSync(marker);assert.throws(()=>record(),/left unchanged/);assert(fs.statSync(marker).isDirectory());
});
