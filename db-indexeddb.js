/**
 * @fileoverview IndexedDB local-first persistence layer for Tio do Estoque / Entry in my Pantry.
 * @architecture Implements offline-first storage using IndexedDB with schema v1.2,
 * featuring the lean `pantry_items` store with replication metadata (device_id, updated_at,
 * version, is_deleted tombstone) and portable JSON export/import.
 */

const DB_NAME = 'tio_do_estoque_db';
const DB_VERSION = 1;
const STORE_NAME = 'pantry_items';
const DEVICE_ID_KEY = 'tio_do_estoque_device_id';

/**
 * Retrieves or generates a unique persistent device identifier for sync replication metadata.
 * @returns {string} Unique device token.
 */
function getDeviceId() {
    let deviceId = localStorage.getItem(DEVICE_ID_KEY);
    if (!deviceId) {
        deviceId = 'dev_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
        localStorage.setItem(DEVICE_ID_KEY, deviceId);
    }
    return deviceId;
}

/**
 * Normalizes a string for deterministic fuzzy matching and indexing (lowercase, trimmed, diacritics removed).
 * @param {string} str - Raw string.
 * @returns {string} Normalized string.
 */
function normalizeName(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

/**
 * Opens and initializes the IndexedDB database and object stores.
 * @returns {Promise<IDBDatabase>} Opened database instance.
 */
function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = (event) => {
            console.error('[IndexedDB] Failed to open database:', event.target.error);
            reject(event.target.error);
        };

        request.onsuccess = (event) => {
            resolve(event.target.result);
        };

        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            // Why: pantry_items centralizes stock, shopping list status, and catalog items in one lean store.
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                store.createIndex('normalized_name', 'normalized_name', { unique: false });
                store.createIndex('list_status', 'list_status', { unique: false });
                store.createIndex('updated_at', 'updated_at', { unique: false });
            }
        };
    });
}

/**
 * Generates a unique item ID.
 * @returns {string} Unique identifier.
 */
function generateId() {
    return 'item_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);
}

/**
 * Upserts (creates or updates) an item in pantry_items with versioning and replication metadata,
 * preserving price history and promo attributes.
 * @param {Object} payload - Item data payload.
 * @returns {Promise<Object>} The saved item object.
 */
async function upsertItem(payload) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);

        const id = payload.id || generateId();
        const getReq = store.get(id);

        getReq.onsuccess = () => {
            const existing = getReq.result || {};
            const now = Date.now();
            const version = (existing.version || 0) + 1;

            const name = (payload.name !== undefined)
                ? String(payload.name).trim()
                : (existing.name || '');
            const normalizedName = normalizeName(name);

            const item = {
                ...existing,
                ...payload,
                id,
                name,
                normalized_name: normalizedName,
                current_qty: Number(payload.current_qty !== undefined ? payload.current_qty : (existing.current_qty || 0)),
                min_qty: Number(payload.min_qty !== undefined ? payload.min_qty : (existing.min_qty || 0)),
                list_status: payload.list_status || existing.list_status || 'inactive', // 'inactive' | 'pending' | 'in_cart' | 'awaiting_storage'
                last_unit_price: Number(payload.last_unit_price !== undefined ? payload.last_unit_price : (existing.last_unit_price || 0)),
                price_unit_ref: payload.price_unit_ref || existing.price_unit_ref || 'un',
                updated_at: now,
                device_id: getDeviceId(),
                version: version,
                is_deleted: Boolean(payload.is_deleted !== undefined ? payload.is_deleted : (existing.is_deleted || false))
            };

            const putReq = store.put(item);
            putReq.onsuccess = () => resolve(item);
            putReq.onerror = (e) => reject(e.target.error);
        };

        getReq.onerror = (e) => reject(e.target.error);
    });
}

/**
 * Retrieves a single item by its ID.
 * @param {string} id - Item ID.
 * @returns {Promise<Object|null>} Item object or null if not found.
 */
async function getItemById(id) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const req = store.get(id);

        req.onsuccess = () => resolve(req.result || null);
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * Retrieves all non-deleted items from pantry_items.
 * @returns {Promise<Array<Object>>} Array of item objects.
 */
async function getAllItems() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const req = store.getAll();

        req.onsuccess = () => {
            const items = req.result || [];
            // Filter out tombstoned items (is_deleted === true)
            resolve(items.filter(item => !item.is_deleted));
        };
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * Updates the list status of an item.
 * @param {string} id - Item ID.
 * @param {string} newStatus - New status ('inactive' | 'pending' | 'in_cart' | 'awaiting_storage').
 * @returns {Promise<Object>} Updated item.
 */
async function updateItemStatus(id, newStatus) {
    const item = await getItemById(id);
    if (!item) throw new Error(`Item not found: ${id}`);
    item.list_status = newStatus;
    return upsertItem(item);
}

/**
 * Logically deletes an item (tombstone pattern for synchronization).
 * @param {string} id - Item ID.
 * @returns {Promise<Object>} Tombstoned item.
 */
async function deleteItemLogical(id) {
    const item = await getItemById(id);
    if (!item) throw new Error(`Item not found: ${id}`);
    item.is_deleted = true;
    item.list_status = 'inactive';
    return upsertItem(item);
}

/**
 * Exports all database records for portable JSON backup.
 * @returns {Promise<Object>} JSON export payload.
 */
async function exportAllData() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const req = store.getAll();

        req.onsuccess = () => {
            const data = {
                app: "tio_do_estoque",
                version: "1.2.0",
                exported_at: Date.now(),
                device_id: getDeviceId(),
                items: req.result || []
            };
            resolve(data);
        };
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * Imports and merges portable JSON backup data into IndexedDB.
 * @param {Object} jsonData - Backup payload object.
 * @returns {Promise<number>} Count of imported items.
 */
async function importAllData(jsonData) {
    if (!jsonData || !Array.isArray(jsonData.items)) {
        throw new Error("Invalid backup payload format.");
    }

    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);

        let count = 0;
        transaction.oncomplete = () => resolve(count);
        transaction.onerror = (e) => reject(e.target.error);

        jsonData.items.forEach(item => {
            store.put(item);
            count++;
        });
    });
}