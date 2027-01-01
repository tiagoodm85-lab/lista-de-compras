/**
 * @fileoverview BYOK (Bring Your Own Key) Receipt Scanner module for Compra & Despensa.
 * @architecture Compresses receipt photos client-side into base64 JPEG and queries the
 * Gemini Vision REST endpoint using a user-supplied API key stored solely in localStorage.
 * Aggregates duplicate receipt lines (by identical product name or UPC barcode) into
 * summed unit counts and strictly matches only genuine equivalents against active cart
 * item names (avoiding false matches like pasta sauce "CLASSICO4CHE" -> "queijo" or
 * "CONDENS MILK" -> "leite", and never splitting identical UPC lines into variants like
 * "café" vs "café solúvel").
 */

const RECEIPT_SCANNER_KEY_STORAGE = "gemini_api_key_byok";
const RECEIPT_GEMINI_ENDPOINT =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";

/**
 * Reads the user's Gemini API key from localStorage.
 * @returns {string} Stored API key or empty string.
 */
function getStoredGeminiApiKey() {
    try {
        return (localStorage.getItem(RECEIPT_SCANNER_KEY_STORAGE) || "").trim();
    } catch (_err) {
        return "";
    }
}

/**
 * Saves or clears the user's Gemini API key in localStorage.
 * @param {string} rawKey - Gemini API key entered by the user.
 * @returns {void}
 */
function saveGeminiApiKey(rawKey) {
    try {
        const cleaned = (rawKey || "").trim();
        if (!cleaned) {
            localStorage.removeItem(RECEIPT_SCANNER_KEY_STORAGE);
        } else {
            localStorage.setItem(RECEIPT_SCANNER_KEY_STORAGE, cleaned);
        }
    } catch (_err) {
        // Ignore storage quota or private-mode restrictions.
    }
}

/**
 * Resizes and compresses a receipt image file into a base64 JPEG payload.
 * @param {File} file - Image selected or captured via mobile camera.
 * @param {number} [maxDimension=1600] - Maximum width or height in pixels.
 * @param {number} [quality=0.82] - JPEG compression quality (0 to 1).
 * @returns {Promise<{ mimeType: string, base64Data: string }>} Compressed image payload.
 */
function compressReceiptImageToBase64(file, maxDimension = 1600, quality = 0.82) {
    return new Promise((resolve, reject) => {
        if (!file) {
            reject(new Error("Nenhuma imagem selecionada."));
            return;
        }

        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Falha ao ler a foto do recibo."));
        reader.onload = () => {
            const img = new Image();
            img.onerror = () => reject(new Error("Não foi possível carregar a imagem selecionada."));
            img.onload = () => {
                let targetW = img.naturalWidth || img.width;
                let targetH = img.naturalHeight || img.height;

                // Why: Downscaling large phone photos keeps Vision API latency and payload size low.
                if (targetW > maxDimension || targetH > maxDimension) {
                    if (targetW >= targetH) {
                        targetH = Math.round((targetH * maxDimension) / targetW);
                        targetW = maxDimension;
                    } else {
                        targetW = Math.round((targetW * maxDimension) / targetH);
                        targetH = maxDimension;
                    }
                }

                const canvas = document.createElement("canvas");
                canvas.width = targetW;
                canvas.height = targetH;
                const ctx = canvas.getContext("2d");
                if (!ctx) {
                    reject(new Error("Não foi possível processar a imagem no navegador."));
                    return;
                }

                ctx.drawImage(img, 0, 0, targetW, targetH);
                const dataUrl = canvas.toDataURL("image/jpeg", quality);
                const base64Data = dataUrl.split(",")[1] || "";
                if (!base64Data) {
                    reject(new Error("Falha ao converter a imagem para JPEG."));
                    return;
                }

                resolve({ mimeType: "image/jpeg", base64Data });
            };
            img.src = String(reader.result || "");
        };
        reader.readAsDataURL(file);
    });
}

/**
 * Safely parses JSON returned by Gemini Vision, stripping markdown code fences if present,
 * and aggregates duplicate receipt lines by UPC barcode (when present) or normalized item
 * name by summing their unit counts.
 * @param {string} rawText - Model output text.
 * @returns {Array<{ nome: string, unidades: number, precoUnitario?: number }>} Normalized aggregated items.
 */
function parseReceiptJsonItems(rawText) {
    const cleaned = String(rawText || "")
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/```\s*$/i, "")
        .trim();

    if (!cleaned) return [];

    const parsed = JSON.parse(cleaned);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);

    // Why: Aggregate repeated receipt lines in JS (by UPC first, then normalized name)
    // as a deterministic safety net even if the Vision model emits separate rows.
    const aggregated = new Map();

    list.forEach((entry) => {
        const rawName = (entry?.nome || entry?.name || "").toString().trim().toLowerCase();
        const rawUpc = (entry?.upc || entry?.codigoBarras || "").toString().replace(/\D/g, "");
        if (!rawName) return;

        const groupKey = rawUpc ? `upc:${rawUpc}` : `name:${rawName}`;

        const qtyNum = Number(entry?.unidades ?? entry?.quantity ?? 1);
        const unidades = Number.isFinite(qtyNum) && qtyNum > 0 ? Math.max(1, Math.round(qtyNum)) : 1;

        const priceNum = Number(entry?.precoUnitario ?? entry?.unitPrice);
        const hasValidPrice = Number.isFinite(priceNum) && priceNum >= 0;

        if (aggregated.has(groupKey)) {
            const existing = aggregated.get(groupKey);
            existing.unidades += unidades;
            if (hasValidPrice) existing.precoUnitario = priceNum;
        } else {
            const item = { nome: rawName, unidades };
            if (hasValidPrice) item.precoUnitario = priceNum;
            aggregated.set(groupKey, item);
        }
    });

    return Array.from(aggregated.values());
}

/**
 * Scans a receipt image using Gemini Vision and returns normalized, aggregated grocery items.
 * @param {File} file - Receipt photo file.
 * @param {string} [overrideApiKey] - Optional API key overriding localStorage.
 * @param {Array<string>} [cartItemNames=[]] - Active cart item names to help map abbreviations cleanly.
 * @returns {Promise<Array<{ nome: string, unidades: number, precoUnitario?: number }>>} Extracted items.
 */
async function scanReceiptWithGemini(file, overrideApiKey, cartItemNames = []) {
    const apiKey = (overrideApiKey || getStoredGeminiApiKey()).trim();
    if (!apiKey) {
        throw new Error("Configure sua chave da API do Gemini (BYOK) antes de escanear.");
    }

    const { mimeType, base64Data } = await compressReceiptImageToBase64(file);

    const normalizedCart = Array.isArray(cartItemNames)
        ? cartItemNames.map((n) => String(n || "").trim().toLowerCase()).filter(Boolean)
        : [];

    const cartHint = normalizedCart.length > 0
        ? [
            `CURRENT SHOPPING CART ITEMS: [${normalizedCart.join(", ")}].`,
            "STRICT MATCHING RULE: Map a receipt line to an EXACT lowercase cart name ONLY when it is truly the SAME core product (e.g., 'HOMO MILK' -> 'leite', 'MARBLE CHEDD' -> 'queijo', 'GV CLASSIC' -> 'cafe').",
            "DO NOT match flavored products, sauces, canned derivatives, or different categories to a basic cart item (e.g., 'CLASSICO4CHE' is 'molho de tomate' NOT 'queijo'; 'CONDENS MILK' is 'leite condensado' NOT 'leite'; 'CREAM CHEESE' is NOT 'queijo' unless the cart specifically has it)."
        ].join(" ")
        : "";

    const prompt = [
        "Analyze this grocery store receipt photo and extract ONLY the purchased food/household items.",
        "Ignore subtotals, taxes (HST/GST), loyalty points, discounts/negative lines, payment lines, BOB Count lines, and store headers.",
        "CRITICAL — DUPLICATE LINES & SAME UPC: If the exact same product name OR the exact same barcode/UPC digits appear on multiple separate lines (e.g., two lines of 'GV CLASSIC 627735271070 $14.92 D'), you MUST treat them as the EXACT SAME product, use the EXACT same 'nome' and 'upc', COMBINE them into ONE single entry, and SUM the total unit quantity (e.g., unidades: 2).",
        "NEVER invent different variants (such as 'café' vs 'café solúvel') for identical lines or identical UPC codes.",
        "Also detect explicit unit multipliers (e.g., '2x', '3@', 'QTY 2'). Default to 1 if single line without multiplier.",
        cartHint,
        "For items NOT in the cart list, translate abbreviated English or Portuguese names into distinct, accurate lowercase Brazilian Portuguese product names (keep distinct items separate, e.g., 'molho 4 queijos', 'leite condensado').",
        "Respond strictly with a JSON array matching this schema (no markdown, no explanation):",
        '[{"nome": "leite", "upc": "064420000200", "unidades": 2, "precoUnitario": 7.09}]'
    ].filter(Boolean).join(" ");

    // Why: send the BYOK key in the x-goog-api-key header instead of the URL
    // query string (URLs leak into logs/history), and bound the wait with a
    // timeout so a hung request does not leave the scanner spinning forever.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000);
    let response;
    try {
        response = await fetch(RECEIPT_GEMINI_ENDPOINT, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
            contents: [
                {
                    parts: [
                        { text: prompt },
                        {
                            inline_data: {
                                mime_type: mimeType,
                                data: base64Data
                            }
                        }
                    ]
                }
            ],
            generationConfig: {
                temperature: 0.1,
                responseMimeType: "application/json"
            }
        })
        });
    } catch (err) {
        if (err && err.name === "AbortError") {
            throw new Error("Tempo esgotado ao ler o recibo (60s). Tente novamente.");
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
    }

    if (!response.ok) {
        let detail = "";
        try {
            const errJson = await response.json();
            detail = errJson?.error?.message || "";
        } catch (_err) {
            detail = "";
        }
        throw new Error(detail || `Erro na API Gemini (${response.status}). Verifique sua chave.`);
    }

    const data = await response.json();
    const rawOutput = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return parseReceiptJsonItems(rawOutput);
}


/** Accent-insensitive key for matching receipt rows to estoque/produtos. */
function receiptNameKey(raw) {
    return String(raw || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Pure import plan: reviewed rows -> shared-pantry operations.
 * Removed/invalid rows skipped; duplicates aggregate; existing estoque
 * (accent-insensitive) gets stock summed, missing items are created.
 */
function buildReceiptImportPlan(reviewItems, inventoryItems) {
    const byKey = new Map();
    (Array.isArray(inventoryItems) ? inventoryItems : []).forEach((doc) => {
        const key = receiptNameKey(doc && doc.nome);
        if (key && !byKey.has(key)) byKey.set(key, doc);
    });
    const grouped = new Map();
    (Array.isArray(reviewItems) ? reviewItems : []).forEach((row) => {
        if (!row || row.removido || row.removed) return;
        const nome = String(row.nome || "").trim().toLowerCase();
        const key = receiptNameKey(nome);
        const qty = Math.round(Number(row.unidades ?? row.quantidadeComprada ?? row.quantidade));
        if (!key || !Number.isFinite(qty) || qty <= 0) return;
        const price = Number(row.precoUnitario ?? row.preco);
        const prev = grouped.get(key);
        if (prev) {
            prev.quantidade += qty;
            if (Number.isFinite(price) && price > 0) prev.precoUnitario = price;
        } else {
            grouped.set(key, { nome, nomeNormalizado: key, quantidade: qty,
                precoUnitario: Number.isFinite(price) && price > 0 ? price : null });
        }
    });
    return Array.from(grouped.values()).map((row) => {
        const existing = byKey.get(row.nomeNormalizado) || null;
        const currentQty = existing ? Math.max(0, Math.trunc(Number(existing.quantidadeAtual) || 0)) : 0;
        return { ...row, existingId: existing ? existing.id || null : null,
            isNew: !existing, currentQty, nextQty: currentQty + row.quantidade };
    });
}

/** Stable fingerprint to warn/block importing the same receipt twice. */
function receiptFingerprint(items, mercado) {
    const rows = (Array.isArray(items) ? items : [])
        .map((i) => [receiptNameKey(i.nome), Math.round(Number(i.unidades) || 1),
            Number(i.precoUnitario) > 0 ? Number(i.precoUnitario).toFixed(2) : ""].join(":"))
        .sort().join("|");
    return receiptNameKey(mercado) + "#" + rows;
}

window.ReceiptScannerModule = {
    RECEIPT_SCANNER_KEY_STORAGE,
    getStoredGeminiApiKey,
    saveGeminiApiKey,
    compressReceiptImageToBase64,
    scanReceiptWithGemini,
    parseReceiptJsonItems,
    buildReceiptImportPlan,
    receiptFingerprint
};