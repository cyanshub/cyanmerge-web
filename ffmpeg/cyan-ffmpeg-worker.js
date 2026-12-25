/**
 * CyanMerge 專用 FFmpeg Worker。
 *
 * 相容 @ffmpeg/ffmpeg 0.12.15 的訊息格式。
 * 保留原本的 FFmpeg 操作，另外擴充 READ_FILE：
 * - cyan-size-v1：取得輸出檔案長度（字串）
 * - cyan-chunk-v1:offset:length：取得指定範圍的二進位資料
 *
 * 不需修改 node_modules；核心資源由 CyanMerge 本機網站提供。
 */

const MAX_CHUNK_BYTES = 32 * 1024 * 1024;

let ffmpeg = null;

/**
 * 載入與原本版本相同的 FFmpeg 核心。
 */
async function load({ coreURL, wasmURL, workerURL }) {
  if (ffmpeg) return false;

  if (!coreURL || !wasmURL) {
    throw new Error('缺少 FFmpeg 核心資源網址。');
  }

  // @ffmpeg/ffmpeg 0.12.15 以 module Worker 啟動。
  const { default: createFFmpegCore } = await import(coreURL);

  if (typeof createFFmpegCore !== 'function') {
    throw new Error('無法載入 FFmpeg ESM 核心。');
  }

  ffmpeg = await createFFmpegCore({
    mainScriptUrlOrBlob:
      coreURL + '#' + btoa(JSON.stringify({
        wasmURL,
        workerURL: workerURL || coreURL.replace(/\.js$/, '.worker.js'),
      })),
  });

  ffmpeg.setLogger(data => {
    self.postMessage({ type: 'LOG', data });
  });

  ffmpeg.setProgress(data => {
    self.postMessage({ type: 'PROGRESS', data });
  });

  return true;
}

/**
 * 執行指令並重設核心狀態。
 */
function runCommand(method, { args, timeout = -1 }) {
  ffmpeg.setTimeout(timeout);

  try {
    ffmpeg[method](...args);

    return ffmpeg.ret;

  } finally {
    ffmpeg.reset();
  }
}

/**
 * 讀取檔案或指定範圍，避免整部影片一次傳回。
 */
function readFile({ path, encoding = 'binary' }) {
  const fs = ffmpeg.FS;

  if (encoding === 'cyan-size-v1') {
    const size = fs.stat(path).size;

    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('無法取得有效的輸出檔案大小。');
    }

    return String(size);
  }

  if (encoding.startsWith('cyan-chunk-v1:')) {
    const match = /^cyan-chunk-v1:(\d+):(\d+)$/.exec(encoding);

    if (!match) {
      throw new Error('輸出分塊讀取格式無效。');
    }

    const offset = Number(match[1]);
    const length = Number(match[2]);
    const size = fs.stat(path).size;

    if (
      !Number.isSafeInteger(size) ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > MAX_CHUNK_BYTES ||
      offset > size ||
      length > size - offset
    ) {
      throw new Error('輸出分塊讀取範圍無效。');
    }

    const stream = fs.open(path, 'r');

    try {
      const bytes = new Uint8Array(length);
      const count = fs.read(stream, bytes, 0, length, offset);

      if (count !== length) {
        throw new Error('輸出分塊讀取不完整。');
      }

      return bytes;

    } finally {
      fs.close(stream);
    }
  }

  // FFprobe JSON、裁切清單等維持既有讀取方式。
  return fs.readFile(path, { encoding });
}

/**
 * 相容 0.12.15 的既有 Worker 訊息。
 */
async function dispatch(type, data) {
  if (type === 'LOAD') {
    return await load(data);
  }

  if (!ffmpeg) {
    throw new Error('FFmpeg 尚未載入。');
  }

  const fs = ffmpeg.FS;

  switch (type) {
    case 'EXEC':
      return runCommand('exec', data);

    case 'FFPROBE':
      return runCommand('ffprobe', data);

    case 'WRITE_FILE':
      fs.writeFile(data.path, data.data);
      return true;

    case 'READ_FILE':
      return readFile(data);

    case 'DELETE_FILE':
      fs.unlink(data.path);
      return true;

    case 'RENAME':
      fs.rename(data.oldPath, data.newPath);
      return true;

    case 'CREATE_DIR':
      fs.mkdir(data.path);
      return true;

    case 'LIST_DIR':
      return fs.readdir(data.path).map(name => ({
        name,
        isDir: fs.isDir(fs.stat(data.path + '/' + name).mode),
      }));

    case 'DELETE_DIR':
      fs.rmdir(data.path);
      return true;

    case 'MOUNT': {
      const filesystem = fs.filesystems[data.fsType];

      if (!filesystem) return false;

      fs.mount(filesystem, data.options, data.mountPoint);
      return true;
    }

    case 'UNMOUNT':
      fs.unmount(data.mountPoint);
      return true;

    default:
      throw new Error('不支援的 FFmpeg Worker 操作：' + type);
  }
}

/**
 * 將操作及 postMessage 一併納入錯誤處理。
 * 如傳送失敗，回傳 ERROR 讓主執行緒的 Promise 結束。
 */
self.onmessage = async ({ data: { id, type, data } }) => {
  try {
    const result = await dispatch(type, data);

    const transfers = result instanceof Uint8Array
      ? [result.buffer]
      : [];

    self.postMessage({ id, type, data: result }, transfers);

  } catch (error) {
    const message = error?.message || String(error);
    const name = error?.name || 'Error';

    self.postMessage({
      id,
      type: 'ERROR',
      data: name + ': ' + message,
    });
  }
};
