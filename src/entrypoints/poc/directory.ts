type VaultHandle = FileSystemDirectoryHandle & {
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
};

const access = { mode: 'readwrite' } as const;
const directoryKey = 'test-directory';
const storeName = 'handles';
const environment = window as Window & {
  showDirectoryPicker?: (options: typeof access) => Promise<VaultHandle>;
};

const choose = document.querySelector<HTMLButtonElement>('#choose-directory')!;
const reauthorize = document.querySelector<HTMLButtonElement>('#reauthorize')!;
const write = document.querySelector<HTMLButtonElement>('#write-marker')!;
const output = document.querySelector<HTMLElement>('#fs-output')!;

let handle: VaultHandle | undefined;
let permission: PermissionState | undefined;
let busy = false;

function updateControls(): void {
  choose.disabled = busy || !environment.showDirectoryPicker;
  reauthorize.disabled = busy || !handle || permission === 'granted';
  write.disabled = busy || permission !== 'granted';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dotmark-poc', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readHandle(): Promise<VaultHandle | undefined> {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(storeName).objectStore(storeName).get(directoryKey);
      request.onsuccess = () => resolve(request.result as VaultHandle | undefined);
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
}

async function storeHandle(value: VaultHandle): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(storeName).put(value, directoryKey);
    });
  } finally {
    database.close();
  }
}

function showState(action: string): void {
  output.textContent = handle
    ? `${action} · ${handle.name}\n读写权限 ${permission ?? '未知'}`
    : action;
}

async function runDirectoryAction(action: () => Promise<void>): Promise<void> {
  busy = true;
  updateControls();
  try {
    await action();
  } catch (error) {
    showState(error instanceof DOMException && error.name === 'AbortError'
      ? '操作已取消'
      : `操作失败 · ${String(error)}`);
  } finally {
    busy = false;
    updateControls();
  }
}

export async function restoreDirectoryProbe(): Promise<void> {
  choose.onclick = () => void runDirectoryAction(async () => {
    if (!environment.showDirectoryPicker) return;
    const selected = await environment.showDirectoryPicker(access);
    const selectedPermission = await selected.queryPermission(access);
    await storeHandle(selected);
    handle = selected;
    permission = selectedPermission;
    showState('已存入 IndexedDB');
  });

  reauthorize.onclick = () => void runDirectoryAction(async () => {
    if (!handle) return;
    permission = await handle.requestPermission(access);
    showState('重新授权结果');
  });

  write.onclick = () => void runDirectoryAction(async () => {
    if (!handle) return;
    permission = await handle.queryPermission(access);
    if (permission !== 'granted') {
      showState('写入前需要重新授权');
      return;
    }
    const name = `dotmark-poc-${crypto.randomUUID()}.txt`;
    const file = await handle.getFileHandle(name, { create: true });
    const writer = await file.createWritable();
    const marker = `DotMark local directory probe ${new Date().toISOString()}\n`;
    await writer.write(marker);
    await writer.close();
    if (await (await file.getFile()).text() !== marker) throw new Error('回读结果不一致');
    showState(`已写入并回读 ${name}`);
  });

  await runDirectoryAction(async () => {
    handle = await readHandle();
    permission = await handle?.queryPermission(access);
    showState(handle ? '已从 IndexedDB 恢复' : environment.showDirectoryPicker
      ? '尚未选择目录'
      : '此浏览器不支持目录选择');
  });
}
