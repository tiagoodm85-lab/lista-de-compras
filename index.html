<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>Lista de Compras Inteligente</title>
    <link rel="stylesheet" href="style.css">
</head>
<body>

    <div class="container">
        <header class="app-header">
            <h1>🛒 Lista Inteligente</h1>
            
            <!-- Barra de Totais: Previsão vs Carrinho Real -->
            <div class="totals-bar">
                <div class="total-box">
                    <span class="total-label">Previsão da Lista</span>
                    <span class="total-value" id="listForecastTotal">$0.00</span>
                    <span class="total-sub" id="listForecastNote">0 itens</span>
                </div>
                <div class="total-divider"></div>
                <div class="total-box cart-box">
                    <span class="total-label">No Carrinho</span>
                    <span class="total-value" id="cartRealTotal">$0.00</span>
                    <label class="hst-toggle">
                        <input type="checkbox" id="hstCheckbox"> +13% HST
                    </label>
                </div>
            </div>
        </header>

        <!-- Área de Busca Unificada e Autocomplete -->
        <section class="search-section">
            <div class="input-wrapper">
                <input 
                    type="text" 
                    id="itemNameInput" 
                    placeholder="Buscar preço ou adicionar item (ex: leite, café)..." 
                    autocomplete="off"
                >
                <button id="clearSearchBtn" class="clear-btn hidden" title="Limpar busca">✕</button>
            </div>

            <!-- Dropdown de Sugestões (Autocomplete com Raio-X de Preços) -->
            <div id="autocompleteDropdown" class="autocomplete-dropdown hidden"></div>

            <!-- Botão para cadastrar item inédito (aparece quando o texto não existe no catálogo) -->
            <div id="newItemAction" class="new-item-action hidden">
                <label class="promo-only-flag">
                    <input type="checkbox" id="newItemPromoOnly"> 🎯 Comprar só na promo
                </label>
                <button id="addNewButton" class="primary-btn">+ Adicionar Novo Item</button>
            </div>
        </section>

        <!-- Lista de Compras Pendente -->
        <section class="list-section">
            <div class="section-header">
                <h2>Para Comprar (<span id="pendingCount">0</span>)</h2>
            </div>
            <ul id="shoppingList" class="shopping-list"></ul>
        </section>

        <!-- Seção de Itens Já Colocados no Carrinho (Sessão Atual) -->
        <section id="cartSection" class="cart-section hidden">
            <div class="section-header">
                <h2>No Carrinho (<span id="cartCount">0</span>)</h2>
                <button id="finishShoppingBtn" class="finish-btn">Finalizar Compra</button>
            </div>
            <ul id="cartList" class="cart-list"></ul>
        </section>
    </div>

    <!-- Modal Visual de Registro de Compra -->
    <div id="buyModal" class="modal-overlay hidden">
        <div class="modal-card">
            <div class="modal-header">
                <h3 id="modalProductTitle">Registrar Compra</h3>
                <button id="closeModalBtn" class="close-modal">✕</button>
            </div>

            <form id="buyForm">
                <input type="hidden" id="modalItemId">
                <input type="hidden" id="modalItemName">

                <!-- 1. Preço Total Pago -->
                <div class="form-group">
                    <label for="modalPriceInput">Valor Total Pago ($)</label>
                    <input 
                        type="number" 
                        id="modalPriceInput" 
                        step="0.01" 
                        min="0.01" 
                        inputmode="decimal" 
                        placeholder="0.00" 
                        required
                    >
                </div>

                <!-- 2. Quantidade e Unidade (Cálculo por 100g/100ml/1un) -->
                <div class="form-group">
                    <label>Tamanho / Peso da Embalagem</label>
                    <div class="measure-row">
                        <input 
                            type="number" 
                            id="modalMeasureQty" 
                            step="0.01" 
                            min="0.01" 
                            inputmode="decimal" 
                            value="1" 
                            required
                        >
                        <div class="unit-pills" id="unitPills">
                            <button type="button" class="unit-pill" data-unit="g">g</button>
                            <button type="button" class="unit-pill" data-unit="kg">kg</button>
                            <button type="button" class="unit-pill" data-unit="ml">ml</button>
                            <button type="button" class="unit-pill" data-unit="L">L</button>
                            <button type="button" class="unit-pill active" data-unit="un">un</button>
                        </div>
                    </div>
                    <small id="unitPreviewHint" class="unit-preview">Custo unitário: $0.00 / un</small>
                </div>

                <!-- 3. Mercado (Select + Opção de Novo Mercado) -->
                <div class="form-group">
                    <label for="modalMarketSelect">Mercado</label>
                    <select id="modalMarketSelect" required>
                        <option value="">Carregando mercados...</option>
                    </select>
                    <input 
                        type="text" 
                        id="modalNewMarketInput" 
                        class="hidden mt-8" 
                        placeholder="Digite o nome do novo mercado..."
                    >
                </div>

                <!-- 4. Opções de Promoção -->
                <div class="form-group checkbox-group">
                    <label class="toggle-label">
                        <input type="checkbox" id="modalIsPromo">
                        <span>🏷️ Estava em promoção</span>
                    </label>
                    <label class="toggle-label">
                        <input type="checkbox" id="modalSoNaPromo">
                        <span>🎯 Manter alerta "Comprar só na promo"</span>
                    </label>
                </div>

                <div class="modal-actions">
                    <button type="button" id="cancelModalBtn" class="secondary-btn">Cancelar</button>
                    <button type="submit" class="confirm-btn">Confirmar & Colocar no Carrinho</button>
                </div>
            </form>
        </div>
    </div>

    <!-- Modal Visual de Edição / Unificação de Nome de Produto -->
    <div id="editNameModal" class="modal-overlay hidden">
        <div class="modal-card">
            <div class="modal-header">
                <h3>✏️ Corrigir Nome do Produto</h3>
                <button id="closeEditModalBtn" class="close-modal">✕</button>
            </div>

            <form id="editNameForm">
                <input type="hidden" id="editOldName">
                <input type="hidden" id="editListDocId">

                <div class="form-group">
                    <label for="editNewNameInput">Novo nome padronizado</label>
                    <input 
                        type="text" 
                        id="editNewNameInput" 
                        placeholder="Ex: macarrão espaguete" 
                        autocomplete="off"
                        required
                    >
                    <small id="editMergeHint" class="merge-hint hidden"></small>
                </div>

                <div class="modal-actions">
                    <button type="button" id="cancelEditModalBtn" class="secondary-btn">Cancelar</button>
                    <button type="submit" class="confirm-btn">Salvar Correção</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 1. SDKs do Firebase (Versão V8.10.0) -->
    <script src="https://www.gstatic.com/firebasejs/8.10.0/firebase-app.js"></script>
    <script src="https://www.gstatic.com/firebasejs/8.10.0/firebase-firestore.js"></script>

    <!-- 2. Chaves e Inicialização isoladas no arquivo firebase.js -->
    <script src="firebase.js"></script>

    <!-- 3. Lógica Principal do App -->
    <script src="script.js"></script>
</body>
</html>
