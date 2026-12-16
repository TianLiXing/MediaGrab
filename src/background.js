// Service Worker：消息编排中心。
// 负责：接收页面检测/下载请求 → 调用平台解析器 → 调度 offscreen 处理媒体 → 回传结果。

import { resolveBilibiliDownload, fetchBilibiliQualities } from './parsers/bilibili.js';
import { resolveDouyinByShareLink } from './parsers/douyin.js';

console.log('[下载助手] background service worker 已启动');

// 抖音移动端 UA：iesdouyin 分享页需移动端 UA 才返回 SSR 内嵌数据（_ROUTER_DATA）。
const UA_MOBILE =
  'Mozilla/5.0 (Linux; Android 8.0.0; SM-G955U Build/R16NW) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Mobile Safari/537.36';

// CDN 防盗链：扩展 fetch 无法直接设置 Referer/User-Agent（forbidden header），
// 需通过 declarativeNetRequest 在浏览器网络层为媒体请求注入。
// referer：防盗链；ua：分享页/播放接口需移动端 UA。
const HEADER_RULES = [
  { id: 1, filter: 'bilivideo.com', referer: 'https://www.bilibili.com/' },
  { id: 2, filter: 'hdslb.com', referer: 'https://www.bilibili.com/' },
  { id: 3, filter: 'mountaintoys.cn', referer: 'https://www.bilibili.com/' },
  { id: 4, filter: 'akamaized.net', referer: 'https://www.bilibili.com/' },
  { id: 5, filter: 'douyinvod.com', referer: 'https://www.douyin.com/' },
  { id: 6, filter: 'iesdouyin.com', referer: 'https://www.douyin.com/', ua: UA_MOBILE },
  { id: 7, filter: 'aweme.snssdk.com', referer: 'https://www.douyin.com/', ua: UA_MOBILE },
  // B站 CDN 会 302 重定向到真实节点（如 huatongcloud.com），域名多变无法枚举；
  // 但重定向前后路径不变（含 upgcxcode），用子串匹配统一注入 Referer。
  { id: 8, filter: 'upgcxcode', referer: 'https://www.bilibili.com/', substring: true },
];

let refererRulesReady = null;
function ensureRefererRules() {
  if (!refererRulesReady) {
    refererRulesReady = (async () => {
      const rules = HEADER_RULES.map((r) => {
        const requestHeaders = [];
        if (r.referer) requestHeaders.push({ header: 'Referer', operation: 'set', value: r.referer });
        if (r.ua) requestHeaders.push({ header: 'User-Agent', operation: 'set', value: r.ua });
        return {
          id: r.id,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition: { urlFilter: r.substring ? r.filter : `||${r.filter}`, resourceTypes: ['xmlhttprequest'] },
        };
      });
      const existing = await chrome.declarativeNetRequest.getDynamicRules();
      await chrome.declarativeNetRequest.updateDynamicRules({
        // 只重建静态规则（id < 1000），保留动态 CDN 规则（id >= 1000）。
        removeRuleIds: existing.filter((r) => r.id < 1000).map((r) => r.id),
        addRules: rules,
      });
      console.log('[下载助手] 已设置 CDN Referer 规则:', rules.length);
    })();
  }
  return refererRulesReady;
}

const MSG = {
  DETECT_PAGE: 'DETECT_PAGE',
  FFMPEG_INIT: 'FFMPEG_INIT',
  REQUEST_DOWNLOAD: 'REQUEST_DOWNLOAD',
  PROCESS_MEDIA: 'PROCESS_MEDIA',
  DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
  GET_DOWNLOAD_STATE: 'GET_DOWNLOAD_STATE',
};

// 当前下载任务状态（供下载窗口重开后恢复进度显示）。
let downloadState = { active: false, percent: 0, stage: '' };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === MSG.DETECT_PAGE) {
    handleDetectPage(msg.payload)
      .then((resp) => sendResponse(resp))
      .catch((e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true; // 异步响应
  }

  if (msg.type === MSG.FFMPEG_INIT) {
    prewarmFfmpeg()
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true; // 异步响应
  }

  if (msg.type === MSG.GET_DOWNLOAD_STATE) {
    sendResponse({ ok: true, state: downloadState });
    return false; // 同步响应
  }

  if (msg.type === MSG.REQUEST_DOWNLOAD) {
    handleRequestDownload(msg.payload)
      .then((resp) => sendResponse(resp))
      .catch((e) => {
        downloadState = { active: false, percent: 0, stage: '', error: errMsg(e) };
        sendResponse({ ok: false, error: errMsg(e) });
      });
    return true; // 异步响应
  }

  if (msg.type === MSG.DOWNLOAD_PROGRESS) {
    // 记录进度状态，供下载窗口重开后恢复。
    downloadState = { active: true, percent: msg.payload.percent, stage: msg.payload.stage };
    return false;
  }

  return false;
});

function errMsg(e) {
  return String(e && e.message ? e.message : e);
}

// 向 popup 广播阶段进度（解析/加载引擎等准备阶段，供其显示更细的文案）。
function broadcastProgress(percent, stage) {
  downloadState = { active: true, percent, stage };
  chrome.runtime
    .sendMessage({ type: MSG.DOWNLOAD_PROGRESS, payload: { percent, stage } })
    .catch(() => {});
}

// 预热 ffmpeg：提前创建 offscreen 文档并加载 wasm，点下载时免等待。
let ffmpegPrewarmPromise = null;
function prewarmFfmpeg() {
  if (!ffmpegPrewarmPromise) {
    console.log('[下载助手] 预热 ffmpeg：创建 offscreen 文档...');
    // offscreen.js 加载时会自动初始化 ffmpeg，这里只需确保 offscreen 文档存在。
    ffmpegPrewarmPromise = ensureOffscreen();
  }
  return ffmpegPrewarmPromise;
}

async function handleRequestDownload(payload) {
  const { platform } = payload;

  await ensureRefererRules();
  broadcastProgress(0, 'parse');

  let task;
  if (platform === 'bilibili') {
    task = await resolveBilibiliDownload(payload);
    // 防盗链 Referer 由静态规则（HEADER_RULES）统一注入，含重定向节点（upgcxcode 子串匹配）。
  } else if (platform === 'douyin') {
    // 粘贴分享链接：纯后台解析（免登录、免 a_bogus 签名，走 iesdouyin 分享页 SSR 数据）。
    task = await resolveDouyinByShareLink({ mediaType: payload.mediaType, link: payload.shareLink });
  } else {
    throw new Error(`平台「${platform}」尚未支持下载`);
  }

  console.log('[下载助手] 解析结果:', task);

  broadcastProgress(0, 'engine');
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({
    type: MSG.PROCESS_MEDIA,
    payload: {
      inputs: task.inputs,
      ffmpegArgs: task.ffmpegArgs,
      output: task.output,
      filename: task.filename,
    },
  });

  if (!result || !result.ok) {
    throw new Error(result && result.error ? result.error : '媒体处理失败');
  }

  const downloadId = await chrome.downloads.download({
    url: result.blobUrl,
    filename: result.filename,
  });
  console.log('[下载助手] 已触发下载:', result.filename, 'downloadId=', downloadId);

  downloadState = { active: false, percent: 100, stage: '' };
  return { ok: true, downloadId, filename: task.filename };
}

async function handleDetectPage(payload) {
  const platform = payload && payload.platform;

  // 只做轻量的清晰度获取，不在页面加载阶段预加载 ffmpeg.wasm（32MB，会拖慢页面）。
  // ffmpeg 改为用户第一次点下载时由 offscreen 懒加载。
  let qualities = [];
  if (platform === 'bilibili') {
    try {
      qualities = await fetchBilibiliQualities(payload.url);
    } catch (e) {
      console.warn('[下载助手] 获取可用清晰度失败:', errMsg(e));
    }
  }
  return { ok: true, platform, qualities };
}

let offscreenCreating = null;

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument();
  if (has) return;
  if (offscreenCreating) return offscreenCreating;

  offscreenCreating = chrome.offscreen
    .createDocument({
      url: 'src/offscreen.html',
      reasons: ['WORKERS'],
      justification: '在 offscreen 文档中运行 ffmpeg.wasm，用于音视频转码、合并与抽取。',
    })
    .finally(() => {
      offscreenCreating = null;
    });

  await offscreenCreating;
}

// Service Worker 一启动即预热 ffmpeg（提前创建 offscreen 文档并加载 wasm），下载时免等待。
prewarmFfmpeg().catch((e) => console.warn('[下载助手] ffmpeg 预热失败:', errMsg(e)));
