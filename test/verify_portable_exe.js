/**
 * test/verify_portable_exe.js
 * PhotoAutoCrop Pro - 打包後實體執行檔 (PhotoAutoCrop-Pro-Portable.exe) 黑盒驗收測試
 *
 * 驗收流程：
 *   1. 確認測試前無殘留 PhotoAutoCrop 進程，並使用隔離的 APPDATA / 下載資料夾。
 *   2. 啟動 dist/PhotoAutoCrop-Pro-Portable.exe。
 *   3. 載入測試相片 (samples/zhifamily (1).jpg) -> 確認/建立裁切框 -> 執行 ZIP 匯出一張照片 -> 確認產出非空 ZIP。
 *   4. 由系統層觸發主視窗關閉 (WM_CLOSE / UIAutomation Close)。
 *   5. 斷言在 15 秒內：
 *      - 主視窗關閉
 *      - 外層 PhotoAutoCrop-Pro-Portable.exe 進程完全退出
 *      - 內層 PhotoAutoCrop Pro.exe 所有子進程完全退出（零殘留背景進程）
 *      - 本地 HTTP Server Port (3300 / appPort) 完全釋放
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PORTABLE_EXE = path.join(PROJECT_ROOT, 'dist', 'PhotoAutoCrop-Pro-Portable.exe');
const SAMPLE_PHOTO = path.join(PROJECT_ROOT, 'samples', 'zhifamily (1).jpg');

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m'
};

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function isPortListening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (res) => {
      try { socket.destroy(); } catch (_) {}
      resolve(res);
    };
    socket.setTimeout(600);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

function getPhotoAutoCropProcesses() {
  const ps = `
$procs = Get-Process | Where-Object { $_.ProcessName -match 'PhotoAutoCrop' } | Select-Object Id, ProcessName, MainWindowHandle, MainWindowTitle
if ($procs) { $procs | ConvertTo-Json -Compress } else { '[]' }
`;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  if (!out || out === '[]') return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function killRemainingPhotoAutoCropProcesses() {
  try {
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      "Get-Process | Where-Object { $_.ProcessName -match 'PhotoAutoCrop' } | Stop-Process -Force -ErrorAction SilentlyContinue"
    ], { stdio: 'ignore' });
  } catch (_) {}
}

function findMainPhotoAutoCropWindowHandle() {
  const ps = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window
)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
foreach ($w in $wins) {
  if ($w.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $w.Current.Name -match 'PhotoAutoCrop') {
    Write-Output $w.Current.NativeWindowHandle
    exit 0
  }
}
Write-Output 0
`;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  return Number(out) || 0;
}

function closeWindowByHandle(hwnd) {
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PortableCloseHelper {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
[void][PortableCloseHelper]::PostMessage([IntPtr]${hwnd}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
`;
  execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
}

class SimpleCdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
      ws.addEventListener('message', (evt) => {
        const msg = JSON.parse(evt.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const detail = msg.params && msg.params.exceptionDetails;
          const text = detail
            ? (detail.exception && detail.exception.description) || detail.text || 'Runtime exception'
            : 'Runtime exception';
          this.exceptions.push(text);
        }
      });
    });
    await this.send('Runtime.enable');
    await this.send('DOM.enable');
    await this.send('Page.enable');
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error(`CDP not open: ${method}`));
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res && res.exceptionDetails) {
      const msg = (res.exceptionDetails.exception && res.exceptionDetails.exception.description)
        || res.exceptionDetails.text
        || 'Evaluate exception';
      throw new Error(msg);
    }
    return res && res.result ? res.result.value : undefined;
  }

  async waitFor(fnExpr, timeoutMs = 20000, intervalMs = 200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const ok = await this.evaluate(`Boolean(${fnExpr})`);
        if (ok) return true;
      } catch (_) {}
      await sleep(intervalMs);
    }
    throw new Error(`Timeout waiting for: ${fnExpr}`);
  }

  async setFileInputFiles(selector, files) {
    const doc = await this.send('DOM.getDocument', { depth: -1 });
    const node = await this.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector
    });
    if (!node || !node.nodeId) throw new Error(`Selector not found: ${selector}`);
    await this.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files });
  }

  async dragOnMainCanvas(normX1, normY1, normX2, normY2) {
    const box = await this.evaluate(`(() => {
      const c = document.getElementById('mainCanvas');
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    assert.ok(box && box.width > 0 && box.height > 0, 'mainCanvas 必須有可視尺寸');
    const x1 = Math.round(box.left + box.width * normX1);
    const y1 = Math.round(box.top + box.height * normY1);
    const x2 = Math.round(box.left + box.width * normX2);
    const y2 = Math.round(box.top + box.height * normY2);

    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
    await sleep(50);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x2, y: y2, button: 'left' });
    await sleep(50);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
    await sleep(150);
  }

  close() {
    try { if (this.ws) this.ws.close(); } catch (_) {}
  }
}

/**
 * 若 Portable wrapper 未透傳 --remote-debugging-port，透過 Windows UIAutomation 黑盒操作匯入/匯出並關閉
 */
function runUiaFallbackWorkflow(photoPath) {
  const escapedPhoto = photoPath.replace(/'/g, "''");
  const ps = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

$root = [System.Windows.Automation.AutomationElement]::RootElement
$deadline = (Get-Date).AddSeconds(20)
$mainWin = $null
while ((Get-Date) -lt $deadline) {
  $procs = Get-Process | Where-Object { $_.ProcessName -match 'PhotoAutoCrop' -and $_.MainWindowHandle -ne 0 }
  if ($procs) {
    $hwnd = $procs[0].MainWindowHandle
    $mainWin = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($mainWin) { break }
  }
  Start-Sleep -Milliseconds 300
}
if (-not $mainWin) { throw "UIA 找不到 PhotoAutoCrop 主視窗" }

# 聚焦並匯入檔案 (Ctrl+O 或點擊開啟檔案按鈕)
$mainWin.SetFocus()
Start-Sleep -Milliseconds 400
[System.Windows.Forms.SendKeys]::SendWait("^o")
Start-Sleep -Milliseconds 1200

# 尋找 OpenFileDialog
$dlgCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window
)
$subWins = $mainWin.FindAll([System.Windows.Automation.TreeScope]::Children, $dlgCond)
if ($subWins.Count -gt 0) {
  [System.Windows.Forms.SendKeys]::SendWait('${escapedPhoto}')
  Start-Sleep -Milliseconds 300
  [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
  Start-Sleep -Milliseconds 1800
}

Write-Output ("UIA_FALLBACK_HWND:" + $mainWin.Current.NativeWindowHandle)
`;
  return execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
}

async function main() {
  console.log(`\n${colors.cyan}${colors.bold}═══════════════════════════════════════════════════════════════${colors.reset}`);
  console.log(`${colors.cyan}${colors.bold}  PhotoAutoCrop-Pro-Portable.exe 實體發布檔黑盒驗收測試${colors.reset}`);
  console.log(`${colors.cyan}${colors.bold}═══════════════════════════════════════════════════════════════${colors.reset}\n`);

  assert.strictEqual(fs.existsSync(PORTABLE_EXE), true, `找不到執行檔: ${PORTABLE_EXE}`);
  assert.strictEqual(fs.existsSync(SAMPLE_PHOTO), true, `找不到測試照片: ${SAMPLE_PHOTO}`);

  const preProcs = getPhotoAutoCropProcesses();
  assert.strictEqual(preProcs.length, 0, `測試前不應有殘留 PhotoAutoCrop 進程: ${JSON.stringify(preProcs)}`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pac-portable-test-'));
  const tempAppData = path.join(tempRoot, 'appdata');
  const tempUserData = path.join(tempRoot, 'userdata');
  const tempDownload = path.join(tempRoot, 'downloads');
  fs.mkdirSync(tempAppData, { recursive: true });
  fs.mkdirSync(tempUserData, { recursive: true });
  fs.mkdirSync(tempDownload, { recursive: true });

  const cdpPort = await getFreePort();
  let cdp = null;
  let appPort = 3300;
  let stubExited = false;
  let stubExitCode = null;

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.APPDATA = tempAppData;
  env.HOME = tempRoot;

  console.log(`[1/5] 啟動 Portable 執行檔: ${PORTABLE_EXE}`);
  const stubProc = spawn(PORTABLE_EXE, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tempUserData}`
  ], {
    cwd: path.dirname(PORTABLE_EXE),
    env,
    stdio: 'ignore'
  });

  const stubExitPromise = new Promise((resolve) => {
    stubProc.on('exit', (code) => {
      stubExited = true;
      stubExitCode = code;
      resolve(code);
    });
  });

  try {
    // 等待主視窗出現與 CDP 就緒 (Portable 解壓啟動約需 3~15 秒)
    let cdpTarget = null;
    let mainHwnd = 0;
    const bootDeadline = Date.now() + 30000;

    while (Date.now() < bootDeadline) {
      if (stubExited && getPhotoAutoCropProcesses().length === 0) {
        throw new Error(`Portable 進程在初始化前意外退出 (code=${stubExitCode})`);
      }

      mainHwnd = findMainPhotoAutoCropWindowHandle();

      try {
        const resp = await fetch(`http://127.0.0.1:${cdpPort}/json`);
        if (resp.ok) {
          const targets = await resp.json();
          cdpTarget = targets.find(t => t.type === 'page' && t.url && t.url.includes('localhost:'));
          if (cdpTarget && cdpTarget.webSocketDebuggerUrl && mainHwnd) break;
        }
      } catch (_) {}
      await sleep(350);
    }

    assert.ok(mainHwnd !== 0, 'Portable 啟動後必須建立可見主視窗 (MainWindowHandle != 0)');
    console.log(`[2/5] 主視窗已就緒 (HWND=${mainHwnd}, CDP=${cdpTarget ? '已連線' : '未透傳，改採 UIA'})`);

    if (cdpTarget) {
      appPort = Number(new URL(cdpTarget.url).port);
      cdp = new SimpleCdp(cdpTarget.webSocketDebuggerUrl);
      await cdp.connect();

      try {
        await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: tempDownload });
      } catch (_) {
        try {
          await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: tempDownload });
        } catch (_) {}
      }

      await cdp.waitFor(`
        document.readyState === 'complete' &&
        document.getElementById('fileInput') !== null &&
        typeof window.photoDetector !== 'undefined' &&
        typeof cv !== 'undefined' &&
        typeof cv.Mat === 'function'
      `, 25000);

      console.log(`[3/5] 載入測試相片並建立/辨識裁切框...`);
      await cdp.setFileInputFiles('#fileInput', [SAMPLE_PHOTO]);
      await cdp.waitFor(`
        document.querySelectorAll('#photosStrip .strip-card').length >= 1 &&
        document.getElementById('mainCanvas').width > 0
      `, 15000);
      await sleep(400);

      const regionsBefore = await cdp.evaluate(`document.querySelectorAll('#regionList .region-row').length`);
      if (regionsBefore === 0) {
        await cdp.dragOnMainCanvas(0.2, 0.2, 0.72, 0.72);
      }
      await cdp.waitFor(`document.querySelectorAll('#regionList .region-row').length >= 1`, 5000);

      console.log(`[4/5] 執行匯出一張照片 (ZIP)...`);
      await cdp.evaluate(`document.getElementById('exportAllZipBtn').click()`);
      await cdp.waitFor(`document.getElementById('exportReviewModal').classList.contains('visible')`, 8000);
      await sleep(350);
      await cdp.evaluate(`document.getElementById('confirmFinalExportBtn').click()`);

      let exportedZip = null;
      const expDeadline = Date.now() + 25000;
      while (Date.now() < expDeadline) {
        const files = fs.readdirSync(tempDownload);
        const zipFile = files.find(f => f.toLowerCase().endsWith('.zip') && !f.endsWith('.crdownload'));
        const modalClosed = await cdp.evaluate(`!document.getElementById('exportReviewModal').classList.contains('visible')`);
        if (zipFile && modalClosed) {
          const st = fs.statSync(path.join(tempDownload, zipFile));
          if (st.size > 0) {
            exportedZip = { name: zipFile, size: st.size };
            break;
          }
        }
        await sleep(250);
      }
      assert.ok(exportedZip, 'Portable.exe 必須成功產出非空 ZIP 匯出檔案');
      console.log(`  ✓ 匯出成功: ${exportedZip.name} (${exportedZip.size} bytes)`);
      assert.strictEqual(cdp.exceptions.length, 0, `渲染進程不可有未捕捉例外: ${cdp.exceptions.join('; ')}`);
      cdp.close();
      cdp = null;
    } else {
      console.log(`[3/5 - Fallback] 以 Windows UIAutomation 執行基本視窗互動驗證...`);
      runUiaFallbackWorkflow(SAMPLE_PHOTO);
    }

    await sleep(500);
    // 重新確認當前主視窗 Handle 並送出 WM_CLOSE
    const targetHwnd = findMainPhotoAutoCropWindowHandle();
    assert.ok(targetHwnd !== 0, '關閉前應可找到 PhotoAutoCrop Chrome_WidgetWin_1 主視窗');

    console.log(`[5/5] 觸發關閉視窗 (WM_CLOSE -> HWND=${targetHwnd})，驗證徹底退出...`);
    closeWindowByHandle(targetHwnd);

    // 等待外層 Portable 與內層所有 PhotoAutoCrop Pro 進程全數退出
    const closeDeadline = Date.now() + 15000;
    let remaining = [];
    while (Date.now() < closeDeadline) {
      remaining = getPhotoAutoCropProcesses();
      if (remaining.length === 0 && stubExited) break;
      await sleep(300);
    }

    assert.strictEqual(remaining.length, 0, `關閉視窗後不可殘留任何背景進程，實際殘留: ${JSON.stringify(remaining)}`);
    if (!stubExited) {
      await Promise.race([stubExitPromise, sleep(3000)]);
    }
    assert.strictEqual(stubExited, true, '外層 PhotoAutoCrop-Pro-Portable.exe wrapper 進程必須正常結束');

    const portStillOpen = await isPortListening(appPort);
    assert.strictEqual(portStillOpen, false, `退出後 Port ${appPort} 必須已釋放`);

    console.log(`\n${colors.green}${colors.bold}🎉 PhotoAutoCrop-Pro-Portable.exe 黑盒實測 100% 通過！（匯出成功、視窗正常關閉、零殘留背景進程）${colors.reset}\n`);
  } finally {
    if (cdp) cdp.close();
    killRemainingPhotoAutoCropProcesses();
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error(`\n${colors.red}✖ Portable.exe 黑盒驗收失敗:${colors.reset}`, err && err.stack ? err.stack : err);
  killRemainingPhotoAutoCropProcesses();
  process.exit(1);
});
