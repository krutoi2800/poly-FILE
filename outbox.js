let database;

function open() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('poly-drop-outbox-v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('outbox', { keyPath: 'owner' });
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = null;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Закройте другую вкладку POLY DROP и попробуйте снова.'));
    }).catch(error => {
      database = null;
      throw error;
    });
  }
  return database;
}

async function transaction(mode, operation) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox', mode);
    const request = operation(tx.objectStore('outbox'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error || request.error || new Error('Браузер прервал запись черновика.'));
  });
}

export async function readDraft(owner) {
  const draft = await transaction('readonly', store => store.get(owner));
  if (draft?.binaryFiles) {
    draft.files = draft.binaryFiles.map(({ bytes, name, type, lastModified }) =>
      new File([bytes], name, { type, lastModified }));
    delete draft.binaryFiles;
  }
  return draft;
}

export async function saveDraft(draft) {
  try {
    await transaction('readwrite', store => store.add(draft));
  } catch (error) {
    // Some WebKit builds reject persisting disk-backed Files. Store their bytes instead.
    if (!draft.files.length || (error?.name !== 'DataCloneError' && !/Blob\/File|Blob data/i.test(error?.message))) throw error;
    const binaryFiles = [];
    for (const file of draft.files) {
      binaryFiles.push({
        bytes: await file.arrayBuffer(),
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
      });
    }
    await transaction('readwrite', store => store.add({ ...draft, files: [], binaryFiles }));
  }
}

export async function clearDraft(owner, id) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    const request = store.get(owner);
    request.onsuccess = () => {
      if (request.result?.id === id) store.delete(owner);
    };
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}
