/**
 * @fileoverview Client-side receipt OCR (Gemini Vision BYOK) and optional barcode
 * scanner module for Tio do Estoque / Entry in my Pantry.
 *
 * @architecture
 * - Pure Vanilla JS (ES5/ES6 browser global `window.ScannerCamera`) with zero build steps.
 * - Compresses receipt photos client-side via HTML5 Canvas before sending to Gemini Vision.
 * - Reads user-supplied API key exclusively from `localStorage` (BYOK — Bring Your Own Key).
 * - Never writes directly to Firestore; returns normalized staging data to `script.js`
 *   so the user can review and merge with `aguardando_guardar` before `writeBatch()`.
 * - Provides optional barcode scanning via native `BarcodeDetector` + Open Food Facts API.
 */

(function (global) {
  "use strict";

  // =========================================================================
  // CONSTANTS & CONFIGURATION
  // =========================================================================

  const STORAGE_KEY_GEMINI = "pantry_byok_gemini_api_key";
  const MAX_IMAGE_WIDTH = 1280;
  const JPEG_QUALITY = 0.75;
  const GEMINI_MODEL = "gemini-3.5-flash-lite";
  const LOW_CONFIDENCE_THRESHOLD = 0.75;

  const VALID_STORAGE_LOCATIONS = ["geladeira", "despensa", "freezer", "fruteira"];
  const VALID_ITEM_TYPES = ["alimento", "bebida", "limpeza", "higiene", "outro"];

  // =========================================================================
  // NORMALIZATION & BYOK KEY MANAGEMENT
  // =========================================================================

  /**
   * Normalizes a product name for accent-insensitive, case-insensitive matching
   * across Firestore collections (`estoque`, `lista_compras`, `aguardando_guardar`).
   *
   * @param {string} rawText - Raw product name or receipt label.
   * @returns {string} Normalized alphanumeric string with single spaces.
   */
  function normalizeName(rawText) {
    if (!rawText || typeof rawText !== "string") {
      return "";
    }
    return rawText
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Retrieves the user's BYOK Gemini API key stored locally on this device.
   *
   * @returns {string} API key string, or empty string if not configured.
   */
  function getApiKey() {
    try {
      return (global.localStorage.getItem(STORAGE_KEY_GEMINI) || "").trim();
    } catch (_err) {
      return "";
    }
  }

  /**
   * Persists the user's BYOK Gemini API key exclusively in local device storage.
   *
   * @param {string} apiKey - Google AI Studio API key.
   * @returns {boolean} True when saved successfully, false otherwise.
   */
  function saveApiKey(apiKey) {
    try {
      const cleaned = String(apiKey || "").trim();
      if (!cleaned) {
        global.localStorage.removeItem(STORAGE_KEY_GEMINI);
        return true;
      }
      global.localStorage.setItem(STORAGE_KEY_GEMINI, cleaned);
      return true;
    } catch (_err) {
      return false;
    }
  }

  /**
   * Removes the stored BYOK Gemini API key from this device.
   */
  function clearApiKey() {
    try {
      global.localStorage.removeItem(STORAGE_KEY_GEMINI);
    } catch (_err) {
      // Storage may be unavailable in restricted browsing modes.
    }
  }

  // =========================================================================
  // CLIENT-SIDE IMAGE COMPRESSION (HTML5 CANVAS)
  // =========================================================================

  /**
   * Compresses an image File into a resized JPEG base64 payload (no data-URL prefix).
   * Why: supermarket receipts are often 4–12 MB on mobile; resizing to <= 1280px
   * keeps upload latency low and preserves receipt text legibility.
   *
   * @param {File|Blob} file - Image file selected from camera or gallery.
   * @param {number} [maxWidth=1280] - Maximum width in pixels.
   * @param {number} [quality=0.75] - JPEG compression quality (0.0 to 1.0).
   * @returns {Promise<{base64: string, mimeType: string, width: number, height: number}>}
   * @throws {Error} When the file cannot be decoded as an image.
   */
  function compressImageToBase64(file, maxWidth = MAX_IMAGE_WIDTH, quality = JPEG_QUALITY) {
    return new Promise((resolve, reject) => {
      if (!file) {
        reject(new Error("No image file provided."));
        return;
      }

      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Failed to read image file."));
      reader.onload = (event) => {
        const img = new Image();
        img.onerror = () => reject(new Error("Failed to decode image file."));
        img.onload = () => {
          const scale = img.width > maxWidth ? maxWidth / img.width : 1;
          const targetWidth = Math.max(1, Math.round(img.width * scale));
          const targetHeight = Math.max(1, Math.round(img.height * scale));

          const canvas = document.createElement("canvas");
          canvas.width = targetWidth;
          canvas.height = targetHeight;

          const ctx = canvas.getContext("2d");
          if (!ctx) {
            reject(new Error("Canvas 2D context is unavailable."));
            return;
          }

          ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
          const dataUrl = canvas.toDataURL("image/jpeg", quality);
          const base64 = dataUrl.split(",")[1] || "";

          resolve({
            base64,
            mimeType: "image/jpeg",
            width: targetWidth,
            height: targetHeight
          });
        };
        img.src = event.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // =========================================================================
  // GEMINI VISION RECEIPT EXTRACTION (ADR-001.6 / ADR-001.11 / ADR-001.18)
  // =========================================================================

  /**
   * Builds the extraction prompt enforcing the exact JSON contract defined in ADR-001.11.
   * Why: Canadian supermarket receipts (e.g., Walmart) print identical items as separate
   * lines with the same UPC barcode; explicitly requiring grouping prevents split entries
   * with inconsistent translated names (e.g., "Café" vs "Café solúvel").
   *
   * @returns {string} System/user prompt for Gemini Vision.
   */
  function buildReceiptPrompt() {
    return [
      "You are an expert grocery receipt parser for Canadian and Brazilian supermarkets",
      "(e.g., Walmart, No Frills, Food Basics, Sobeys, Costco, Zehrs, Superstore).",
      "Analyze the receipt image and return ONLY valid JSON matching this exact schema:",
      "{",
      '  "mercadoDetectado": "Store name or empty string",',
      '  "dataRecibo": "YYYY-MM-DD or empty string",',
      '  "itens": [',
      "    {",
      '      "textoOriginal": "Exact line printed on receipt (include UPC if visible)",',
      '      "codigoBarras": "UPC/barcode digits if printed on line, else empty string",',
      '      "nome": "Clean human-readable product name in Portuguese (e.g., Leite, Cafe, Macarrao)",',
      '      "nomeNormalizado": "lowercase ascii normalized name",',
      '      "quantidadeComprada": 1,',
      '      "volumePorUnidade": null,',
      '      "unidadeMedida": "",',
      '      "tipoItem": "alimento",',
      '      "localSugerido": "despensa",',
      '      "confianca": 0.9,',
      '      "requerRevisao": false',
      "    }",
      "  ]",
      "}",
      "Rules:",
      "- Exclude taxes (HST/GST), subtotals, totals, payment lines, loyalty points, and discounts.",
      "- CRITICAL — DUPLICATE LINES & SAME UPC: If two or more lines on the receipt have the exact same text OR the exact same barcode/UPC digits (e.g., two lines of 'GV CLASSIC 627735271070'), you MUST treat them as the SAME product, translate them with the exact same 'nome', and combine them into a SINGLE JSON entry summing 'quantidadeComprada' (e.g., quantidadeComprada: 2).",
      "- NEVER invent different variants (like 'Café' vs 'Café solúvel') for identical lines or identical UPC codes.",
      "- Translate cryptic receipt abbreviations cleanly (e.g., 'GRT VAL MLK 2%' or 'SEAL HOMO MK' -> 'Leite', 'GV CLASSIC' -> 'Café', 'SEAL 18 CRM' -> 'Creme de Leite', 'GVFUSILLI' -> 'Macarrão').",
      "- quantidadeComprada MUST be a positive whole integer (packages/units bought). Use explicit multipliers (e.g., '2 x', '3 @') or repeated identical lines to compute the total.",
      "- Extract weight/volume (kg, g, lb, L, ml) into volumePorUnidade (number) and unidadeMedida (string) ONLY as reference metadata.",
      "- localSugerido must be one of: geladeira, despensa, freezer, fruteira.",
      "- tipoItem must be one of: alimento, bebida, limpeza, higiene, outro.",
      "- Set requerRevisao to true whenever confianca < 0.75 or when text is blurry/ambiguous.",
      "- Return JSON only, without markdown fences."
    ].join("\n");
  }

  /**
   * Parses and sanitizes the raw JSON text returned by Gemini Vision.
   *
   * @param {string} rawText - Model output string.
   * @returns {{mercadoDetectado: string, dataRecibo: string, itens: Array<Object>}}
   */
  function sanitizeReceiptPayload(rawText) {
    const cleaned = String(rawText || "")
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    const parsed = JSON.parse(cleaned);
    const rawItems = Array.isArray(parsed && parsed.itens) ? parsed.itens : [];

    const itens = rawItems
      .map((item) => {
        const name = String(item && item.nome ? item.nome : "").trim();
        const originalText = String(item && item.textoOriginal ? item.textoOriginal : name).trim();
        const barcode = String(item && item.codigoBarras ? item.codigoBarras : "").replace(/\D/g, "");
        const normalized = normalizeName(item && item.nomeNormalizado ? item.nomeNormalizado : name);

        if (!name || !normalized) {
          return null;
        }

        const rawQty = Number(item && item.quantidadeComprada);
        const qty = Number.isFinite(rawQty) && rawQty >= 1 ? Math.round(rawQty) : 1;

        const rawConf = Number(item && item.confianca);
        const confianca = Number.isFinite(rawConf)
          ? Math.min(1, Math.max(0, rawConf))
          : 0.5;

        const rawVol = item && item.volumePorUnidade !== null && item.volumePorUnidade !== ""
          ? Number(item.volumePorUnidade)
          : null;
        const volumePorUnidade = Number.isFinite(rawVol) && rawVol > 0 ? rawVol : null;

        const localRaw = String(item && item.localSugerido ? item.localSugerido : "despensa").toLowerCase();
        const localSugerido = VALID_STORAGE_LOCATIONS.includes(localRaw) ? localRaw : "despensa";

        const typeRaw = String(item && item.tipoItem ? item.tipoItem : "alimento").toLowerCase();
        const tipoItem = VALID_ITEM_TYPES.includes(typeRaw) ? typeRaw : "alimento";

        return {
          textoOriginal: originalText,
          codigoBarras: barcode,
          nome: name,
          nomeNormalizado: normalized,
          quantidadeComprada: qty,
          volumePorUnidade,
          unidadeMedida: String(item && item.unidadeMedida ? item.unidadeMedida : "").trim(),
          tipoItem,
          localSugerido,
          confianca,
          requerRevisao: Boolean(item && item.requerRevisao) || confianca < LOW_CONFIDENCE_THRESHOLD
        };
      })
      .filter(Boolean);

    return {
      mercadoDetectado: String(parsed && parsed.mercadoDetectado ? parsed.mercadoDetectado : "").trim(),
      dataRecibo: String(parsed && parsed.dataRecibo ? parsed.dataRecibo : "").trim(),
      itens
    };
  }

  /**
   * Compresses a receipt image and extracts structured items via Gemini Vision (BYOK).
   *
   * @param {File|Blob} file - Receipt image captured by camera or picked from gallery.
   * @param {string} [explicitApiKey] - Optional key override; falls back to `localStorage`.
   * @returns {Promise<{mercadoDetectado: string, dataRecibo: string, itens: Array<Object>}>}
   * @throws {Error} When API key is missing, network fails, or response cannot be parsed.
   */
  async function processReceiptImage(file, explicitApiKey) {
    const apiKey = String(explicitApiKey || getApiKey()).trim();
    if (!apiKey) {
      const error = new Error("BYOK_KEY_MISSING");
      error.code = "BYOK_KEY_MISSING";
      throw error;
    }

    const compressed = await compressImageToBase64(file);
    const endpoint =
      "[https://generativelanguage.googleapis.com/v1beta/models/](https://generativelanguage.googleapis.com/v1beta/models/)" +
      encodeURIComponent(GEMINI_MODEL) +
      ":generateContent?key=" +
      encodeURIComponent(apiKey);

    const requestBody = {
      contents: [
        {
          parts: [
            { text: buildReceiptPrompt() },
            {
              inline_data: {
                mime_type: compressed.mimeType,
                data: compressed.base64
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json"
      }
    };

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error("Gemini Vision API error (" + response.status + "): " + errText.slice(0, 160));
    }

    const data = await response.json();
    const candidateText =
      data &&
      data.candidates &&
      data.candidates[0] &&
      data.candidates[0].content &&
      data.candidates[0].content.parts &&
      data.candidates[0].content.parts[0] &&
      data.candidates[0].content.parts[0].text;

    if (!candidateText) {
      throw new Error("Gemini Vision returned an empty response.");
    }

    return sanitizeReceiptPayload(candidateText);
  }

  // =========================================================================
  // CART & INVENTORY MERGE ENGINE (IN-MEMORY, PRE-WRITEBATCH)
  // =========================================================================

  /**
   * Deduplicates receipt items before cart matching by grouping entries that share
   * the same UPC barcode (`codigoBarras`) or the same normalized name (`nomeNormalizado`).
   * Why: even if the Vision model emits repeated receipt lines separately, summing them
   * here guarantees a single consolidated card with the accurate quantity.
   *
   * @param {Array<Object>} receiptItems - Sanitized items from `processReceiptImage`.
   * @returns {Array<Object>} Consolidated list of unique receipt items.
   */
  function consolidateReceiptDuplicates(receiptItems) {
    const safeReceipt = Array.isArray(receiptItems) ? receiptItems : [];
    const grouped = new Map();

    safeReceipt.forEach((rec) => {
      const barcode = String(rec && rec.codigoBarras ? rec.codigoBarras : "").replace(/\D/g, "");
      const normName = normalizeName(rec && (rec.nomeNormalizado || rec.nome));
      if (!normName && !barcode) {
        return;
      }

      const groupKey = barcode ? "upc:" + barcode : "name:" + normName;
      const qty = Math.max(1, Math.round(Number(rec.quantidadeComprada) || 1));

      if (!grouped.has(groupKey)) {
        grouped.set(groupKey, {
          ...rec,
          codigoBarras: barcode,
          nomeNormalizado: normName,
          quantidadeComprada: qty,
          textoOriginal: rec.textoOriginal || ""
        });
        return;
      }

      const existing = grouped.get(groupKey);
      existing.quantidadeComprada += qty;

      if (rec.textoOriginal && !existing.textoOriginal.includes(rec.textoOriginal)) {
        existing.textoOriginal = existing.textoOriginal
          ? existing.textoOriginal + " | " + rec.textoOriginal
          : rec.textoOriginal;
      }

      existing.confianca = Math.min(
        typeof existing.confianca === "number" ? existing.confianca : 0.8,
        typeof rec.confianca === "number" ? rec.confianca : 0.8
      );
      existing.requerRevisao = Boolean(existing.requerRevisao || rec.requerRevisao);
    });

    return Array.from(grouped.values());
  }

  /**
   * Merges extracted receipt items with the current `aguardando_guardar` queue
   * and `estoque` snapshot in memory without mutating Firestore.
   *
   * Why: ensures duplicate receipt lines are summed first, items already checked
   * into the cart are consolidated into one review card, while cart-only items
   * remain visible for manual adjustment or discard.
   *
   * @param {Array<Object>} receiptItems - Items returned by `processReceiptImage`.
   * @param {Array<Object>} awaitingItems - Snapshot docs from `aguardando_guardar`.
   * @param {Array<Object>} stockItems - Snapshot docs from `estoque`.
   * @returns {Array<Object>} Unified staging array ready for the review modal.
   */
  function mergeReceiptWithCart(receiptItems, awaitingItems, stockItems) {
    const consolidatedReceipt = consolidateReceiptDuplicates(receiptItems);
    const safeAwaiting = Array.isArray(awaitingItems) ? awaitingItems : [];
    const safeStock = Array.isArray(stockItems) ? stockItems : [];

    const awaitingByNorm = new Map();
    safeAwaiting.forEach((doc) => {
      const key = normalizeName(doc.nomeNormalizado || doc.nome);
      if (key && !awaitingByNorm.has(key)) {
        awaitingByNorm.set(key, doc);
      }
    });

    const stockByNorm = new Map();
    safeStock.forEach((doc) => {
      const key = normalizeName(doc.nomeNormalizado || doc.nome);
      if (key && !stockByNorm.has(key)) {
        stockByNorm.set(key, doc);
      }
    });

    const matchedAwaitingKeys = new Set();
    const staging = [];

    consolidatedReceipt.forEach((rec, index) => {
      const key = normalizeName(rec.nomeNormalizado || rec.nome);
      const awaitingDoc = awaitingByNorm.get(key) || null;
      const stockDoc = stockByNorm.get(key) || null;

      if (awaitingDoc) {
        matchedAwaitingKeys.add(key);
      }

      staging.push({
        idTemp: "rec_" + Date.now() + "_" + index,
        nome: rec.nome,
        nomeNormalizado: key,
        codigoBarras: rec.codigoBarras || "",
        textoOriginalRecibo: rec.textoOriginal || "",
        quantidadeComprada: Math.max(1, Math.round(Number(rec.quantidadeComprada) || 1)),
        volumePorUnidade: rec.volumePorUnidade || (stockDoc ? stockDoc.volumePorUnidade || null : null),
        unidadeMedida: rec.unidadeMedida || (stockDoc ? stockDoc.unidadeMedida || "" : ""),
        localSugerido: (stockDoc && stockDoc.local) || rec.localSugerido || "despensa",
        origem: "recibo_ocr",
        statusBadge: awaitingDoc ? "merged" : "new",
        confianca: typeof rec.confianca === "number" ? rec.confianca : 0.8,
        requerRevisao: Boolean(rec.requerRevisao),
        aguardandoDocId: awaitingDoc ? awaitingDoc.id || null : null,
        estoqueDocId: stockDoc ? stockDoc.id || null : null
      });
    });

    // Preserve cart items that were not detected in the receipt photo.
    safeAwaiting.forEach((doc, index) => {
      const key = normalizeName(doc.nomeNormalizado || doc.nome);
      if (!key || matchedAwaitingKeys.has(key)) {
        return;
      }

      const stockDoc = stockByNorm.get(key) || null;
      staging.push({
        idTemp: "cart_" + Date.now() + "_" + index,
        nome: doc.nome,
        nomeNormalizado: key,
        codigoBarras: "",
        textoOriginalRecibo: "",
        quantidadeComprada: Math.max(1, Math.round(Number(doc.quantidadeComprada) || 1)),
        volumePorUnidade: stockDoc ? stockDoc.volumePorUnidade || null : null,
        unidadeMedida: stockDoc ? stockDoc.unidadeMedida || "" : "",
        localSugerido: (stockDoc && stockDoc.local) || doc.localSugerido || "despensa",
        origem: "carrinho",
        statusBadge: "cart_only",
        confianca: 1,
        requerRevisao: false,
        aguardandoDocId: doc.id || null,
        estoqueDocId: stockDoc ? stockDoc.id || null : null
      });
    });

    return staging;
  }

  // =========================================================================
  // OPTIONAL BARCODE SUPPORT (NATIVE BarcodeDetector + OPEN FOOD FACTS)
  // =========================================================================

  /**
   * Checks whether the current browser supports the native `BarcodeDetector` API.
   *
   * @returns {boolean}
   */
  function isBarcodeSupported() {
    return typeof global.BarcodeDetector === "function";
  }

  /**
   * Detects the first barcode from an image File using the native `BarcodeDetector` API.
   *
   * @param {File|Blob} file - Image containing a barcode (EAN-13, UPC-A, etc.).
   * @returns {Promise<string|null>} Decoded barcode string, or null if none found.
   */
  async function detectBarcodeFromImage(file) {
    if (!isBarcodeSupported()) {
      throw new Error("BARCODE_API_UNSUPPORTED");
    }

    const bitmap = await createImageBitmap(file);
    const detector = new global.BarcodeDetector({
      formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"]
    });
    const codes = await detector.detect(bitmap);
    if (bitmap.close) {
      bitmap.close();
    }
    return codes && codes.length > 0 ? String(codes[0].rawValue || "").trim() : null;
  }

  /**
   * Looks up product metadata by barcode using the free Open Food Facts API.
   *
   * @param {string} barcode - EAN/UPC barcode string.
   * @returns {Promise<Object|null>} Normalized staging item or null if not found.
   */
  async function lookupBarcodeOpenFoodFacts(barcode) {
    const cleanCode = String(barcode || "").replace(/\D/g, "");
    if (!cleanCode) {
      return null;
    }

    const url =
      "[https://world.openfoodfacts.org/api/v2/product/](https://world.openfoodfacts.org/api/v2/product/)" +
      encodeURIComponent(cleanCode) +
      ".json?fields=product_name,product_name_pt,brands,quantity";

    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }

    const data = await response.json();
    if (!data || data.status !== 1 || !data.product) {
      return null;
    }

    const name = (data.product.product_name_pt || data.product.product_name || "").trim();
    if (!name) {
      return null;
    }

    return {
      textoOriginal: "BARCODE:" + cleanCode,
      codigoBarras: cleanCode,
      nome: name,
      nomeNormalizado: normalizeName(name),
      quantidadeComprada: 1,
      volumePorUnidade: null,
      unidadeMedida: String(data.product.quantity || "").trim(),
      tipoItem: "alimento",
      localSugerido: "despensa",
      confianca: 0.9,
      requerRevisao: false
    };
  }

  // =========================================================================
  // PUBLIC API EXPORT
  // =========================================================================

  global.ScannerCamera = {
    normalizeName,
    getApiKey,
    saveApiKey,
    clearApiKey,
    compressImageToBase64,
    processReceiptImage,
    consolidateReceiptDuplicates,
    mergeReceiptWithCart,
    isBarcodeSupported,
    detectBarcodeFromImage,
    lookupBarcodeOpenFoodFacts
  };
})(window);