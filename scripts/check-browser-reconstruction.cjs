const {spawn}=require('node:child_process');
const fs=require('node:fs');const path=require('node:path');
// Set the independent fixture outside the public site. Missing assets fail the check.
const fixture = process.env.CPTIMER_RECON_FIXTURE;
if (!fixture) throw new Error('Set CPTIMER_RECON_FIXTURE (fixture JSON).');
const {chromium}=require(process.env.CPTIMER_PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(process.argv[2] ?? 'packages/app/dist');
const port=process.env.CPTIMER_TEST_PORT||'38819';
if(!/^\d{4,5}$/.test(port))throw Error('Invalid test port.');
// A hosted check still feeds its fixture via browser interception, never to Pages.
const hosted=process.env.CPTIMER_TEST_HOST;
if(hosted && hosted !== 'https://staging.cptimer.pages.dev')throw Error('Hosted smoke is staging-only.');
const base = hosted || 'http://127.0.0.1:'+port;
const reference = JSON.parse(fs.readFileSync(fixture));
const oraclePath = process.env.CPTIMER_CLI_ORACLE;
if (!oraclePath) throw Error('Set CPTIMER_CLI_ORACLE to the pinned standalone CLI result for this fixture.');
const oracle = JSON.parse(fs.readFileSync(oraclePath));
for (const key of ['sha256', 'scramble', 'cuberPov', 'markers']) {
 if (oracle[key] == null || JSON.stringify(oracle[key]) !== JSON.stringify(reference[key]))
  throw Error('CLI oracle does not match fixture ' + key);
}
if (!/^[0-9a-f]{40}$/.test(oracle.revision ?? '') || oracle.preset !== 'fast' ||
    typeof oracle.solved !== 'boolean' || !Array.isArray(oracle.moves) ||
    oracle.moves.some(m => typeof m !== 'string')) throw Error('Invalid standalone CLI oracle.');
const positiveControl = process.env.CPTIMER_REQUIRE_CLI_EXACT === '1';
const clip = path.resolve(path.dirname(fixture),reference.clip);
const {createHash}=require('node:crypto');
const digest=createHash('sha256').update(fs.readFileSync(clip)).digest('hex');
if(digest!==reference.sha256)throw Error('Clip does not match the reference digest.');
const models = [
 {url:'https://raw.githubusercontent.com/joongpa/magic-stew/c8f7f96a48b81e22f2e16a1b5c8764f6a132ce7f/docs/models/cube-bbox-640.eb8735b0c9b90b6e.onnx',name:'cube-bbox-640.onnx',bytes:11007731,sha256:'eb8735b0c9b90b6eb2c8612681ad005bbdcc003b0f8c2a2f35d632e7eef17382'},
 {url:'https://raw.githubusercontent.com/joongpa/magic-stew/c8f7f96a48b81e22f2e16a1b5c8764f6a132ce7f/docs/models/cube-pose-256.98f290d60302d185.onnx',name:'cube-pose-256.onnx',bytes:85013015,sha256:'98f290d60302d1855a38297072f2220569c73da6647f1b0b6540470a44e3a60b'},
];
if (JSON.stringify(oracle.modelHashes) !== JSON.stringify(models.map(m=>m.sha256)))
 throw Error('CLI oracle model hashes differ from browser model pins.');
const allowedModels = new Map(models.map(m=>[m.url,m]));
const modelResponses = new Map(models.map(m=>[m.url,{responses:0,verified:0,errors:[]} ]));
const server=hosted ? null : spawn('python3',['-m','http.server',port,'--bind','127.0.0.1','--directory',root],{stdio:'ignore'});
(async()=>{let browser;try{
 for(let i=0;i<25;i++){try{if((await fetch(base)).ok)break}catch{}await new Promise(r=>setTimeout(r,200));}
 browser=await chromium.launch({executablePath:process.env.CPTIMER_CHROMIUM,headless:false,args:['--enable-unsafe-webgpu','--ignore-gpu-blocklist','--ozone-platform=x11','--enable-features=Vulkan','--use-angle=vulkan','--disable-vulkan-surface','--disable-background-networking']});
 const context=await browser.newContext({serviceWorkers:'block'});const violations=[];
 await context.route('**/*',async r=>{const req=r.request();const url=req.url();if(req.method()!=='GET'){violations.push(req.method()+' '+url);return r.abort()}if(url.startsWith(base+'/')){if(url===base+'/fixture.mp4')return r.fulfill({path:clip,contentType:'video/mp4'});return r.continue()}if(allowedModels.has(url))return r.continue();violations.push(req.method()+' '+url);return r.abort();});
 const p=await context.newPage();
 p.on('response',r=>{const record=modelResponses.get(r.url());if(!record)return;record.responses++;if(r.fromServiceWorker())record.errors.push('response came from service worker');if(r.status()!==200)record.errors.push('HTTP '+r.status());});
 p.on('console',m=>{if(['error','warning'].includes(m.type()) || m.text().includes('Browser reconstruction:')) console.log(m.text().slice(0,700));});
 const pageErrors=[];
 p.on('pageerror',err=>{pageErrors.push(String(err));console.log('pageerror',String(err));});
 await p.goto(base);await p.locator('header.topbar .topbar-controls').waitFor({state:'visible'});
 if(hosted){
   const localJs=fs.readFileSync(path.join(root,'index.html'),'utf8').match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
   if(!localJs||!(await p.locator('script[src="'+localJs+'"]').count()))throw Error('Staging did not serve the tested build.');
 }
 const adapter=await p.evaluate(async()=>{const a=await navigator.gpu?.requestAdapter();return a && !a.info.isFallbackAdapter && a.info.vendor});
 if(!adapter)throw Error('Hardware WebGPU unavailable');console.log('adapter',adapter);
 await p.evaluate(async ({scramble,markers,cuberPov})=>{
  const blob=await (await fetch('/fixture.mp4')).blob();
  const db=await new Promise((res,rej)=>{const r=indexedDB.open('cube-timer');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});
  const tx=db.transaction(['sessions','solves','videos'],'readwrite');
  const sessions=tx.objectStore('sessions').getAll();
  sessions.onsuccess=()=>{
    const sid=sessions.result.find(x=>x.event==='333').id;const at=Date.now();
    tx.objectStore('solves').put({id:'release-smoke',sessionId:sid,scramble,timeMs:markers.stopMs-markers.startMs,penalty:'OK',finishedAt:at,cuberPov});
    tx.objectStore('videos').put({solveId:'release-smoke',blob,mime:'video/mp4',markers,createdAt:at});
  };
  await new Promise((res,rej)=>{tx.oncomplete=res;tx.onabort=()=>rej(tx.error);tx.onerror=()=>rej(tx.error)});
  db.close();
 },{scramble:reference.scramble,markers:reference.markers,cuberPov:reference.cuberPov});
 await p.reload();await p.getByRole('region',{name:'Solves',exact:true}).locator('tbody tr').first().click();
 const button=p.getByRole('button',{name:'Reconstruct from video',exact:true});
 try{await button.waitFor({state:'visible',timeout:8000});}catch(e){console.log('page',p.url(),(await p.locator('body').innerText()).slice(-4000));throw e}
 await button.click();
 const status=p.getByRole('dialog').getByText(/^(Done:|Couldn't reconstruct:)/);
 await status.waitFor({state:'visible',timeout:300000});
 const checkOutcome=(message)=>{
  if(message?.startsWith('Done:')) return true;
  if(message==="Couldn't reconstruct: The reconstruction did not replay to a solved cube. No result was saved.") {
   if(oracle.solved) throw Error('Browser failed to reach solved state on a CLI-solved case.');
   return false;
  }
  throw Error('Reconstruction runtime did not complete: '+message);
 };
 const message=await status.textContent();console.log('result',message);
 const browserSolved=checkOutcome(message);
 if(positiveControl&&!browserSolved)throw Error('Positive control must produce a real saved reconstruction.');
 for (const model of models) {
   const record = modelResponses.get(model.url);
   if(record.responses!==1||record.errors.length)throw Error('Expected one successful live model GET for '+model.name+': '+JSON.stringify(record));
   const cached=await p.evaluate(async (sha)=> {
     const response=await caches.match(location.origin+'/__cptimer_verified_models__/'+sha,{cacheName:'cptimer-verified-models-v1'});
     if(!response)return null;
     const body=await response.arrayBuffer();
     const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',body));
     return {bytes:body.byteLength,sha:Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('')};
   },model.sha256);
   if(cached?.bytes!==model.bytes||cached.sha!==model.sha256)throw Error('Pinned cached model bytes did not verify: '+model.name);
   console.log('verified live GET and cached digest',model.name,cached.bytes);
 }

 const firstRunGets=new Map(models.map(model=>[model.url,modelResponses.get(model.url).responses]));
 const rerun=async()=>{
  const again=p.getByRole('button',{name:browserSolved?'Reconstruct again from video':/^(Retry reconstruction|Reconstruct from video)$/,exact:true});
  await again.waitFor({state:'visible'});
  await again.click();
  await status.waitFor({state:'hidden'});
  await status.waitFor({state:'visible',timeout:300000});
  const result=await status.textContent();
  if(checkOutcome(result)!==browserSolved)throw Error('Reconstruction result changed across attempts.');
   for(const model of models){const record=modelResponses.get(model.url);if(record.responses!==firstRunGets.get(model.url))throw Error('Repeated reconstruction fetched '+model.name+' again ('+record.responses+' total model GETs).');}
  console.log('repeat reconstruction: no new model GETs');
 };
 await rerun();
 if(violations.length)throw Error('Unexpected network requests: '+violations.join(', '));
 await p.reload();
 const failedAgain = p.getByRole('button',{name:'Reconstruct from video',exact:true});
 if(!browserSolved){
   const row=p.getByRole('region',{name:'Solves',exact:true}).locator('tbody tr').first();
   await row.waitFor({state:'visible'});
   if(!await failedAgain.isVisible()) await row.click();
 } else {
   await p.getByRole('region',{name:'Solve analysis'}).waitFor({state:'visible'});
 }
 const actual=await p.evaluate(async()=>{const db=await new Promise((res,rej)=>{const r=indexedDB.open('cube-timer');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});const row=await new Promise((res,rej)=>{const r=db.transaction('solves').objectStore('solves').get('release-smoke');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});db.close();return row;});

 if(browserSolved&&(actual.reconstruction?.source!=='video'||!actual.cameraPoses?.length))throw Error('Move or tilt data missing after reload.');
 if(!browserSolved&&actual.reconstruction)throw Error('Unsolved result was saved as a reconstruction.');
 console.log('saved moves',actual.reconstruction?.moves?.length??0,'poses',actual.cameraPoses?.length??0);
 await rerun();
 // Retain family case: lowercase is wide turns, uppercase M/E/S are slices, and suffixes preserve turn amount.
 const moves=(actual.reconstruction?.moves??[]).map(({move:{family,amount}})=>`${family}${amount===2?'2':amount===-1?"'":''}`);
 const expected=[...reference.inspection_moves,...reference.move_sequence];
 const {trace,terminal,solvedState}=await require('./reconstruction-trace.cjs').reconstructionTrace();
 const found=trace(reference.scramble,moves), want=trace(reference.scramble,expected), native=trace(reference.scramble,oracle.moves);
 const equal=(a,b)=>a.length===b.length&&a.every((value,i)=>value===b[i]);
 const nativeExact=oracle.solved&&equal(native,want);
 const browserExact=browserSolved&&equal(found,want);
 if((terminal(reference.scramble,oracle.moves)===solvedState)!==oracle.solved)throw Error('CLI oracle replay flag conflicts with its move sequence.');
 if(browserSolved&&terminal(reference.scramble,moves)!==solvedState)throw Error('Saved browser replay is not solved.');
 if(positiveControl&&!nativeExact)throw Error('This fixture is not a CLI-exact positive control.');
 if(nativeExact&&!browserExact)throw Error('Browser lost an exact CLI reconstruction.');
 if(violations.length)throw Error('Unexpected network requests: '+violations.join(', '));
 if(pageErrors.length)throw Error('Browser errors: '+pageErrors.join('; '));
 console.log(JSON.stringify({cliRevision:oracle.revision,preset:oracle.preset,cliSolved:oracle.solved,
  browserSolved,cliExact:nativeExact,browserExact,sameStatePath:browserSolved?equal(found,native):null,
  cliTransitions:native.length,browserTransitions:browserSolved?found.length:null}));
 console.log('Verified no regression against the CLI on this fixture, with pinned model caching and no uploads.');
 }finally{await browser?.close();server?.kill();}
})().catch(e=>{console.error(e);process.exitCode=1});
