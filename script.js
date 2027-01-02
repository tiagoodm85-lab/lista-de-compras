/**
 * @fileoverview Main application controller for Compra & Despensa PWA.
 * @architecture Coordinates shopping list, cart state, price history autocomplete,
 * dismissible suggestion state (re-accessible via autocomplete search), product renaming/merging,
 * flat Pantry management in "Unidades" (no location filter chips in MVP), hiding zero-stock
 * items from the main active list while exposing a collapsible "Zerados (X)" drawer for 1-tap
 * list re-addition, backstage minimum threshold configuration, batch unit confirmation when
 * finalizing cart items into household stock, BYOK receipt scanner integration inside checkout
 * (passing cart item names for accurate aggregation and defaulting extras to 0),
 * and portable JSON backup/restore panel mounting.
 */

// =================================================================
// FIRESTORE COLLECTION REFERENCES (SDK v8.10.0)
// =================================================================
const PRODUCTS_COLLECTION = db.collection('produtos');
const SHOPPING_LIST_COLLECTION = db.collection('lista_atual');
const MARKETS_COLLECTION = db.collection('mercados');
const INVENTORY_COLLECTION = db.collection('estoque');

const DEFAULT_PANTRY_LOCATION = 'despensa';
const DEFAULT_UNIT_LABEL = 'Unidades';

// =================================================================
// IN-MEMORY APPLICATION STATE
// =================================================================
const catalogCache = new Map();
const activeListNames = new Set();
// Why: Tracks suggestions dismissed during the current session so they stay hidden while typing,
// yet can still be searched/re-added via autocomplete if the user looks for them again.
const dismissedSuggestionNames = new Set();

let currentPendingDocs = [];
let currentCartDocs = [];
let currentInventoryDocs = [];
let selectedUnit = 'un';
let activeTab = 'lista';
let isZeroStockDrawerExpanded = false;
// Why: UI locks against double-tap submits (checkout/compra). Local state only;
// Firestore calls and collections are unchanged.
let isCheckoutSubmitting = false;
let isBuySubmitting = false;
// Double-tap guard for "+ Lista" / quick-add / receipt import: same key runs once.
const inFlightActions = new Set();
const runOnce = async (key, fn) => {
    if (inFlightActions.has(key)) return false;
    inFlightActions.add(key);
    try { await fn(); return true; } finally { inFlightActions.delete(key); }
};

// =================================================================
// DOM ELEMENT REFERENCES
// =================================================================
const mainScreenTitle = document.getElementById('mainScreenTitle');
const listaView = document.getElementById('listaView');
const despensaView = document.getElementById('despensaView');
const tabListaBtn = document.getElementById('tabListaBtn');
const tabDespensaBtn = document.getElementById('tabDespensaBtn');
const pantryListUI = document.getElementById('pantryList');
const pantryCountBadge = document.getElementById('pantryCountBadge');
const zeroStockSection = document.getElementById('zeroStockSection');
const toggleZeroStockBtn = document.getElementById('toggleZeroStockBtn');
const zeroStockCountUI = document.getElementById('zeroStockCount');
const zeroStockListUI = document.getElementById('zeroStockList');

const itemNameInput = document.getElementById('itemNameInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const autocompleteDropdown = document.getElementById('autocompleteDropdown');
const newItemAction = document.getElementById('newItemAction');
const newItemPromoOnly = document.getElementById('newItemPromoOnly');
const addNewButton = document.getElementById('addNewButton');

const shoppingListUI = document.getElementById('shoppingList');
const pendingCountUI = document.getElementById('pendingCount');
const cartSection = document.getElementById('cartSection');
const cartListUI = document.getElementById('cartList');
const cartCountUI = document.getElementById('cartCount');
const finishShoppingBtn = document.getElementById('finishShoppingBtn');

// Purchase Modal Elements
const buyModal = document.getElementById('buyModal');
const closeModalBtn = document.getElementById('closeModalBtn');
const cancelModalBtn = document.getElementById('cancelModalBtn');
const buyForm = document.getElementById('buyForm');
const modalProductTitle = document.getElementById('modalProductTitle');
const modalItemId = document.getElementById('modalItemId');
const modalItemName = document.getElementById('modalItemName');
const modalPriceInput = document.getElementById('modalPriceInput');
const modalMeasureQty = document.getElementById('modalMeasureQty');
const unitPills = document.querySelectorAll('.unit-pill');
const unitPreviewHint = document.getElementById('unitPreviewHint');
const modalMarketSelect = document.getElementById('modalMarketSelect');
const modalNewMarketInput = document.getElementById('modalNewMarketInput');
const modalIsPromo = document.getElementById('modalIsPromo');
const modalSoNaPromo = document.getElementById('modalSoNaPromo');

// Product Rename / Merge Modal Elements
const editNameModal = document.getElementById('editNameModal');
const closeEditModalBtn = document.getElementById('closeEditModalBtn');
const cancelEditModalBtn = document.getElementById('cancelEditModalBtn');
const editNameForm = document.getElementById('editNameForm');
const editOldNameInput = document.getElementById('editOldName');
const editListDocIdInput = document.getElementById('editListDocId');
const editNewNameInput = document.getElementById('editNewNameInput');
const editMergeHint = document.getElementById('editMergeHint');

// =================================================================
// NORMALIZATION & UNIT PRICE UTILITIES
// =================================================================
/**
 * Trims and lowercases text for consistent lookup and persistence.
 * @param {string} str - Raw input string.
 * @returns {string} Normalized lowercase string.
 */
const normalizeStr = (str) => (str || '').toString().trim().toLowerCase();

/**
 * Strips diacritics and collapses whitespace so accent variations match cleanly.
 * @param {string} str - Raw input string.
 * @returns {string} Accent-free normalized string.
 */
const stripAccents = (str) => {
    return normalizeStr(str)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ');
};

/**
 * Capitalizes the first character of a string for display labels.
 * @param {string} str - Input label.
 * @returns {string} Display-formatted string.
 */
const capitalize = (str) => {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
};

/**
 * Escapes user-controlled text before interpolation into innerHTML templates.
 * Item and market names come from shared Firestore data, so they must never
 * be parsed as markup (stored XSS could reach the BYOK key in localStorage).
 */
const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Parses a non-negative integer for stock counts and minimum thresholds.
 * @param {*} value - Candidate numeric input.
 * @param {number} fallback - Default value when value is non-finite.
 * @returns {number} Non-negative integer.
 */
const parseNonNegativeInt = (value, fallback = 0) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(0, Math.trunc(parsed));
};

/**
 * Normalizes total package price and weight/volume to 100g, 100ml, or 1 unit.
 * @param {number|string} price - Total price paid for the package.
 * @param {number|string} qty - Package measure quantity.
 * @param {string} unit - Selected unit ('g', 'kg', 'ml', 'L', or 'un').
 * @returns {{ unitPrice: number, baseLabel: string }} Normalized price and unit label.
 */
const calculateNormalizedUnit = (price, qty, unit) => {
    const p = parseFloat(price) || 0;
    const q = parseFloat(qty) || 1;
    if (p <= 0 || q <= 0) return { unitPrice: 0, baseLabel: unit };

    if (unit === 'g') {
        return { unitPrice: (p / q) * 100, baseLabel: '100g' };
    }
    if (unit === 'kg') {
        return { unitPrice: p / (q * 10), baseLabel: '100g' };
    }
    if (unit === 'ml') {
        return { unitPrice: (p / q) * 100, baseLabel: '100ml' };
    }
    if (unit === 'L') {
        return { unitPrice: p / (q * 10), baseLabel: '100ml' };
    }
    return { unitPrice: p / q, baseLabel: 'un' };
};

/**
 * Formats a Firestore Timestamp into short DD/MM text.
 * @param {Object|null|undefined} timestamp - Firestore Timestamp object.
 * @returns {string} Short formatted date or empty string.
 */
const formatDateShort = (timestamp) => {
    if (!timestamp || typeof timestamp.toDate !== 'function') return '';
    const d = timestamp.toDate();
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
};

/**
 * Builds price history summary HTML for catalog autocomplete and shopping list items.
 * @param {Object|null|undefined} product - Catalog product metadata.
 * @returns {string} Summary HTML string.
 */
const buildPriceSummaryHTML = (product) => {
    if (!product) return 'Novo item. Sem histórico de preço.';

    const parts = [];

    if (product.melhorPrecoPromo && product.melhorPrecoPromo !== Infinity) {
        const unitTxt = product.melhorUnitPromo
            ? ` ($${product.melhorUnitPromo.toFixed(2)}/${escapeHtml(product.baseLabel || 'un')})`
            : '';
        parts.push(`🏷️ <strong>Promo:</strong> $${product.melhorPrecoPromo.toFixed(2)}${unitTxt} (${escapeHtml(product.melhorMercadoPromo)})`);
    }

    if (product.melhorPrecoNormal && product.melhorPrecoNormal !== Infinity) {
        parts.push(`💵 <strong>Normal:</strong> $${product.melhorPrecoNormal.toFixed(2)} (${escapeHtml(product.melhorMercadoNormal)})`);
    } else if (product.melhorPreco && product.melhorPreco !== Infinity && parts.length === 0) {
        parts.push(`⭐ <strong>Melhor:</strong> $${product.melhorPreco.toFixed(2)} (${escapeHtml(product.melhorMercado)})`);
    }

    if (product.ultimoPreco) {
        const dt = formatDateShort(product.dataUltimaCompra);
        const dtTxt = dt ? ` - ${dt}` : '';
        parts.push(`🕒 <strong>Último:</strong> $${product.ultimoPreco.toFixed(2)} (${escapeHtml(product.ultimoMercado)}${escapeHtml(dtTxt)})`);
    }

    return parts.length > 0 ? parts.join('<br>') : 'Sem histórico de preço registrado.';
};

// =================================================================
// TAB NAVIGATION (LISTA & DESPENSA)
// =================================================================
/**
 * Switches between the shopping list ('lista') and pantry ('despensa') views.
 * @param {'lista' | 'despensa'} targetTab - Target view identifier.
 * @returns {void}
 */
const switchTab = (targetTab) => {
    activeTab = targetTab === 'despensa' ? 'despensa' : 'lista';
    const isPantry = activeTab === 'despensa';

    if (listaView) listaView.classList.toggle('hidden', isPantry);
    if (despensaView) despensaView.classList.toggle('hidden', !isPantry);

    if (tabListaBtn) {
        tabListaBtn.classList.toggle('active', !isPantry);
        tabListaBtn.setAttribute('aria-pressed', String(!isPantry));
    }
    if (tabDespensaBtn) {
        tabDespensaBtn.classList.toggle('active', isPantry);
        tabDespensaBtn.setAttribute('aria-pressed', String(isPantry));
    }

    if (mainScreenTitle) {
        mainScreenTitle.textContent = isPantry ? '🏠 Compra & Despensa' : '🛒 Lista Inteligente';
    }

    if (isPantry) {
        renderPantryInventory();
    }
};

if (tabListaBtn) {
    tabListaBtn.addEventListener('click', () => switchTab('lista'));
}

if (tabDespensaBtn) {
    tabDespensaBtn.addEventListener('click', () => switchTab('despensa'));
}

if (toggleZeroStockBtn) {
    toggleZeroStockBtn.addEventListener('click', () => {
        isZeroStockDrawerExpanded = !isZeroStockDrawerExpanded;
        toggleZeroStockBtn.setAttribute('aria-expanded', String(isZeroStockDrawerExpanded));
        if (zeroStockListUI) {
            zeroStockListUI.classList.toggle('hidden', !isZeroStockDrawerExpanded);
        }
    });
}

// =================================================================
// PANTRY & STOCK LIFECYCLE (CREATE, MINIMUM THRESHOLD, +/- & + LISTA)
// =================================================================
/**
 * Finds an existing stock entry by normalized name (ignoring accents).
 * @param {string} normName - Normalized item name.
 * @returns {Object|undefined} Matching pantry record if present.
 */
const findInventoryDocByName = (normName) => {
    const targetNoAccents = stripAccents(normName);
    if (!targetNoAccents) return undefined;
    return currentInventoryDocs.find((doc) => stripAccents(doc.nome) === targetNoAccents);
};

/**
 * Checks whether a normalized item name is already present in lista_atual.
 * @param {string} normName - Normalized item name.
 * @returns {boolean} True when already active on the shopping list.
 */
const isAlreadyInShoppingList = (normName) => {
    const targetNoAccents = stripAccents(normName);
    if (!targetNoAccents) return false;
    for (const activeName of activeListNames) {
        if (stripAccents(activeName) === targetNoAccents) {
            return true;
        }
    }
    return false;
};

/**
 * Creates a new item directly in the 'estoque' collection with configurable
 * backstage minimum threshold and default 'Unidades' counting label.
 * @param {{ nome: string, quantidadeAtual?: number, quantidadeMinima?: number, local?: string, tipoContagem?: string }} payload - Pantry item data.
 * @returns {Promise<void>}
 */
const createPantryItemDirect = async (payload) => {
    const normName = normalizeStr(payload.nome);
    if (!normName) {
        alert('Informe o nome do item para cadastrar na despensa.');
        return;
    }

    const existing = findInventoryDocByName(normName);
    const qtyToAdd = parseNonNegativeInt(payload.quantidadeAtual, 1);
    // Why: unspecified minimum/location/unit must preserve the existing entry
    // (quick-add used to zero a configured minimum); defaults apply only to new items.
    const minQty = payload.quantidadeMinima === undefined
        ? parseNonNegativeInt(existing?.quantidadeMinima, 0)
        : parseNonNegativeInt(payload.quantidadeMinima, 0);
    const location = (payload.local || existing?.local || DEFAULT_PANTRY_LOCATION).toString().trim().toLowerCase() || DEFAULT_PANTRY_LOCATION;
    const unitType = (payload.tipoContagem || existing?.tipoContagem || DEFAULT_UNIT_LABEL).toString().trim() || DEFAULT_UNIT_LABEL;

    try {
        // Why: Merge quantities into an existing pantry entry instead of creating duplicate stock docs.
        if (existing) {
            const nextQty = parseNonNegativeInt(existing.quantidadeAtual, 0) + qtyToAdd;
            await INVENTORY_COLLECTION.doc(existing.id).update({
                quantidadeAtual: nextQty,
                quantidadeMinima: minQty,
                local: location,
                tipoContagem: unitType,
                atualizadoEm: firebase.firestore.FieldValue.serverTimestamp()
            });
            return;
        }

        await INVENTORY_COLLECTION.add({
            nome: normName,
            quantidadeAtual: qtyToAdd,
            quantidadeMinima: minQty,
            local: location,
            tipoContagem: unitType,
            atualizadoEm: firebase.firestore.FieldValue.serverTimestamp(),
            criadoEm: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (error) {
        console.error('Erro ao cadastrar item direto na despensa:', error);
        alert('Erro ao salvar item na despensa.');
    }
};

/**
 * Updates the backstage minimum stock threshold for a specific pantry item
 * without cluttering the clean daily stock card view.
 * @param {string} itemId - Firestore document ID in estoque.
 * @param {number|string} nextMinQty - New minimum quantity threshold.
 * @returns {Promise<void>}
 */
const updatePantryMinThreshold = async (itemId, nextMinQty) => {
    if (!itemId) return;
    const minQty = parseNonNegativeInt(nextMinQty, 0);

    try {
        await INVENTORY_COLLECTION.doc(itemId).update({
            quantidadeMinima: minQty,
            atualizadoEm: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (error) {
        console.error('Erro ao atualizar quantidade mínima:', error);
        alert('Erro ao salvar quantidade mínima.');
    }
};

/**
 * Adjusts stock count by delta (-1 or +1) clamped at 0.
 * @param {string} itemId - Firestore document ID in estoque.
 * @param {number} currentQty - Current quantity in stock.
 * @param {number} delta - Step increment or decrement.
 * @returns {Promise<void>}
 */
const adjustPantryStock = async (itemId, currentQty, delta) => {
    if (!itemId) return;
    const safeCurrent = parseNonNegativeInt(currentQty, 0);
    const nextQty = Math.max(0, safeCurrent + Math.trunc(delta));

    try {
        await INVENTORY_COLLECTION.doc(itemId).update({
            quantidadeAtual: nextQty,
            atualizadoEm: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (error) {
        console.error('Erro ao atualizar saldo da despensa:', error);
        alert('Erro ao atualizar quantidade na despensa.');
    }
};

/**
 * Sends a pantry item to lista_atual only if it is not already present.
 * @param {Object} stockItem - Pantry record to send to the shopping list.
 * @returns {Promise<void>}
 */
const sendPantryItemToList = async (stockItem) => {
    const normName = normalizeStr(stockItem.nome || stockItem.nomeNormalizado);
    if (!normName || isAlreadyInShoppingList(normName)) {
        return;
    }

    try {
        await SHOPPING_LIST_COLLECTION.add({
            nome: normName,
            noCarrinho: false,
            precoCarrinho: 0,
            origem: 'despensa',
            estoqueId: stockItem.id || null,
            tipoContagem: stockItem.tipoContagem || DEFAULT_UNIT_LABEL,
            volumePorUnidade: stockItem.volumePorUnidade ?? null,
            unidadeMedida: stockItem.unidadeMedida ?? null,
            timestamp: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (error) {
        console.error('Erro ao enviar item da despensa para a lista:', error);
        alert('Erro ao enviar item para a lista de compras.');
    }
};

/**
 * Builds an active Pantry item card with +/- quantity steppers, backstage minimum
 * threshold toggle, and duplicate-safe "+ Lista" button.
 * @param {Object} item - Active stock entry with quantidadeAtual > 0.
 * @returns {HTMLLIElement} Rendered list item element.
 */
const createActivePantryCard = (item) => {
    const normName = normalizeStr(item.nome);
    const qty = parseNonNegativeInt(item.quantidadeAtual, 0);
    const minQty = parseNonNegativeInt(item.quantidadeMinima, 0);
    const unitLabel = item.tipoContagem || DEFAULT_UNIT_LABEL;
    // Why: Surface a discreet visual low-stock alert only when minQty > 0 and stock <= minQty.
    const isLowStock = minQty > 0 && qty <= minQty;
    const alreadyInList = isAlreadyInShoppingList(normName);

    const prod = catalogCache.get(normName);
    const li = document.createElement('li');
    li.className = `shopping-item ${isLowStock ? 'promo-alert' : ''}`;
    li.innerHTML = `
        <div class="item-top-row">
            <div>
                <span class="item-name">${escapeHtml(capitalize(normName))}</span>
                ${isLowStock ? '<span class="badge-promo-only">⚠️ Repor</span>' : ''}
            </div>
            ${prod ? `<button type="button" class="delete-catalog-btn" title="Excluir do catálogo/histórico" aria-label="Excluir ${escapeHtml(capitalize(normName))} do catálogo e do histórico">🗑️</button>` : ''}
        </div>
        <div class="price-hint">
            <strong>${qty}</strong> ${escapeHtml(unitLabel)}
        </div>
        <div class="pantry-card-actions">
            <div class="pantry-stepper">
                <button type="button" class="secondary-btn pantry-step-btn" data-delta="-1" ${qty <= 0 ? 'disabled' : ''} aria-label="Diminuir quantidade de ${escapeHtml(capitalize(normName))}">−</button>
                <span class="pantry-qty-display">${qty}</span>
                <button type="button" class="secondary-btn pantry-step-btn" data-delta="1" aria-label="Aumentar quantidade de ${escapeHtml(capitalize(normName))}">+</button>
            </div>
            <div class="pantry-right-actions">
                <button type="button" class="secondary-btn pantry-min-toggle-btn" title="Ajustar quantidade mínima nos bastidores">Mín: ${minQty}</button>
                <button type="button" class="suggestion-add-btn pantry-to-list-btn" ${alreadyInList ? 'disabled' : ''}>
                    ${alreadyInList ? '✓ Na lista' : '+ Lista'}
                </button>
            </div>
        </div>
        <div class="pantry-backstage-row hidden">
            <label class="pantry-backstage-label">
                Qtd. mínima para sinalizar:
                <input type="number" class="pantry-min-input" min="0" step="1" value="${minQty}">
            </label>
            <button type="button" class="secondary-btn pantry-save-min-btn">Salvar</button>
        </div>
    `;

    const deleteCatalogBtn = li.querySelector('.delete-catalog-btn');
    if (deleteCatalogBtn && prod) {
        deleteCatalogBtn.addEventListener('click', () => deleteCatalogItem(prod));
    }

    li.querySelectorAll('.pantry-step-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const delta = parseInt(btn.dataset.delta, 10) || 0;
            adjustPantryStock(item.id, qty, delta);
        });
    });

    const minToggleBtn = li.querySelector('.pantry-min-toggle-btn');
    const backstageRow = li.querySelector('.pantry-backstage-row');
    const minInput = li.querySelector('.pantry-min-input');
    const saveMinBtn = li.querySelector('.pantry-save-min-btn');

    if (minToggleBtn && backstageRow) {
        minToggleBtn.addEventListener('click', () => {
            backstageRow.classList.toggle('hidden');
            if (!backstageRow.classList.contains('hidden') && minInput) {
                minInput.focus();
            }
        });
    }

    if (saveMinBtn && minInput) {
        saveMinBtn.addEventListener('click', async () => {
            await updatePantryMinThreshold(item.id, minInput.value);
            if (backstageRow) backstageRow.classList.add('hidden');
        });
    }

    const addToListBtn = li.querySelector('.pantry-to-list-btn');
    if (addToListBtn && !alreadyInList) {
        addToListBtn.addEventListener('click', async () => {
            addToListBtn.disabled = true;
            await runOnce(`to-list:${stripAccents(normName)}`, () => sendPantryItemToList(item));
        });
    }

    return li;
};

/**
 * Builds a compact zero-stock card for the collapsible "Zerados (X)" drawer so
 * depleted items stay off the active Pantry view and can be added to the list in 1 tap.
 * @param {Object} item - Depleted stock entry with quantidadeAtual === 0.
 * @returns {HTMLLIElement} Rendered zero-stock card element.
 */
const createZeroStockCard = (item) => {
    const normName = normalizeStr(item.nome);
    const unitLabel = item.tipoContagem || DEFAULT_UNIT_LABEL;
    const alreadyInList = isAlreadyInShoppingList(normName);

    const li = document.createElement('li');
    li.className = 'shopping-item zero-stock-item';
    li.innerHTML = `
        <div class="pantry-card-actions">
            <div>
                <div class="item-name">${escapeHtml(capitalize(normName))}</div>
                <div class="price-hint">0 ${escapeHtml(unitLabel)}</div>
            </div>
            <div class="pantry-right-actions">
                <button type="button" class="secondary-btn pantry-step-btn zero-inc-btn" aria-label="Adicionar 1 unidade de ${escapeHtml(capitalize(normName))} ao estoque">+</button>
                <button type="button" class="suggestion-add-btn pantry-to-list-btn" ${alreadyInList ? 'disabled' : ''}>
                    ${alreadyInList ? '✓ Na lista' : '+ Lista'}
                </button>
            </div>
        </div>
    `;

    const incBtn = li.querySelector('.zero-inc-btn');
    if (incBtn) {
        incBtn.addEventListener('click', () => adjustPantryStock(item.id, 0, 1));
    }

    const addToListBtn = li.querySelector('.pantry-to-list-btn');
    if (addToListBtn && !alreadyInList) {
        addToListBtn.addEventListener('click', async () => {
            addToListBtn.disabled = true;
            await runOnce(`to-list:${stripAccents(normName)}`, () => sendPantryItemToList(item));
        });
    }

    return li;
};

/**
 * Renders the flat Pantry view: quick direct item entry in "Unidades", active stock
 * items (quantidadeAtual > 0) with +/- steppers, backstage minimum threshold and
 * duplicate-safe "+ Lista" action, collapsible "Zerados (X)" drawer for depleted items,
 * and portable JSON backup/restore panel.
 * @returns {void}
 */
const renderPantryInventory = () => {
    if (!pantryListUI) return;

    const activeStockItems = currentInventoryDocs.filter(
        (item) => parseNonNegativeInt(item.quantidadeAtual, 0) > 0
    );
    const zeroStockItems = currentInventoryDocs.filter(
        (item) => parseNonNegativeInt(item.quantidadeAtual, 0) === 0
    );

    if (pantryCountBadge) {
        pantryCountBadge.textContent = `${activeStockItems.length} ${activeStockItems.length === 1 ? 'item' : 'itens'}`;
    }

    if (zeroStockCountUI) {
        zeroStockCountUI.textContent = String(zeroStockItems.length);
    }

    if (zeroStockSection) {
        zeroStockSection.classList.toggle('hidden', zeroStockItems.length === 0);
    }

    if (toggleZeroStockBtn) {
        toggleZeroStockBtn.setAttribute('aria-expanded', String(isZeroStockDrawerExpanded));
    }

    if (zeroStockListUI) {
        zeroStockListUI.innerHTML = '';
        zeroStockListUI.classList.toggle('hidden', !isZeroStockDrawerExpanded || zeroStockItems.length === 0);
        zeroStockItems.forEach((item) => {
            zeroStockListUI.appendChild(createZeroStockCard(item));
        });
    }

    pantryListUI.innerHTML = '';

    // Quick-add bar directly inside Despensa with default "Unidades" counting
    const quickAddCard = document.createElement('li');
    quickAddCard.className = 'shopping-item pantry-quick-add';
    quickAddCard.innerHTML = `
        <div class="pantry-quick-add-row">
            <input
                type="text"
                id="pantryNewItemName"
                class="pantry-inline-input"
                placeholder="Novo item na despensa (ex: leite, arroz)..."
                aria-label="Nome do novo item na despensa"
                autocomplete="off"
            >
            <input
                type="number"
                id="pantryNewItemQty"
                class="pantry-inline-qty"
                min="0"
                step="1"
                value="1"
                aria-label="Quantidade inicial em Unidades"
            >
            <button type="button" id="pantryQuickAddBtn" class="suggestion-add-btn">+ Despensa</button>
        </div>
    `;

    const quickAddBtn = quickAddCard.querySelector('#pantryQuickAddBtn');
    const quickNameInput = quickAddCard.querySelector('#pantryNewItemName');
    const quickQtyInput = quickAddCard.querySelector('#pantryNewItemQty');

    const submitQuickAdd = async () => {
        const rawName = quickNameInput.value;
        if (!rawName.trim()) {
            quickNameInput.focus();
            return;
        }
        if (quickAddBtn) quickAddBtn.disabled = true;
        try {
            await runOnce(`quick-add:${stripAccents(rawName)}`, async () => {
                // Why: omit quantidadeMinima/local/tipoContagem so re-adding an existing
                // item never zeroes its configured minimum (see createPantryItemDirect).
                await createPantryItemDirect({
                    nome: rawName,
                    quantidadeAtual: quickQtyInput.value
                });
                quickNameInput.value = '';
                quickQtyInput.value = '1';
            });
        } finally {
            if (quickAddBtn) quickAddBtn.disabled = false;
        }
    };

    if (quickAddBtn) quickAddBtn.addEventListener('click', submitQuickAdd);
    if (quickNameInput) {
        quickNameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submitQuickAdd();
            }
        });
    }

    pantryListUI.appendChild(quickAddCard);

    if (activeStockItems.length === 0) {
        const emptyLi = document.createElement('li');
        emptyLi.className = 'pantry-empty-state';
        emptyLi.textContent = zeroStockItems.length > 0
            ? 'Nenhum item com saldo ativo no momento. Abra "Zerados" abaixo para enviar itens à lista em 1 toque.'
            : 'Nenhum item na despensa ainda. Cadastre acima ou finalize uma compra para adicionar.';
        pantryListUI.appendChild(emptyLi);
    } else {
        activeStockItems.forEach((item) => {
            pantryListUI.appendChild(createActivePantryCard(item));
        });
    }

    if (window.BackupRestoreModule && typeof window.BackupRestoreModule.mountBackupRestorePanel === 'function') {
        window.BackupRestoreModule.mountBackupRestorePanel({
            container: despensaView || pantryListUI,
            firestoreDb: db,
            onAfterRestore: async () => {
                await loadCatalogCache();
                renderPantryInventory();
            }
        });
    }
};

// Real-time listener for household stock
INVENTORY_COLLECTION.onSnapshot(
    (snapshot) => {
        const items = [];
        snapshot.forEach((doc) => {
            const data = doc.data();
            const rawName = data.nome || data.nomeNormalizado || doc.id;
            const normName = normalizeStr(rawName);
            if (normName) {
                items.push({
                    id: doc.id,
                    ...data,
                    nome: normName
                });
            }
        });

        items.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
        currentInventoryDocs = items;
        renderPantryInventory();
    },
    (error) => {
        console.warn('[Despensa] Aguardando leitura da coleção estoque:', error);
        renderPantryInventory();
    }
);

// =================================================================
// CATALOG CACHE LOADING
// =================================================================
/**
 * Fetches product history from Firestore and refreshes the in-memory catalog cache.
 * @returns {Promise<void>}
 */
const loadCatalogCache = async () => {
    try {
        const snapshot = await PRODUCTS_COLLECTION.get();
        const rawList = [];

        snapshot.forEach((doc) => {
            const data = doc.data();
            const rawName = data.nome || data.name || data.produto || data.item || data.titulo || doc.id;
            const normName = normalizeStr(rawName);
            if (normName) {
                rawList.push({ id: doc.id, nome: normName, ...data });
            }
        });

        rawList.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));

        catalogCache.clear();
        rawList.forEach((item) => {
            catalogCache.set(item.nome, item);
        });

        renderShoppingAndCart();
        if (itemNameInput && itemNameInput.value.trim()) {
            handleSearchInput();
        }
    } catch (error) {
        console.error('Erro ao carregar catálogo de produtos:', error);
    }
};

/**
 * Deletes a catalog product (produtos) after explicit confirmation naming
 * the shared impact: the couple shares this data in real time, so deleting
 * erases the price history for both. Stock/list docs are untouched.
 */
const deleteCatalogItem = async (prod) => {
    if (!prod || !prod.id) return;
    const label = capitalize(normalizeStr(prod.nome));
    const confirmed = window.confirm(
        `Excluir "${label}" do catálogo?\n\nIsso apaga para os dois: o histórico de preços desse item some para você e para a Andressa. O estoque e a lista atual não são alterados.`
    );
    if (!confirmed) return;
    await runOnce(`delete-catalog:${prod.id}`, async () => {
        try {
            await PRODUCTS_COLLECTION.doc(prod.id).delete();
            catalogCache.delete(normalizeStr(prod.nome));
            await loadCatalogCache();
            handleSearchInput();
        } catch (error) {
            console.error('Erro ao excluir item do catálogo:', error);
            alert('Erro ao excluir item do catálogo.');
        }
    });
};

/**
 * True when catalog history is complete enough for 1-tap re-buy:
 * last price, market and package measure all recorded.
 */
const hasRebuyHistory = (prod) => Boolean(prod
    && typeof prod.ultimoPreco === 'number' && prod.ultimoPreco > 0
    && prod.ultimoMercado
    && typeof prod.ultimaMedidaQtd === 'number' && prod.ultimaMedidaQtd > 0);

/**
 * ↻ Comprar de novo: sends a pending item straight to the cart with the
 * last price/market/measure, no modal. Normal Firestore writes only
 * (lista_atual + produtos dataUltimaCompra); architecture intact.
 * Price history best values are unchanged because the price is identical.
 */
const rebuyDirectToCart = async (item, prod) => {
    if (!item?.id || !hasRebuyHistory(prod)) return;
    await runOnce(`rebuy:${item.id}`, async () => {
        try {
            await SHOPPING_LIST_COLLECTION.doc(item.id).update({
                noCarrinho: true,
                precoCarrinho: prod.ultimoPreco,
                mercadoCarrinho: prod.ultimoMercado
            });
            await PRODUCTS_COLLECTION.doc(prod.id).update({
                dataUltimaCompra: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (error) {
            console.error('Erro ao comprar de novo:', error);
            alert('Erro ao enviar para o carrinho.');
        }
    });
};

// =================================================================
// UNIFIED SEARCH & AUTOCOMPLETE (WITH DISMISS & RE-BUY VIA AUTOCOMPLETE)
// =================================================================
/**
 * Filters catalog items by normalized text, hides dismissed suggestions for the current
 * search session, and exposes quick "+ Adicionar" action for new items.
 * @returns {void}
 */
const handleSearchInput = () => {
    if (!itemNameInput) return;
    const raw = itemNameInput.value;
    const query = normalizeStr(raw);
    const queryNoAccents = stripAccents(raw);

    if (!queryNoAccents) {
        if (clearSearchBtn) clearSearchBtn.classList.add('hidden');
        if (autocompleteDropdown) autocompleteDropdown.classList.add('hidden');
        if (newItemAction) newItemAction.classList.add('hidden');
        return;
    }

    if (clearSearchBtn) clearSearchBtn.classList.remove('hidden');

    // Why: Re-typing a term intentionally lets the user bring back a previously dismissed suggestion.
    const matches = [];
    catalogCache.forEach((prod, key) => {
        const keyNoAccents = stripAccents(key);
        if (keyNoAccents.includes(queryNoAccents) && !dismissedSuggestionNames.has(keyNoAccents)) {
            matches.push(prod);
        }
    });

    if (autocompleteDropdown) {
        autocompleteDropdown.innerHTML = '';
        if (matches.length > 0) {
            autocompleteDropdown.classList.remove('hidden');
            matches.forEach((prod) => {
                const normName = normalizeStr(prod.nome);
                const keyNoAccents = stripAccents(normName);
                const alreadyInList = isAlreadyInShoppingList(normName);
                const promoBadge = prod.soNaPromo ? `<span class="badge-promo-only">🎯 Só na promo</span>` : '';

                const div = document.createElement('div');
                div.className = 'suggestion-item';
                div.innerHTML = `
                    <div class="suggestion-info">
                        <div class="suggestion-title">${escapeHtml(capitalize(prod.nome))} ${promoBadge}</div>
                        <div class="suggestion-prices">${buildPriceSummaryHTML(prod)}</div>
                    </div>
                    <div class="suggestion-actions">
                        <button type="button" class="suggestion-dismiss-btn" title="Ocultar sugestão">Dispensar</button>
                        <button type="button" class="suggestion-edit-btn" title="Corrigir nome no catálogo" aria-label="Corrigir nome de ${escapeHtml(capitalize(prod.nome))} no catálogo">✏️</button>
                        <button type="button" class="suggestion-delete-btn" title="Excluir do catálogo" aria-label="Excluir ${escapeHtml(capitalize(prod.nome))} do catálogo">🗑️</button>
                        <button type="button" class="suggestion-add-btn" ${alreadyInList ? 'disabled' : ''}>
                            ${alreadyInList ? 'Na lista' : '+ Lista'}
                        </button>
                    </div>
                `;

                div.querySelector('.suggestion-dismiss-btn').addEventListener('click', () => {
                    dismissedSuggestionNames.add(keyNoAccents);
                    handleSearchInput();
                });

                div.querySelector('.suggestion-edit-btn').addEventListener('click', () => {
                    openEditNameModal(normName, '');
                });

                div.querySelector('.suggestion-delete-btn').addEventListener('click', () => {
                    deleteCatalogItem(prod);
                });

                const addBtn = div.querySelector('.suggestion-add-btn');
                if (!alreadyInList) {
                    addBtn.addEventListener('click', async () => {
                        addBtn.disabled = true;
                        await runOnce(`to-list:${stripAccents(normName)}`, () => addItemToShoppingList(normName));
                    });
                }

                autocompleteDropdown.appendChild(div);
            });
        } else {
            autocompleteDropdown.classList.add('hidden');
        }
    }

    let exactExists = catalogCache.has(query);
    if (!exactExists) {
        catalogCache.forEach((_, key) => {
            if (stripAccents(key) === queryNoAccents) {
                exactExists = true;
            }
        });
    }

    if (newItemAction && addNewButton) {
        if (!exactExists) {
            newItemAction.classList.remove('hidden');
            addNewButton.textContent = `+ Adicionar "${raw.trim()}" à lista`;
        } else {
            newItemAction.classList.add('hidden');
        }
    }
};

if (itemNameInput) {
    itemNameInput.addEventListener('input', () => {
        dismissedSuggestionNames.clear();
        handleSearchInput();
    });
    itemNameInput.addEventListener('keyup', handleSearchInput);
    itemNameInput.addEventListener('focus', () => {
        if (itemNameInput.value.trim()) {
            handleSearchInput();
        }
    });
}

if (clearSearchBtn) {
    clearSearchBtn.addEventListener('click', () => {
        dismissedSuggestionNames.clear();
        itemNameInput.value = '';
        handleSearchInput();
        itemNameInput.focus();
    });
}

/**
 * Adds a normalized item to lista_atual with duplicate protection.
 * @param {string} normalizedName - Normalized product name.
 * @param {boolean} [isPromoOnlyFlag=false] - Whether item should only be bought on sale.
 * @returns {Promise<void>}
 */
const addItemToShoppingList = async (normalizedName, isPromoOnlyFlag = false) => {
    if (!normalizedName || isAlreadyInShoppingList(normalizedName)) return;

    try {
        if (!catalogCache.has(normalizedName) && isPromoOnlyFlag) {
            const newProd = {
                nome: normalizedName,
                soNaPromo: true,
                melhorPrecoPromo: null,
                melhorPrecoNormal: null
            };
            const ref = await PRODUCTS_COLLECTION.add(newProd);
            catalogCache.set(normalizedName, { id: ref.id, ...newProd });
        }

        const linkedStock = findInventoryDocByName(normalizedName);

        await SHOPPING_LIST_COLLECTION.add({
            nome: normalizedName,
            noCarrinho: false,
            precoCarrinho: 0,
            origem: linkedStock ? 'despensa' : 'lista',
            estoqueId: linkedStock ? linkedStock.id : null,
            tipoContagem: linkedStock?.tipoContagem || DEFAULT_UNIT_LABEL,
            timestamp: firebase.firestore.FieldValue.serverTimestamp()
        });

        dismissedSuggestionNames.delete(stripAccents(normalizedName));
        itemNameInput.value = '';
        if (newItemPromoOnly) newItemPromoOnly.checked = false;
        handleSearchInput();
    } catch (error) {
        console.error('Erro ao adicionar item:', error);
        alert('Erro ao adicionar item na lista.');
    }
};

if (addNewButton) {
    addNewButton.addEventListener('click', () => {
        const norm = normalizeStr(itemNameInput.value);
        if (norm) {
            addItemToShoppingList(norm, newItemPromoOnly ? newItemPromoOnly.checked : false);
        }
    });
}

// =================================================================
// REAL-TIME LISTENER FOR SHOPPING LIST & CART
// =================================================================
SHOPPING_LIST_COLLECTION.orderBy('timestamp').onSnapshot((snapshot) => {
    activeListNames.clear();
    currentPendingDocs = [];
    currentCartDocs = [];

    snapshot.forEach((doc) => {
        const data = { id: doc.id, ...doc.data() };
        const normName = normalizeStr(data.nome);
        activeListNames.add(normName);

        if (data.noCarrinho) {
            currentCartDocs.push(data);
        } else {
            currentPendingDocs.push(data);
        }
    });

    renderShoppingAndCart();
    renderPantryInventory();
    if (autocompleteDropdown && !autocompleteDropdown.classList.contains('hidden')) {
        handleSearchInput();
    }
});

/**
 * Renders pending shopping list items and cart items without financial totals.
 * @returns {void}
 */
const renderShoppingAndCart = () => {
    if (!shoppingListUI) return;
    shoppingListUI.innerHTML = '';
    if (pendingCountUI) pendingCountUI.textContent = currentPendingDocs.length;

    currentPendingDocs.forEach((item) => {
        const normName = normalizeStr(item.nome);
        const prod = catalogCache.get(normName);
        const isPromoOnly = prod?.soNaPromo === true;

        const li = document.createElement('li');
        li.className = `shopping-item ${isPromoOnly ? 'promo-alert' : ''}`;

        li.innerHTML = `
            <div class="item-top-row">
                <div>
                    <span class="item-name">${escapeHtml(capitalize(item.nome))}</span>
                    ${isPromoOnly ? '<span class="badge-promo-only">🎯 Só na promo</span>' : ''}
                </div>
                <div class="item-row-actions">
                    <button type="button" class="edit-item-btn" title="Corrigir nome" aria-label="Corrigir nome de ${escapeHtml(capitalize(item.nome))}">✏️</button>
                    ${prod ? `<button type="button" class="delete-catalog-btn" title="Excluir do catálogo/histórico" aria-label="Excluir ${escapeHtml(capitalize(item.nome))} do catálogo e do histórico">🗑️</button>` : ''}
                    <button type="button" class="delete-item-btn" title="Remover da lista" aria-label="Remover ${escapeHtml(capitalize(item.nome))} da lista">✕</button>
                </div>
            </div>
            <div class="price-hint">${buildPriceSummaryHTML(prod)}</div>
            ${hasRebuyHistory(prod) ? '<button type="button" class="rebuy-button">↻ Comprar de novo</button>' : ''}
            <button type="button" class="buy-button">${hasRebuyHistory(prod) ? 'Comprei! (editar preço/mercado)' : 'Comprei!'}</button>
        `;

        li.querySelector('.edit-item-btn').addEventListener('click', () => {
            openEditNameModal(normName, item.id);
        });

        li.querySelector('.delete-item-btn').addEventListener('click', async () => {
            const confirmed = window.confirm(
                `Remover "${capitalize(item.nome)}" da lista? A lista é compartilhada, então some para os dois.`
            );
            if (!confirmed) return;
            await runOnce(`remove-list:${item.id}`, async () => {
                try {
                    await SHOPPING_LIST_COLLECTION.doc(item.id).delete();
                } catch (error) {
                    console.error('Erro ao remover item da lista:', error);
                    alert('Erro ao remover item da lista.');
                }
            });
        });

        const deleteCatalogBtn = li.querySelector('.delete-catalog-btn');
        if (deleteCatalogBtn && prod) {
            deleteCatalogBtn.addEventListener('click', () => deleteCatalogItem(prod));
        }

        const rebuyBtn = li.querySelector('.rebuy-button');
        if (rebuyBtn) {
            rebuyBtn.addEventListener('click', async () => {
                rebuyBtn.disabled = true;
                await rebuyDirectToCart(item, prod);
            });
        }

        li.querySelector('.buy-button').addEventListener('click', () => {
            openBuyModal(item.id, normName);
        });

        shoppingListUI.appendChild(li);
    });

    if (cartListUI) cartListUI.innerHTML = '';
    if (cartCountUI) cartCountUI.textContent = currentCartDocs.length;

    if (cartSection) {
        if (currentCartDocs.length > 0) {
            cartSection.classList.remove('hidden');
        } else {
            cartSection.classList.add('hidden');
        }
    }

    currentCartDocs.forEach((item) => {
        const marketLabel = item.mercadoCarrinho ? ` • ${escapeHtml(item.mercadoCarrinho)}` : '';

        const li = document.createElement('li');
        li.className = 'cart-item';
        li.innerHTML = `
            <div class="cart-item-info">
                <span class="cart-item-name">${escapeHtml(capitalize(item.nome))}</span>
                <span class="cart-item-detail">No carrinho${marketLabel}</span>
            </div>
            <button type="button" class="undo-btn">Desfazer</button>
        `;

        // Why: Undoing a cart check returns the item to pending list state; stock is untouched until checkout.
        li.querySelector('.undo-btn').addEventListener('click', () => {
            SHOPPING_LIST_COLLECTION.doc(item.id).update({
                noCarrinho: false,
                precoCarrinho: 0
            });
        });

        if (cartListUI) cartListUI.appendChild(li);
    });
};


// =================================================================
// RECEIPT REVIEW & IMPORT (editable check -> shared pantry; decision
// 2026-12-31: "Scanner confere e manda pra despensa"). Normal Firestore
// writes only (estoque/produtos/mercados/lista_atual); architecture intact.
// =================================================================
const IMPORTED_RECEIPTS_KEY = 'lista_imported_receipts';
let receiptReviewState = null;

const getImportedReceiptFingerprints = () => {
    try {
        const parsed = JSON.parse(localStorage.getItem(IMPORTED_RECEIPTS_KEY) || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch (_e) { return []; }
};

const rememberImportedReceipt = (fingerprint) => {
    if (!fingerprint) return;
    try {
        const list = getImportedReceiptFingerprints().filter((f) => f !== fingerprint);
        list.push(fingerprint);
        localStorage.setItem(IMPORTED_RECEIPTS_KEY, JSON.stringify(list.slice(-50)));
    } catch (_e) { /* best effort */ }
};

/** Imports reviewed rows: sums estoque, creates missing, records price/market, clears matched list docs. */
const importReceiptToPantry = async (reviewItems, marketName) => {
    const plan = window.ReceiptScannerModule.buildReceiptImportPlan(reviewItems, currentInventoryDocs);
    if (plan.length === 0) return 0;
    const cleanMarket = (marketName || '').trim();
    const now = firebase.firestore.FieldValue.serverTimestamp();
    const batch = db.batch();

    if (cleanMarket) {
        const marketSnap = await MARKETS_COLLECTION.where('nome', '==', cleanMarket).get();
        if (marketSnap.empty) {
            batch.set(MARKETS_COLLECTION.doc(), { nome: cleanMarket, timestamp: now });
        }
    }

    for (const op of plan) {
        if (op.existingId) {
            batch.update(INVENTORY_COLLECTION.doc(op.existingId), {
                quantidadeAtual: op.nextQty,
                atualizadoEm: now
            });
        } else {
            batch.set(INVENTORY_COLLECTION.doc(), {
                nome: op.nome,
                quantidadeAtual: op.quantidade,
                quantidadeMinima: 0,
                local: DEFAULT_PANTRY_LOCATION,
                tipoContagem: DEFAULT_UNIT_LABEL,
                criadoEm: now,
                atualizadoEm: now
            });
        }

        // Catalog/price history (produtos), matched accent-insensitively.
        let prod = null;
        catalogCache.forEach((candidate) => {
            if (!prod && stripAccents(candidate.nome) === op.nomeNormalizado) prod = candidate;
        });
        if (op.precoUnitario || cleanMarket || !prod) {
            const payload = { nome: prod ? normalizeStr(prod.nome) : op.nome };
            if (op.precoUnitario) {
                payload.ultimoPreco = op.precoUnitario;
                payload.ultimoPrecoUnitario = op.precoUnitario;
                payload.dataUltimaCompra = now;
                const bestNormal = prod && Number(prod.melhorUnitNormal) > 0 ? Number(prod.melhorUnitNormal) : Infinity;
                if (op.precoUnitario < bestNormal) {
                    payload.melhorPrecoNormal = op.precoUnitario;
                    payload.melhorUnitNormal = op.precoUnitario;
                    if (cleanMarket) payload.melhorMercadoNormal = cleanMarket;
                }
            }
            if (cleanMarket) payload.ultimoMercado = cleanMarket;
            if (prod) {
                batch.update(PRODUCTS_COLLECTION.doc(prod.id), payload);
            } else {
                batch.set(PRODUCTS_COLLECTION.doc(), {
                    soNaPromo: false,
                    melhorPrecoPromo: null,
                    melhorUnitPromo: null,
                    melhorPrecoNormal: op.precoUnitario || null,
                    melhorUnitNormal: op.precoUnitario || null,
                    ...payload
                });
            }
        }

        // Bought items leave the shared list/cart.
        [...currentPendingDocs, ...currentCartDocs].forEach((doc) => {
            if (stripAccents(doc.nome) === op.nomeNormalizado) {
                batch.delete(SHOPPING_LIST_COLLECTION.doc(doc.id));
            }
        });
    }

    await batch.commit();
    await loadCatalogCache();
    return plan.length;
};

const renderReceiptReviewPanel = (containerEl, onDone) => {
    if (!containerEl || !receiptReviewState) return;
    const items = receiptReviewState.items;
    containerEl.innerHTML = '';

    const title = document.createElement('div');
    title.style.cssText = 'font-size:0.85rem;font-weight:700;color:#334155;margin-top:6px;';
    title.textContent = 'Confira os itens do recibo antes de guardar:';
    containerEl.appendChild(title);

    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:0.8rem;color:#64748b;margin:2px 0 8px;';
    hint.textContent = 'Ajuste nome, quantidade e preço, ou remova o que não quiser. Ao confirmar, tudo vai para a despensa compartilhada somando o estoque.';
    containerEl.appendChild(hint);

    const marketRow = document.createElement('label');
    marketRow.style.cssText = 'display:flex;gap:8px;align-items:center;font-size:0.85rem;margin-bottom:8px;';
    marketRow.textContent = 'Mercado';
    const marketInput = document.createElement('input');
    marketInput.type = 'text';
    marketInput.className = 'receipt-market-input';
    marketInput.value = receiptReviewState.mercado || '';
    marketInput.style.cssText = 'flex:1;min-width:0;padding:6px 8px;';
    marketRow.appendChild(marketInput);
    containerEl.appendChild(marketRow);

    const listEl = document.createElement('ul');
    listEl.style.cssText = 'list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:6px;';
    items.forEach((item, idx) => {
        const li = document.createElement('li');
        li.className = 'receipt-review-row';
        li.dataset.index = String(idx);
        li.style.cssText = 'display:flex;gap:6px;align-items:center;';
        const inStock = Boolean(findInventoryDocByName(item.nome));
        li.innerHTML = `
            <input type="text" class="receipt-name-input" value="${escapeHtml(capitalize(item.nome))}" aria-label="Nome" style="flex:1;min-width:0;padding:6px 8px;">
            <input type="number" class="receipt-qty-input" min="0" step="1" inputmode="numeric" value="${escapeHtml(item.unidades)}" aria-label="Quantidade" style="width:56px;padding:6px;">
            <input type="number" class="receipt-price-input" min="0" step="0.01" inputmode="decimal" value="${item.precoUnitario ? escapeHtml(Number(item.precoUnitario).toFixed(2)) : ''}" placeholder="$" aria-label="Preço unitário" style="width:76px;padding:6px;">
            <span style="font-size:0.72rem;color:#64748b;white-space:nowrap;">${inStock ? 'já na despensa' : 'novo'}</span>
            <button type="button" class="receipt-remove-btn secondary-btn" aria-label="Remover item da importação" title="Remover item da importação">✕</button>
        `;
        li.querySelector('.receipt-remove-btn').addEventListener('click', () => {
            items[idx].removido = true;
            li.remove();
        });
        listEl.appendChild(li);
    });
    containerEl.appendChild(listEl);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'confirm-btn receipt-import-btn';
    confirmBtn.style.cssText = 'margin-top:10px;width:100%;';
    confirmBtn.textContent = 'Confirmar e guardar na despensa';
    confirmBtn.addEventListener('click', async () => {
        if (!receiptReviewState || receiptReviewState.imported) return;
        listEl.querySelectorAll('.receipt-review-row').forEach((row) => {
            const item = items[Number(row.dataset.index)];
            if (!item) return;
            item.nome = normalizeStr(row.querySelector('.receipt-name-input').value);
            item.unidades = parseNonNegativeInt(row.querySelector('.receipt-qty-input').value, 0);
            const price = parseFloat(row.querySelector('.receipt-price-input').value);
            item.precoUnitario = Number.isFinite(price) && price > 0 ? price : null;
        });
        const active = items.filter((i) => !i.removido && i.nome && i.unidades > 0);
        if (active.length === 0) {
            if (onDone) onDone('Nenhum item para importar. Ajuste a conferência ou escaneie de novo.', true);
            return;
        }
        const fingerprint = window.ReceiptScannerModule.receiptFingerprint(active, marketInput.value);
        if (getImportedReceiptFingerprints().includes(fingerprint)
            && !window.confirm('Este recibo já foi importado. Importar de novo somaria o estoque outra vez (para os dois). Continuar mesmo assim?')) {
            return;
        }
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Guardando na despensa...';
        const ran = await runOnce('receipt-import', async () => {
            try {
                const count = await importReceiptToPantry(active, marketInput.value);
                receiptReviewState.imported = true;
                rememberImportedReceipt(fingerprint);
                containerEl.innerHTML = '';
                containerEl.classList.add('hidden');
                if (onDone) onDone(`✓ ${count} item(ns) guardado(s) na despensa compartilhada.`, false, true);
            } catch (err) {
                console.error('[Receipt Scanner] Erro ao importar recibo:', err);
                confirmBtn.disabled = false;
                confirmBtn.textContent = 'Confirmar e guardar na despensa';
                if (onDone) onDone('Erro ao guardar os itens do recibo. Nada foi importado; tente de novo.', true);
            }
        });
        if (!ran) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = 'Confirmar e guardar na despensa';
        }
    });
    containerEl.appendChild(confirmBtn);
    containerEl.classList.remove('hidden');
};

// =================================================================
// CHECKOUT MODAL: CONFIRM UNITS PER CART ITEM INTO PANTRY
// =================================================================
/**
 * Ensures the checkout unit-confirmation modal exists and binds both its batch
 * submission and the optional BYOK receipt scanner controls once.
 * @returns {{ modal: HTMLElement|null, list: HTMLElement|null, form: HTMLFormElement|null }} Modal DOM references.
 */
const ensureCheckoutModalDom = () => {
    const modal = document.getElementById('checkoutModal');
    if (!modal) {
        return { modal: null, list: null, form: null };
    }

    const list = modal.querySelector('#checkoutItemsList');
    const form = modal.querySelector('#checkoutForm');
    let reviewBox = modal.querySelector('#receiptReviewBox');
    if (!reviewBox && form) {
        reviewBox = document.createElement('div');
        reviewBox.id = 'receiptReviewBox';
        reviewBox.className = 'hidden';
        reviewBox.style.marginBottom = '12px';
        form.parentNode.insertBefore(reviewBox, form);
    }
    const closeBtn = modal.querySelector('#closeCheckoutModalBtn');
    const cancelBtn = modal.querySelector('#cancelCheckoutModalBtn');

    const closeFn = () => modal.classList.add('hidden');
    if (closeBtn && !closeBtn.dataset.bound) {
        closeBtn.dataset.bound = 'true';
        closeBtn.addEventListener('click', closeFn);
    }
    if (cancelBtn && !cancelBtn.dataset.bound) {
        cancelBtn.dataset.bound = 'true';
        cancelBtn.addEventListener('click', closeFn);
    }

    if (form && !form.dataset.bound) {
        form.dataset.bound = 'true';
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            // Why: double-tap guard — a second submit while the batch is in
            // flight could create duplicate estoque docs for new items.
            if (isCheckoutSubmitting) return;
            if (currentCartDocs.length === 0) {
                closeFn();
                return;
            }
            isCheckoutSubmitting = true;
            const checkoutSubmitBtn = form.querySelector('button[type="submit"]');
            if (checkoutSubmitBtn) checkoutSubmitBtn.disabled = true;

            const qtyByCartId = new Map();
            if (list) {
                list.querySelectorAll('.checkout-qty-input[data-cart-id]').forEach((input) => {
                    qtyByCartId.set(input.dataset.cartId, parseNonNegativeInt(input.value, 0));
                });
            }

            try {
                const batch = db.batch();
                const now = firebase.firestore.FieldValue.serverTimestamp();

                // Why: Credit confirmed unit counts into estoque only when the user finalizes the purchase.
                for (const cartItem of currentCartDocs) {
                    const normName = normalizeStr(cartItem.nome);
                    const unitsBought = qtyByCartId.has(cartItem.id)
                        ? qtyByCartId.get(cartItem.id)
                        : 1;

                    if (unitsBought > 0 && normName) {
                        const linkedDoc = (cartItem.estoqueId && currentInventoryDocs.find((d) => d.id === cartItem.estoqueId))
                            || findInventoryDocByName(normName);

                        if (linkedDoc) {
                            const nextStockQty = parseNonNegativeInt(linkedDoc.quantidadeAtual, 0) + unitsBought;
                            batch.update(INVENTORY_COLLECTION.doc(linkedDoc.id), {
                                quantidadeAtual: nextStockQty,
                                atualizadoEm: now
                            });
                        } else {
                            const newStockRef = INVENTORY_COLLECTION.doc();
                            batch.set(newStockRef, {
                                nome: normName,
                                quantidadeAtual: unitsBought,
                                quantidadeMinima: 0,
                                local: DEFAULT_PANTRY_LOCATION,
                                tipoContagem: cartItem.tipoContagem || DEFAULT_UNIT_LABEL,
                                criadoEm: now,
                                atualizadoEm: now
                            });
                        }
                    }

                    batch.delete(SHOPPING_LIST_COLLECTION.doc(cartItem.id));
                }

                await batch.commit();
                closeFn();
            } catch (error) {
                console.error('Erro ao efetivar compra e atualizar despensa:', error);
                alert('Erro ao guardar itens na despensa.');
            } finally {
                isCheckoutSubmitting = false;
                if (checkoutSubmitBtn) checkoutSubmitBtn.disabled = false;
            }
        });
    }

    // Wire BYOK Receipt Scanner controls once
    const scanBtn = modal.querySelector('#scanReceiptBtn');
    const toggleKeyBtn = modal.querySelector('#toggleByokKeyBtn');
    const keyPanel = modal.querySelector('#byokKeyPanel');
    const keyInput = modal.querySelector('#byokApiKeyInput');
    const saveKeyBtn = modal.querySelector('#saveByokKeyBtn');
    const fileInput = modal.querySelector('#receiptFileInput');
    const statusEl = modal.querySelector('#receiptScannerStatus');

    const setScannerStatus = (msg, isError = false) => {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.classList.remove('hidden');
        statusEl.style.color = isError ? '#b91c1c' : '#0f766e';
    };

    if (toggleKeyBtn && keyPanel && !toggleKeyBtn.dataset.bound) {
        toggleKeyBtn.dataset.bound = 'true';
        toggleKeyBtn.addEventListener('click', () => {
            const isOpening = keyPanel.classList.contains('hidden');
            keyPanel.classList.toggle('hidden', !isOpening);
            toggleKeyBtn.setAttribute('aria-expanded', String(isOpening));
            if (isOpening && keyInput && window.ReceiptScannerModule) {
                keyInput.value = window.ReceiptScannerModule.getStoredGeminiApiKey();
                keyInput.focus();
            }
        });
    }

    if (saveKeyBtn && keyInput && !saveKeyBtn.dataset.bound) {
        saveKeyBtn.dataset.bound = 'true';
        saveKeyBtn.addEventListener('click', () => {
            if (!window.ReceiptScannerModule) return;
            window.ReceiptScannerModule.saveGeminiApiKey(keyInput.value);
            setScannerStatus(keyInput.value.trim() ? 'Chave API Gemini salva neste aparelho.' : 'Chave removida.');
            if (keyPanel) keyPanel.classList.add('hidden');
        });
    }

    if (scanBtn && fileInput && !scanBtn.dataset.bound) {
        scanBtn.dataset.bound = 'true';
        scanBtn.addEventListener('click', () => {
            if (!window.ReceiptScannerModule || !window.ReceiptScannerModule.getStoredGeminiApiKey()) {
                if (keyPanel) keyPanel.classList.remove('hidden');
                setScannerStatus('Configure sua chave API Gemini (BYOK) antes de escanear.', true);
                if (keyInput) keyInput.focus();
                return;
            }
            fileInput.value = '';
            fileInput.click();
        });

        fileInput.addEventListener('change', async (ev) => {
            const file = ev.target?.files?.[0];
            if (!file || !window.ReceiptScannerModule || !list) return;

            scanBtn.disabled = true;
            setScannerStatus('Lendo recibo com Gemini Vision...');

            try {
                const cartItemNames = currentCartDocs.map((c) => normalizeStr(c.nome)).filter(Boolean);
                const scannedItems = await window.ReceiptScannerModule.scanReceiptWithGemini(
                    file,
                    undefined,
                    cartItemNames
                );

                if (!scannedItems.length) {
                    setScannerStatus('Nenhum item de mercado identificado na foto.', true);
                    return;
                }

                receiptReviewState = {
                    items: scannedItems.map((i) => ({ ...i, removido: false })),
                    mercado: '',
                    imported: false
                };
                renderReceiptReviewPanel(reviewBox, (msg, isError, done) => {
                    setScannerStatus(msg, isError);
                    if (done) {
                        receiptReviewState = null;
                        closeFn();
                    }
                });
                setScannerStatus(
                    `Recibo lido: ${scannedItems.length} item(ns). Confira e confirme abaixo para guardar na despensa.`
                );
            } catch (err) {
                console.error('[Receipt Scanner] Error:', err);
                setScannerStatus(err.message || 'Falha ao ler recibo.', true);
            } finally {
                scanBtn.disabled = false;
            }
        });
    }

    return { modal, list, form };
};

/**
 * Opens the checkout confirmation modal asking how many physical units
 * of each cart item are entering the pantry.
 * @returns {void}
 */
const openCheckoutModal = () => {
    if (currentCartDocs.length === 0) return;

    const { modal, list } = ensureCheckoutModalDom();
    if (!modal || !list) return;

    receiptReviewState = null;
    const reviewBox = modal.querySelector('#receiptReviewBox');
    if (reviewBox) {
        reviewBox.innerHTML = '';
        reviewBox.classList.add('hidden');
    }
    list.innerHTML = '';

    currentCartDocs.forEach((cartItem) => {
        const normName = normalizeStr(cartItem.nome);
        const unitLabel = cartItem.tipoContagem || DEFAULT_UNIT_LABEL;
        const defaultUnits = parseNonNegativeInt(cartItem.unidadesCompradas, 1) || 1;

        const li = document.createElement('li');
        li.className = 'checkout-item-row';
        li.innerHTML = `
            <div class="checkout-item-meta">
                <span class="checkout-item-name">${escapeHtml(capitalize(normName))}</span>
                <span class="checkout-item-unit">${escapeHtml(unitLabel)}</span>
            </div>
            <div class="pantry-stepper">
                <button type="button" class="secondary-btn checkout-step-btn" data-delta="-1" aria-label="Diminuir unidades de ${escapeHtml(capitalize(normName))}">−</button>
                <input
                    type="number"
                    class="checkout-qty-input"
                    data-cart-id="${escapeHtml(cartItem.id)}"
                    aria-label="Unidades de ${escapeHtml(capitalize(normName))} para a despensa"
                    min="0"
                    step="1"
                    value="${defaultUnits}"
                    inputmode="numeric"
                    required
                >
                <button type="button" class="secondary-btn checkout-step-btn" data-delta="1" aria-label="Aumentar unidades de ${escapeHtml(capitalize(normName))}">+</button>
            </div>
        `;

        const qtyInput = li.querySelector('.checkout-qty-input');
        li.querySelectorAll('.checkout-step-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const delta = parseInt(btn.dataset.delta, 10) || 0;
                const currentVal = parseNonNegativeInt(qtyInput.value, 1);
                qtyInput.value = String(Math.max(0, currentVal + delta));
            });
        });

        list.appendChild(li);
    });

    modal.classList.remove('hidden');
};

if (finishShoppingBtn) {
    finishShoppingBtn.addEventListener('click', openCheckoutModal);
}

// =================================================================
// PRODUCT NAME EDIT & MERGE MODAL
// =================================================================
/**
 * Opens modal to rename or merge a catalog product and sync its active list item.
 * @param {string} oldNormName - Current normalized product name.
 * @param {string} [listDocId=''] - Optional active list document ID.
 * @returns {void}
 */
const openEditNameModal = (oldNormName, listDocId = '') => {
    if (!editNameModal) return;
    editOldNameInput.value = oldNormName;
    editListDocIdInput.value = listDocId;
    editNewNameInput.value = capitalize(oldNormName);
    if (editMergeHint) editMergeHint.classList.add('hidden');
    editNameModal.classList.remove('hidden');
    editNewNameInput.focus();
    editNewNameInput.select();
};

const closeEditNameModal = () => {
    if (editNameModal) editNameModal.classList.add('hidden');
};

if (closeEditModalBtn) closeEditModalBtn.addEventListener('click', closeEditNameModal);
if (cancelEditModalBtn) cancelEditModalBtn.addEventListener('click', closeEditNameModal);

if (editNewNameInput) {
    editNewNameInput.addEventListener('input', () => {
        const oldNorm = normalizeStr(editOldNameInput.value);
        const newNorm = normalizeStr(editNewNameInput.value);

        if (editMergeHint) {
            if (newNorm && newNorm !== oldNorm && catalogCache.has(newNorm)) {
                editMergeHint.textContent = `⚠️ "${capitalize(newNorm)}" já existe no catálogo! Ao salvar, os históricos de preço serão unificados mantendo os menores valores.`;
                editMergeHint.classList.remove('hidden');
            } else {
                editMergeHint.classList.add('hidden');
            }
        }
    });
}

if (editNameForm) {
    editNameForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const oldNorm = normalizeStr(editOldNameInput.value);
        const newNorm = normalizeStr(editNewNameInput.value);
        const listDocId = editListDocIdInput.value;

        if (!newNorm || newNorm === oldNorm) {
            closeEditNameModal();
            return;
        }

        try {
            const oldProd = catalogCache.get(oldNorm);
            const targetProd = catalogCache.get(newNorm);

            if (oldProd && targetProd) {
                const mergedData = { ...targetProd };
                delete mergedData.id;

                const oldBestPromo = oldProd.melhorUnitPromo || Infinity;
                const targetBestPromo = targetProd.melhorUnitPromo || Infinity;
                if (oldBestPromo < targetBestPromo) {
                    mergedData.melhorPrecoPromo = oldProd.melhorPrecoPromo;
                    mergedData.melhorUnitPromo = oldProd.melhorUnitPromo;
                    mergedData.melhorMercadoPromo = oldProd.melhorMercadoPromo;
                }

                const oldBestNormal = oldProd.melhorUnitNormal || Infinity;
                const targetBestNormal = targetProd.melhorUnitNormal || Infinity;
                if (oldBestNormal < targetBestNormal) {
                    mergedData.melhorPrecoNormal = oldProd.melhorPrecoNormal;
                    mergedData.melhorUnitNormal = oldProd.melhorUnitNormal;
                    mergedData.melhorMercadoNormal = oldProd.melhorMercadoNormal;
                }

                if (!mergedData.ultimoPreco && oldProd.ultimoPreco) {
                    mergedData.ultimoPreco = oldProd.ultimoPreco;
                    mergedData.ultimoMercado = oldProd.ultimoMercado;
                    mergedData.dataUltimaCompra = oldProd.dataUltimaCompra;
                }

                if (oldProd.soNaPromo) mergedData.soNaPromo = true;

                ['melhorPrecoPromo', 'melhorUnitPromo', 'melhorPrecoNormal', 'melhorUnitNormal']
                    .forEach((k) => { if (mergedData[k] === Infinity) mergedData[k] = null; });
                await PRODUCTS_COLLECTION.doc(targetProd.id).update(mergedData);
                await PRODUCTS_COLLECTION.doc(oldProd.id).delete();
            } else if (oldProd && !targetProd) {
                await PRODUCTS_COLLECTION.doc(oldProd.id).update({ nome: newNorm });
            }

            const listSnap = await SHOPPING_LIST_COLLECTION.where('nome', '==', oldNorm).get();
            const batch = db.batch();
            let updatedInList = false;

            listSnap.forEach((doc) => {
                if (activeListNames.has(newNorm) && doc.id !== listDocId) {
                    batch.delete(doc.ref);
                } else {
                    batch.update(doc.ref, { nome: newNorm });
                }
                updatedInList = true;
            });

            if (!updatedInList && listDocId) {
                batch.update(SHOPPING_LIST_COLLECTION.doc(listDocId), { nome: newNorm });
            }

            await batch.commit();
            await loadCatalogCache();
            closeEditNameModal();
        } catch (error) {
            console.error('Erro ao renomear produto:', error);
            alert('Erro ao salvar a alteração do nome.');
        }
    });
}

// =================================================================
// PURCHASE MODAL (MARK AS IN CART WITHOUT MUTATING STOCK YET)
// =================================================================
const loadMarketsDropdown = async () => {
    const snapshot = await MARKETS_COLLECTION.get();
    const markets = [];
    snapshot.forEach((doc) => {
        if (doc.data().nome) markets.push(doc.data().nome);
    });
    markets.sort((a, b) => a.localeCompare(b, 'pt-BR'));

    modalMarketSelect.innerHTML = '<option value="">-- Selecione o mercado --</option>';

    markets.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        modalMarketSelect.appendChild(opt);
    });

    const newOpt = document.createElement('option');
    newOpt.value = '__NEW__';
    newOpt.textContent = '+ Cadastrar novo mercado...';
    modalMarketSelect.appendChild(newOpt);
};

if (modalMarketSelect) {
    modalMarketSelect.addEventListener('change', () => {
        if (modalMarketSelect.value === '__NEW__') {
            modalNewMarketInput.classList.remove('hidden');
            modalNewMarketInput.required = true;
            modalNewMarketInput.focus();
        } else {
            modalNewMarketInput.classList.add('hidden');
            modalNewMarketInput.required = false;
        }
    });
}

unitPills.forEach((pill) => {
    pill.addEventListener('click', () => {
        unitPills.forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        selectedUnit = pill.dataset.unit;
        updateUnitPreview();
    });
});

const updateUnitPreview = () => {
    const { unitPrice, baseLabel } = calculateNormalizedUnit(
        modalPriceInput.value,
        modalMeasureQty.value,
        selectedUnit
    );
    unitPreviewHint.textContent = `Custo unitário: $${unitPrice.toFixed(2)} / ${baseLabel}`;
};

if (modalPriceInput) modalPriceInput.addEventListener('input', updateUnitPreview);
if (modalMeasureQty) modalMeasureQty.addEventListener('input', updateUnitPreview);

const openBuyModal = async (itemId, normName) => {
    await loadMarketsDropdown();

    const prod = catalogCache.get(normName);

    modalItemId.value = itemId;
    modalItemName.value = normName;
    modalProductTitle.textContent = `Comprei: ${escapeHtml(capitalize(normName))}`;
    modalNewMarketInput.value = '';
    modalNewMarketInput.classList.add('hidden');
    modalNewMarketInput.required = false;

    // Why: Pre-fill previous purchase details for recurring items so the user can confirm in 1 tap.
    if (prod && typeof prod.ultimoPreco === 'number' && prod.ultimoPreco > 0) {
        modalPriceInput.value = prod.ultimoPreco.toFixed(2);
    } else {
        modalPriceInput.value = '';
    }

    // Never pre-check "Estava em promoção": forgetting to uncheck would
    // record a promo that did not happen. The user marks it explicitly.
    modalIsPromo.checked = false;
    modalSoNaPromo.checked = Boolean(prod?.soNaPromo);

    // Why: Leave package measure empty for items without history so the user can tap and type directly.
    const savedQty =
        prod && typeof prod.ultimaMedidaQtd === 'number' && prod.ultimaMedidaQtd > 0
            ? prod.ultimaMedidaQtd
            : '';
    const savedUnit = prod?.ultimaMedidaUnidade || 'un';
    modalMeasureQty.value = savedQty;
    selectedUnit = savedUnit;

    unitPills.forEach((p) => {
        p.classList.toggle('active', p.dataset.unit === savedUnit);
    });

    if (prod?.ultimoMercado) {
        modalMarketSelect.value = prod.ultimoMercado;
    } else {
        modalMarketSelect.value = '';
    }

    updateUnitPreview();
    buyModal.classList.remove('hidden');

    // Focus the price input for new items or quick edits without clearing pre-filled values.
    if (!modalPriceInput.value) {
        modalPriceInput.focus();
    }
};

const closeBuyModal = () => {
    if (buyModal) buyModal.classList.add('hidden');
};

if (closeModalBtn) closeModalBtn.addEventListener('click', closeBuyModal);
if (cancelModalBtn) cancelModalBtn.addEventListener('click', closeBuyModal);

if (buyForm) {
    buyForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        // Why: double-tap guard — a second submit could duplicate a new
        // produto/mercado doc. Released on every exit path below.
        if (isBuySubmitting) return;
        isBuySubmitting = true;
        const buySubmitBtn = buyForm.querySelector('button[type="submit"]');
        if (buySubmitBtn) buySubmitBtn.disabled = true;
        const releaseBuyLock = () => {
            isBuySubmitting = false;
            if (buySubmitBtn) buySubmitBtn.disabled = false;
        };

        const itemId = modalItemId.value;
        const normName = modalItemName.value;
        const pricePaid = parseFloat(modalPriceInput.value);
        const measureQty = parseFloat(modalMeasureQty.value);
        const isPromo = modalIsPromo.checked;
        const soNaPromo = modalSoNaPromo.checked;

        if (isNaN(pricePaid) || pricePaid <= 0) {
            alert('Informe um valor válido.');
            releaseBuyLock();
            return;
        }

        if (isNaN(measureQty) || measureQty <= 0) {
            alert('Informe uma quantidade/peso válido.');
            modalMeasureQty.focus();
            releaseBuyLock();
            return;
        }

        let marketName = modalMarketSelect.value;
        if (marketName === '__NEW__') {
            marketName = modalNewMarketInput.value.trim();
            if (!marketName) {
                alert('Digite o nome do novo mercado.');
                releaseBuyLock();
                return;
            }
            try {
                await MARKETS_COLLECTION.add({
                    nome: marketName,
                    timestamp: firebase.firestore.FieldValue.serverTimestamp()
                });
            } catch (error) {
                console.error('Erro ao cadastrar mercado:', error);
                alert('Erro ao salvar compra.');
                releaseBuyLock();
                return;
            }
        }

        const { unitPrice, baseLabel } = calculateNormalizedUnit(pricePaid, measureQty, selectedUnit);

        try {
            // Why: Marking an item in cart updates shopping state and price history only;
            // household inventory is credited on checkout after unit confirmation.
            await SHOPPING_LIST_COLLECTION.doc(itemId).update({
                noCarrinho: true,
                precoCarrinho: pricePaid,
                mercadoCarrinho: marketName
            });

            const existingProd = catalogCache.get(normName);
            const now = firebase.firestore.FieldValue.serverTimestamp();

            const updatePayload = {
                nome: normName,
                ultimoPreco: pricePaid,
                ultimoPrecoUnitario: unitPrice,
                ultimoMercado: marketName,
                ultimaCompraEmPromo: isPromo,
                dataUltimaCompra: now,
                ultimaMedidaQtd: measureQty,
                ultimaMedidaUnidade: selectedUnit,
                baseLabel: baseLabel,
                soNaPromo: soNaPromo
            };

            if (existingProd) {
                if (isPromo) {
                    const currentBestPromoUnit = existingProd.melhorUnitPromo || Infinity;
                    if (unitPrice < currentBestPromoUnit) {
                        updatePayload.melhorPrecoPromo = pricePaid;
                        updatePayload.melhorUnitPromo = unitPrice;
                        updatePayload.melhorMercadoPromo = marketName;
                    }
                } else {
                    const currentBestNormalUnit = existingProd.melhorUnitNormal || Infinity;
                    if (unitPrice < currentBestNormalUnit) {
                        updatePayload.melhorPrecoNormal = pricePaid;
                        updatePayload.melhorUnitNormal = unitPrice;
                        updatePayload.melhorMercadoNormal = marketName;
                    }
                }

                await PRODUCTS_COLLECTION.doc(existingProd.id).update(updatePayload);
            } else {
                if (isPromo) {
                    updatePayload.melhorPrecoPromo = pricePaid;
                    updatePayload.melhorUnitPromo = unitPrice;
                    updatePayload.melhorMercadoPromo = marketName;
                    updatePayload.melhorPrecoNormal = null;
                    updatePayload.melhorUnitNormal = null;
                } else {
                    updatePayload.melhorPrecoNormal = pricePaid;
                    updatePayload.melhorUnitNormal = unitPrice;
                    updatePayload.melhorMercadoNormal = marketName;
                    updatePayload.melhorPrecoPromo = null;
                    updatePayload.melhorUnitPromo = null;
                }

                await PRODUCTS_COLLECTION.add(updatePayload);
            }

            await loadCatalogCache();
            closeBuyModal();
        } catch (error) {
            console.error('Erro ao registrar compra:', error);
            alert('Erro ao salvar compra.');
        } finally {
            releaseBuyLock();
        }
    });
}

// Application bootstrap
switchTab('lista');
loadCatalogCache();