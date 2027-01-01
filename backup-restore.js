/**
 * @fileoverview Portable JSON backup and restore module for Compra & Despensa.
 * @architecture Provides schema-validated JSON export and merge/replace import for
 * household stock (estoque), shopping list (lista_atual), product history (produtos),
 * and stores (mercados) so users can safeguard data locally and reduce cloud read/write
 * churn ahead of future IndexedDB and P2P/BYOC synchronization phases.
 */

const BACKUP_SCHEMA_VERSION = "1.0.0";
const BACKUP_APP_ID = "compra-e-despensa";

/**
 * Formats current date into YYYY-MM-DD for deterministic backup filenames.
 * @param {Date} [dateObj=new Date()] - Reference date instance.
 * @returns {string} ISO date prefix.
 */
function formatBackupDateStamp(dateObj = new Date()) {
    const year = dateObj.getFullYear();
    const month = String(dateObj.getMonth() + 1).padStart(2, "0");
    const day = String(dateObj.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

/**
 * Normalizes Firestore Timestamp-like objects or dates into ISO strings for portable JSON.
 * @param {*} value - Field value from Firestore or plain JSON.
 * @returns {*} Serializable value.
 */
function serializeFieldValue(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === "object" && typeof value.toDate === "function") {
        try {
            return value.toDate().toISOString();
        } catch (_err) {
            return null;
        }
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (Array.isArray(value)) {
        return value.map((item) => serializeFieldValue(item));
    }
    if (typeof value === "object") {
        const out = {};
        Object.keys(value).forEach((key) => {
            out[key] = serializeFieldValue(value[key]);
        });
        return out;
    }
    return value;
}

/**
 * Normalizes an item name to lowercase trimmed text for deduplication during restore.
 * @param {string} rawName - Raw product or pantry item name.
 * @returns {string} Normalized lowercase name.
 */
function normalizeBackupItemName(rawName) {
    return (rawName || "").toString().trim().toLowerCase();
}

/**
 * Safely parses non-negative integers with fallback.
 * @param {*} value - Candidate numeric value.
 * @param {number} [fallback=0] - Default value when invalid.
 * @returns {number} Non-negative integer.
 */
function safeNonNegativeInt(value, fallback = 0) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(0, Math.trunc(parsed));
}


const BACKUP_COLLECTION_NAMES = ["estoque", "lista_atual", "produtos", "mercados"];
const BACKUP_MAX_FILE_BYTES = 10 * 1024 * 1024;
const BACKUP_MAX_TOTAL_ITEMS = 20000;

const DELETE_BATCH_SIZE = 450;

/** Splits an array into chunks of at most `size` (batch-write slicing). */
function chunkArray(items, size) {
    const out = [];
    const step = Math.max(1, Math.trunc(Number(size) || DELETE_BATCH_SIZE));
    for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
    return out;
}

/**
 * Validates a backup payload structurally BEFORE any restore write/delete.
 * Why: 'replace' clears collections first, so a malformed file (e.g.
 * {"collections":{}}) must be rejected before anything is erased from the
 * shared real-time data. Legacy files without appId/schemaVersion and, in
 * merge mode, with a missing collection remain accepted.
 * @param {Object} payload - Parsed backup JSON.
 * @param {'merge' | 'replace'} [mode='merge'] - Restoration mode.
 * @returns {true} True when valid; throws Error otherwise.
 */
function validateBackupPayload(payload, mode = "merge") {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("Formato de backup JSON inválido ou incompleto.");
    }
    if (payload.appId !== undefined && payload.appId !== BACKUP_APP_ID) {
        throw new Error("Este arquivo é um backup de outro aplicativo.");
    }
    if (payload.schemaVersion !== undefined && !/^1\./.test(String(payload.schemaVersion))) {
        throw new Error(`Versão de backup não suportada: ${payload.schemaVersion}.`);
    }
    const cols = payload.collections;
    if (!cols || typeof cols !== "object" || Array.isArray(cols)) {
        throw new Error("Formato de backup JSON inválido ou incompleto.");
    }
    const present = BACKUP_COLLECTION_NAMES.filter((name) =>
        Object.prototype.hasOwnProperty.call(cols, name));
    if (present.length === 0) {
        throw new Error("Backup sem nenhuma coleção conhecida (estoque, lista_atual, produtos, mercados).");
    }
    if (mode === "replace" && present.length < BACKUP_COLLECTION_NAMES.length) {
        throw new Error("Modo 'Substituir' exige as 4 coleções no backup; arquivo incompleto, nada foi apagado.");
    }
    let total = 0;
    for (const colName of present) {
        const items = cols[colName];
        if (!Array.isArray(items)) {
            throw new Error(`Coleção "${colName}" do backup não é uma lista. Nada foi alterado.`);
        }
        total += items.length;
        if (total > BACKUP_MAX_TOTAL_ITEMS) {
            throw new Error("Backup grande demais para restaurar com segurança.");
        }
        for (const item of items) {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
                throw new Error(`Item inválido na coleção "${colName}" do backup. Nada foi alterado.`);
            }
            // Why: in replace mode a nameless entry would be silently dropped
            // after the wipe; refuse the whole file instead.
            if (mode === "replace" && !normalizeBackupItemName(item.nome)) {
                throw new Error(`Item sem nome na coleção "${colName}" do backup. Nada foi apagado.`);
            }
        }
    }
    return true;
}

/**
 * Converts Timestamp-like / ISO / epoch values to epoch milliseconds.
 * @param {*} value - Candidate date value.
 * @returns {number|null} Milliseconds or null when unknown.
 */
function backupTimestampMs(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "object" && typeof value.toDate === "function") {
        const ms = value.toDate().getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof value === "object" && typeof value.getTime === "function") {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof value === "number" || typeof value === "string") {
        const ms = new Date(value).getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof value === "object" && Number.isFinite(value.seconds)) {
        return value.seconds * 1000;
    }
    return null;
}

/**
 * Merges a backup catalog product into the current one without regressing:
 * an older/equal backup never overwrites the last-purchase state, and best
 * prices keep the lowest finite unit cost (null/Infinity from JSON export
 * never erases a known best price).
 * @param {Object} existing - Current produtos doc data.
 * @param {Object} incoming - Backup produtos entry (without id).
 * @returns {Object} Merged product data.
 */
function mergeProdutoBackup(existing, incoming) {
    const merged = { ...existing, ...incoming };
    delete merged.id;

    const existingMs = backupTimestampMs(existing.dataUltimaCompra);
    const incomingMs = backupTimestampMs(incoming.dataUltimaCompra);
    const incomingIsNewer = incomingMs !== null && (existingMs === null || incomingMs > existingMs);
    if (!incomingIsNewer) {
        const lastPurchaseKeys = [
            "ultimoPreco", "ultimoPrecoUnitario", "ultimoMercado", "ultimaCompraEmPromo",
            "dataUltimaCompra", "ultimaMedidaQtd", "ultimaMedidaUnidade", "baseLabel", "soNaPromo"
        ];
        lastPurchaseKeys.forEach((key) => {
            if (existing[key] !== undefined) merged[key] = existing[key];
        });
    }

    const bestTrios = [
        ["melhorUnitPromo", "melhorPrecoPromo", "melhorMercadoPromo"],
        ["melhorUnitNormal", "melhorPrecoNormal", "melhorMercadoNormal"]
    ];
    bestTrios.forEach(([unitKey, priceKey, marketKey]) => {
        // Why: typeof check first — Number(null) === 0 would fake a best price.
        const existingUnit = existing[unitKey];
        const incomingUnit = incoming[unitKey];
        const existingOk = typeof existingUnit === "number" && Number.isFinite(existingUnit);
        const incomingOk = typeof incomingUnit === "number" && Number.isFinite(incomingUnit);
        if (existingOk && (!incomingOk || existingUnit <= incomingUnit)) {
            merged[unitKey] = existing[unitKey];
            if (existing[priceKey] !== undefined) merged[priceKey] = existing[priceKey];
            if (existing[marketKey] !== undefined) merged[marketKey] = existing[marketKey];
        } else if (!incomingOk && existing[unitKey] !== undefined) {
            merged[unitKey] = existing[unitKey];
            if (existing[priceKey] !== undefined) merged[priceKey] = existing[priceKey];
            if (existing[marketKey] !== undefined) merged[marketKey] = existing[marketKey];
        }
    });

    Object.keys(merged).forEach((key) => {
        if (merged[key] === undefined) delete merged[key];
    });
    return merged;
}

/**
 * Reads all collections from Firestore and builds a portable JSON backup payload.
 * @param {Object} firestoreDb - Initialized Firestore v8 client instance.
 * @returns {Promise<Object>} Structured JSON backup payload.
 */
async function buildPortableBackupPayload(firestoreDb) {
    if (!firestoreDb || typeof firestoreDb.collection !== "function") {
        throw new Error("Firestore client instance is required to export backup.");
    }

    const collectionNames = ["estoque", "lista_atual", "produtos", "mercados"];
    const collectionsData = {};

    for (const colName of collectionNames) {
        const snap = await firestoreDb.collection(colName).get();
        const records = [];
        snap.forEach((doc) => {
            const rawData = doc.data() || {};
            records.push({
                id: doc.id,
                ...serializeFieldValue(rawData)
            });
        });
        collectionsData[colName] = records;
    }

    return {
        appId: BACKUP_APP_ID,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        collections: collectionsData
    };
}

/**
 * Triggers a client-side JSON file download in the browser.
 * @param {Object} payload - Backup JSON payload.
 * @returns {string} Generated backup filename.
 */
function downloadBackupJsonFile(payload) {
    const filename = `compra-e-despensa-backup-${formatBackupDateStamp()}.json`;
    const serialized = JSON.stringify(payload, null, 2);
    const blob = new Blob([serialized], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);

    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    // Why: Revoke object URL on next tick so browser download starts cleanly without memory leak.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return filename;
}

/**
 * Validates and parses a JSON backup file selected by the user.
 * @param {File} file - Uploaded JSON file.
 * @returns {Promise<Object>} Validated backup payload.
 */
function parseAndValidateBackupFile(file) {
    return new Promise((resolve, reject) => {
        if (!file) {
            reject(new Error("Nenhum arquivo selecionado."));
            return;
        }
        if (typeof file.size === "number" && file.size > BACKUP_MAX_FILE_BYTES) {
            reject(new Error("Arquivo de backup grande demais (máx. 10 MB)."));
            return;
        }

        const reader = new FileReader();
        reader.onload = () => {
            try {
                const parsed = JSON.parse(String(reader.result || "{}"));
                // Why: full structural validation here; replace-mode strictness
                // is re-checked in restorePortableBackupPayload before any delete.
                validateBackupPayload(parsed, "merge");
                resolve(parsed);
            } catch (err) {
                reject(err instanceof SyntaxError
                    ? new Error("Não foi possível ler o arquivo JSON. Verifique se o conteúdo é válido.")
                    : err);
            }
        };
        reader.onerror = () => {
            reject(new Error("Falha ao ler o arquivo de backup no navegador."));
        };
        reader.readAsText(file, "utf-8");
    });
}

/**
 * Restores backup data into Firestore using either 'merge' (safe additive/update)
 * or 'replace' (clears existing docs in restored collections before writing backup).
 * @param {Object} firestoreDb - Initialized Firestore v8 client instance.
 * @param {Object} payload - Validated backup payload.
 * @param {'merge' | 'replace'} [mode='merge'] - Restoration mode.
 * @returns {Promise<{ restoredCounts: Object, mode: string }>} Summary of restored items.
 */
async function restorePortableBackupPayload(firestoreDb, payload, mode = "merge") {
    if (!firestoreDb || typeof firestoreDb.collection !== "function") {
        throw new Error("Firestore client instance is required to restore backup.");
    }

    const restoreMode = mode === "replace" ? "replace" : "merge";
    // Why: validate the WHOLE payload before any delete/write, so a malformed
    // file can never wipe the shared collections and then fail.
    validateBackupPayload(payload, restoreMode);
    const cols = payload.collections || {};
    const estoqueItems = Array.isArray(cols.estoque) ? cols.estoque : [];
    const listaItems = Array.isArray(cols.lista_atual) ? cols.lista_atual : [];
    const produtoItems = Array.isArray(cols.produtos) ? cols.produtos : [];
    const mercadoItems = Array.isArray(cols.mercados) ? cols.mercados : [];

    const restoredCounts = {
        estoque: 0,
        lista_atual: 0,
        produtos: 0,
        mercados: 0
    };

    if (restoreMode === "replace") {
        const targets = ["estoque", "lista_atual", "produtos", "mercados"];
        for (const colName of targets) {
            const snap = await firestoreDb.collection(colName).get();
            const refs = [];
            snap.forEach((doc) => refs.push(doc.ref));
            // Firestore batches cap at 500 writes: slice deletes into
            // ~450-doc batches so a big shared collection cannot blow up.
            for (const chunk of chunkArray(refs, DELETE_BATCH_SIZE)) {
                const batch = firestoreDb.batch();
                chunk.forEach((ref) => batch.delete(ref));
                await batch.commit();
            }
        }
    }

    // 1. Restore pantry stock (estoque)
    const existingStockSnap = await firestoreDb.collection("estoque").get();
    const existingStockByNormName = new Map();
    existingStockSnap.forEach((doc) => {
        const d = doc.data() || {};
        const norm = normalizeBackupItemName(d.nome || d.nomeNormalizado || doc.id);
        if (norm) existingStockByNormName.set(norm, { id: doc.id, ...d });
    });

    for (const item of estoqueItems) {
        const normName = normalizeBackupItemName(item.nome || item.nomeNormalizado);
        if (!normName) continue;

        const qty = safeNonNegativeInt(item.quantidadeAtual, 0);
        const minQty = safeNonNegativeInt(item.quantidadeMinima, 0);
        const local = (item.local || "despensa").toString().trim().toLowerCase() || "despensa";
        const tipoContagem = (item.tipoContagem || "Unidades").toString().trim() || "Unidades";

        const currentMatch = existingStockByNormName.get(normName);
        if (restoreMode === "merge" && currentMatch) {
            const mergedQty = Math.max(safeNonNegativeInt(currentMatch.quantidadeAtual, 0), qty);
            const mergedMin = Math.max(safeNonNegativeInt(currentMatch.quantidadeMinima, 0), minQty);
            await firestoreDb.collection("estoque").doc(currentMatch.id).update({
                quantidadeAtual: mergedQty,
                quantidadeMinima: mergedMin,
                // Why: merge must not regress current location/counting type.
                local: currentMatch.local || local,
                tipoContagem: currentMatch.tipoContagem || tipoContagem,
                atualizadoEm: firebase.firestore.FieldValue.serverTimestamp()
            });
        } else {
            const ref = await firestoreDb.collection("estoque").add({
                nome: normName,
                quantidadeAtual: qty,
                quantidadeMinima: minQty,
                local,
                tipoContagem,
                atualizadoEm: firebase.firestore.FieldValue.serverTimestamp(),
                criadoEm: firebase.firestore.FieldValue.serverTimestamp()
            });
            existingStockByNormName.set(normName, { id: ref.id, nome: normName, quantidadeAtual: qty, quantidadeMinima: minQty });
        }
        restoredCounts.estoque += 1;
    }

    // 2. Restore shopping list items (lista_atual)
    const existingListSnap = await firestoreDb.collection("lista_atual").get();
    const existingListNames = new Set();
    existingListSnap.forEach((doc) => {
        const d = doc.data() || {};
        const norm = normalizeBackupItemName(d.nome);
        if (norm) existingListNames.add(norm);
    });

    for (const item of listaItems) {
        const normName = normalizeBackupItemName(item.nome);
        if (!normName) continue;

        if (restoreMode === "merge" && existingListNames.has(normName)) {
            continue;
        }

        await firestoreDb.collection("lista_atual").add({
            nome: normName,
            noCarrinho: Boolean(item.noCarrinho),
            precoCarrinho: Number(item.precoCarrinho) || 0,
            mercadoCarrinho: item.mercadoCarrinho || null,
            origem: item.origem || "backup",
            estoqueId: item.estoqueId || null,
            tipoContagem: item.tipoContagem || "Unidades",
            timestamp: firebase.firestore.FieldValue.serverTimestamp()
        });
        existingListNames.add(normName);
        restoredCounts.lista_atual += 1;
    }

    // 3. Restore catalog history (produtos)
    const existingProdSnap = await firestoreDb.collection("produtos").get();
    const existingProdByNorm = new Map();
    existingProdSnap.forEach((doc) => {
        const d = doc.data() || {};
        const norm = normalizeBackupItemName(d.nome || doc.id);
        if (norm) existingProdByNorm.set(norm, { id: doc.id, ...d });
    });

    for (const prod of produtoItems) {
        const normName = normalizeBackupItemName(prod.nome);
        if (!normName) continue;

        const cleanProd = { ...prod };
        delete cleanProd.id;
        cleanProd.nome = normName;
        // Why: exported timestamps are ISO strings; store back as Date so
        // Firestore keeps a Timestamp (formatDateShort expects toDate()).
        if (typeof cleanProd.dataUltimaCompra === "string") {
            const parsedDate = new Date(cleanProd.dataUltimaCompra);
            if (Number.isFinite(parsedDate.getTime())) cleanProd.dataUltimaCompra = parsedDate;
        }

        const existingProd = existingProdByNorm.get(normName);
        if (restoreMode === "merge" && existingProd) {
            const merged = mergeProdutoBackup(existingProd, cleanProd);
            await firestoreDb.collection("produtos").doc(existingProd.id).update(merged);
        } else {
            const ref = await firestoreDb.collection("produtos").add(cleanProd);
            existingProdByNorm.set(normName, { id: ref.id, ...cleanProd });
        }
        restoredCounts.produtos += 1;
    }

    // 4. Restore markets (mercados)
    const existingMarketSnap = await firestoreDb.collection("mercados").get();
    const existingMarketNames = new Set();
    existingMarketSnap.forEach((doc) => {
        const mName = (doc.data()?.nome || "").toString().trim();
        if (mName) existingMarketNames.add(mName.toLowerCase());
    });

    for (const market of mercadoItems) {
        const mName = (market?.nome || "").toString().trim();
        if (!mName) continue;
        const mKey = mName.toLowerCase();
        if (restoreMode === "merge" && existingMarketNames.has(mKey)) {
            continue;
        }
        await firestoreDb.collection("mercados").add({
            nome: mName,
            timestamp: firebase.firestore.FieldValue.serverTimestamp()
        });
        existingMarketNames.add(mKey);
        restoredCounts.mercados += 1;
    }

    return {
        restoredCounts,
        mode: restoreMode
    };
}

/**
 * Mounts lightweight Backup & Restore controls inside a target container element
 * and wires export + merge/replace restore actions.
 * @param {Object} options - Mounting configuration.
 * @param {HTMLElement} options.container - Target DOM element to append backup UI into.
 * @param {Object} options.firestoreDb - Firestore v8 database reference.
 * @param {Function} [options.onAfterRestore] - Optional callback invoked after restore completes.
 * @returns {HTMLElement|null} Created backup card element or null if container missing.
 */
function mountBackupRestorePanel({ container, firestoreDb, onAfterRestore }) {
    if (!container) return null;

    const existingPanel = container.querySelector("#backupRestorePanel");
    if (existingPanel) return existingPanel;

    const panel = document.createElement("section");
    panel.id = "backupRestorePanel";
    panel.className = "shopping-item backup-restore-panel";
    panel.innerHTML = `
        <div class="item-top-row">
            <div>
                <span class="item-name">💾 Backup &amp; Restauração (JSON)</span>
            </div>
        </div>
        <div class="price-hint">
            Exporte um arquivo .json portátil ou restaure dados sem duplicar itens.
        </div>
        <div class="backup-mode-row">
            <label for="backupRestoreModeSelect" class="backup-mode-label">Modo ao restaurar:</label>
            <select id="backupRestoreModeSelect" class="backup-mode-select">
                <option value="merge">Mesclar (preserva dados atuais)</option>
                <option value="replace">Substituir tudo pelo backup</option>
            </select>
        </div>
        <div class="pantry-card-actions">
            <button type="button" id="exportBackupJsonBtn" class="secondary-btn backup-action-btn">⬇️ Exportar JSON</button>
            <button type="button" id="importBackupJsonBtn" class="suggestion-add-btn backup-action-btn">⬆️ Restaurar JSON</button>
            <input type="file" id="importBackupFileInput" accept="application/json,.json" class="hidden">
        </div>
        <small id="backupStatusFeedback" class="backup-status-text hidden"></small>
    `;

    const modeSelect = panel.querySelector("#backupRestoreModeSelect");
    const exportBtn = panel.querySelector("#exportBackupJsonBtn");
    const importBtn = panel.querySelector("#importBackupJsonBtn");
    const fileInput = panel.querySelector("#importBackupFileInput");
    const statusEl = panel.querySelector("#backupStatusFeedback");

    const showStatus = (message, isError = false) => {
        if (!statusEl) return;
        statusEl.textContent = message;
        statusEl.classList.remove("hidden");
        statusEl.style.color = isError ? "#b91c1c" : "#0f766e";
    };

    if (exportBtn) {
        exportBtn.addEventListener("click", async () => {
            exportBtn.disabled = true;
            try {
                const payload = await buildPortableBackupPayload(firestoreDb);
                const fileName = downloadBackupJsonFile(payload);
                showStatus(`Backup exportado: ${fileName}`);
            } catch (error) {
                console.error("[Backup Export] Error:", error);
                showStatus(error.message || "Falha ao exportar backup JSON.", true);
            } finally {
                exportBtn.disabled = false;
            }
        });
    }

    if (importBtn && fileInput) {
        importBtn.addEventListener("click", () => {
            fileInput.value = "";
            fileInput.click();
        });

        fileInput.addEventListener("change", async (event) => {
            const file = event.target?.files?.[0];
            if (!file) return;

            const selectedMode = modeSelect ? modeSelect.value : "merge";

            importBtn.disabled = true;
            try {
                // Why: parse and validate first; only ask to confirm the wipe
                // once the file is known to be a complete, valid backup.
                const payload = await parseAndValidateBackupFile(file);
                validateBackupPayload(payload, selectedMode);
                if (selectedMode === "replace") {
                    const confirmed = confirm(
                        "Modo 'Substituir tudo' apagará os registros atuais antes de aplicar o backup. Deseja continuar?"
                    );
                    if (!confirmed) return;
                }
                const result = await restorePortableBackupPayload(firestoreDb, payload, selectedMode);
                const c = result.restoredCounts;
                showStatus(
                    `Restaurado (${result.mode === "replace" ? "Substituir" : "Mesclar"}): ` +
                    `${c.estoque} despensa, ${c.lista_atual} lista, ${c.produtos} catálogo, ${c.mercados} mercados.`
                );
                if (typeof onAfterRestore === "function") {
                    await onAfterRestore();
                }
            } catch (error) {
                console.error("[Backup Restore] Error:", error);
                showStatus(error.message || "Falha ao restaurar backup JSON.", true);
            } finally {
                importBtn.disabled = false;
            }
        });
    }

    container.appendChild(panel);
    return panel;
}

window.BackupRestoreModule = {
    BACKUP_SCHEMA_VERSION,
    BACKUP_APP_ID,
    buildPortableBackupPayload,
    downloadBackupJsonFile,
    parseAndValidateBackupFile,
    validateBackupPayload,
    mergeProdutoBackup,
    chunkArray,
    DELETE_BATCH_SIZE,
    restorePortableBackupPayload,
    mountBackupRestorePanel
};