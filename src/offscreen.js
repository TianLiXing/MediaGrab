// Offscreen Document：运行 ffmpeg.wasm（单线程 core），执行媒体抓取、转码/合并、触发下载。
// 依赖 offscreen.html 中先加载的 ffmpeg-core.js（暴露全局 createFFmpegCore）。

const MSG = {
  FFMPEG_INIT: 'FFMPEG_INIT',
  PROCESS_MEDIA: 'PROCESS_MEDIA',
  DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === MSG.FFMPEG_INIT) {
    initFfmpeg()
      .then(() => sendResponse({ ok: true, loaded: true }))
      .catch((e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }

  if (msg.type === MSG.PROCESS_MEDIA) {
    processAndDownload(msg.payload)
      .then((resp) => sendResponse(resp))
      .catch((e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }

  return false;
});

function errMsg(e) {
  return String(e && e.message ? e.message : e);
}

function sendProgress(percent, stage) {
  try {
    chrome.runtime
      .sendMessage({ type: MSG.DOWNLOAD_PROGRESS, payload: { percent, stage } })
      .catch(() => {});
  } catch {}
}

let corePromise = null;
let lastBlobUrl = null;

function initFfmpeg() {
  if (!corePromise) {
    corePromise = (async () => {
      // 单线程 core：wasm 由 core 内部依据 ffmpeg-core.js 所在目录自动定位。
      const core = await createFFmpegCore();
      core.setLogger(({ type, message }) => {
        if (type === 'stderr') console.log('[ffmpeg]', message.trim());
      });
      console.log('[下载助手] ffmpeg 单线程 core 初始化完成');
      return core;
    })();
  }
  return corePromise;
}

const FETCH_CHUNK = 2 * 1024 * 1024; // 单分片 2MB
const FETCH_PARALLEL = 4; // 并发分片数（降低并发以减小内存峰值与 CDN 压力）

// 单连接流式下载（不支持 Range 或分段失败时回退用）
async function fetchStream(url, onProgress) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`抓取媒体流失败: HTTP ${resp.status} (${url})`);
  const total = Number(resp.headers.get('content-length') || 0);
  const reader = resp.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (onProgress) onProgress(received, total);
  }
  const buf = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.length;
  }
  return buf;
}

// 优先分段并发下载（突破单连接限速），不支持 Range 时回退单连接
async function fetchBytes(url, onProgress) {
  let total = 0;
  let supportsRange = false;
  try {
    const probe = await fetch(url, { headers: { Range: 'bytes=0-0' } });
    const cr = probe.headers.get('content-range') || '';
    if (cr) {
      supportsRange = true;
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) total = Number(m[1]);
    }
    if (!total) {
      total = Number(probe.headers.get('content-length') || 0);
    }
    if (!probe.ok && probe.status !== 206) {
      throw new Error(`HTTP ${probe.status}`);
    }
  } catch (e) {
    throw new Error(`抓取媒体流失败（网络）: ${e.message} URL=${url}`);
  }

  if (!supportsRange || total < FETCH_CHUNK) {
    if (total > 0) console.log('[下载助手] 单连接下载（不支持分段或文件过小）:', total, 'bytes');
    return fetchStream(url, onProgress);
  }

  const segments = [];
  for (let start = 0; start < total; start += FETCH_CHUNK) {
    const end = Math.min(start + FETCH_CHUNK - 1, total - 1);
    segments.push({ start, end });
  }
  console.log('[下载助手] 分段并发下载:', total, 'bytes /', segments.length, '分片 /', FETCH_PARALLEL, '并发');

  const out = new Uint8Array(total); // 直接写目标 buffer，避免中间 results 数组额外占一份内存
  let received = 0;
  let cursor = 0;
  let failed = false;

  const worker = async () => {
    while (cursor < segments.length && !failed) {
      const idx = cursor++;
      const seg = segments[idx];
      try {
        const resp = await fetch(url, { headers: { Range: `bytes=${seg.start}-${seg.end}` } });
        if (resp.status !== 206) {
          failed = true;
          return;
        }
        const buf = new Uint8Array(await resp.arrayBuffer());
        out.set(buf, seg.start);
        received += buf.length;
        if (onProgress) onProgress(received, total);
      } catch {
        failed = true;
        return;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(FETCH_PARALLEL, segments.length) }, () => worker())
  );

  if (failed) {
    // 分段失败，回退到单连接整文件下载
    return fetchStream(url, onProgress);
  }

  return out;
}

async function processAndDownload({ inputs, ffmpegArgs, output, filename }) {
  const core = await initFfmpeg();

  // 1. 并行抓取所有输入流，聚合进度（抓流阶段占 0-70%）
  const sizes = inputs.map(() => ({ received: 0, total: 0 }));
  const reportFetch = () => {
    const received = sizes.reduce((s, x) => s + x.received, 0);
    const total = sizes.reduce((s, x) => s + x.total, 0);
    const percent = total > 0 ? Math.round((received / total) * 70) : 0;
    sendProgress(percent, 'fetch');
  };

  const bytesList = await Promise.all(
    inputs.map((input, i) =>
      fetchBytes(input.url, (received, total) => {
        sizes[i] = { received, total };
        reportFetch();
      })
    )
  );

  inputs.forEach((input, i) => {
    core.FS.writeFile(input.filename, bytesList[i]);
  });

  // 2. 执行 ffmpeg（转码/合并）；exec 同步阻塞，处理期间无法实时上报进度，故仅在前后各上报一次。
  sendProgress(70, 'ffmpeg'); // 进入 ffmpeg 阶段
  console.log('[下载助手] ffmpeg 开始处理（大文件耗时较长）:', ffmpegArgs.join(' '));
  const t0 = Date.now();
  const ret = core.exec(...ffmpegArgs);
  console.log('[下载助手] ffmpeg 处理完成 ret=', ret, '耗时', Date.now() - t0, 'ms');
  if (ret !== 0) throw new Error(`ffmpeg 处理失败 (ret=${ret})`);
  sendProgress(100, 'ffmpeg');

  // 3. 读取产物并生成 blob URL（下载交由 background，offscreen 内 chrome.downloads 不可用）
  const out = core.FS.readFile(output);
  const blob = new Blob([out], { type: 'application/octet-stream' });
  // 释放上一个下载的 blob URL，避免 offscreen 文档长期存活时内存累积。
  if (lastBlobUrl) {
    try { URL.revokeObjectURL(lastBlobUrl); } catch {}
  }
  const blobUrl = URL.createObjectURL(blob);
  lastBlobUrl = blobUrl;
  console.log('[下载助手] 媒体处理完成，产物就绪:', filename);

  // 4. 清理虚拟文件系统中的临时文件，避免内存累积
  for (const { filename: fname } of inputs) {
    try { core.FS.unlink(fname); } catch {}
  }
  try { core.FS.unlink(output); } catch {}

  return { ok: true, blobUrl, filename };
}

// offscreen 文档一创建即开始加载 ffmpeg.wasm，作为预热，避免首次下载时的长等待。
initFfmpeg().catch((e) => console.warn('[下载助手] ffmpeg 预热失败:', errMsg(e)));
