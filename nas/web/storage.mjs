const persistentTypes = new Set(['draft', 'backlog-draft', 'backlog-template', 'paper-replies', 'paper-position', 'entry-filter', 'library-import-receipt']);

export class ClientStore {
  static cacheEnabled=true;
  constructor(namespace) { this.namespace = namespace; }
  async db() {
    if (!this.promise) this.promise = new Promise((resolve, reject) => {
      const request = indexedDB.open('wouldbag-nas-client-v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('items', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    return this.promise;
  }
  async operation(mode, callback) {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('items', mode), store = tx.objectStore('items'); let value;
      try { const req = callback(store); req.onsuccess = () => { value = req.result; }; } catch (e) { reject(e); return; }
      tx.oncomplete = () => resolve(value); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  }
  key(type, id) { return this.namespace + ':' + type + ':' + id; }
  async get(type, id) { if(!ClientStore.cacheEnabled&&!persistentTypes.has(type))return undefined;return (await this.operation('readonly', s => s.get(this.key(type,id))))?.value; }
  async put(type, id, value) { if(!ClientStore.cacheEnabled&&!persistentTypes.has(type))return value;await this.operation('readwrite', s => s.put({ key: this.key(type,id), namespace: this.namespace, type, id, value })); return value; }
  async update(type, id, transform) {
    if(!ClientStore.cacheEnabled&&!persistentTypes.has(type))return;
    const key=this.key(type,id);
    await this.operation('readwrite',s=>{
      const read=s.get(key);
      read.addEventListener('success',()=>{
        const value=transform(read.result?.value);
        s.put({key,namespace:this.namespace,type,id,value});
      });
      return read;
    });
  }
  async remove(type, id) { await this.operation('readwrite', s => s.delete(this.key(type,id))); }
  async list(type) {
    if (!ClientStore.cacheEnabled && !persistentTypes.has(type)) return [];
    const prefix = this.key(type, '');
    const range = IDBKeyRange.bound(prefix, prefix.slice(0, -1) + ';', false, true);
    return (await this.operation('readonly', s => s.getAll(range))).filter(r => r.namespace === this.namespace && r.type === type);
  }
}
