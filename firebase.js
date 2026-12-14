/**
 * @fileoverview Firebase v8 initialization with offline persistence for Compra & Despensa.
 * Keeps existing v8 collection usage compatible while enabling local cache resilience
 * when network connectivity drops inside supermarkets.
 */

const firebaseConfig = {
  apiKey: "AIzaSyC5vHvRVvhtOOZjXfanQyibodcN4z8NYrE",
  authDomain: "lista-de-compras-399c7.firebaseapp.com",
  projectId: "lista-de-compras-399c7",
  storageBucket: "lista-de-compras-399c7.firebasestorage.app",
  messagingSenderId: "255177223099",
  appId: "1:255177223099:web:ce583b7412fe7dddceb29e"
};

firebase.initializeApp(firebaseConfig);

const db = firebase.firestore();

// Enable multi-tab offline persistence so cached reads and queued writes survive
// temporary network drops without breaking when another tab or window is open.
db.enablePersistence({ synchronizeTabs: true }).catch((error) => {
  if (error && error.code === "failed-precondition") {
    console.warn(
      "[Firebase Persistence] Multiple tabs open; offline persistence active in primary tab."
    );
  } else if (error && error.code === "unimplemented") {
    console.warn(
      "[Firebase Persistence] Current browser does not support offline persistence."
    );
  } else {
    console.error("[Firebase Persistence] Failed to enable offline cache:", error);
  }
});