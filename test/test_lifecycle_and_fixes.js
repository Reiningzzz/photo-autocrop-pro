/**
 * test/test_lifecycle_and_fixes.js
 * PhotoAutoCrop Pro - 實機 Electron 生命週期與核心缺陷黑盒整合驗收測試
 *
 * 覆蓋驗證項目：
 *   [Case A] 真實啟動 main.js + server.js，匯入測試相片 -> 建立裁切框 -> 執行 ZIP 匯出 ->
 *            呼叫視窗關閉 (WM_CLOSE)：斷言視窗正常關閉、Electron 主進程與本地 HTTP server 正常退出 (exit code 0, Port 釋放)
 *   [Case B] 尚未匯出且存在變更時關閉視窗：斷言觸發原生離開確認對話框 (will-prevent-unload) 而非靜默鎖死，
 *            確認離開後視窗與進程正常退出
 *   [Case C] 非 PRO 試用版在剩餘試用額度為 2 張時匯出 4 張裁切框，freemiumModal 正確顯示且 #freemiumSelectedCount === '4'，
 *            無 TypeError；切換 7 國語系後計數節點仍存在且無 undefined / 未替換變數
 *   [Case D] Settings -> Theme 切換深淺色無 ReferenceError；全部相片已辨識後點擊「批次辨識」不卡死 batchBanner
 *   [Case E] 非 PRO 試用版跨次累計匯出達 10 張後，第 11 張（單次 1 張）立即攔截、顯示試用額度已用盡提示並隱藏樣本按鈕
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const electronPath = require('electron');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SAMPLE_PHOTO = path.join(PROJECT_ROOT, 'samples', 'zhifamily (1).jpg');

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m'
};

let passed = 0;
let failed = 0;

function logPass(name) {
  passed++;
  console.log(`  ${colors.green}✔ [PASS]${colors.reset} ${name}`);
}

function logFail(name, err) {
  failed++;
  console.log(`  ${colors.red}✖ [FAIL]${colors.reset} ${name}`);
  console.log(`    ${colors.yellow}原因: ${err && err.stack ? err.stack : err}${colors.reset}`);
}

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

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (_) {}
}

/**
 * 若 samples 檔案不存在時生成一張有效測試 JPEG (備援)
 */
function ensureTestPhotoPath(tempDir) {
  if (fs.existsSync(SAMPLE_PHOTO)) {
    return SAMPLE_PHOTO;
  }
  const zlib = require('zlib');
  const fallbackPath = path.join(tempDir, 'fallback_test.png');
  const w = 800;
  const h = 600;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crc32 = (buf) => {
    let c = ~0;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (~c) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + w * 3) * h, 240);
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0;
  const pngBuf = Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.writeFileSync(fallbackPath, pngBuf);
  return fallbackPath;
}

/**
 * 輕量 Node.js 原生 WebSocket CDP Client
 */
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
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
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
          const args = (msg.params.args || []).map(a => a.value || a.description || '').join(' ');
          this.consoleErrors.push(args);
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
        return reject(new Error(`CDP WebSocket not open for ${method}`));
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

  async waitFor(fnExpr, timeoutMs = 15000, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const ok = await this.evaluate(`Boolean(${fnExpr})`);
        if (ok) return true;
      } catch (_) {}
      await sleep(intervalMs);
    }
    throw new Error(`Timeout waiting for condition: ${fnExpr}`);
  }

  async setFileInputFiles(selector, files) {
    const doc = await this.send('DOM.getDocument', { depth: -1 });
    const node = await this.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector
    });
    if (!node || !node.nodeId) {
      throw new Error(`Selector not found: ${selector}`);
    }
    await this.send('DOM.setFileInputFiles', {
      nodeId: node.nodeId,
      files
    });
  }

  async dragOnMainCanvas(normX1, normY1, normX2, normY2) {
    const box = await this.evaluate(`(() => {
      const c = document.getElementById('mainCanvas');
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new Error('mainCanvas bounding box is empty');
    }
    const x1 = Math.round(box.left + box.width * normX1);
    const y1 = Math.round(box.top + box.height * normY1);
    const x2 = Math.round(box.left + box.width * normX2);
    const y2 = Math.round(box.top + box.height * normY2);

    await this.send('Page.bringToFront').catch(() => {});
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x1,
      y: y1,
      button: 'none',
      buttons: 0,
      pointerType: 'mouse'
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: x1,
      y: y1,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      pointerType: 'mouse'
    });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
      button: 'left',
      buttons: 1,
      pointerType: 'mouse'
    });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x2,
      y: y2,
      button: 'left',
      buttons: 1,
      pointerType: 'mouse'
    });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: x2,
      y: y2,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      pointerType: 'mouse'
    });
    await sleep(120);
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch (_) {}
  }
}

/**
 * 啟動真實 Electron 應用程式 (main.js)
 */
async function launchElectronApp() {
  const cdpPort = await getFreePort();
  const tempRoot = createTempDir('pac-lifecycle-');
  const tempAppData = path.join(tempRoot, 'appdata');
  const tempUserData = path.join(tempRoot, 'userdata');
  const tempDownload = path.join(tempRoot, 'downloads');
  fs.mkdirSync(tempAppData, { recursive: true });
  fs.mkdirSync(tempUserData, { recursive: true });
  fs.mkdirSync(tempDownload, { recursive: true });

  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  childEnv.APPDATA = tempAppData;
  childEnv.HOME = tempRoot;
  // 移除測試套件標記，模擬真實使用者運行
  delete childEnv.NODE_ENV;
  delete childEnv.TEST_SUITE;

  const args = [
    '.',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tempUserData}`,
    '--disable-gpu',
    '--no-sandbox',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows'
  ];

  const child = spawn(electronPath, args, {
    cwd: PROJECT_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let exitCode = null;
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      resolve({ code, signal });
    });
  });

  // 輪詢 CDP /json 直到頁面出現
  let target = null;
  const start = Date.now();
  while (Date.now() - start < 20000) {
    if (exited) {
      throw new Error(`Electron 在連上 CDP 前已提前退出 (code=${exitCode})`);
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${cdpPort}/json`);
      if (resp.ok) {
        const list = await resp.json();
        target = list.find(t => t.type === 'page' && t.url && t.url.includes('localhost:'));
        if (target && target.webSocketDebuggerUrl) break;
      }
    } catch (_) {}
    await sleep(250);
  }

  if (!target) {
    throw new Error('等待 Electron 主視窗 CDP target 超時');
  }

  const parsedUrl = new URL(target.url);
  const appPort = Number(parsedUrl.port);

  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();

  // 設定下載目錄至隔離暫存區
  try {
    await cdp.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: tempDownload
    });
  } catch (_) {
    try {
      await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: tempDownload
      });
    } catch (_) {}
  }

  // 等待頁面核心與 OpenCV 初始化完成
  await cdp.waitFor(`
    document.readyState === 'complete' &&
    document.getElementById('fileInput') !== null &&
    typeof window.photoDetector !== 'undefined' &&
    typeof cv !== 'undefined' &&
    typeof cv.Mat === 'function'
  `, 25000);

  return {
    child,
    pid: child.pid,
    cdpPort,
    appPort,
    cdp,
    evaluate: (expr) => cdp.evaluate(expr),
    waitFor: (fnExpr, timeoutMs, intervalMs) => cdp.waitFor(fnExpr, timeoutMs, intervalMs),
    setFileInputFiles: (selector, files) => cdp.setFileInputFiles(selector, files),
    dragOnMainCanvas: (x1, y1, x2, y2) => cdp.dragOnMainCanvas(x1, y1, x2, y2),
    tempRoot,
    tempDownload,
    exitPromise,
    isExited: () => exited,
    getExitCode: () => exitCode,
    cleanup: async () => {
      cdp.close();
      if (!exited) {
        try {
          execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } catch (_) {
          try { child.kill('SIGKILL'); } catch (_) {}
        }
        await Promise.race([exitPromise, sleep(2000)]);
      }
      cleanupDir(tempRoot);
    }
  };
}

/**
 * 透過 UIAutomation 精準取得 Chrome_WidgetWin_1 主視窗 Handle 並以 PostMessage(WM_CLOSE) 非同步關閉
 */
function postCloseToElectronWindow(pid) {
  const psScript = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinCloseHelper {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window
)
$pidCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
  [int]${pid}
)
$andCond = New-Object System.Windows.Automation.AndCondition($winCond, $pidCond)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $andCond)
$mainWin = $null
foreach ($w in $wins) {
  if ($w.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $w.Current.Name -match 'PhotoAutoCrop') {
    $mainWin = $w
    break
  }
}
if (-not $mainWin) {
  foreach ($w in $wins) {
    if ($w.Current.ClassName -eq 'Chrome_WidgetWin_1') { $mainWin = $w; break }
  }
}
if (-not $mainWin) { throw "Main Chrome_WidgetWin_1 window not found for PID ${pid}" }
$hwnd = [IntPtr]$mainWin.Current.NativeWindowHandle
[void][WinCloseHelper]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
`;
  execFileSync('powershell', ['-NoProfile', '-Command', psScript], { encoding: 'utf8' });
}

/**
 * 觸發 WM_CLOSE 後偵測是否有確認對話框彈出並點擊確認離開
 */
function closeWithConfirmDialogCheck(pid, timeoutMs = 8000) {
  const psScript = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinMsgHelper {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@

$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window
)
$pidCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
  [int]${pid}
)
$andCond = New-Object System.Windows.Automation.AndCondition($winCond, $pidCond)
$wins0 = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $andCond)
$mainWin = $null
foreach ($w in $wins0) {
  if ($w.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $w.Current.Name -match 'PhotoAutoCrop') {
    $mainWin = $w; break
  }
}
if (-not $mainWin) { throw "Main Chrome_WidgetWin_1 window not found for PID ${pid}" }
$mainHwnd = [IntPtr]$mainWin.Current.NativeWindowHandle

[void][WinMsgHelper]::PostMessage($mainHwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)

$deadline = (Get-Date).AddMilliseconds(${timeoutMs})
$dialogElem = $null

while ((Get-Date) -lt $deadline) {
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $andCond)
  foreach ($w in $wins) {
    $h = $w.Current.NativeWindowHandle
    if ($h -ne $mainHwnd.ToInt32() -and ($w.Current.ClassName -eq '#32770' -or $w.Current.Name -match 'Confirm Exit|確認')) {
      $dialogElem = $w
      break
    }
  }
  if (-not $dialogElem) {
    $subWins = $mainWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $winCond)
    foreach ($sw in $subWins) {
      if ($sw.Current.ClassName -eq '#32770' -or $sw.Current.Name -match 'Confirm Exit|確認') {
        $dialogElem = $sw
        break
      }
    }
  }
  if ($dialogElem) { break }
  Start-Sleep -Milliseconds 150
}

if (-not $dialogElem) {
  $allDlgs = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond) | Where-Object { $_.Current.ClassName -eq '#32770' -or $_.Current.Name -match 'Confirm Exit' }
  $info = ($allDlgs | ForEach-Object { $_.Current.ProcessId.ToString() + ':' + $_.Current.ClassName + ':' + $_.Current.Name }) -join '; '
  Write-Output ("NO_DIALOG_DETECTED|PROC_EXITED=" + $proc.HasExited + "|ALL_DLGS=" + $info)
  exit 2
}

$targetBtn = $null
$btnDeadline = (Get-Date).AddMilliseconds(2500)
while ((Get-Date) -lt $btnDeadline) {
  $allElems = $dialogElem.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($b in $allElems) {
    $cls = $b.Current.ClassName
    $ct = $b.Current.ControlType.ProgrammaticName
    $name = $b.Current.Name
    if (($ct -eq 'ControlType.Button' -or $cls -match 'CCCommandLink|CCPushButton|Button') -and ($name -match "Exit|Leave|離開|確定|確認|是|Yes|OK")) {
      $targetBtn = $b
      break
    }
  }
  if ($targetBtn) { break }
  Start-Sleep -Milliseconds 120
}
if (-not $targetBtn) {
  $allNames = ($dialogElem.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.ControlType.ProgrammaticName + ':' + $_.Current.ClassName + ':' + $_.Current.Name }) -join ' | '
  Write-Output ("DIALOG_WITHOUT_BUTTON|" + $allNames)
  exit 3
}

$invoked = $false
try {
  $invokePattern = $targetBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  $invokePattern.Invoke()
  $invoked = $true
} catch {
  $btnHwnd = [IntPtr]$targetBtn.Current.NativeWindowHandle
  if ($btnHwnd -ne [IntPtr]::Zero) {
    [void][WinMsgHelper]::PostMessage($btnHwnd, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    $invoked = $true
  }
}
if (-not $invoked) {
  Write-Output ("DIALOG_INVOKE_FAILED:" + $targetBtn.Current.Name)
  exit 4
}
Write-Output ("DIALOG_CONFIRMED:" + $targetBtn.Current.Name)
`;
  return execFileSync('powershell', ['-NoProfile', '-Command', psScript], { encoding: 'utf8' }).trim();
}

async function importSampleAndWait(app) {
  const photoPath = ensureTestPhotoPath(app.tempRoot);
  await app.setFileInputFiles('#fileInput', [photoPath]);
  await app.waitFor(`
    document.querySelectorAll('#photosStrip .strip-card').length >= 1 &&
    window.annotator &&
    window.annotator.image &&
    getComputedStyle(document.getElementById('dropzoneOverlay')).display === 'none' &&
    document.getElementById('mainCanvas').width > 0 &&
    document.getElementById('mainCanvas').height > 0
  `, 15000);
  // 確保有圖片進入 annotator
  await sleep(300);
}

async function runTests() {
  console.log(`\n${colors.cyan}${colors.bold}═══════════════════════════════════════════════════════════════${colors.reset}`);
  console.log(`${colors.cyan}${colors.bold}  PhotoAutoCrop Pro - 實機 Electron 生命週期與修復黑盒驗收測試${colors.reset}`);
  console.log(`${colors.cyan}${colors.bold}═══════════════════════════════════════════════════════════════${colors.reset}\n`);

  // ── Case A: 匯出一張照片後關閉視窗 (主 BUG 驗收) ──
  {
    const name = 'Case A: 實機載入相片 -> 標記裁切框 -> ZIP 匯出 -> 關閉視窗正常退出且釋放 Port';
    let app = null;
    try {
      app = await launchElectronApp();
      await importSampleAndWait(app);

      // 若目前沒有裁切框則手動在畫布拖拉出 1 個框
      const regionCountBefore = await app.evaluate(`document.querySelectorAll('#regionList .region-row').length`);
      if (regionCountBefore === 0) {
        await app.dragOnMainCanvas(0.2, 0.2, 0.7, 0.7);
      }
      await app.waitFor(`document.querySelectorAll('#regionList .region-row').length >= 1`, 5000);

      // 點擊匯出全部 (ZIP) -> 開啟審核彈窗 -> 確認最終匯出
      await app.evaluate(`document.getElementById('exportAllZipBtn').click()`);
      await app.waitFor(`document.getElementById('exportReviewModal').classList.contains('visible')`, 8000);
      await sleep(300);
      await app.evaluate(`document.getElementById('confirmFinalExportBtn').click()`);

      // 等待 ZIP 檔案產出並且匯出彈窗關閉
      const dlStart = Date.now();
      let exportedZip = null;
      while (Date.now() - dlStart < 25000) {
        const files = fs.readdirSync(app.tempDownload);
        const zipFile = files.find(f => f.toLowerCase().endsWith('.zip') && !f.endsWith('.crdownload'));
        const modalClosed = await app.evaluate(`!document.getElementById('exportReviewModal').classList.contains('visible')`);
        if (zipFile && modalClosed) {
          const stat = fs.statSync(path.join(app.tempDownload, zipFile));
          if (stat.size > 0) {
            exportedZip = zipFile;
            break;
          }
        }
        await sleep(250);
      }
      assert.ok(exportedZip, '必須成功匯出非空 ZIP 壓縮檔並關閉匯出審查彈窗');

      await sleep(400);
      // 透過 Windows WM_CLOSE 關閉主視窗
      postCloseToElectronWindow(app.pid);

      const exitResult = await Promise.race([
        app.exitPromise.then(r => ({ timedOut: false, ...r })),
        sleep(10000).then(() => ({ timedOut: true }))
      ]);

      assert.strictEqual(exitResult.timedOut, false, '匯出後關閉視窗不應卡死（必須在 10 秒內退出 Electron 主進程）');
      assert.strictEqual(exitResult.code, 0, `Electron 退出碼應為 0，實際為 ${exitResult.code}`);

      await sleep(300);
      const portStillOpen = await isPortListening(app.appPort);
      assert.strictEqual(portStillOpen, false, `Electron 退出後本地 HTTP Server Port ${app.appPort} 必須完全釋放`);

      assert.strictEqual(app.cdp.exceptions.length, 0, `頁面不應出現未捕捉例外: ${app.cdp.exceptions.join('; ')}`);
      logPass(name);
    } catch (err) {
      logFail(name, err);
    } finally {
      if (app) await app.cleanup();
    }
  }

  // ── Case B: 尚未匯出且有變更時關閉視窗，應觸發確認對話框而非靜默死鎖 ──
  {
    const name = 'Case B: 未匯出且存在變更時關閉視窗，觸發原生確認框並於確認後順利退出';
    let app = null;
    try {
      app = await launchElectronApp();
      await importSampleAndWait(app);

      // 強制透過滑鼠在畫布拖拉出 1 個裁切框以產生未匯出變更
      await app.dragOnMainCanvas(0.15, 0.15, 0.55, 0.55);
      await app.waitFor(`document.querySelectorAll('#regionList .region-row').length >= 1`, 5000);
      await sleep(300);

      // 觸發 WM_CLOSE 並用 UIAutomation 偵測原生確認視窗
      let dialogResult;
      try {
        dialogResult = closeWithConfirmDialogCheck(app.pid, 8000);
      } catch (psErr) {
        throw new Error(`closeWithConfirmDialogCheck failed; stdout=${psErr.stdout || ''}; stderr=${psErr.stderr || ''}`);
      }
      assert.ok(dialogResult.startsWith('DIALOG_CONFIRMED:'), `預期應跳出離開確認對話框並可點擊確認，實際結果: ${dialogResult}`);

      const exitResult = await Promise.race([
        app.exitPromise.then(r => ({ timedOut: false, ...r })),
        sleep(10000).then(() => ({ timedOut: true }))
      ]);

      assert.strictEqual(exitResult.timedOut, false, '確認離開後 Electron 主進程必須在 10 秒內正常退出');
      assert.strictEqual(exitResult.code, 0, `確認離開後退出碼應為 0，實際為 ${exitResult.code}`);

      await sleep(300);
      const portStillOpen = await isPortListening(app.appPort);
      assert.strictEqual(portStillOpen, false, `退出後 Port ${app.appPort} 必須釋放`);

      logPass(name);
    } catch (err) {
      logFail(name, err);
    } finally {
      if (app) await app.cleanup();
    }
  }

  // ── Case C & D: Freemium 剩餘額度不足攔截與 7 國語系 DOM、Theme 切換與批次辨識不卡死 ──
  {
    let app = null;
    try {
      app = await launchElectronApp();
      await importSampleAndWait(app);

      // 先在試用模式下匯出 8 張 (4 + 4)，讓剩餘額度降至 2 張，接著嘗試匯出 4 張以觸發 Freemium 攔截
      const caseCName = 'Case C: 非 PRO 試用版剩餘 2 張額度時匯出 4 張，freemiumModal 正常顯示計數 4，且 7 國語系切換不抹除計數節點';
      try {
        // 清除既有裁切框（避免自動辨識產生不確定數量）
        await app.evaluate(`
          document.getElementById('menuItemClearRegions').click();
        `);
        await app.waitFor(`document.querySelectorAll('#regionList .region-row').length === 0`, 4000);

        // 在畫布四象限拖拉建立 4 個裁切框
        await app.dragOnMainCanvas(0.10, 0.10, 0.42, 0.42);
        await app.dragOnMainCanvas(0.55, 0.10, 0.88, 0.42);
        await app.dragOnMainCanvas(0.10, 0.55, 0.42, 0.88);
        await app.dragOnMainCanvas(0.55, 0.55, 0.88, 0.88);
        await app.waitFor(`document.querySelectorAll('#regionList .region-row').length === 4`, 5000);

        // 先執行 2 次正常匯出（4 + 4 = 8 張），消耗至剩餘 2 張試用額度
        for (let round = 1; round <= 2; round++) {
          for (const existing of fs.readdirSync(app.tempDownload)) {
            try { fs.unlinkSync(path.join(app.tempDownload, existing)); } catch (_) {}
          }
          await app.evaluate(`document.getElementById('exportAllZipBtn').click()`);
          await app.waitFor(`document.getElementById('exportReviewModal').classList.contains('visible')`, 8000);
          await sleep(250);
          await app.evaluate(`document.getElementById('confirmFinalExportBtn').click()`);

          const dlStart = Date.now();
          let exportedOk = false;
          while (Date.now() - dlStart < 25000) {
            const zips = fs.readdirSync(app.tempDownload).filter(f => f.toLowerCase().endsWith('.zip') && !f.endsWith('.crdownload'));
            const modalClosed = await app.evaluate(`!document.getElementById('exportReviewModal').classList.contains('visible')`);
            if (zips.length >= 1 && modalClosed) {
              if (fs.statSync(path.join(app.tempDownload, zips[0])).size > 0) {
                exportedOk = true;
                break;
              }
            }
            await sleep(250);
          }
          assert.ok(exportedOk, `Case C 第 ${round} 次匯出 4 張應順利完成`);
        }

        const usedBeforeGate = await app.evaluate(`window.licenseState && window.licenseState.trialUsed`);
        assert.strictEqual(usedBeforeGate, 8, `兩輪匯出後累計應為 8 張，實際為 ${usedBeforeGate}`);

        // 第 3 次維持 4 個框點擊匯出（4 > 剩餘 2 張）-> 應彈出 freemiumModal 且顯示 4
        await app.evaluate(`document.getElementById('exportAllZipBtn').click()`);
        await app.waitFor(`document.getElementById('freemiumModal').classList.contains('visible')`, 5000);

        const freemiumCheck = await app.evaluate(`(() => {
          const modal = document.getElementById('freemiumModal');
          const countEl = document.getElementById('freemiumSelectedCount');
          return {
            visible: modal && modal.classList.contains('visible') && getComputedStyle(modal).display === 'flex',
            hasCountEl: Boolean(countEl),
            countText: countEl ? countEl.textContent.trim() : null
          };
        })()`);

        assert.strictEqual(freemiumCheck.hasCountEl, true, '#freemiumSelectedCount 元素必須存在');
        assert.strictEqual(freemiumCheck.visible, true, '#freemiumModal 必須可見');
        assert.strictEqual(freemiumCheck.countText, '4', '#freemiumSelectedCount 應顯示 4');

        // 切換 7 國語系並驗證 #freemiumSelectedCount 仍存在且無 undefined / {count}
        const langs = ['zh-TW', 'zh-CN', 'en', 'ja', 'de', 'fr', 'es'];
        for (const lang of langs) {
          const langState = await app.evaluate(`(() => {
            const item = document.querySelector('.lang-choice-item[data-lang="${lang}"]');
            if (!item) throw new Error('找不到語系項目: ${lang}');
            item.click();
            const countEl = document.getElementById('freemiumSelectedCount');
            const parentText = countEl && countEl.parentElement && countEl.parentElement.parentElement
              ? countEl.parentElement.parentElement.textContent
              : '';
            return {
              hasCountEl: Boolean(countEl),
              countText: countEl ? countEl.textContent.trim() : null,
              parentText
            };
          })()`);
          assert.strictEqual(langState.hasCountEl, true, `切換語系 ${lang} 後 #freemiumSelectedCount 不可被抹除`);
          assert.strictEqual(langState.countText, '4', `切換語系 ${lang} 後計數仍應為 4`);
          assert.ok(!langState.parentText.includes('undefined'), `切換語系 ${lang} 後不應包含 undefined`);
          assert.ok(!langState.parentText.includes('{count}'), `切換語系 ${lang} 後不應殘留未替換的 {count}`);
        }

        // 關閉 freemiumModal
        await app.evaluate(`document.getElementById('closeFreemiumModalBtn').click()`);
        await app.waitFor(`!document.getElementById('freemiumModal').classList.contains('visible')`, 3000);
        assert.strictEqual(app.cdp.exceptions.length, 0, `不應出現頁面例外: ${app.cdp.exceptions.join('; ')}`);

        logPass(caseCName);
      } catch (err) {
        logFail(caseCName, err);
      }

      // ── Case D: Theme 切換 + 全部已辨識後點擊批次辨識不卡死 ──
      const caseDName = 'Case D: Settings Theme 深淺色切換無 ReferenceError；全部相片已辨識後點擊批次辨識不卡死';
      try {
        const exBefore = app.cdp.exceptions.length;

        // 透過 Settings 選單內 .theme-choice-item 切換至 light 與 dark
        await app.evaluate(`document.querySelector('.theme-choice-item[data-theme="light"]').click()`);
        const themeLight = await app.evaluate(`document.documentElement.getAttribute('data-theme')`);
        assert.strictEqual(themeLight, 'light', '點擊淺色主題後 data-theme 應為 light');

        await app.evaluate(`document.querySelector('.theme-choice-item[data-theme="dark"]').click()`);
        const themeDark = await app.evaluate(`document.documentElement.getAttribute('data-theme')`);
        assert.strictEqual(themeDark, 'dark', '點擊深色主題後 data-theme 應為 dark');

        assert.strictEqual(app.cdp.exceptions.length, exBefore, `主題切換不應拋出例外: ${app.cdp.exceptions.slice(exBefore).join('; ')}`);

        // 當前相片已有 4 個裁切框 (pendingIndices.length === 0)，點擊批次辨識
        await app.evaluate(`document.getElementById('menuItemDetectBatch').click()`);
        await sleep(600);

        const bannerDisplay1 = await app.evaluate(`getComputedStyle(document.getElementById('batchBanner')).display`);
        assert.strictEqual(bannerDisplay1, 'none', '全部相片已辨識時執行批次辨識後 batchBanner 必須隱藏 (不可卡死)');

        // 再次點擊批次辨識確認 isBatchRunning 沒有鎖死
        await app.evaluate(`document.getElementById('menuItemDetectBatch').click()`);
        await sleep(400);
        const bannerDisplay2 = await app.evaluate(`getComputedStyle(document.getElementById('batchBanner')).display`);
        assert.strictEqual(bannerDisplay2, 'none', '第二次執行批次辨識仍應正常返回且 batchBanner 隱藏');

        assert.strictEqual(app.cdp.exceptions.length, exBefore, `不應產生任何 JS 例外: ${app.cdp.exceptions.slice(exBefore).join('; ')}`);
        logPass(caseDName);
      } catch (err) {
        logFail(caseDName, err);
      }
    } catch (err) {
      logFail('Case C/D 環境初始化', err);
    } finally {
      if (app) await app.cleanup();
    }
  }

  // ── Case E: 累計 10 張免費試用跨次累加與滿額強制阻斷 ──
  {
    const name = 'Case E: 非 PRO 試用版跨次累計匯出達 10 張後，第 11 張（單次 1 張）立即攔截且隱藏樣本按鈕';
    let app = null;
    try {
      app = await launchElectronApp();
      await importSampleAndWait(app);

      // 輔助：執行一次 N 個框之 ZIP 匯出並等待新 ZIP 產出
      async function exportBatchAndWaitZip(boxCoords, expectedNewZipIdx) {
        await app.evaluate(`document.getElementById('menuItemClearRegions').click()`);
        await app.waitFor(`document.querySelectorAll('#regionList .region-row').length === 0`, 4000);
        for (const [x1, y1, x2, y2] of boxCoords) {
          await app.dragOnMainCanvas(x1, y1, x2, y2);
        }
        await app.waitFor(`document.querySelectorAll('#regionList .region-row').length === ${boxCoords.length}`, 5000);

        for (const existing of fs.readdirSync(app.tempDownload)) {
          try { fs.unlinkSync(path.join(app.tempDownload, existing)); } catch (_) {}
        }
        await app.evaluate(`document.getElementById('exportAllZipBtn').click()`);
        await app.waitFor(`document.getElementById('exportReviewModal').classList.contains('visible')`, 8000);
        await sleep(250);
        await app.evaluate(`document.getElementById('confirmFinalExportBtn').click()`);

        const dlStart = Date.now();
        let ok = false;
        while (Date.now() - dlStart < 25000) {
          const zips = fs.readdirSync(app.tempDownload).filter(f => f.toLowerCase().endsWith('.zip') && !f.endsWith('.crdownload'));
          const modalClosed = await app.evaluate(`!document.getElementById('exportReviewModal').classList.contains('visible')`);
          if (zips.length >= 1 && modalClosed) {
            const st = fs.statSync(path.join(app.tempDownload, zips[0]));
            if (st.size > 0) {
              ok = true;
              break;
            }
          }
          await sleep(250);
        }
        assert.ok(ok, `第 ${expectedNewZipIdx} 次試用匯出必須成功完成並產出 ZIP`);
      }

      // 第 1 次匯出 4 張（累計 4/10）
      const fourQuadrants = [[0.10, 0.10, 0.42, 0.42], [0.55, 0.10, 0.88, 0.42], [0.10, 0.55, 0.42, 0.88], [0.55, 0.55, 0.88, 0.88]];
      await exportBatchAndWaitZip(fourQuadrants, 1);
      const usedAfter1 = await app.evaluate(`window.licenseState && window.licenseState.trialUsed`);
      assert.strictEqual(usedAfter1, 4, `第 1 次匯出 4 張後累計應為 4，實際為 ${usedAfter1}`);

      // 第 2 次匯出 4 張（累計 8/10）
      await exportBatchAndWaitZip(fourQuadrants, 2);
      const usedAfter2 = await app.evaluate(`window.licenseState && window.licenseState.trialUsed`);
      assert.strictEqual(usedAfter2, 8, `第 2 次匯出 4 張後累計應為 8，實際為 ${usedAfter2}`);

      // 第 3 次匯出 2 張（累計 10/10）
      await exportBatchAndWaitZip([[0.10, 0.10, 0.42, 0.42], [0.55, 0.10, 0.88, 0.42]], 3);
      const usedAfter3 = await app.evaluate(`window.licenseState && window.licenseState.trialUsed`);
      assert.strictEqual(usedAfter3, 10, `第 3 次匯出 2 張後累計應為 10，實際為 ${usedAfter3}`);

      // 第 4 次嘗試匯出 1 張（先清成 1 個框）-> 必須立即被 Freemium 攔截且隱藏樣本按鈕
      await app.evaluate(`document.getElementById('menuItemClearRegions').click()`);
      await app.waitFor(`document.querySelectorAll('#regionList .region-row').length === 0`, 4000);
      await app.dragOnMainCanvas(0.15, 0.15, 0.50, 0.50);
      await app.waitFor(`document.querySelectorAll('#regionList .region-row').length === 1`, 5000);

      await app.evaluate(`document.getElementById('exportAllZipBtn').click()`);
      await app.waitFor(`document.getElementById('freemiumModal').classList.contains('visible')`, 5000);

      const gateState = await app.evaluate(`(() => {
        const modal = document.getElementById('freemiumModal');
        const notice = document.getElementById('freemiumExhaustedNotice');
        const sampleBtn = document.getElementById('freemiumExportSampleBtn');
        return {
          modalVisible: modal && modal.classList.contains('visible'),
          noticeDisplay: notice ? getComputedStyle(notice).display : null,
          sampleBtnDisplay: sampleBtn ? getComputedStyle(sampleBtn).display : null
        };
      })()`);

      assert.strictEqual(gateState.modalVisible, true, '滿 10 張後單張匯出必須彈出 freemiumModal');
      assert.strictEqual(gateState.noticeDisplay, 'block', '必須顯示試用額度已用盡提示');
      assert.strictEqual(gateState.sampleBtnDisplay, 'none', '必須隱藏免費樣本匯出按鈕');
      assert.strictEqual(app.cdp.exceptions.length, 0, `不應出現 JS 例外: ${app.cdp.exceptions.join('; ')}`);

      logPass(name);
    } catch (err) {
      logFail(name, err);
    } finally {
      if (app) await app.cleanup();
    }
  }

  console.log(`\n${colors.cyan}${colors.bold}═══════════════════════════════════════════════════════════════${colors.reset}`);
  console.log(`  實機測試總計: ${passed + failed} | 通過: ${passed} | 失敗: ${failed}`);
  console.log(`${colors.cyan}${colors.bold}═══════════════════════════════════════════════════════════════${colors.reset}\n`);

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('測試套件發生未捕捉錯誤:', err);
  process.exit(1);
});
