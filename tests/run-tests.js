/** Logical tests for Lista de Compras (Node, zero deps): node tests/run-tests.js */
"use strict";
const fs = require("fs"); const path = require("path"); const vm = require("vm"); const assert = require("assert");
const ROOT = path.join(__dirname, ".."); const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
let passed = 0, failed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log("  ok -", name); }
  catch (e) { failed++; console.error("  FAIL -", name, "\n   ", e && e.message); } }
function ctx() {
  const c = { console, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    navigator: {}, firebase: { firestore: { FieldValue: { serverTimestamp: () => null } } } };
  c.window = c; c.globalThis = c; return vm.createContext(c);
}
(async () => {
  console.log("receipt import plan");
  await test("sums stock, matches accent-insensitively, creates missing", async () => {
    const c = ctx(); vm.runInContext(read("scanner-camera.js"), c);
    const plan = c.ReceiptScannerModule.buildReceiptImportPlan([
      { nome: "Leite", unidades: 3, precoUnitario: 4.5 },
      { nome: "Acucar", unidades: 1 },
      { nome: "Café", unidades: 2, precoUnitario: 9.99 }
    ], [{ id: "e1", nome: "leite", quantidadeAtual: 2 }, { id: "e2", nome: "açúcar", quantidadeAtual: 1 }]);
    assert.strictEqual(plan.length, 3);
    assert.strictEqual(plan[0].nextQty, 5); assert.strictEqual(plan[0].existingId, "e1");
    assert.strictEqual(plan[1].nextQty, 2); assert.strictEqual(plan[2].isNew, true);
  });
  await test("removed/invalid rows never enter; duplicates aggregate; fingerprint stable", async () => {
    const c = ctx(); vm.runInContext(read("scanner-camera.js"), c);
    const plan = c.ReceiptScannerModule.buildReceiptImportPlan([
      { nome: "leite", unidades: 1 }, { nome: "leite", unidades: 2 },
      { nome: "queijo", unidades: 1, removido: true }, { nome: "pão", unidades: 0 }
    ], []);
    assert.strictEqual(plan.length, 1); assert.strictEqual(plan[0].quantidade, 3);
    const items = [{ nome: "leite", unidades: 2, precoUnitario: 4.5 }];
    assert.strictEqual(c.ReceiptScannerModule.receiptFingerprint(items, "No Frills"),
      c.ReceiptScannerModule.receiptFingerprint(JSON.parse(JSON.stringify(items)), "no frills"));
  });
  console.log("normalizations");
  await test("backup replace deletes sliced in ~450 chunks", async () => {
    const c = ctx(); vm.runInContext(read("backup-restore.js"), c);
    const chunks = c.BackupRestoreModule.chunkArray(Array.from({ length: 1000 }, (_, i) => i), 450);
    assert.strictEqual(chunks.map((x) => x.length).join(","), "450,450,100");
    assert.strictEqual(c.BackupRestoreModule.DELETE_BATCH_SIZE, 450);
    assert.ok(read("backup-restore.js").includes("chunkArray(refs, DELETE_BATCH_SIZE)"));
  });
  await test("promo never pre-checked; remove/catalog-delete confirm shared impact", async () => {
    const s = read("script.js");
    assert.ok(s.includes("modalIsPromo.checked = false;"));
    assert.ok(!s.includes("modalIsPromo.checked = Boolean(prod?.ultimaCompraEmPromo)"));
    assert.ok(s.includes("Isso apaga para os dois"));
    assert.ok(s.includes("some para os dois"));
    assert.ok(s.includes("deleteCatalogItem"));
  });
  await test("Infinity normalized to null on produtos writes", async () => {
    const s = read("script.js");
    assert.ok(!/melhor(Preco|Unit)(Promo|Normal)\s*[:=]\s*Infinity/.test(s), "no Infinity writes");
    assert.ok(s.includes("melhorPrecoPromo: null"));
  });
  await test("double-tap locks on +Lista, quick-add and receipt import", async () => {
    const s = read("script.js");
    assert.ok(s.includes("runOnce(`to-list:"));
    assert.ok(s.includes("runOnce(`quick-add:"));
    assert.ok(s.includes("runOnce('receipt-import'"));
  });
  await test("Firestore gate intact; sw cache v7; copyright, no LICENSE", async () => {
    assert.ok(read("script.js").includes("SHOPPING_LIST_COLLECTION.orderBy('timestamp').onSnapshot"));
    assert.ok(read("sw.js").includes("lista-de-compras-v7"));
    assert.ok(read("README.md").includes("© 2026 Tiago Oliveira de Moraes"));
    assert.ok(!fs.existsSync(path.join(ROOT, "LICENSE")));
    for (const f of ["script.js", "scanner-camera.js", "backup-restore.js"])
      assert.ok(!/AIza[0-9A-Za-z_-]{10,}/.test(read(f)), f + " no API key");
  });
  await test("rebuy direct only with full history; Comprei prefilled; catalog delete in list+pantry", async () => {
    const s = read("script.js");
    assert.ok(s.includes("hasRebuyHistory(prod) ? '<button type=\"button\" class=\"rebuy-button\">↻ Comprar de novo</button>'"));
    assert.ok(s.includes("precoCarrinho: prod.ultimoPreco"));
    assert.ok(s.includes("mercadoCarrinho: prod.ultimoMercado"));
    assert.ok(s.includes("modalPriceInput.value = prod.ultimoPreco.toFixed(2)"));
    assert.ok(s.includes("modalMarketSelect.value = prod.ultimoMercado"));
    assert.ok((s.match(/delete-catalog-btn/g) || []).length >= 4);
    assert.ok(read("sw.js").includes("origin !== self.location.origin"));
  });
  await test("UI 2027-01-02: icon-only ✕ actions; definitive pantry delete warning", async () => {
    const s = read("script.js");
    assert.ok(!s.includes("✕ Lista")); assert.ok(!s.includes("🗑️ Catálogo")); assert.ok(!s.includes("suggestion-delete-btn"));
    assert.strictEqual((s.match(/class="delete-catalog-btn"[^>]*>✕<\/button>/g) || []).length, 2, "pantry/zero delete buttons are icon-only ✕");
    assert.ok(s.includes("definitivamente do catálogo e do histórico"));
    assert.ok(s.includes("continua no catálogo e no histórico"));
    assert.ok(read("style.css").includes(".delete-catalog-btn { background:#fef2f2")); assert.ok(read("sw.js").includes("lista-de-compras-v7"));
  });
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
