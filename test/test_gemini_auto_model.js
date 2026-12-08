/**
 * test_gemini_auto_model.js
 * 驗證 Gemini 動態 ListModels 智慧選型、404/410 自癒、429 降級、
 * Thinking 模型 parts 解析、舊設定無痛遷移，以及 detector.js 超時 AbortSignal 取消與離線降級。
 */

const assert = require('assert');
const {
  GeminiDetector,
  normalizeTier,
  isVisionCapableGeminiModel,
  parseModelVersion,
  rankModelsForTier,
  extractResponseText
} = require('../js/gemini_detector.js');
const { PhotoDetector } = require('../js/detector.js');

// 簡易記憶體版 localStorage mock
function createMockStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear()
  };
}

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}\n     ${err.stack || err.message}`);
    failed++;
  }
}

function makeFakeVisionResponse(photosJson, { withThought = false } = {}) {
  const parts = [];
  if (withThought) {
    parts.push({ thought: true, text: 'Internal reasoning: detecting two 4x6 photos on album page...' });
  }
  parts.push({ text: JSON.stringify(photosJson) });
  return {
    candidates: [{ content: { parts } }]
  };
}

const SAMPLE_PHOTOS_JSON = {
  photos: [
    {
      polygon: [
        { x: 0.05, y: 0.05 },
        { x: 0.95, y: 0.05 },
        { x: 0.95, y: 0.48 },
        { x: 0.05, y: 0.48 }
      ],
      box_2d: [50, 50, 480, 950],
      rotation: 90,
      reason: 'Top photo rotated 90 deg'
    }
  ]
};

(async () => {
  console.log('\n=== Gemini 動態選型、自癒與相容性自動化測試 ===\n');

  await runTest('1. 視覺模型過濾器應嚴格排除非視覺/產圖/非 Gemini 模型，保留有效多模態世代', () => {
    const raw = [
      { name: 'models/gemini-3.6-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4.0-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-tts', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-native-audio', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.0-flash-image-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent', 'generateContent'] },
      { name: 'models/imagen-4.0-generate-001', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/veo-3.0-generate', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemma-3-27b-it', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.6-pro', supportedGenerationMethods: ['countTokens'] }
    ];
    const kept = raw.filter(isVisionCapableGeminiModel).map(m => m.name.replace(/^models\//, ''));
    assert.deepStrictEqual(kept, ['gemini-3.6-flash', 'gemini-4.0-flash-lite', 'gemini-flash-latest']);
  });

  await runTest('2. 版本號降冪智慧排序：同檔位最新穩定版 > 官方 -latest > Preview > 跨檔位容錯', () => {
    const models = [
      'gemini-2.5-flash',
      'gemini-3.5-flash',
      'gemini-3.6-flash',
      'gemini-4.2-flash-preview',
      'gemini-4.1-flash',
      'gemini-flash-latest',
      'gemini-3.5-flash-lite',
      'gemini-4.0-flash-lite',
      'gemini-flash-lite-latest',
      'gemini-3.8-pro',
      'gemini-pro-latest'
    ];

    const flashRanked = rankModelsForTier(models, 'auto-flash');
    assert.strictEqual(flashRanked[0], 'gemini-4.1-flash', '最新穩定 Flash 應排第 1');
    assert.strictEqual(flashRanked[1], 'gemini-3.6-flash', '次新穩定 Flash 應排第 2');
    assert.ok(flashRanked.indexOf('gemini-flash-latest') < flashRanked.indexOf('gemini-4.2-flash-preview'), '-latest 應優於 preview');
    assert.ok(flashRanked.indexOf('gemini-4.2-flash-preview') < flashRanked.indexOf('gemini-4.0-flash-lite'), 'Flash 全數應排在跨檔位 Lite 之前');

    const liteRanked = rankModelsForTier(models, 'auto-lite');
    assert.strictEqual(liteRanked[0], 'gemini-4.0-flash-lite', '最新穩定 Flash-Lite 應排第 1');
    assert.strictEqual(liteRanked[1], 'gemini-3.5-flash-lite', '次新穩定 Flash-Lite 應排第 2');

    const proRanked = rankModelsForTier(models, 'auto-pro');
    assert.strictEqual(proRanked[0], 'gemini-3.8-pro', '最新穩定 Pro 應排第 1');
    assert.strictEqual(proRanked[1], 'gemini-pro-latest', 'Pro -latest 應排第 2');
    assert.strictEqual(proRanked[2], 'gemini-4.1-flash', '跨檔位容錯應先接最新穩定 Flash');
  });

  await runTest('3. Thinking 模型回傳解析：自動略過 part.thought 並正確抽出 JSON', () => {
    const thinkingRes = makeFakeVisionResponse(SAMPLE_PHOTOS_JSON, { withThought: true });
    const text = extractResponseText(thinkingRes);
    const parsed = JSON.parse(text);
    assert.strictEqual(parsed.photos.length, 1);
    assert.strictEqual(parsed.photos[0].rotation, 90);

    const normalRes = makeFakeVisionResponse(SAMPLE_PHOTOS_JSON, { withThought: false });
    assert.strictEqual(JSON.parse(extractResponseText(normalRes)).photos.length, 1);
  });

  await runTest('4. 舊用戶 localStorage 無痛升級：已淘汰 2.0/2.5 寫死名稱自動遷移至 auto-* 檔位', () => {
    global.localStorage = createMockStorage();
    global.localStorage.setItem('photoautocrop_gemini_model', 'gemini-2.0-flash-lite');
    let det = new GeminiDetector();
    assert.strictEqual(det.getModel(), 'auto-lite');

    global.localStorage.setItem('photoautocrop_gemini_model', 'gemini-2.5-pro');
    det = new GeminiDetector();
    assert.strictEqual(det.getModel(), 'auto-pro');

    global.localStorage.setItem('photoautocrop_gemini_model', 'gemini-2.5-flash');
    det = new GeminiDetector();
    assert.strictEqual(det.getModel(), 'auto-flash');
    assert.strictEqual(normalizeTier('gemini-2.0-flash'), 'auto-flash');
  });

  await runTest('5. 模型退役 404 即時自癒：作廢舊快取、重抓 ListModels 並於同次辨識成功切到最新世代', async () => {
    global.localStorage = createMockStorage();
    global.performance = global.performance || { now: () => Date.now() };
    const det = new GeminiDetector();
    det.setApiKey('AIzaSyTEST_HEAL_KEY');
    det.setModel('auto-flash');
    // 預塞一個已過時快取（模擬昨天可用但今天剛停機的 gemini-3.5-flash）
    det.availableModels = ['gemini-3.5-flash'];
    det.cacheFetchedAt = Date.now();
    det.resolvedByTier['auto-flash'] = 'gemini-3.5-flash';
    det._saveModelsCache();

    // Mock prepareImageBase64（無 DOM canvas）
    det.prepareImageBase64 = () => ({
      base64: 'ZmFrZQ==',
      mimeType: 'image/jpeg',
      naturalWidth: 1000,
      naturalHeight: 1000
    });

    const calledUrls = [];
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      calledUrls.push(url);
      // 1) 舊模型 404
      if (url.includes('/models/gemini-3.5-flash:generateContent')) {
        return {
          ok: false,
          status: 404,
          statusText: 'Not Found',
          json: async () => ({ error: { message: 'models/gemini-3.5-flash is not found' } })
        };
      }
      // 2) ListModels 重抓回傳最新 4.0 模型
      if (url.includes('/v1beta/models?key=')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { name: 'models/gemini-4.0-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] }
            ]
          })
        };
      }
      // 3) 新模型成功且附帶 Thinking part
      if (url.includes('/models/gemini-4.0-flash:generateContent')) {
        return {
          ok: true,
          status: 200,
          json: async () => makeFakeVisionResponse(SAMPLE_PHOTOS_JSON, { withThought: true })
        };
      }
      throw new Error('Unexpected fetch URL: ' + url);
    };

    try {
      const regions = await det.detectPhotoRegions({ naturalWidth: 1000, naturalHeight: 1000 });
      assert.strictEqual(regions.length, 1, '自癒後應回傳 1 張偵測相片');
      assert.strictEqual(regions[0].rotation, 90, '應正確解析 rotation');
      assert.strictEqual(det.getResolvedModel('auto-flash'), 'gemini-4.0-flash', '應將最新可用模型快取起來');
      assert.strictEqual(det.getModel(), 'auto-flash', '不應覆寫使用者的自動檔位偏好');
      assert.strictEqual(
        calledUrls.filter(u => u.includes('/models/gemini-3.5-flash:generateContent')).length,
        1,
        '確認退役模型已從最新 ListModels 消失後不應浪費再試 v1'
      );

      // 第二次呼叫應直接命中快取的 gemini-4.0-flash，不再呼叫 ListModels
      const beforeCount = calledUrls.length;
      const regions2 = await det.detectPhotoRegions({ naturalWidth: 1000, naturalHeight: 1000 });
      assert.strictEqual(regions2.length, 1);
      const secondCallUrls = calledUrls.slice(beforeCount);
      assert.strictEqual(secondCallUrls.length, 1, '第二次應直接 1 次請求命中快取模型');
      assert.ok(secondCallUrls[0].includes('/models/gemini-4.0-flash:generateContent'));
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('6. 遇 429 配額限流自動跨檔位降級且不浪費重試 v1', async () => {
    global.localStorage = createMockStorage();
    const det = new GeminiDetector();
    det.setApiKey('AIzaSyTEST_429_KEY');
    det.setModel('auto-pro');
    det.availableModels = ['gemini-3.8-pro', 'gemini-4.0-flash'];
    det.cacheFetchedAt = Date.now();
    det.prepareImageBase64 = () => ({
      base64: 'ZmFrZQ==',
      mimeType: 'image/jpeg',
      naturalWidth: 1000,
      naturalHeight: 1000
    });

    const calledUrls = [];
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      calledUrls.push(url);
      if (url.includes('/models/gemini-3.8-pro:generateContent')) {
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          json: async () => ({ error: { message: 'Quota exceeded for pro' } })
        };
      }
      if (url.includes('/models/gemini-4.0-flash:generateContent')) {
        return {
          ok: true,
          status: 200,
          json: async () => makeFakeVisionResponse(SAMPLE_PHOTOS_JSON)
        };
      }
      throw new Error('Unexpected fetch URL: ' + url);
    };

    try {
      const regions = await det.detectPhotoRegions({ naturalWidth: 1000, naturalHeight: 1000 });
      assert.strictEqual(regions.length, 1);
      assert.strictEqual(calledUrls.length, 2, '429 不應重打 v1，應直接降級到 Flash 共 2 次請求');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('7. 更換 API Key 應立即清除舊金鑰快取', () => {
    global.localStorage = createMockStorage();
    const det = new GeminiDetector();
    det.setApiKey('AIzaSyKEY_A');
    det.availableModels = ['gemini-4.0-flash'];
    det.resolvedByTier['auto-flash'] = 'gemini-4.0-flash';
    det.cacheFetchedAt = Date.now();
    det._saveModelsCache();

    det.setApiKey('AIzaSyKEY_B');
    assert.strictEqual(det.availableModels.length, 0);
    assert.strictEqual(det.getResolvedModel('auto-flash'), '');
  });

  await runTest('8. detector.js 超時透過 AbortSignal 真正中止底層請求並無縫降級本機 OpenCV', async () => {
    let signalWasAborted = false;
    const origWindow = global.window;
    global.window = {
      geminiDetector: {
        getApiKey: () => 'AIzaSyTIMEOUT_KEY',
        isEnabled: () => true,
        detectPhotoRegions: (_img, opts) =>
          new Promise((_resolve, reject) => {
            if (opts && opts.signal) {
              opts.signal.addEventListener('abort', () => {
                signalWasAborted = true;
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              });
            }
          })
      }
    };

    const pd = new PhotoDetector();
    pd.detectPhotoRegionsOffline = async () => [{ id: 'offline-1', corners: [], rotation: 0 }];

    try {
      const res = await pd.detectPhotoRegions({ naturalWidth: 800, naturalHeight: 600 }, { geminiTimeoutMs: 60 });
      assert.strictEqual(signalWasAborted, true, '逾時時必須透過 AbortSignal 中止底層 Gemini 請求');
      assert.strictEqual(res._engine, 'opencv-offline', '逾時後應無縫降級為本地 OpenCV 引擎');
      assert.strictEqual(res.length, 1);
    } finally {
      global.window = origWindow;
    }
  });

  console.log(`\n結果：${passed} 通過 / ${failed} 失敗\n`);
  if (failed > 0) process.exit(1);
})();
