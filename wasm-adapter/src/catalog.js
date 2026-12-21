// Only the public catalog uses this database. Auth stays in WASM memory.
// Keep JSON as text so large integer bounds never pass through JS numbers.
let retryAt = 0

function transaction(mode, run) {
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
        tx = db.transaction('records', mode)
        const records = tx.objectStore('records')
        let value
        tx.onabort = fail
        tx.oncomplete = () => {
          clearTimeout(timer)
          resolve(value)
        }
        const request = run.start(records)
        request.onsuccess = () => {
          if (done) return
          try {
            value = run.finish(request.result, records)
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

const bytes = (text) => new TextEncoder().encode(text).length

const bounded = (text, limit) =>
  typeof text === 'string' && text.length <= limit && bytes(text) <= limit ? text : undefined

export function readRecord(key, limit) {
  return transaction('readonly', {
    start: (records) => records.get(key),
    finish: (text) => bounded(text, limit),
  })
}

// Compare and replace in the same transaction across tabs.
export function replaceRecord(key, limit, previous, value) {
  return transaction('readwrite', {
    start: (records) => records.get(key),
    finish(text, records) {
      if (bounded(text, limit) === previous) records.put(value, key)
    },
  })
}

// Neither resolves to a value while storage is bypassed.
export function measureRecords() {
  return transaction('readonly', {
    start: (records) => records.getAll(),
    finish: (all) =>
      all.reduce((total, text) => total + (typeof text === 'string' ? bytes(text) : 0), 0),
  })
}

export function clearRecords() {
  return transaction('readwrite', {
    start: (records) => records.clear(),
    finish: () => true,
  })
}

// Fetch only the local build asset, without the cloud proxy or account data.
// Rust checks the exact compressed digest and expanded size before parsing.
export async function readShard(number) {
  const name = String(number).padStart(2, '0') + '.bin'
  const url = new URL('assets/miot/' + name, document.baseURI)
  const response = await fetch(url, {
    credentials: 'omit', redirect: 'error', mode: 'same-origin',
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) throw new Error()
  const reader = response.body.getReader()
  const bytes = new Uint8Array(512 * 1024)
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return bytes.subarray(0, length)
      bytes.set(value, length)
      length += value.length
    }
  } finally {
    await reader.cancel()
  }
}
