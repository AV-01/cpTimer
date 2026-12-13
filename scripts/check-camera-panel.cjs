const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require(process.env.CPTIMER_PLAYWRIGHT_MODULE || 'playwright');
const port = 38829, base = 'http://127.0.0.1:' + port;
const root = path.resolve(process.argv[2] || 'packages/app/dist');
const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', root], {stdio:'ignore'});
async function main() {
  let browser;
  try {
    let ready = false;
    for(let i=0;i<30;i++) {
      try { if((await fetch(base)).ok){ready=true;break;} } catch {}
      await new Promise(r=>setTimeout(r,150));
    }
    assert(ready, 'The built app is not served');
    browser = await chromium.launch({executablePath:process.env.CPTIMER_CHROMIUM});
    const desk = await browser.newPage({viewport:{width:1440,height:900}});
    await desk.addInitScript(() => {
      window.cameraRequests = 0;
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: async () => {
        window.cameraRequests++;
        const canvas = document.createElement('canvas');
        canvas.getContext('2d').fillRect(0,0,50,50);
        return canvas.captureStream(24);
      }});
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {value: async () => []});
    });
    await desk.goto(base);
    const enable = desk.getByRole('button',{name:'Turn camera on',exact:true});
    await enable.waitFor();
    assert.equal(await desk.evaluate(()=>window.cameraRequests),0,'Camera requested before user action');
    const timer = await desk.locator('[data-panel="timer"]').boundingBox();
    const panel = await desk.locator('[data-panel="camera"]').boundingBox();
    assert(timer&&panel&&panel.x >= timer.x + timer.width-1&&Math.abs(panel.y-timer.y)<4,'Camera must sit to the right of the timer');
    await enable.click();
    await desk.getByLabel('Camera preview',{exact:true}).waitFor();
    assert.equal(await desk.evaluate(()=>window.cameraRequests),1,'One action should start one camera request');
    await desk.getByRole('button',{name:'Turn off',exact:true}).click();
    await enable.waitFor();
    assert(await desk.locator('[data-panel="camera"]').isVisible(),'Turning off must keep the panel visible');
    await desk.reload();
    await enable.waitFor();
    assert.equal(await desk.evaluate(()=>window.cameraRequests),0,'Turning off should persist on reload');
    const mobile = await browser.newPage({viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1,hasTouch:true});
    await mobile.goto(base);
    const btn=mobile.getByRole('button',{name:'Turn camera on',exact:true});
    await btn.waitFor();
    const camera=await mobile.locator('.camera-panel').boundingBox(), surface=await mobile.locator('main.surface').boundingBox();
    assert(camera&&surface&&camera.y >= surface.y+surface.height-1,'Mobile panel should stack below the timer');
    console.log('Passed: desktop right, mobile below, one-click opt-in, off persists.');
  } finally { await browser?.close();server.kill(); }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
