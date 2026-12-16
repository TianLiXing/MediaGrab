// 扩展 popup：粘贴 B站/抖音视频链接（或自动识别当前页），纯后台解析并下载视频/音频。
const MSG = {
  DETECT_PAGE: 'DETECT_PAGE',
  REQUEST_DOWNLOAD: 'REQUEST_DOWNLOAD',
  DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
  GET_DOWNLOAD_STATE: 'GET_DOWNLOAD_STATE',
};

const QN_LABEL = {
  16: '360P', 32: '480P', 64: '720P', 80: '1080P', 112: '1080P+', 116: '1080P60', 120: '4K',
};

const downloadBtn = document.getElementById('download');
const linkEl = document.getElementById('link');
const qualityField = document.getElementById('quality-field');
const qualityEl = document.getElementById('quality');
const progressEl = document.getElementById('progress');
const fillEl = document.getElementById('fill');
const statusEl = document.getElementById('status');

// 识别链接平台：bilibili / douyin / null。
function detectPlatform(link) {
  if (/bilibili\.com\/video\/BV[0-9A-Za-z]+/.test(link)) return 'bilibili';
  if (/douyin\.com|iesdouyin\.com/.test(link)) return 'douyin';
  return null;
}

function currentType() {
  return document.querySelector('input[name="type"]:checked').value;
}

function setBusy(busy) {
  downloadBtn.disabled = busy;
  progressEl.hidden = !busy;
  if (busy) {
    fillEl.style.width = '0%';
    statusEl.style.color = '';
    statusEl.textContent = '准备中…';
  }
}

function showResult(text, ok) {
  progressEl.hidden = false;
  statusEl.textContent = text;
  statusEl.style.color = ok ? '#1f9e55' : '#e5484d';
}

// 渲染进度（percent 0-100；stage：parse/engine/fetch/ffmpeg）。
function renderProgress(percent, stage) {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  progressEl.hidden = false;
  fillEl.style.width = p + '%';
  let text;
  if (stage === 'parse') text = '解析链接中…';
  else if (stage === 'engine') text = '加载引擎中…';
  else if (stage === 'fetch') text = `下载媒体 ${p}%`;
  else if (stage === 'ffmpeg') text = `处理媒体 ${p}%`;
  else text = `${p}%`;
  statusEl.textContent = text;
  statusEl.style.color = '';
}

// 根据链接平台切换清晰度显示；B站则拉取真实可用档位。
let qualityTimer = null;
function updateByLink() {
  const link = linkEl.value.trim();
  const isBili = detectPlatform(link) === 'bilibili';
  const isVideo = currentType() === 'video';
  qualityField.hidden = !(isBili && isVideo);
  if (isBili && link) {
    clearTimeout(qualityTimer);
    qualityTimer = setTimeout(() => loadBilibiliQualities(link), 300);
  }
}

async function loadBilibiliQualities(url) {
  const resp = await chrome.runtime
    .sendMessage({ type: MSG.DETECT_PAGE, payload: { platform: 'bilibili', url } })
    .catch(() => null);
  const qualities = resp && resp.ok ? resp.qualities : [];
  if (!Array.isArray(qualities) || !qualities.length) return;
  const options = qualities
    .map((qn) => (QN_LABEL[qn] ? { label: QN_LABEL[qn], qn } : null))
    .filter(Boolean);
  if (!options.length) return;
  const defaultQn = options.some((o) => o.qn === 80) ? 80 : options[0].qn;
  qualityEl.innerHTML = options
    .map((o) => `<option value="${o.qn}" ${o.qn === defaultQn ? 'selected' : ''}>${o.label}</option>`)
    .join('');
}

downloadBtn.addEventListener('click', async () => {
  const link = linkEl.value.trim();
  if (!link) {
    showResult('请先粘贴 B站/抖音视频链接', false);
    return;
  }
  const platform = detectPlatform(link);
  if (!platform) {
    showResult('无法识别链接平台，仅支持 B站和抖音视频链接', false);
    return;
  }
  const type = currentType();
  const payload =
    platform === 'bilibili'
      ? {
          platform: 'bilibili',
          url: link,
          mediaType: type,
          quality: type === 'video' ? Number(qualityEl.value) : null,
        }
      : { platform: 'douyin', shareLink: link, mediaType: type };

  setBusy(true);
  try {
    const resp = await chrome.runtime.sendMessage({ type: MSG.REQUEST_DOWNLOAD, payload });
    if (resp && resp.ok) {
      fillEl.style.width = '100%';
      showResult('下载完成', true);
      // 下载触发后浏览器会弹出下载气泡，自动关闭 popup 以免被遮挡。
      setTimeout(() => window.close(), 1000);
    } else {
      showResult((resp && resp.error) || '下载失败', false);
    }
  } catch (e) {
    showResult(String((e && e.message) || e), false);
  } finally {
    downloadBtn.disabled = false;
  }
});

// 接收 offscreen 上报的下载进度（runtime 消息会广播到 popup）。
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === MSG.DOWNLOAD_PROGRESS) {
    renderProgress(msg.payload.percent, msg.payload.stage);
  }
});

// 链接变化时切换清晰度显示与档位加载。
linkEl.addEventListener('input', updateByLink);
// 类型切换：音频模式隐藏清晰度。
document.querySelectorAll('input[name="type"]').forEach((radio) => {
  radio.addEventListener('change', updateByLink);
});

// 打开 popup 时，若当前标签页是 B站/抖音视频页，自动填充其 URL。
chrome.tabs
  .query({ active: true, currentWindow: true })
  .then(([tab]) => {
    const url = tab && tab.url;
    if (!url) return;
    if (/bilibili\.com\/video\/BV[0-9A-Za-z]+/.test(url)) {
      linkEl.value = url;
      updateByLink();
    } else if (/douyin\.com/.test(url) && /(\/video\/\d+|[?&](modal_id|aweme_id)=)/.test(url)) {
      linkEl.value = url;
    }
  })
  .catch(() => {});

// 预热 ffmpeg：打开弹窗即加载转码引擎，点下载时免等待。
chrome.runtime.sendMessage({ type: 'FFMPEG_INIT' }).catch(() => {});

// 打开窗口时恢复正在进行的下载进度。
chrome.runtime
  .sendMessage({ type: MSG.GET_DOWNLOAD_STATE })
  .then((resp) => {
    if (resp && resp.ok && resp.state && resp.state.active) {
      renderProgress(resp.state.percent, resp.state.stage);
      downloadBtn.disabled = true;
    }
  })
  .catch(() => {});
