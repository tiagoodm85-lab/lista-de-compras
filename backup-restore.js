/**
 * @fileoverview Portable JSON backup and restore module for Tio do Estoque / Entry in my Pantry.
 * @architecture Provides schema-validated JSON export and merge/replace import for
 * local IndexedDB pantry items, ensuring offline data portability without Firestore dependency.
 */

const BACKUP_SCHEMA_VERSION = "1.2.0";
const BACKUP_APP_ID = "tio_do_estoque";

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
 * Builds a portable JSON backup payload from IndexedDB storage.
 * @returns {Promise<Object>} Structured JSON backup payload.
 */
async function buildPortableBackupPayload() {
    if (typeof exportAllData !== "function") {
        throw new Error("IndexedDB export function is not available.");
    }
    return await exportAllData();
}

/**
 * Triggers a client-side JSON file download in the browser.
 * @param {Object} payload - Backup JSON payload.
 * @returns {string} Generated backup filename.
 */
function downloadBackupJsonFile(payload) {
    const filename = `tio-do-estoque-backup-${formatBackupDateStamp()}.json`;
    const serialized = JSON.stringify(payload, null, 2);
    const blob = new Blob([serialized], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);

    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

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

        const reader = new FileReader();
        reader.onload = () => {
            try {
                const parsed = JSON.parse(String(reader.result || "{}"));
                if (!parsed || typeof parsed !== "object" || (!parsed.items && !parsed.collections)) {
                    reject(new Error("Formato de backup JSON inválido ou incompleto."));
                    return;
                }
                resolve(parsed);
            } catch (_err) {
                reject(new Error("Não foi possível ler o arquivo JSON. Verifique se o conteúdo é válido."));
            }
        };
        reader.onerror = () => {
            reject(new Error("Falha ao ler o arquivo de backup no navegador."));
        };
        reader.readAsText(file, "utf-8");
    });
}

/**
 * Restores backup data into IndexedDB using 'merge' or 'replace' mode.
 * @param {Object} payload - Validated backup payload.
 * @param {'merge' | 'replace'} [mode='merge'] - Restoration mode.
 * @returns {Promise<{ restoredCount: number, mode: string }>} Summary of restored items.
 */
async function restorePortableBackupPayload(payload, mode = "merge") {
    if (!payload || (!payload.items && !payload.collections)) {
        throw new Error("Invalid backup payload format.");
    }

    const restoreMode = mode === "replace" ? "replace" : "merge";
    let items = payload.items;

    if (!items && payload.collections) {
        items = [];
        Object.keys(payload.collections).forEach(col => {
            const arr = payload.collections[col] || [];
            arr.forEach(doc => {
                items.push({
                    id: doc.id || ('item_' + Math.random().toString(36).substring(2, 9)),
                    name: doc.nome || doc.name || 'Item',
                    normalized_name: normalizeName(doc.nome || doc.name || ''),
                    current_qty: Number(doc.quantidadeAtual || doc.current_qty || 0),
                    min_qty: Number(doc.quantidadeMinima || doc.min_qty || 0),
                    list_status: col === 'lista_atual' ? 'pending' : (col === 'estoque' ? 'awaiting_storage' : 'inactive'),
                    last_unit_price: Number(doc.precoPago || doc.last_unit_price || 0),
                    price_unit_ref: doc.unidade || doc.price_unit_ref || 'un',
                    updated_at: Date.now(),
                    device_id: getDeviceId(),
                    version: 1,
                    is_deleted: false
                });
            });
        });
    }

    if (restoreMode === "replace") {
        const db = await openDatabase();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const req = store.clear();
            req.onsuccess = () => resolve();
            req.onerror = (e) => reject(e.target.error);
        });
    }

    const count = await importAllData({ items });
    return { restoredCount: count, mode: restoreMode };
}
