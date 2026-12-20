/**
 * @fileoverview BYOK (Bring Your Own Key) Receipt Scanner module for Compra & Despensa.
 * @architecture Compresses receipt photos client-side into base64 JPEG and queries the
 * Gemini Vision REST endpoint using a user-supplied API key stored solely in localStorage.
 * Returns normalized grocery items ({ nome, unidades, precoUnitario }) so checkoutModal
 * can pre-fill unit counts before committing to Firebase Firestore.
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
 * Safely parses JSON returned by Gemini Vision, stripping markdown code fences if present.
 * @param {string} rawText - Model output text.
 * @returns {Array<{ nome: string, unidades: number, precoUnitario?: number }>} Normalized items.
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

    return list
        .map((entry) => {
            const rawName = (entry?.nome || entry?.name || "").toString().trim().toLowerCase();
            if (!rawName) return null;

            const qtyNum = Number(entry?.unidades ?? entry?.quantity ?? 1);
            const unidades = Number.isFinite(qtyNum) && qtyNum > 0 ? Math.max(1, Math.round(qtyNum)) : 1;

            const priceNum = Number(entry?.precoUnitario ?? entry?.unitPrice);
            const item = { nome: rawName, unidades };
            if (Number.isFinite(priceNum) && priceNum >= 0) {
                item.precoUnitario = priceNum;
            }
            return item;
        })
        .filter(Boolean);
}

/**
 * Scans a receipt image using Gemini Vision and returns normalized grocery items in PT-BR.
 * @param {File} file - Receipt photo file.
 * @param {string} [overrideApiKey] - Optional API key overriding localStorage.
 * @returns {Promise<Array<{ nome: string, unidades: number, precoUnitario?: number }>>} Extracted items.
 */
async function scanReceiptWithGemini(file, overrideApiKey) {
    const apiKey = (overrideApiKey || getStoredGeminiApiKey()).trim();
    if (!apiKey) {
        throw new Error("Configure sua chave da API do Gemini (BYOK) antes de escanear.");
    }

    const { mimeType, base64Data } = await compressReceiptImageToBase64(file);

    const prompt = [
        "Analyze this grocery store receipt photo and extract ONLY the purchased food/household items.",
        "Ignore subtotals, taxes (HST/GST), loyalty points, discounts, payment lines, and store headers.",
        "Translate abbreviated English or Portuguese product names into clean, simple lowercase Brazilian Portuguese grocery names (e.g., 'NATREL MILK 2% 4L' -> 'leite', 'BANANAS ORG' -> 'banana', 'CHICKEN BREAST' -> 'peito de frango').",
        "Detect purchased unit quantities accurately (e.g., '2x', '3@', 'QTY 2'). Default to 1 if unspecified.",
        "Respond strictly with a JSON array matching this schema (no markdown, no explanation):",
        '[{"nome": "leite", "unidades": 2, "precoUnitario": 5.49}]'
    ].join(" ");

    const response = await fetch(`${RECEIPT_GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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

window.ReceiptScannerModule = {
    RECEIPT_SCANNER_KEY_STORAGE,
    getStoredGeminiApiKey,
    saveGeminiApiKey,
    compressReceiptImageToBase64,
    scanReceiptWithGemini
};
