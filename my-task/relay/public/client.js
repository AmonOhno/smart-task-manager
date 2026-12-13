// 私用デバイス用ページ・業務PC用受信ページ共通: IndexedDB と 署名付き中継リクエスト
(() => {
  "use strict";
  const C = window.E2ECrypto;

  function createStore(dbName) {
    const open = () => new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("kv");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return {
      async get(key) {
        const db = await open();
        return new Promise((resolve, reject) => {
          const request = db.transaction("kv").objectStore("kv").get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      },
      async set(key, value) {
        const db = await open();
        return new Promise((resolve, reject) => {
          const tx = db.transaction("kv", "readwrite");
          tx.objectStore("kv").put(value, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      },
    };
  }

  async function parseResponse(response) {
    const text = await response.text();
    if (!response.ok) {
      let message = `エラー (${response.status})`;
      try { message = JSON.parse(text).error || message; } catch { /* ignore */ }
      throw Object.assign(new Error(message), { status: response.status });
    }
    return text;
  }

  // 署名付きで中継サーバーを呼ぶ
  async function relay({ keys, device, method, path, body, session }) {
    const headers = await C.signRequest({ signPrivate: keys.signPrivate, device, method, pathWithQuery: path });
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (session) headers["X-DN-Session"] = session;
    return parseResponse(await fetch(path, { method, headers, body, credentials: "omit", cache: "no-store" }));
  }

  async function postJson(path, data) {
    return JSON.parse(await parseResponse(await fetch(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), credentials: "omit",
    })));
  }

  // 相手の公開鍵を取得し、初回に固定した鍵と照合する
  async function loadPeerKeys({ store, keys, device }) {
    const data = JSON.parse(await relay({ keys, device, method: "GET", path: "/v1/peer" }));
    const pinned = await store.get("peerKeys");
    if (pinned && !C.samePublicKeys(pinned, data.keys)) {
      throw new Error("相手のデバイスの鍵が以前と変わっています。中継サーバーが改ざんされた可能性があるため、処理を停止しました。");
    }
    if (!pinned) await store.set("peerKeys", data.keys);
    return data.keys;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    children.forEach((child) => node.append(child));
    return node;
  }

  window.RelayClient = { createStore, relay, postJson, loadPeerKeys, el };
})();
