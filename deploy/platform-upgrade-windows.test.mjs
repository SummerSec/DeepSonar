import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createHash, randomBytes} from 'node:crypto';
import {windowsUpgradeOperation, windowsUpgradeWriteStream, withWindowsUpgradeLock, assertWindowsPrivateFile} from './platform-upgrade-windows.mjs';

test('Windows bridge keeps paths and private bytes on stdin and suppresses native diagnostics', () => {
  let captured;
  const run = (exe,args,options) => {captured={exe,args,options};return {status:0,stdout:'{"ok":true}'};};
  windowsUpgradeOperation({action:'write',path:'C:\\private\\identity.json',contents_base64:'secret-bytes'}, {run});
  assert.equal(captured.args.includes('secret-bytes'),false);
  assert.equal(JSON.parse(captured.options.input).contents_base64,'secret-bytes');
  assert.throws(() => windowsUpgradeOperation({action:'read'}, {run:()=>({status:1,stdout:'secret-content',stderr:'secret-path'})}), error => !error.message.includes('secret-content') && !error.message.includes('secret-path'));
});
test('transferred lock survives helper completion and release is attempted once after callback failure', async () => {
  const calls=[];
  const operation=request=>{calls.push(request);if(request.action==='acquire')return {handle:'120',owner_creation:'123456'};return {ok:true};};
  await assert.rejects(withWindowsUpgradeLock('C:\\deployment\\.upgrade\\lock',async()=>{throw new Error('actor failed');},{operation,ownerPid:42}),/actor failed/);
  assert.deepEqual(calls.map(x=>x.action),['directory','acquire','release']);
  assert.deepEqual(calls[2],{action:'release',owner_pid:42,handle:'120',owner_creation:'123456'});
});
test('private I/O borrows the owner lease, and escaped callbacks cannot reuse a released handle', async () => {
  let late, observed;
  const operation=request=>request.action==='acquire'?{handle:'120',owner_creation:'123456'}:{ok:true};
  await withWindowsUpgradeLock('C:\\deployment\\lock',async()=>{
    const run=(_exe,_args,options)=>{observed=JSON.parse(options.input);return {status:0,stdout:'{"ok":true}'};};
    windowsUpgradeOperation({action:'write',path:'private',contents_base64:'secret'},{run});
    late = new Promise(resolve=>setTimeout(()=>{
      assert.throws(()=>windowsUpgradeOperation({action:'write'},{run}),/scope already closed/);resolve();
    },10));
  },{operation,ownerPid:42});
  assert.equal(observed.lock_lease.owner_pid,42);assert.equal(observed.lock_lease.handle,'120');
  await late;
});
test('uncertain release response is not retried', async () => {
  let releases=0;
  const operation=request=>{if(request.action==='acquire')return {handle:'120',owner_creation:'123456'};if(request.action==='release'){releases++;throw new Error('lost response');}return {ok:true};};
  await assert.rejects(withWindowsUpgradeLock('C:\\deployment\\lock',async()=>{},{operation}),/lost response/);
  assert.equal(releases,1);
});

function createMockWindowsStreamProcess({reply = '{"ok":true}\n', stderr = '', status = 0} = {}) {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderrStream = new PassThrough();
  const received = [];
  let stdinClosed = false;
  stdin.on('data', chunk => received.push(Buffer.from(chunk)));
  stdin.on('end', () => {
    stdinClosed = true;
    if (stderr) stderrStream.write(stderr);
    stderrStream.end();
    if (reply !== null) stdout.write(reply);
    stdout.end();
    queueMicrotask(() => child.emit('close', status, null));
  });
  stdin.on('close', () => {
    if (!stdinClosed) {
      stdinClosed = true;
      stderrStream.end();
      stdout.end();
      queueMicrotask(() => child.emit('close', 1, null));
    }
  });
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderrStream;
  child.kill = () => {
    if (!stdinClosed) {
      stdinClosed = true;
      child.emit('close', null, 'SIGTERM');
    }
  };
  return {child, getReceived: () => Buffer.concat(received)};
}

function decodeFramedStream(raw) {
  const newline = raw.indexOf(0x0a);
  assert.ok(newline > 0, 'expected newline-delimited UTF-8 JSON header');
  const header = JSON.parse(raw.subarray(0, newline).toString('utf8'));
  let offset = newline + 1;
  const payload = [];
  let sawCommit = false;
  while (offset < raw.length) {
    assert.ok(offset + 4 <= raw.length, 'truncated frame header');
    const len = raw.readUInt32BE(offset);
    offset += 4;
    if (len === 0) {
      sawCommit = true;
      assert.equal(offset, raw.length, 'commit sentinel must end the stream');
      break;
    }
    assert.ok(offset + len <= raw.length, 'truncated frame body');
    payload.push(raw.subarray(offset, offset + len));
    offset += len;
  }
  return {header, payload: Buffer.concat(payload), sawCommit};
}

test('Windows streaming write frames raw binary chunks without Base64, borrows lock lease, and suppresses diagnostics', async () => {
  const captured = [];
  const rawBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  const operation = request => request.action === 'acquire' ? {handle: '240', owner_creation: '987654'} : {ok: true};

  let late;
  await withWindowsUpgradeLock('C:\\deployment\\lock', async () => {
    const mock = createMockWindowsStreamProcess();
    const spawnImpl = (exe, args, options) => {
      captured.push({exe, args, options});
      return mock.child;
    };
    const result = await windowsUpgradeWriteStream('C:\\private\\backup.dump.gz', async sink => {
      sink.write(rawBytes.subarray(0, 3));
      sink.write(rawBytes.subarray(3));
      return 'done';
    }, {spawnImpl});
    assert.equal(result, 'done');
    assert.equal(captured[0].args.includes('-StreamWrite'), true);
    assert.equal(captured[0].args.includes('C:\\private\\backup.dump.gz'), false);
    const decoded = decodeFramedStream(mock.getReceived());
    assert.equal(decoded.header.action, 'write_stream');
    assert.equal(decoded.header.path, 'C:\\private\\backup.dump.gz');
    assert.equal(decoded.header.lock_lease.owner_pid, 77);
    assert.equal(decoded.header.lock_lease.handle, '240');
    assert.equal(decoded.sawCommit, true);
    assert.deepEqual(decoded.payload, rawBytes);

    late = new Promise(resolve => setTimeout(async () => {
      await assert.rejects(windowsUpgradeWriteStream('C:\\private\\late.bin', async () => {}, {spawnImpl}), /scope already closed/);
      resolve();
    }, 10));
  }, {operation, ownerPid: 77});
  await late;

  // Backend failures suppress private stdout/stderr diagnostics and map lock busy code.
  await assert.rejects(
    windowsUpgradeWriteStream('C:\\private\\secret-path.bin', async sink => { sink.write(Buffer.from('data')); }, {
      spawnImpl: () => createMockWindowsStreamProcess({reply: 'secret-stdout', stderr: 'secret-stderr', status: 1}).child,
    }),
    error => /Windows upgrade backend failed/.test(error.message) && !error.message.includes('secret-stdout') && !error.message.includes('secret-stderr'),
  );
  await assert.rejects(
    windowsUpgradeWriteStream('C:\\private\\busy.bin', async sink => { sink.write(Buffer.from('data')); }, {
      spawnImpl: () => createMockWindowsStreamProcess({reply: '{"ok":false,"code":"WINDOWS_UPGRADE_LOCK_BUSY"}\n', status: 1}).child,
    }),
    /another upgrade process holds the deployment lock/,
  );

  // Mid-stream writer failure must never send the 0x00000000 commit sentinel.
  const aborted = createMockWindowsStreamProcess();
  await assert.rejects(
    windowsUpgradeWriteStream('C:\\private\\aborted.bin', async sink => {
      sink.write(Buffer.from('partial'));
      throw new Error('pg_dump crashed');
    }, {spawnImpl: () => aborted.child, abortGraceMs: 200}),
    /pg_dump crashed/,
  );
  const abortedDecoded = decodeFramedStream(aborted.getReceived());
  assert.equal(abortedDecoded.sawCommit, false);
});

test('native Windows streaming private write operates inside borrowed lock lease', {skip:process.platform!=='win32',timeout:120000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'upgrade-windows-stream-'));
  t.after(() => rm(directory, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const lockFile = join(directory, 'upgrade.lock');
  const backupFile = join(directory, 'maintenance-stream.dump.gz');
  const payload = randomBytes(10 * 1024 * 1024);
  const expectedHash = createHash('sha256').update(payload).digest('hex');
  await withWindowsUpgradeLock(lockFile, async () => {
    await windowsUpgradeWriteStream(backupFile, async sink => {
      for (let offset = 0; offset < payload.length; offset += 512 * 1024) {
        sink.write(payload.subarray(offset, Math.min(offset + 512 * 1024, payload.length)));
      }
    });
  });
  assertWindowsPrivateFile(backupFile);
  assert.equal(createHash('sha256').update(await readFile(backupFile)).digest('hex'), expectedHash);
});

test('native Windows orphaned I/O helper retains the kernel lock after owner termination', {skip:process.platform!=='win32',timeout:120000}, async t => {
  const directory=await mkdtemp(join(tmpdir(),'upgrade-windows-borrow-')),file=join(directory,'state','lock');
  // The production lock protects its recovery directory's ACL. Keep fixture
  // executables outside it so rewriting inherited ACLs cannot disable them.
  const windowsUrl=new URL('./platform-upgrade-windows.mjs',import.meta.url).href;
  const executable=join(directory,'borrow-helper.exe'),requestFile=join(directory,'request.txt');
  const readyFile=join(directory,'ready.txt'),diagnosticFile=join(directory,'stage.json');
  const started=performance.now();
  const nativePowerShell=win32.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  // Cold .NET compilation has its own budget, separate from the native-runtime watchdog below.
  const compiled=spawnSync(nativePowerShell,['-NoLogo','-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop';$r=[Console]::In.ReadToEnd()|ConvertFrom-Json;Add-Type -Path @($r.library,$r.fixture) -OutputAssembly $r.output -OutputType ConsoleApplication"],{
    input:JSON.stringify({library:fileURLToPath(new URL('./platform-upgrade-windows.cs',import.meta.url)),fixture:fileURLToPath(new URL('./platform-upgrade-windows-borrow-fixture.cs',import.meta.url)),output:executable}),
    encoding:'utf8',timeout:60000,windowsHide:true,
  });
  assert.equal(compiled.status,0,'native fixture compilation failed: '+String(compiled.error?.code??compiled.signal??compiled.status));
  // This watchdog has its own event loop; unlike a test timeout it still fires
  // if the test process blocks in a native call or filesystem operation.
  const watchdog=spawn(process.execPath,['-e',`
    const targets=new Set([Number(process.argv[1])]),started=Date.now(),stages={};
    process.on('message',message=>{
      if(message.add)targets.add(message.add);if(message.remove)targets.delete(message.remove);
      if(['test','owner'].includes(message.source)&&/^[a-z_]+$/.test(message.stage??''))stages[message.source]={stage:message.stage,elapsed_ms:Date.now()-started};
    });
    setTimeout(async()=>{
      const native=await Promise.race([
        require('node:fs/promises').readFile(process.argv[2],'utf8').then(text=>{const value=JSON.parse(text);return {stage:/^[a-z_]+$/.test(value.stage??'')?value.stage:'invalid',hresult:Number.isInteger(value.hresult)?value.hresult:undefined};}).catch(()=>({stage:'unavailable'})),
        new Promise(resolve=>setTimeout(()=>resolve({stage:'read_timeout'}),1000)),
      ]);
      const processes=[...targets].map(pid=>{try{process.kill(pid,0);return {pid,alive:true};}catch{return {pid,alive:false};}});
      process.stderr.write('native borrower fixture watchdog '+JSON.stringify({elapsed_ms:Date.now()-started,stages,native,processes})+'\\n');
      for(const pid of [...targets].reverse())try{process.kill(pid,'SIGKILL');}catch{}process.exit(79);
    },45000);
  `,String(process.pid),diagnosticFile],{stdio:['ignore','ignore','inherit','ipc']});
  const watch=message=>{if(watchdog.connected)watchdog.send(message);};
  const mark=stage=>new Promise(resolve=>{if(watchdog.connected)watchdog.send({source:'test',stage},()=>resolve());else resolve();});
  await mark('compile_completed');
  await mark('owner_spawn_begin');
  const owner=spawn(process.execPath,['--input-type=module','-e',`
    import {spawn} from 'node:child_process';
    import {writeFile} from 'node:fs/promises';
    import {windowsUpgradeOperation,withWindowsUpgradeLock} from ${JSON.stringify(windowsUrl)};
    const stage=value=>new Promise(resolve=>process.send({type:'stage',stage:value},()=>resolve()));
    let lease;const operation=request=>{const result=windowsUpgradeOperation(request);if(request.action==='acquire')lease=result;return result;};
    await stage('acquire_begin');
    await withWindowsUpgradeLock(process.argv[1],async()=>{
      await stage('acquired');
      await writeFile(process.argv[3],[process.pid,lease.handle,lease.owner_creation].join('\\n'));
      await stage('helper_spawn_begin');
      const helper=spawn(process.argv[2],[process.argv[3],process.argv[4],process.argv[5]],{stdio:'ignore',detached:true,windowsHide:true});
      helper.on('spawn',()=>{process.send({type:'helper_spawned',pid:helper.pid});stage('helper_spawned');});
      helper.on('error',error=>process.send({type:'helper_error',code:error.code??null}));
      helper.on('exit',(code,signal)=>process.send({type:'helper_exit',pid:helper.pid,code,signal}));
      await new Promise(()=>setInterval(()=>{},1000));
    },{operation});`,file,executable,requestFile,readyFile,diagnosticFile],{stdio:['ignore','ignore','pipe','ipc']});
  watch({add:owner.pid});
  watch({source:'test',stage:'owner_spawned'});
  let borrower,spawnedHelper,helperExit,ownerExit,ownerError;
  let diagnostics='';owner.stderr.on('data',data=>{diagnostics+=data.toString();});
  owner.on('exit',(code,signal)=>{ownerExit={code,signal};watch({remove:owner.pid});});
  owner.on('error',error=>{ownerError=error.code;});
  owner.on('message',message=>{
    if(message?.type==='stage')watch({source:'owner',stage:message.stage});
    if(message?.type==='helper_spawned' && Number.isSafeInteger(message.pid) && message.pid>0){spawnedHelper=message.pid;watch({add:message.pid});watch({source:'test',stage:'helper_pid_received'});}
    if(message?.type==='helper_exit'){helperExit={code:message.code,signal:message.signal};if(message.pid===spawnedHelper){watch({remove:message.pid});spawnedHelper=undefined;}}
    if(message?.type==='helper_error')helperExit={code:message.code};
  });
  const stopHelper=async pid=>{
    if(!pid)return;
    try{process.kill(pid,'SIGKILL');}catch(error){if(error.code==='ESRCH')return;throw error;}
    const deadline=Date.now()+5000;
    while(Date.now()<deadline){
      try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')return;throw error;}
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw new Error('isolated borrower did not exit within cleanup deadline');
  };
  t.after(async()=>{
    await mark('cleanup_begin');
    try {if(!helperExit)await stopHelper(spawnedHelper??borrower);}
    finally {
      if(borrower)watch({remove:borrower});if(spawnedHelper)watch({remove:spawnedHelper});
      borrower=spawnedHelper=undefined;
      await mark('cleanup_owner_stop');
      if(!ownerExit){
        const exited=once(owner,'exit');try{owner.kill('SIGKILL');}catch{}
        await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,3000))]);
        if(!ownerExit)process.stderr.write('native fixture cleanup owner exit not confirmed\n');
      }
      owner.stderr.destroy();if(owner.connected)owner.disconnect();
      await mark('cleanup_directory_remove');
      try {
        await Promise.race([
          rm(directory,{recursive:true,force:true,maxRetries:2,retryDelay:100}),
          new Promise((_,reject)=>setTimeout(()=>reject(Object.assign(new Error('cleanup deadline'),{code:'CLEANUP_TIMEOUT'})),3000)),
        ]);
        await mark('cleanup_completed');
      } catch(error){process.stderr.write('native fixture cleanup failed: '+JSON.stringify({code:error.code??'UNKNOWN'})+'\n');throw error;}
      finally {watchdog.kill('SIGKILL');if(watchdog.connected)watchdog.disconnect();}
    }
  });
  const readJson=async path=>{
    try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if(error.code==='ENOENT'||error instanceof SyntaxError)return null;throw error;}
  };
  const deadline=Date.now()+15000;
  await mark('ready_wait');
  while(!borrower){
    const ready=await readJson(readyFile);
    if(ready&&spawnedHelper){assert.equal(ready,spawnedHelper);borrower=ready;break;}
    if(t.signal.aborted||Date.now()>=deadline||ownerExit||ownerError||helperExit){
      const native=await readJson(diagnosticFile);
      const failure='native borrow readiness failed: '+JSON.stringify({elapsed_ms:Math.round(performance.now()-started),ownerExit,ownerError,helperExit,helper_spawned:!!spawnedHelper,stage:native?.stage,type:native?.type,hresult:native?.hresult});
      process.stderr.write(failure+'\n');
      throw new Error(failure);
    }
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  await mark('ready');
  assert.doesNotThrow(()=>process.kill(borrower,0),'borrower must be alive before owner termination');
  await mark('owner_kill_begin');
  const exited=once(owner,'exit');owner.kill('SIGKILL');await exited;
  await mark('owner_exited');
  assert.doesNotThrow(()=>process.kill(borrower,0),'borrower must survive owner termination');
  const {withUpgradeLock}=await import('./platform-upgrade-lock.mjs');
  await mark('competing_lock_begin');
  await assert.rejects(withUpgradeLock(file,async()=>assert.fail('orphan helper still owns the lock')),/another upgrade/);
  await mark('competing_lock_rejected');
  await mark('helper_stop_begin');
  await stopHelper(borrower);watch({remove:borrower});borrower=spawnedHelper=undefined;
  await mark('helper_stopped');
  await mark('reacquire_begin');
  await withUpgradeLock(file,async()=>{});
  await mark('reacquire_completed');
});
