// Only the public catalog uses this database. Auth stays in WASM memory.
// Keep JSON as text so large integer bounds never pass through JS numbers.
let retryAt = 0

function transaction(key, limit, update) {
  // A blocked database can stall every read and write in a lookup. After
  // one timeout, use memory for a minute before trying storage again.
  if (performance.now() < retryAt) return Promise.resolve()
  retryAt = 0
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('mi-home-public-miot', 1)
    let done = false
    let tx
    const fail = () => {
      done = true
      clearTimeout(timer)
      reject()
    }
    const stopWaiting = () => {
      if (done) return
      retryAt = performance.now() + 60_000
      fail()
      try {
        tx?.abort()
      } catch {
        // The transaction may have finished before its completion event.
      }
    }
    const timer = setTimeout(stopWaiting, 2000)
    open.onblocked = stopWaiting
    open.onerror = fail
    open.onupgradeneeded = () => open.result.createObjectStore('records')
    open.onsuccess = () => {
      const db = open.result
      try {
        if (done) return
        tx = db.transaction('records', update ? 'readwrite' : 'readonly')
        const records = tx.objectStore('records')
        const read = records.get(key)
        let value
        tx.onabort = fail
        tx.oncomplete = () => {
          clearTimeout(timer)
          resolve(value)
        }
        read.onsuccess = () => {
          if (done) return
          try {
            const text = read.result
            if (typeof text === 'string' && text.length <= limit &&
                new TextEncoder().encode(text).length <= limit) {
              value = text
            }
            // Compare and replace in the same transaction across tabs.
            if (update && update.previous === value) records.put(update.value, key)
          } catch {
            fail()
          }
        }
      } catch {
        fail()
      } finally {
        db.close()
      }
    }
  })
}

export function readRecord(key, limit) {
  return transaction(key, limit)
}

export function replaceRecord(key, limit, previous, value) {
  return transaction(key, limit, { previous, value })
}
