/**
 * test/test_challenger_regressions.js
 * PhotoAutoCrop Pro — Gate 2 實證挑戰回歸測試套件
 *
 * 覆蓋項目：
 *   1. duplicateDetector.scanDuplicates() 多框共用已回收底圖（imageObj: null, fileBlob 有效）
 *      - 單張底圖含 3 個裁切框（含近似重複框）時應順利完成查重，不拋出 Invalid crop region
 *      - 正確撤銷所有臨時 ObjectURL，並於掃描結束後清空暫存 Image.src 與釋放 warpedCanvas
 *   2. server.js 靜態檔案服務敏感點檔案/目錄防護（Port 3347）
 *      - 對 /.env、/%2e%2e/.env、/.git/HEAD、/.gitignore 回傳 403 Forbidden
 *      - 維持 /index.html 與 GET /api/license-status 正常回傳 200 OK
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

const PROJECT_ROOT = path.resolve(__dirname, '..');

process.env.HEADLESS = 'true';
process.env.NODE_ENV = 'test';
process.env.TEST_SUITE = 'true';

let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`    原因: ${err && err.stack ? err.stack : err}`);
  }
}

function createDuplicateDetectorSandbox() {
  const createdUrls = new Set();
  const revokedUrls = new Set();
  const createdImages = [];
  const warpedCanvases = [];
  let urlSeq = 0;

  class MockImage {
    constructor() {
      this._src = '';
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.width = 0;
      this.height = 0;
      this.onload = null;
      this.onerror = null;
      createdImages.push(this);
    }
    get src() {
      return this._src;
    }
    set src(val) {
      this._src = String(val || '');
      if (!this._src) {
        // 模擬瀏覽器清空 src 釋放資源後尺寸歸零
        this.naturalWidth = 0;
        this.naturalHeight = 0;
        this.width = 0;
        this.height = 0;
        return;
      }
      queueMicrotask(() => {
        if (!this._src) return;
        this.naturalWidth = 1000;
        this.naturalHeight = 800;
        this.width = 1000;
        this.height = 800;
        if (typeof this.onload === 'function') this.onload();
      });
    }
  }

  function createMockCanvas() {
    let lastPattern = 'A';
    return {
      width: 300,
      height: 150,
      _pattern: 'A',
      getContext() {
        return {
          drawImage(src) {
            if (src && src._pattern) {
              lastPattern = src._pattern;
            }
          },
          getImageData(x, y, w, h) {
            const data = new Uint8ClampedArray(w * h * 4);
            for (let row = 0; row < h; row++) {
              for (let col = 0; col < w; col++) {
                const idx = (row * w + col) * 4;
                // Pattern A: 左亮右暗 (dHash 皆為 1); Pattern B: 左暗右亮 (dHash 皆為 0)
                const v = lastPattern === 'A'
                  ? (240 - col * 20)
                  : (20 + col * 20);
                data[idx] = v;
                data[idx + 1] = v;
                data[idx + 2] = v;
                data[idx + 3] = 255;
              }
            }
            return { data };
          }
        };
      },
      toDataURL() {
        return 'data:image/jpeg;base64,/9j/mock';
      }
    };
  }

  const sandbox = {
    window: {},
    Image: MockImage,
    URL: {
      createObjectURL(blob) {
        assert.ok(blob, 'fileBlob 不可為空');
        const u = `blob:mock-${++urlSeq}`;
        createdUrls.add(u);
        return u;
      },
      revokeObjectURL(u) {
        revokedUrls.add(u);
      }
    },
    document: {
      createElement(tag) {
        assert.strictEqual(tag, 'canvas');
        return createMockCanvas();
      }
    },
    Uint8Array,
    Set,
    Math
  };

  const code = fs.readFileSync(path.join(PROJECT_ROOT, 'js', 'duplicate_detector.js'), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'js/duplicate_detector.js' });

  const mockPhotoDetector = {
    cropAndWarp(sourceImage, corners) {
      const origWidth = sourceImage ? (sourceImage.naturalWidth || sourceImage.width || 0) : 0;
      const origHeight = sourceImage ? (sourceImage.naturalHeight || sourceImage.height || 0) : 0;
      const minX = Math.floor(Math.min(...corners.map(c => c.x)));
      const minY = Math.floor(Math.min(...corners.map(c => c.y)));
      const maxX = Math.ceil(Math.max(...corners.map(c => c.x)));
      const maxY = Math.ceil(Math.max(...corners.map(c => c.y)));
      const pad = 8;
      const cropX = Math.max(0, minX - pad);
      const cropY = Math.max(0, minY - pad);
      const cropW = Math.min(origWidth - cropX, (maxX - minX) + pad * 2);
      const cropH = Math.min(origHeight - cropY, (maxY - minY) + pad * 2);

      // 精確複刻 js/detector.js:144 檢查條件
      if (cropW <= 0 || cropH <= 0) {
        throw new Error('Invalid crop region / 選取區域無效');
      }

      const canvas = createMockCanvas();
      canvas.width = maxX - minX;
      canvas.height = maxY - minY;
      // 透過左上角 x 座標區分重複組 A (x < 600) 與獨立框 B (x >= 600)
      canvas._pattern = minX < 600 ? 'A' : 'B';
      warpedCanvases.push(canvas);
      return canvas;
    },
    rotateCanvas(canvas) {
      return canvas;
    }
  };

  return {
    duplicateDetector: sandbox.window.duplicateDetector,
    mockPhotoDetector,
    createdUrls,
    revokedUrls,
    createdImages,
    warpedCanvases
  };
}

function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: { Connection: 'close' }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  console.log('\n=== PhotoAutoCrop Pro — Gate 2 實證挑戰回歸測試 ===');

  await runCase('1. duplicateDetector.scanDuplicates() 單張已釋放底圖含 3 個裁切框（含重複框）可完成查重並完整釋放資源', async () => {
    const env = createDuplicateDetectorSandbox();
    const photos = [
      {
        id: 'scan-page-1',
        name: 'album_page_01.jpg',
        fileBlob: { size: 1024, type: 'image/jpeg' },
        imageObj: null, // 模擬非當前選中照片已被 releasePhotoImage() 回收
        width: 1000,
        height: 800,
        regions: [
          {
            id: 'reg-1',
            subIndex: 1,
            rotation: 0,
            corners: [{ x: 40, y: 40 }, { x: 240, y: 40 }, { x: 240, y: 240 }, { x: 40, y: 240 }]
          },
          {
            id: 'reg-2',
            subIndex: 2,
            rotation: 0,
            corners: [{ x: 300, y: 40 }, { x: 500, y: 40 }, { x: 500, y: 240 }, { x: 300, y: 240 }]
          },
          {
            id: 'reg-3',
            subIndex: 3,
            rotation: 0,
            corners: [{ x: 650, y: 40 }, { x: 900, y: 40 }, { x: 900, y: 240 }, { x: 650, y: 240 }]
          }
        ]
      }
    ];

    const res = await env.duplicateDetector.scanDuplicates(photos, env.mockPhotoDetector);

    assert.strictEqual(res.totalChecked, 3, '應完成全部 3 個裁切框掃描');
    assert.strictEqual(res.duplicates.length, 1, 'reg-1 與 reg-2 應被辨識為 1 組重複相片');
    assert.ok(res.matchedRegionIds.includes('reg-1') && res.matchedRegionIds.includes('reg-2'), '應正確標記重複框 ID');

    assert.strictEqual(env.createdUrls.size, 1, '同張底圖只需建立 1 次臨時 ObjectURL');
    assert.strictEqual(env.revokedUrls.size, env.createdUrls.size, '所有臨時 ObjectURL 皆須被撤銷');
    for (const u of env.createdUrls) {
      assert.ok(env.revokedUrls.has(u), `ObjectURL ${u} 必須已撤銷`);
    }

    assert.ok(env.createdImages.length > 0, '應建立暫存 Image 載入 fileBlob');
    for (const img of env.createdImages) {
      assert.strictEqual(img.src, '', '掃描結束後暫存 Image.src 必須清空以釋放點陣記憶體');
    }

    for (const c of env.warpedCanvases) {
      assert.strictEqual(c.width, 1, 'warpedCanvas width 必須縮回 1 釋放記憶體');
      assert.strictEqual(c.height, 1, 'warpedCanvas height 必須縮回 1 釋放記憶體');
    }

    // 邊界確認：items.length < 2 提早返回時，暫存 Image 與 ObjectURL 也必須完全釋放
    const singleEnv = createDuplicateDetectorSandbox();
    const singleRes = await singleEnv.duplicateDetector.scanDuplicates([
      {
        id: 'scan-single',
        name: 'single.jpg',
        fileBlob: { size: 512, type: 'image/jpeg' },
        imageObj: null,
        width: 1000,
        height: 800,
        regions: [
          {
            id: 'only-1',
            subIndex: 1,
            rotation: 0,
            corners: [{ x: 40, y: 40 }, { x: 240, y: 40 }, { x: 240, y: 240 }, { x: 40, y: 240 }]
          }
        ]
      }
    ], singleEnv.mockPhotoDetector);
    assert.strictEqual(singleRes.totalChecked, 1);
    assert.strictEqual(singleEnv.revokedUrls.size, singleEnv.createdUrls.size, '單框提前返回時 ObjectURL 仍須撤銷');
    for (const img of singleEnv.createdImages) {
      assert.strictEqual(img.src, '', '單框提前返回時暫存 Image.src 仍須清空');
    }
  });

  await runCase('2. server.js 封鎖敏感點檔案/目錄 (/.env, /%2e%2e/.env, /.git/HEAD, /.gitignore) 並維持正常路由 200 OK', async () => {
    const { startServer } = require(path.join(PROJECT_ROOT, 'server.js'));
    const srvInfo = await new Promise((resolve, reject) => {
      startServer(3347, (err, info) => (err ? reject(err) : resolve(info)));
    });

    try {
      const port = srvInfo.port;
      const blockedPaths = ['/.env', '/%2e%2e/.env', '/.git/HEAD', '/.gitignore'];
      for (const p of blockedPaths) {
        const res = await httpGet(port, p);
        assert.strictEqual(res.statusCode, 403, `預期 GET ${p} 回傳 403 Forbidden，實際為 ${res.statusCode}`);
      }

      const indexRes = await httpGet(port, '/index.html');
      assert.strictEqual(indexRes.statusCode, 200, `GET /index.html 應回傳 200 OK，實際為 ${indexRes.statusCode}`);

      const statusRes = await httpGet(port, '/api/license-status');
      assert.strictEqual(statusRes.statusCode, 200, `GET /api/license-status 應回傳 200 OK，實際為 ${statusRes.statusCode}`);
      const parsed = JSON.parse(statusRes.body);
      assert.strictEqual(typeof parsed.isPro, 'boolean', '/api/license-status 回應應包含布林 isPro');
    } finally {
      if (typeof srvInfo.server.closeAllConnections === 'function') {
        srvInfo.server.closeAllConnections();
      }
      await new Promise(resolve => srvInfo.server.close(resolve));
    }
  });

  console.log(`\n總計: ${passed + failed} | 通過: ${passed} | 失敗: ${failed}\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('測試套件執行異常:', err);
  process.exit(1);
});
