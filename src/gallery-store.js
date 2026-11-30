const CutGalleryStore = (() => {
  "use strict";

  const databaseName = "cut-gallery";
  const storeName = "saved-photos";
  let databasePromise;

  function open() {
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore(storeName, { keyPath: "id" });
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            databasePromise = undefined;
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      }).catch((error) => {
        databasePromise = undefined;
        throw error;
      });
    }
    return databasePromise;
  }

  async function archive(records) {
    const db = await open();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error("图库写入中断"));
      for (const record of records) {
        const { id, filename, thumbnail, pageUrl, platform, updatedAt, createdAt, destination } = record;
        store.put({ id, filename, thumbnail, pageUrl, platform, updatedAt, createdAt, destination });
      }
    });
  }

  async function list() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  return { archive, list };
})();
