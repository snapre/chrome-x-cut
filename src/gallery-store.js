const CutGalleryStore = (() => {
  "use strict";

  const databaseName = "cut-gallery";
  const storeName = "saved-photos";
  const mediaIndex = "mediaKey";
  let databasePromise;

  function open() {
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 2);
        request.onupgradeneeded = ({ oldVersion }) => {
          const store = oldVersion === 0 ? request.result.createObjectStore(storeName, { keyPath: "id" }) :
            request.transaction.objectStore(storeName);
          store.createIndex(mediaIndex, "mediaKey");
          if (oldVersion === 0) return;

          const records = store.openCursor();
          records.onsuccess = () => {
            const cursor = records.result;
            if (!cursor) return;

            const mediaKey = XPhotoSaverUrlUtils.getMediaKey(cursor.value.thumbnail);
            if (mediaKey) cursor.update({ ...cursor.value, mediaKey });
            cursor.continue();
          };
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
        const { id, filename, thumbnail, pageUrl, platform, updatedAt, createdAt, destination, sizeBytes } = record;
        const kind = record.kind || "photo";
        const mediaKey = kind === "video" ? record.mediaKey : XPhotoSaverUrlUtils.getMediaKey(thumbnail) || undefined;
        store.put({ id, filename, thumbnail, pageUrl, platform, updatedAt, createdAt, destination, mediaKey, kind,
          sizeBytes, sizeFromSource: record.sizeFromSource });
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

  async function hasSaved(mediaKey) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, "readonly").objectStore(storeName).index(mediaIndex).getKey(mediaKey);
      request.onsuccess = () => resolve(request.result !== undefined);
      request.onerror = () => reject(request.error);
    });
  }

  return { archive, list, hasSaved };
})();
