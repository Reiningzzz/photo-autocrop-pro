/**
 * gemini_detector.js - Google Gemini 視覺大模型智慧相片邊界辨識引擎 (BYOK 方案 A)
 * 
 * 核心特性：
 * 1. 100% 本地金鑰儲存 (LocalStorage)，絕不經過任何第三方雲端伺服器
 * 2. 動態 ListModels 智慧選型 + 官方 -latest 別名備援：免發版自動跟隨最新可用視覺模型
 * 3. 遇 404/410 模型下線自動作廢快取並即時切換，遇 429 限流自動降級備援模型
 * 4. 嚴格 JSON 結構化輸出，並相容新一代 Thinking 模型的 thought parts 過濾
 * 5. 全面接管選用雲端偵測，連線失敗或逾時時由外層無縫降級本地 OpenCV
 */

(function () {
  const STORAGE_KEY = 'photoautocrop_gemini_api_key';
  const STORAGE_MODEL = 'photoautocrop_gemini_model';
  const STORAGE_ENABLED = 'photoautocrop_gemini_enabled';
  const STORAGE_CACHE = 'photoautocrop_gemini_models_cache_v1';

  const DEFAULT_TIER = 'auto-flash';
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 小時快取

  const AUTO_TIERS = ['auto-flash', 'auto-lite', 'auto-pro'];
  const NON_VISION_PATTERNS = [
    'tts',
    'audio',
    'embedding',
    'imagen',
    'veo',
    'robotics',
    'live',
    'aqa',
    'bisociate',
    'deep-research',
    'computer-use',
    'image-generation'
  ];

  // 當 ListModels 暫時無法查詢時的無停機備援清單（滾動別名優先，不含已停機之 2.0 / 1.5 模型）
  const FALLBACK_MODELS_BY_TIER = {
    'auto-flash': ['gemini-flash-latest', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-lite-latest'],
    'auto-lite': ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-flash-latest', 'gemini-3.6-flash'],
    'auto-pro': ['gemini-pro-latest', 'gemini-flash-latest', 'gemini-3.6-flash', 'gemini-flash-lite-latest']
  };

  function safeStorageGet(key) {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    } catch (_) {
      return null;
    }
  }

  function safeStorageSet(key, val) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
    } catch (_) {}
  }

  function safeStorageRemove(key) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    } catch (_) {}
  }

  function getKeyFingerprint(key) {
    const clean = (key || '').trim();
    if (!clean) return '';
    // 僅存簡易雜湊作為換 Key 偵測，絕不將明文金鑰寫入快取物件
    let h = 2166136261;
    for (let i = 0; i < clean.length; i++) {
      h ^= clean.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'k_' + (h >>> 0).toString(16);
  }

  /**
   * 將設定值（新檔位或舊版寫死模型名）正規化為三大語意檔位：auto-flash / auto-lite / auto-pro
   */
  function normalizeTier(value) {
    const raw = (value || '').trim().toLowerCase();
    if (!raw || raw === 'auto-flash') return 'auto-flash';
    if (raw === 'auto-lite' || raw.includes('lite')) return 'auto-lite';
    if (raw === 'auto-pro' || (raw.includes('pro') && !raw.includes('flash'))) return 'auto-pro';
    return 'auto-flash';
  }

  function isDeprecatedLegacyId(value) {
    const raw = (value || '').trim().toLowerCase();
    return /^gemini-(1\.0|1\.5|2\.0|2\.5)-/.test(raw);
  }

  /**
   * 判斷 ListModels 回傳之模型是否為適用於圖片邊界分析的 Gemini 多模態模型
   */
  function isVisionCapableGeminiModel(modelObj) {
    if (!modelObj || typeof modelObj !== 'object') return false;
    if (!Array.isArray(modelObj.supportedGenerationMethods) || !modelObj.supportedGenerationMethods.includes('generateContent')) {
      return false;
    }
    const cleanName = String(modelObj.name || '').replace(/^models\//, '').toLowerCase();
    if (!cleanName.startsWith('gemini-')) return false;
    if (NON_VISION_PATTERNS.some(p => cleanName.includes(p))) return false;
    // 排除專責圖片生成端點（如 gemini-*-image / gemini-*-image-preview）
    if (/(^|-)image($|-)/.test(cleanName)) return false;
    return true;
  }

  /**
   * 解析 Gemini 模型名稱之版本號、檔位與穩定度，支援未來任意世代 (3.x / 4.x / 5.x...)
   */
  function parseModelVersion(modelName) {
    const name = String(modelName || '').replace(/^models\//, '').toLowerCase();
    const verMatch = name.match(/^gemini-(\d+)(?:\.(\d+))?(?:-|$)/);
    const major = verMatch ? parseInt(verMatch[1], 10) : 0;
    const minor = verMatch && verMatch[2] !== undefined ? parseInt(verMatch[2], 10) : 0;

    const isLatestAlias = name.endsWith('-latest');
    const isExp = /(?:^|-)exp(?:erimental)?(?:-|$)/.test(name);
    const isPreview = name.includes('preview');
    const isDatedSnapshot = /-\d{2}-\d{2}$|-\d{3}$/.test(name);

    let stability = 3; // 正式穩定主線名稱 (如 gemini-3.6-flash)
    if (isExp) stability = 0;
    else if (isPreview) stability = 1;
    else if (isDatedSnapshot) stability = 2;
    else if (isLatestAlias) stability = 2.5;

    let tier = 'other';
    if (name.includes('lite')) tier = 'auto-lite';
    else if (name.includes('flash')) tier = 'auto-flash';
    else if (name.includes('pro')) tier = 'auto-pro';

    return { name, major, minor, isLatestAlias, stability, tier };
  }

  function compareParsedModels(a, b) {
    // 具明確版本號之模型先依大版號、小版號降冪，同代則穩定版優於 preview/exp
    if (a.major !== b.major) return b.major - a.major;
    if (a.minor !== b.minor) return b.minor - a.minor;
    if (a.stability !== b.stability) return b.stability - a.stability;
    return a.name.localeCompare(b.name);
  }

  /**
   * 依據目標檔位對線上可用模型做智慧排序（最新穩定版優先，-latest 別名次之，最後附跨檔位容錯備援）
   */
  function rankModelsForTier(availableModels, tier) {
    const targetTier = normalizeTier(tier);
    const parsed = (availableModels || []).map(parseModelVersion);

    const byTier = {
      'auto-flash': [],
      'auto-lite': [],
      'auto-pro': [],
      other: []
    };
    const aliases = {
      'auto-flash': [],
      'auto-lite': [],
      'auto-pro': []
    };

    for (const item of parsed) {
      if (item.isLatestAlias && aliases[item.tier]) {
        aliases[item.tier].push(item.name);
      } else if (byTier[item.tier]) {
        byTier[item.tier].push(item);
      } else {
        byTier.other.push(item);
      }
    }

    Object.keys(byTier).forEach(k => byTier[k].sort(compareParsedModels));

    const tierOrder =
      targetTier === 'auto-lite'
        ? ['auto-lite', 'auto-flash', 'auto-pro']
        : targetTier === 'auto-pro'
          ? ['auto-pro', 'auto-flash', 'auto-lite']
          : ['auto-flash', 'auto-lite', 'auto-pro'];

    const ranked = [];
    for (const t of tierOrder) {
      // 同檔位：先排最新正式穩定版 (stability >= 2)，再排官方 -latest 別名，再排 preview/exp
      const stable = byTier[t].filter(m => m.stability >= 2).map(m => m.name);
      const previewOrExp = byTier[t].filter(m => m.stability < 2).map(m => m.name);
      ranked.push(...stable, ...aliases[t], ...previewOrExp);
    }
    // 未來若出現無 flash/lite/pro 字樣的通用世代 (如 gemini-4-carbon)，納入最後備援
    ranked.push(...byTier.other.map(m => m.name));

    return [...new Set(ranked)];
  }

  /**
   * 擷取 Gemini generateContent 回應文字（相容新一代 Thinking 模型，自動略過 part.thought）
   */
  function extractResponseText(result) {
    const parts = result?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts) || parts.length === 0) return '';

    const answerParts = parts.filter(
      p => p && typeof p.text === 'string' && p.text.trim().length > 0 && p.thought !== true
    );
    if (answerParts.length > 0) {
      return answerParts.map(p => p.text).join('\n').trim();
    }

    const fallbackParts = parts.filter(p => p && typeof p.text === 'string' && p.text.trim().length > 0);
    return fallbackParts.length > 0 ? fallbackParts[fallbackParts.length - 1].text.trim() : '';
  }

  class GeminiDetector {
    constructor() {
      this.apiKey = safeStorageGet(STORAGE_KEY) || '';
      const storedModel = safeStorageGet(STORAGE_MODEL) || DEFAULT_TIER;
      // 舊用戶若存有已淘汰的 1.5/2.0/2.5 寫死名稱，無痛自動升級為對應智慧檔位
      this.model = isDeprecatedLegacyId(storedModel) ? normalizeTier(storedModel) : storedModel;
      this.enabled = safeStorageGet(STORAGE_ENABLED) !== 'false';
      this.availableModels = [];
      this.preferredApiVersion = 'v1beta';
      this.resolvedByTier = {};
      this.cacheFetchedAt = 0;
      this._loadModelsCache();
    }

    _loadModelsCache() {
      const raw = safeStorageGet(STORAGE_CACHE);
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        const now = Date.now();
        if (
          parsed &&
          parsed.keyFp === getKeyFingerprint(this.apiKey) &&
          typeof parsed.fetchedAt === 'number' &&
          now - parsed.fetchedAt < CACHE_TTL_MS &&
          Array.isArray(parsed.models)
        ) {
          this.availableModels = parsed.models;
          this.preferredApiVersion = parsed.apiVersion || 'v1beta';
          this.resolvedByTier = parsed.resolvedByTier && typeof parsed.resolvedByTier === 'object' ? parsed.resolvedByTier : {};
          this.cacheFetchedAt = parsed.fetchedAt;
        }
      } catch (_) {}
    }

    _saveModelsCache() {
      if (!this.apiKey) return;
      try {
        safeStorageSet(
          STORAGE_CACHE,
          JSON.stringify({
            keyFp: getKeyFingerprint(this.apiKey),
            fetchedAt: this.cacheFetchedAt || Date.now(),
            apiVersion: this.preferredApiVersion || 'v1beta',
            models: this.availableModels || [],
            resolvedByTier: this.resolvedByTier || {}
          })
        );
      } catch (_) {}
    }

    clearModelsCache() {
      this.availableModels = [];
      this.resolvedByTier = {};
      this.cacheFetchedAt = 0;
      safeStorageRemove(STORAGE_CACHE);
    }

    getApiKey() {
      return this.apiKey ? this.apiKey.trim() : '';
    }

    setApiKey(key) {
      const nextKey = (key || '').trim();
      if (nextKey !== this.apiKey) {
        this.apiKey = nextKey;
        this.clearModelsCache();
      }
      if (this.apiKey) {
        safeStorageSet(STORAGE_KEY, this.apiKey);
      } else {
        safeStorageRemove(STORAGE_KEY);
      }
    }

    getModel() {
      return this.model || DEFAULT_TIER;
    }

    getTier(reqModel) {
      return normalizeTier(reqModel || this.getModel());
    }

    getResolvedModel(reqTier) {
      const tier = this.getTier(reqTier);
      return this.resolvedByTier[tier] || '';
    }

    setModel(modelName) {
      const raw = (modelName || DEFAULT_TIER).trim();
      this.model = isDeprecatedLegacyId(raw) ? normalizeTier(raw) : raw;
      safeStorageSet(STORAGE_MODEL, this.model);
    }

    _rememberResolvedModel(tier, modelId) {
      if (!tier || !modelId) return;
      this.resolvedByTier[tier] = modelId;
      if (!this.cacheFetchedAt) this.cacheFetchedAt = Date.now();
      this._saveModelsCache();
    }

    _forgetResolvedModel(tier, modelId) {
      if (tier && this.resolvedByTier[tier] === modelId) {
        delete this.resolvedByTier[tier];
        this._saveModelsCache();
      }
    }

    /**
     * 智慧解析 Google API 候選模型佇列：
     * 1. 若為明確指定之非自動新模型，優先嘗試
     * 2. 若該檔位已有上次驗證通過之最新模型且仍在可用清單中，擺第一直達零重試
     * 3. 依 ListModels 線上真實清單做版本降冪排序（穩定版 > -latest > preview > 跨檔位容錯）
     * 4. 離線/查表失敗時，以官方 -latest 別名清單墊底
     */
    getEffectiveApiCandidates(reqModel) {
      const raw = (reqModel || this.getModel()).trim();
      const tier = normalizeTier(raw);
      const candidates = [];

      // 若傳入明確具體的新型號（非 auto-* 且非已淘汰舊型號），列為首選
      if (raw && !AUTO_TIERS.includes(raw.toLowerCase()) && !isDeprecatedLegacyId(raw)) {
        candidates.push(raw);
      }

      // 該檔位快取的上次命中可用模型優先直連
      const cachedHit = this.resolvedByTier[tier];
      if (cachedHit && (this.availableModels.length === 0 || this.availableModels.includes(cachedHit))) {
        candidates.push(cachedHit);
      }

      // 依線上 ListModels 智慧排序
      if (Array.isArray(this.availableModels) && this.availableModels.length > 0) {
        candidates.push(...rankModelsForTier(this.availableModels, tier));
      }

      // 最後加上無停機別名備援，確保 ListModels 偶發失敗時仍可運作
      const fallbacks = FALLBACK_MODELS_BY_TIER[tier] || FALLBACK_MODELS_BY_TIER[DEFAULT_TIER];
      candidates.push(...fallbacks);

      return [...new Set(candidates.filter(Boolean))];
    }

    isEnabled() {
      return !!this.getApiKey() && this.enabled;
    }

    setEnabled(bool) {
      this.enabled = !!bool;
      safeStorageSet(STORAGE_ENABLED, this.enabled ? 'true' : 'false');
    }

    /**
     * 呼叫 Google 官方 ListModels API，查詢此 Key 真正開放的【視覺多模態】模型清單
     * 內建 24 小時快取；遇模型 404/410 時可透過 forceRefresh 即時重抓
     */
    async fetchAvailableModels(apiKey, options = {}) {
      const key = (apiKey || this.getApiKey()).trim();
      if (!key) return [];
      const forceRefresh = options.forceRefresh === true;
      const keyMatches = !this.apiKey || key === this.getApiKey();
      const cacheFresh = this.cacheFetchedAt > 0 && (Date.now() - this.cacheFetchedAt) < CACHE_TTL_MS;

      if (!forceRefresh && keyMatches && cacheFresh && Array.isArray(this.availableModels) && this.availableModels.length > 0) {
        return this.availableModels;
      }

      const versions = ['v1beta', 'v1'];
      for (const ver of versions) {
        try {
          const endpoint = `https://generativelanguage.googleapis.com/${ver}/models?key=${encodeURIComponent(key)}`;
          const res = await fetch(endpoint, {
            headers: { 'x-goog-api-key': key },
            signal: options.signal
          });
          if (!res.ok) continue;
          const data = await res.json();
          if (data && Array.isArray(data.models)) {
            const models = data.models
              .filter(isVisionCapableGeminiModel)
              .map(m => m.name.replace(/^models\//, ''));

            if (models.length > 0) {
              this.availableModels = [...new Set(models)];
              this.preferredApiVersion = ver;
              this.cacheFetchedAt = Date.now();
              if (keyMatches) {
                this._saveModelsCache();
              }
              return this.availableModels;
            }
          }
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          console.warn(`查詢 [${ver}] 可用模型清單失敗:`, err);
        }
      }
      return [];
    }

    /**
     * 測試 Gemini API Key 連線有效性 (強制刷新最新可用模型並鎖定最佳版本)
     */
    async testConnection(apiKey, requestedModel) {
      const key = (apiKey || this.getApiKey()).trim();
      if (!key) {
        throw new Error('請先輸入 Google Gemini API Key');
      }

      const reqModel = (requestedModel || this.getModel()).trim();
      const tier = normalizeTier(reqModel);

      // 測試連線時主動刷新線上可用模型清單，確保能即時發現最新世代
      const onlineModels = await this.fetchAvailableModels(key, { forceRefresh: true });
      const candidates = this.getEffectiveApiCandidates(reqModel);

      let lastError = null;
      const versions = this.preferredApiVersion ? [this.preferredApiVersion, 'v1beta', 'v1'] : ['v1beta', 'v1'];
      const uniqueVersions = [...new Set(versions)];

      for (const modelToTry of candidates) {
        for (const ver of uniqueVersions) {
          const endpoint = `https://generativelanguage.googleapis.com/${ver}/models/${encodeURIComponent(modelToTry)}:generateContent?key=${encodeURIComponent(key)}`;
          const startTime = performance.now();

          try {
            const response = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': key
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: 'Respond with: OK' }] }]
              })
            });

            const elapsed = Math.round(performance.now() - startTime);

            if (response.ok) {
              this.preferredApiVersion = ver;
              // 保留使用者的檔位選擇，將實際命中的最新模型寫入該檔位快取
              this._rememberResolvedModel(tier, modelToTry);
              return {
                success: true,
                latencyMs: elapsed,
                model: modelToTry,
                tier: tier,
                apiVersion: ver,
                availableModels: onlineModels
              };
            }

            let errDetail = response.statusText;
            try {
              const errData = await response.json();
              errDetail = errData.error?.message || errDetail;
            } catch (_) {}

            const isKeyInvalid = response.status === 403 || errDetail.includes('API_KEY_INVALID') || errDetail.includes('key not valid');
            if (isKeyInvalid) {
              throw new Error(`API 金鑰無效或權限不足 (${errDetail})`);
            }

            lastError = new Error(`[${modelToTry} / ${ver}] HTTP ${response.status}: ${errDetail}`);
            // 非 404 錯誤（如 429 配額限制）不重複打另一個 API 版本，直接試下一個模型
            if (response.status !== 404) break;
          } catch (fetchErr) {
            if (fetchErr.message && fetchErr.message.includes('API 金鑰無效')) {
              throw fetchErr;
            }
            lastError = fetchErr;
            break;
          }
        }
      }

      throw lastError || new Error('連線失敗，請檢查 API Key 或網路狀態');
    }

    /**
     * 將 Image 或 Canvas 轉換為適合 Vision API 傳輸的高解析度 Base64 (提升至 1600px 確保多目標微細接縫與角點精準辨識)
     */
    prepareImageBase64(imgElement) {
      const naturalW = imgElement.naturalWidth || imgElement.videoWidth || imgElement.width;
      const naturalH = imgElement.naturalHeight || imgElement.videoHeight || imgElement.height;

      if (!naturalW || !naturalH) {
        throw new Error('影像解析度無效，無法進行 AI 掃描');
      }

      // 1600px 大幅提升細節清晰度 (老相簿多照片縫隙、星號底紙花紋分界清晰可辨)，兼顧極低傳輸延遲
      const maxDim = 1600;
      let targetW = naturalW;
      let targetH = naturalH;

      if (naturalW > maxDim || naturalH > maxDim) {
        if (naturalW >= naturalH) {
          targetW = maxDim;
          targetH = Math.round((naturalH / naturalW) * maxDim);
        } else {
          targetH = maxDim;
          targetW = Math.round((naturalW / naturalH) * maxDim);
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(imgElement, 0, 0, targetW, targetH);

      // 質量 0.86 避免 JPEG 塊狀噪點模糊相紙真實邊界
      const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
      const base64Data = dataUrl.split(',')[1];

      return {
        base64: base64Data,
        mimeType: 'image/jpeg',
        naturalWidth: naturalW,
        naturalHeight: naturalH
      };
    }

    /**
     * 呼叫 Gemini Vision 大模型進行多相片邊界精準分割與自動擺正 (動態最新模型 + 遇錯自癒)
     * @param {HTMLImageElement|HTMLCanvasElement} imgElement
     * @param {object} [options] - { signal?: AbortSignal, timeoutMs?: number }
     */
    async detectPhotoRegions(imgElement, options = {}) {
      const apiKey = this.getApiKey();
      if (!apiKey) {
        throw new Error('未配置 Gemini API Key');
      }

      const externalSignal = options.signal || null;
      if (externalSignal && externalSignal.aborted) {
        throw new Error('Gemini 雲端分析已取消');
      }

      const { base64, mimeType, naturalWidth, naturalHeight } = this.prepareImageBase64(imgElement);

      const systemPrompt = `You are a world-class computer vision AI specialized in digitizing vintage photo album pages, scrapbooks, and multi-photo scans.

CRITICAL ENVIRONMENT & BACKGROUND CHARACTERISTICS:
The input is a photograph/scan of an ALBUM PAGE or DESKTOP.
The following elements are STRICTLY BACKGROUND AND ARE NEVER PHOTOS:
1. The album backing board / cardboard / paper (cream, white, yellow, or kraft paper patterned with snowflakes, stars '*', memo lines, ruled grids, or binding punched holes).
2. The album binding strips, plastic spine columns, metal binder rings, spiral coils, or protective clear plastic film edges.
3. Human fingers, thumbs, hands, clothing, desks, wood tables, carpets, or shadows outside the album page.

========================================================================
CRITICAL RULE 1: DETECT FULL PHYSICAL PHOTO PAPER BOUNDARY (NEVER CROP ONLY PEOPLE OR FOREGROUND!)
- Every physical photo print is a complete rectangular paper print that includes BOTH the human subjects (faces, bodies, legs, feet) AND the background/environment (terrazzo flooring, tiles, ground, walls, windows, ceiling, furniture, shadows).
- STRICT RULE: NEVER prematurely truncate or cut off a photo at the feet, knees, or waist of people!
- The bounding box MUST extend all the way edge-to-edge to the 4 physical corners/edges where the photographic paper print meets the album backing page.
- Do NOT mistake the floor or wall INSIDE the photo for the album background! Only the album page backing sheet (with binder holes, stars, or memo lines) is background.

CRITICAL RULE 2: MULTI-PHOTO SEPARATION — TOP & BOTTOM STACKED PHOTOS (4x6 ALBUM SLEEVES)
- In traditional 4x6 photo albums, pages frequently contain TWO HORIZONTAL (3:2 aspect ratio) PHOTOS STACKED VERTICALLY (Top photo and Bottom photo)!
- Look for the horizontal line/gap/groove, clear plastic sleeve seam, or white/star-patterned margin separating the top photo from the bottom photo around the middle (y ≈ 0.46 to 0.54).
- CRITICAL WARNING ON SAME-BACKGROUND SCENES:
  Even if the top photo and bottom photo have the EXACT SAME BACKGROUND (e.g. red running track, sports field, classroom, birthday party, or grass), THEY ARE TWO SEPARATE INDEPENDENT PHYSICAL PRINTS!
- ABSOLUTELY FORBIDDEN: NEVER COMBINE THEM INTO ONE TALL GIANT PHOTO! A vintage 4x6 photo print is NEVER a tall vertical rectangle covering the entire page!
- STRICT RULE: YOU MUST RETURN TWO DISTINCT BOUNDING BOXES FOR TOP AND BOTTOM PHOTOS!
  * Photo 1 (Top): from top edge to the middle horizontal sleeve seam.
  * Photo 2 (Bottom): from middle horizontal sleeve seam to bottom edge.
- If photos are placed side-by-side or in a 2x2 grid, each physical photo MUST be detected as an independent bounding box.
- Only if the page is genuinely a single 8x10 full-page studio portrait without any middle plastic sleeve line should you return 1 photo.

CRITICAL RULE 3: ORIENTED QUADRILATERAL PRECISION (PRESERVE TILT & CORNERS)
- Photographs in albums or scans often have slight skew, slant, or phone camera perspective angles (2° to 15°).
- You MUST provide the exact 4 physical paper corners in "polygon" [Top-Left, Top-Right, Bottom-Right, Bottom-Left] normalized between 0.0000 and 1.0000.
- "box_2d" serves as the tight outer envelope [ymin, xmin, ymax, xmax] (0 to 1000).
========================================================================

OUTPUT FORMAT:
Return strictly a JSON object adhering to:
{
  "photos": [
    {
      "polygon": [
        {"x": 0.045, "y": 0.058},
        {"x": 0.952, "y": 0.061},
        {"x": 0.948, "y": 0.482},
        {"x": 0.046, "y": 0.479}
      ],
      "box_2d": [58, 45, 482, 952],
      "rotation": 0,
      "reason": "Top horizontal photo of sports day track field"
    },
    {
      "polygon": [
        {"x": 0.046, "y": 0.518},
        {"x": 0.951, "y": 0.521},
        {"x": 0.949, "y": 0.958},
        {"x": 0.045, "y": 0.955}
      ],
      "box_2d": [518, 45, 958, 951],
      "rotation": 0,
      "reason": "Bottom horizontal photo of kids performance under tent"
    }
  ]
}

SPECIFICATION:
- "polygon": 4 precise corner vertices [TL, TR, BR, BL] of the physical paper print, normalized between 0.0000 and 1.0000.
- "box_2d": [ymin, xmin, ymax, xmax] as normalized integers from 0 to 1000 representing the bounding box envelope of the physical photographic print.
- "rotation": Determine its natural orientation (human body gravity, heads pointing up, readable date stamps/text, horizon upright). Specify how many degrees CLOCKWISE the cropped photo must be rotated to be upright: 0, 90, 180, or 270.`;

      const requestBody = {
        contents: [
          {
            parts: [
              { text: systemPrompt },
              {
                inlineData: {
                  mimeType: mimeType,
                  data: base64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1
        }
      };

      const tier = this.getTier();
      const cacheExpired = !this.cacheFetchedAt || (Date.now() - this.cacheFetchedAt) >= CACHE_TTL_MS;

      // 若無快取或已逾 24 小時，先行查詢線上最新視覺模型清單
      if (!this.availableModels || this.availableModels.length === 0 || cacheExpired) {
        try {
          await this.fetchAvailableModels(apiKey, { signal: externalSignal });
        } catch (err) {
          if (err && err.name === 'AbortError') {
            throw new Error('Gemini 雲端分析逾時或已取消');
          }
        }
      }

      const triedModels = new Set();
      let queue = this.getEffectiveApiCandidates();
      let refreshedOn404 = false;

      let result = null;
      let lastErr = null;
      const versions = this.preferredApiVersion ? [this.preferredApiVersion, 'v1beta', 'v1'] : ['v1beta', 'v1'];
      const uniqueVersions = [...new Set(versions)];
      const perAttemptTimeoutMs = options.timeoutMs || 35000;

      outerLoop:
      while (queue.length > 0) {
        if (externalSignal && externalSignal.aborted) {
          throw new Error('Gemini 雲端分析逾時或已取消');
        }

        const m = queue.shift();
        if (!m || triedModels.has(m)) continue;
        triedModels.add(m);

        // 若模型是從 preferredApiVersion 的 ListModels 取得，優先只打該版本，僅於 404 時跨版本重試
        const versionsToTry = this.availableModels.includes(m)
          ? [this.preferredApiVersion || 'v1beta', ...uniqueVersions.filter(v => v !== (this.preferredApiVersion || 'v1beta'))]
          : uniqueVersions;

        for (const ver of versionsToTry) {
          const endpoint = `https://generativelanguage.googleapis.com/${ver}/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`;

          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const onExternalAbort = () => {
            if (controller) controller.abort();
          };
          if (externalSignal && controller) {
            if (externalSignal.aborted) controller.abort();
            else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          }
          const timeoutId = controller ? setTimeout(() => controller.abort(), perAttemptTimeoutMs) : null;

          try {
            const res = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey
              },
              body: JSON.stringify(requestBody),
              signal: controller ? controller.signal : undefined
            });

            if (timeoutId) clearTimeout(timeoutId);
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);

            if (res.ok) {
              result = await res.json();
              this.preferredApiVersion = ver;
              // 記憶該檔位最新可用模型，下次直達零重試（不覆寫使用者檔位偏好）
              this._rememberResolvedModel(tier, m);
              break outerLoop;
            }

            let errMessage = res.statusText;
            try {
              const errData = await res.json();
              errMessage = errData.error?.message || errMessage;
            } catch (_) {}

            const isKeyInvalid = res.status === 403 || errMessage.includes('API_KEY_INVALID') || errMessage.includes('key not valid');
            if (isKeyInvalid) {
              throw new Error(`API 權限異常或金鑰無效 (${errMessage})`);
            }

            lastErr = new Error(`[${m} / ${ver}] HTTP ${res.status}: ${errMessage}`);

            // 模型退役/下線 (404/410)：立即作廢舊快取並即時重抓最新可用清單自癒
            if (res.status === 404 || res.status === 410) {
              this._forgetResolvedModel(tier, m);
              if (!refreshedOn404) {
                refreshedOn404 = true;
                try {
                  await this.fetchAvailableModels(apiKey, { forceRefresh: true, signal: externalSignal });
                  const refreshedQueue = this.getEffectiveApiCandidates().filter(c => !triedModels.has(c));
                  queue = [...new Set([...refreshedQueue, ...queue])];
                } catch (_) {}
              }
              // 若已刷新最新線上清單且確認此模型已下線，直接跳下一個最新模型不浪費重複請求
              if (this.availableModels.length > 0 && !this.availableModels.includes(m)) {
                break;
              }
              continue; // 否則嘗試切換另一個 API 版本
            }

            // 429 配額限制 / 503 服務忙碌等非版本問題，直接跳下一個候選模型，避免重複打 v1/v1beta
            break;
          } catch (callErr) {
            if (timeoutId) clearTimeout(timeoutId);
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);

            if (callErr.name === 'AbortError') {
              if (externalSignal && externalSignal.aborted) {
                throw new Error('Gemini 雲端分析逾時或已取消');
              }
              lastErr = new Error(`模型 [${m}] 雲端分析逾時，請確認網路連線`);
            } else if (callErr.message && callErr.message.includes('API 權限異常')) {
              throw callErr;
            } else {
              lastErr = callErr;
            }
            break;
          }
        }
      }

      if (!result) {
        throw lastErr || new Error('Gemini API 請求未成功，請確認網路連線與 API 金鑰');
      }

      const candidateText = extractResponseText(result);
      if (!candidateText) {
        throw new Error('Gemini API 未回傳有效的分析結果');
      }

      let parsed;
      try {
        const cleanJson = candidateText.replace(/```json/gi, '').replace(/```/g, '').trim();
        parsed = JSON.parse(cleanJson);
      } catch (e) {
        const jsonMatch = candidateText.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
        if (jsonMatch) {
          parsed = JSON.parse(jsonMatch[0]);
        } else {
          throw new Error('Gemini 回傳格式非合法 JSON: ' + candidateText.slice(0, 80));
        }
      }

      const photosList = parsed.photos || parsed.regions || (Array.isArray(parsed) ? parsed : []);
      if (!photosList || photosList.length === 0) {
        return [];
      }

      const regions = [];
      photosList.forEach((item, idx) => {
        let points = null;

        // 權威策略 1: 優先採用真實四角透視多邊形 (Oriented Quad: polygon / corners / points)
        // 遵循電腦視覺透視校正第一性原理，保留實體相片在相簿插袋或手機翻拍時的自然傾角 (2°~15°)
        const rawPoly = item.polygon || item.corners || item.points;
        if (Array.isArray(rawPoly) && rawPoly.length === 4) {
          const parsedPts = rawPoly.map(pt => {
            let px = typeof pt.x === 'number' ? pt.x : parseFloat(pt[0]);
            let py = typeof pt.y === 'number' ? pt.y : parseFloat(pt[1]);

            if (px > 1.0 && px <= 100.0 && py <= 100.0) {
              px /= 100;
              py /= 100;
            } else if (px > 100.0) {
              px /= 1000;
              py /= 1000;
            }

            px = Math.max(0, Math.min(1, px));
            py = Math.max(0, Math.min(1, py));

            return {
              x: Math.round(px * naturalWidth),
              y: Math.round(py * naturalHeight)
            };
          });

          // 驗證四角非共線且形成有效四邊形
          const xs = parsedPts.map(p => p.x);
          const ys = parsedPts.map(p => p.y);
          const polyW = Math.max(...xs) - Math.min(...xs);
          const polyH = Math.max(...ys) - Math.min(...ys);
          if (polyW > naturalWidth * 0.05 && polyH > naturalHeight * 0.05) {
            points = parsedPts;
          }
        }

        // 降級策略 2: 若未提供 polygon 或四角異常，降級為外接包圍盒 box_2d: [ymin, xmin, ymax, xmax]
        if ((!points || points.length !== 4) && Array.isArray(item.box_2d) && item.box_2d.length === 4) {
          let ymin = parseFloat(item.box_2d[0]);
          let xmin = parseFloat(item.box_2d[1]);
          let ymax = parseFloat(item.box_2d[2]);
          let xmax = parseFloat(item.box_2d[3]);

          // 若為 0~1000 歸一化
          if (ymin > 1.0 || xmin > 1.0 || ymax > 1.0 || xmax > 1.0) {
            ymin /= 1000;
            xmin /= 1000;
            ymax /= 1000;
            xmax /= 1000;
          }

          ymin = Math.max(0, Math.min(1, ymin));
          xmin = Math.max(0, Math.min(1, xmin));
          ymax = Math.max(0, Math.min(1, ymax));
          xmax = Math.max(0, Math.min(1, xmax));

          if (xmax > xmin && ymax > ymin) {
            points = [
              { x: Math.round(xmin * naturalWidth), y: Math.round(ymin * naturalHeight) }, // TL
              { x: Math.round(xmax * naturalWidth), y: Math.round(ymin * naturalHeight) }, // TR
              { x: Math.round(xmax * naturalWidth), y: Math.round(ymax * naturalHeight) }, // BR
              { x: Math.round(xmin * naturalWidth), y: Math.round(ymax * naturalHeight) }  // BL
            ];
          }
        }

        if (!points || points.length !== 4) return;

        let ordered = points;
        if (typeof window !== 'undefined' && window.photoDetector && typeof window.photoDetector.orderPoints === 'function') {
          ordered = window.photoDetector.orderPoints(points);
        }

        const minX = Math.min(...ordered.map(p => p.x));
        const maxX = Math.max(...ordered.map(p => p.x));
        const minY = Math.min(...ordered.map(p => p.y));
        const maxY = Math.max(...ordered.map(p => p.y));
        const area = (maxX - minX) * (maxY - minY);
        const totalArea = naturalWidth * naturalHeight;
        if (area < totalArea * 0.015) {
          return;
        }

        // 語義視覺朝向自動擺正 (0, 90, 180, 270)
        let rot = 0;
        if (typeof item.rotation === 'number') {
          rot = [0, 90, 180, 270].includes(item.rotation) ? item.rotation : (Math.round(item.rotation / 90) * 90) % 360;
        } else if (typeof item.orientation === 'number') {
          rot = [0, 90, 180, 270].includes(item.orientation) ? item.orientation : 0;
        }
        if (rot < 0) rot = (rot + 360) % 360;

        regions.push({
          id: 'gemini-' + Date.now() + '-' + (idx + 1) + '-' + Math.random().toString(36).substr(2, 4),
          name: `相片 ${idx + 1}`,
          corners: ordered,
          polygon: ordered,
          rotation: rot,
          approved: false,
          status: 'pending',
          source: 'gemini-vision',
          orientationReason: item.reason || item.description || ''
        });
      });

      return regions;
    }
  }

  if (typeof window !== 'undefined') {
    window.geminiDetector = new GeminiDetector();
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      GeminiDetector,
      normalizeTier,
      isDeprecatedLegacyId,
      isVisionCapableGeminiModel,
      parseModelVersion,
      rankModelsForTier,
      extractResponseText
    };
  }
})();
