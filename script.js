// =================================================================
// REFERÊNCIAS DO FIRESTORE (SDK v8.10.0)
// =================================================================
const PRODUCTS_COLLECTION = db.collection('produtos');
const SHOPPING_LIST_COLLECTION = db.collection('lista_atual');
const MARKETS_COLLECTION = db.collection('mercados');

// =================================================================
// ESTADO EM MEMÓRIA (Cache local para busca instantânea)
// =================================================================
let catalogCache = new Map(); // nomeNormalizado -> dados do produto
let activeListNames = new Set(); // nomes atualmente na lista_atual
let currentPendingDocs = []; // documentos da lista pendente
let currentCartDocs = []; // documentos marcados como no carrinho
let selectedUnit = 'un';

// =================================================================
// ELEMENTOS DO DOM
// =================================================================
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

const listForecastTotalUI = document.getElementById('listForecastTotal');
const listForecastNoteUI = document.getElementById('listForecastNote');
const cartRealTotalUI = document.getElementById('cartRealTotal');
const hstCheckbox = document.getElementById('hstCheckbox');

// Modal Compra Elements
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

// Modal Edição de Nome Elements
const editNameModal = document.getElementById('editNameModal');
const closeEditModalBtn = document.getElementById('closeEditModalBtn');
const cancelEditModalBtn = document.getElementById('cancelEditModalBtn');
const editNameForm = document.getElementById('editNameForm');
const editOldNameInput = document.getElementById('editOldName');
const editListDocIdInput = document.getElementById('editListDocId');
const editNewNameInput = document.getElementById('editNewNameInput');
const editMergeHint = document.getElementById('editMergeHint');

// =================================================================
// UTILITÁRIOS DE NORMALIZAÇÃO E CÁLCULO DE UNIDADE
// =================================================================
const normalizeStr = (str) => (str || '').toString().trim().toLowerCase();

// Remove acentos, cedilha e normaliza espaços extras para comparação de busca
const stripAccents = (str) => {
    return normalizeStr(str)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ');
};

const capitalize = (str) => {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
};

// Converte preço total + medida para base padronizada (100g, 100ml ou 1un)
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

const formatDateShort = (timestamp) => {
    if (!timestamp || !timestamp.toDate) return '';
    const d = timestamp.toDate();
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
};

// Monta o texto resumo de preços (Melhor Promo, Melhor Normal e Último)
const buildPriceSummaryHTML = (product) => {
    if (!product) return 'Novo item. Sem histórico de preço.';

    const parts = [];

    if (product.melhorPrecoPromo && product.melhorPrecoPromo !== Infinity) {
        const unitTxt = product.melhorUnitPromo ? ` ($${product.melhorUnitPromo.toFixed(2)}/${product.baseLabel || 'un'})` : '';
        parts.push(`🏷️ <strong>Promo:</strong> $${product.melhorPrecoPromo.toFixed(2)}${unitTxt} (${product.melhorMercadoPromo})`);
    }

    if (product.melhorPrecoNormal && product.melhorPrecoNormal !== Infinity) {
        parts.push(`💵 <strong>Normal:</strong> $${product.melhorPrecoNormal.toFixed(2)} (${product.melhorMercadoNormal})`);
    } else if (product.melhorPreco && product.melhorPreco !== Infinity && parts.length === 0) {
        parts.push(`⭐ <strong>Melhor:</strong> $${product.melhorPreco.toFixed(2)} (${product.melhorMercado})`);
    }

    if (product.ultimoPreco) {
        const dt = formatDateShort(product.dataUltimaCompra);
        const dtTxt = dt ? ` - ${dt}` : '';
        parts.push(`🕒 <strong>Último:</strong> $${product.ultimoPreco.toFixed(2)} (${product.ultimoMercado}${dtTxt})`);
    }

    return parts.length > 0 ? parts.join('<br>') : 'Sem histórico de preço registrado.';
};

// =================================================================
// CARREGAMENTO DO CATÁLOGO MESTRE (PARA AUTOCOMPLETE E PREVISÃO)
// =================================================================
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

        console.log(`[Catálogo] ${catalogCache.size} produtos carregados.`);

        renderShoppingAndCart();
        if (itemNameInput && itemNameInput.value.trim()) {
            handleSearchInput();
        }
    } catch (error) {
        console.error('Erro ao carregar catálogo de produtos:', error);
    }
};

// =================================================================
// BUSCA UNIFICADA & AUTOCOMPLETE INTELIGENTE (INSENSÍVEL A ACENTOS)
// =================================================================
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

    const matches = [];
    catalogCache.forEach((prod, key) => {
        if (stripAccents(key).includes(queryNoAccents)) {
            matches.push(prod);
        }
    });

    if (autocompleteDropdown) {
        autocompleteDropdown.innerHTML = '';
        if (matches.length > 0) {
            autocompleteDropdown.classList.remove('hidden');
            matches.forEach((prod) => {
                const normName = normalizeStr(prod.nome);
                const alreadyInList = activeListNames.has(normName);
                const promoBadge = prod.soNaPromo ? `<span class="badge-promo-only">🎯 Só na promo</span>` : '';

                const div = document.createElement('div');
                div.className = 'suggestion-item';
                div.innerHTML = `
                    <div class="suggestion-info">
                        <div class="suggestion-title">${capitalize(prod.nome)} ${promoBadge}</div>
                        <div class="suggestion-prices">${buildPriceSummaryHTML(prod)}</div>
                    </div>
                    <div class="suggestion-actions">
                        <button class="suggestion-edit-btn" title="Corrigir nome no catálogo">✏️</button>
                        <button class="suggestion-add-btn" ${alreadyInList ? 'disabled' : ''}>
                            ${alreadyInList ? 'Na lista' : '+ Lista'}
                        </button>
                    </div>
                `;

                div.querySelector('.suggestion-edit-btn').addEventListener('click', () => {
                    openEditNameModal(normName, '');
                });

                const addBtn = div.querySelector('.suggestion-add-btn');
                if (!alreadyInList) {
                    addBtn.addEventListener('click', () => addItemToShoppingList(normName));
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
    itemNameInput.addEventListener('input', handleSearchInput);
    itemNameInput.addEventListener('keyup', handleSearchInput);
    itemNameInput.addEventListener('focus', () => {
        if (itemNameInput.value.trim()) {
            handleSearchInput();
        }
    });
}

if (clearSearchBtn) {
    clearSearchBtn.addEventListener('click', () => {
        itemNameInput.value = '';
        handleSearchInput();
        itemNameInput.focus();
    });
}

const addItemToShoppingList = async (normalizedName, isPromoOnlyFlag = false) => {
    if (!normalizedName || activeListNames.has(normalizedName)) return;

    try {
        if (!catalogCache.has(normalizedName) && isPromoOnlyFlag) {
            const newProd = {
                nome: normalizedName,
                soNaPromo: true,
                melhorPrecoPromo: Infinity,
                melhorPrecoNormal: Infinity
            };
            const ref = await PRODUCTS_COLLECTION.add(newProd);
            catalogCache.set(normalizedName, { id: ref.id, ...newProd });
        }

        await SHOPPING_LIST_COLLECTION.add({
            nome: normalizedName,
            noCarrinho: false,
            precoCarrinho: 0,
            timestamp: firebase.firestore.FieldValue.serverTimestamp()
        });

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
// REAL-TIME LISTENER DA LISTA DE COMPRAS E CÁLCULO DE TOTAIS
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
    if (autocompleteDropdown && !autocompleteDropdown.classList.contains('hidden')) {
        handleSearchInput();
    }
});

const renderShoppingAndCart = () => {
    if (!shoppingListUI) return;
    shoppingListUI.innerHTML = '';
    if (pendingCountUI) pendingCountUI.textContent = currentPendingDocs.length;

    let forecastSum = 0;
    let unpricedCount = 0;

    currentPendingDocs.forEach((item) => {
        const normName = normalizeStr(item.nome);
        const prod = catalogCache.get(normName);

        const refPrice = prod?.ultimoPreco || prod?.melhorPrecoPromo || prod?.melhorPrecoNormal || prod?.melhorPreco;
        if (refPrice && refPrice !== Infinity) {
            forecastSum += refPrice;
        } else {
            unpricedCount++;
        }

        const isPromoOnly = prod?.soNaPromo === true;
        const li = document.createElement('li');
        li.className = `shopping-item ${isPromoOnly ? 'promo-alert' : ''}`;

        li.innerHTML = `
            <div class="item-top-row">
                <div>
                    <span class="item-name">${capitalize(item.nome)}</span>
                    ${isPromoOnly ? '<span class="badge-promo-only">🎯 Só na promo</span>' : ''}
                </div>
                <div class="item-row-actions">
                    <button class="edit-item-btn" title="Corrigir nome">✏️</button>
                    <button class="delete-item-btn" title="Remover da lista">✕</button>
                </div>
            </div>
            <div class="price-hint">${buildPriceSummaryHTML(prod)}</div>
            <button class="buy-button">Comprei!</button>
        `;

        li.querySelector('.edit-item-btn').addEventListener('click', () => {
            openEditNameModal(normName, item.id);
        });

        li.querySelector('.delete-item-btn').addEventListener('click', () => {
            SHOPPING_LIST_COLLECTION.doc(item.id).delete();
        });

        li.querySelector('.buy-button').addEventListener('click', () => {
            openBuyModal(item.id, normName);
        });

        shoppingListUI.appendChild(li);
    });

    if (listForecastTotalUI) listForecastTotalUI.textContent = `$${forecastSum.toFixed(2)}`;
    if (listForecastNoteUI) {
        listForecastNoteUI.textContent = unpricedCount > 0 
            ? `${currentPendingDocs.length} itens (${unpricedCount} sem preço)`
            : `${currentPendingDocs.length} itens`;
    }

    if (cartListUI) cartListUI.innerHTML = '';
    if (cartCountUI) cartCountUI.textContent = currentCartDocs.length;

    if (cartSection) {
        if (currentCartDocs.length > 0) {
            cartSection.classList.remove('hidden');
        } else {
            cartSection.classList.add('hidden');
        }
    }

    let cartSum = 0;
    currentCartDocs.forEach((item) => {
        const paid = parseFloat(item.precoCarrinho) || 0;
        cartSum += paid;

        const li = document.createElement('li');
        li.className = 'cart-item';
        li.innerHTML = `
            <div class="cart-item-info">
                <span class="cart-item-name">${capitalize(item.nome)}</span>
                <span class="cart-item-detail">$${paid.toFixed(2)} • ${item.mercadoCarrinho || ''}</span>
            </div>
            <button class="undo-btn">Desfazer</button>
        `;

        li.querySelector('.undo-btn').addEventListener('click', () => {
            SHOPPING_LIST_COLLECTION.doc(item.id).update({
                noCarrinho: false,
                precoCarrinho: 0
            });
        });

        if (cartListUI) cartListUI.appendChild(li);
    });

    const finalCartTotal = (hstCheckbox && hstCheckbox.checked) ? cartSum * 1.13 : cartSum;
    if (cartRealTotalUI) cartRealTotalUI.textContent = `$${finalCartTotal.toFixed(2)}`;
};

if (hstCheckbox) {
    hstCheckbox.addEventListener('change', renderShoppingAndCart);
}

if (finishShoppingBtn) {
    finishShoppingBtn.addEventListener('click', async () => {
        if (!confirm('Finalizar compra? Os itens no carrinho serão removidos da lista e os não comprados continuarão pendentes.')) {
            return;
        }
        const batch = db.batch();
        currentCartDocs.forEach((item) => {
            batch.delete(SHOPPING_LIST_COLLECTION.doc(item.id));
        });
        await batch.commit();
    });
}

// =================================================================
// MODAL DE EDIÇÃO E UNIFICAÇÃO DE NOMES (CATÁLOGO + LISTA)
// =================================================================
const openEditNameModal = (oldNormName, listDocId = '') => {
    if (!editNameModal) {
        alert('Atualize o arquivo index.html no GitHub para habilitar a edição de nomes.');
        return;
    }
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
// MODAL DE REGISTRO DE COMPRA (MERCADOS, MEDIDAS E PROMOÇÃO)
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
        unitPills.forEach(p => p.classList.remove('active'));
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
    modalProductTitle.textContent = `Comprei: ${capitalize(normName)}`;
    modalPriceInput.value = '';
    modalNewMarketInput.value = '';
    modalNewMarketInput.classList.add('hidden');
    modalIsPromo.checked = false;
    modalSoNaPromo.checked = prod?.soNaPromo || false;

    const savedQty = prod?.ultimaMedidaQtd || 1;
    const savedUnit = prod?.ultimaMedidaUnidade || 'un';
    modalMeasureQty.value = savedQty;
    selectedUnit = savedUnit;

    unitPills.forEach((p) => {
        p.classList.toggle('active', p.dataset.unit === savedUnit);
    });

    if (prod?.ultimoMercado) {
        modalMarketSelect.value = prod.ultimoMercado;
    }

    updateUnitPreview();
    buyModal.classList.remove('hidden');
    modalPriceInput.focus();
};

const closeBuyModal = () => {
    if (buyModal) buyModal.classList.add('hidden');
};

if (closeModalBtn) closeModalBtn.addEventListener('click', closeBuyModal);
if (cancelModalBtn) cancelModalBtn.addEventListener('click', closeBuyModal);

if (buyForm) {
    buyForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const itemId = modalItemId.value;
        const normName = modalItemName.value;
        const pricePaid = parseFloat(modalPriceInput.value);
        const measureQty = parseFloat(modalMeasureQty.value) || 1;
        const isPromo = modalIsPromo.checked;
        const soNaPromo = modalSoNaPromo.checked;

        if (isNaN(pricePaid) || pricePaid <= 0) {
            alert('Informe um valor válido.');
            return;
        }

        let marketName = modalMarketSelect.value;
        if (marketName === '__NEW__') {
            marketName = modalNewMarketInput.value.trim();
            if (!marketName) {
                alert('Digite o nome do novo mercado.');
                return;
            }
            await MARKETS_COLLECTION.add({
                nome: marketName,
                timestamp: firebase.firestore.FieldValue.serverTimestamp()
            });
        }

        const { unitPrice, baseLabel } = calculateNormalizedUnit(pricePaid, measureQty, selectedUnit);

        try {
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
                    updatePayload.melhorPrecoNormal = Infinity;
                    updatePayload.melhorUnitNormal = Infinity;
                } else {
                    updatePayload.melhorPrecoNormal = pricePaid;
                    updatePayload.melhorUnitNormal = unitPrice;
                    updatePayload.melhorMercadoNormal = marketName;
                    updatePayload.melhorPrecoPromo = Infinity;
                    updatePayload.melhorUnitPromo = Infinity;
                }

                await PRODUCTS_COLLECTION.add(updatePayload);
            }

            await loadCatalogCache();
            closeBuyModal();
        } catch (error) {
            console.error('Erro ao registrar compra:', error);
            alert('Erro ao salvar compra.');
        }
    });
}

// Inicialização
loadCatalogCache();
