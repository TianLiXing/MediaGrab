// B站解析器：从视频页 URL 解析 bvid → cid → DASH 流，选流并生成标准化下载任务。

import { sanitizeFilename } from '../utils/filename.js';

const QN_LABEL = {
  16: '360P',
  32: '480P',
  64: '720P',
  80: '1080P',
  112: '1080P+',
  116: '1080P60',
  120: '4K',
};

export function extractBvid(url) {
  const m = /\/video\/(BV[0-9A-Za-z]+)/.exec(url);
  return m ? m[1] : null;
}

function qnLabel(qn) {
  return QN_LABEL[qn] || `${qn}`;
}

// 从 DASH 流列表选码率最高的一条
function pickHighest(list) {
  if (!list || !list.length) return null;
  return list.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
}

// 解析下载任务。返回 { title, qualityLabel, ext, filename, inputs, ffmpegArgs, output }。
export async function resolveBilibiliDownload({ url, mediaType, quality }) {
  const bvid = extractBvid(url);
  if (!bvid) throw new Error('无法从 URL 解析 bvid');

  // 1. view 接口拿 cid + title（携带登录态 cookie 以获取高清）
  let viewResp;
  try {
    viewResp = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
      credentials: 'include',
    });
  } catch (e) {
    throw new Error(`获取视频信息失败（网络）: ${e.message}`);
  }
  const viewData = await viewResp.json();
  if (viewData.code !== 0) throw new Error(`获取视频信息失败: ${viewData.message}`);
  const { cid, title } = viewData.data;

  // 2. playurl 接口拿 DASH 流（fnval=16 返回分离的视频/音频流）
  let playResp;
  try {
    playResp = await fetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=${quality || 64}&fnval=16&fourk=1`,
      { credentials: 'include' }
    );
  } catch (e) {
    throw new Error(`获取播放地址失败（网络）: ${e.message}`);
  }
  const playData = await playResp.json();
  if (playData.code !== 0) throw new Error(`获取播放地址失败: ${playData.message}`);
  const dash = playData.data.dash;
  if (!dash) throw new Error('未获取到 DASH 流（可能需要登录）');

  // 实际可用清晰度（请求的 qn 不可用时 B站会降级）
  const actualQn = playData.data.quality || quality || 64;
  const label = qnLabel(actualQn);
  const safeTitle = sanitizeFilename(title);

  if (mediaType === 'audio') {
    const audio = pickHighest(dash.audio);
    if (!audio) throw new Error('未找到音频流');
    return {
      title,
      qualityLabel: label,
      ext: 'mp3',
      filename: `${safeTitle}_音频.mp3`,
      inputs: [{ url: audio.baseUrl || audio.base_url, filename: 'a.m4s' }],
      ffmpegArgs: ['-y', '-i', 'a.m4s', '-vn', '-acodec', 'libmp3lame', '-q:a', '2', 'out.mp3'],
      output: 'out.mp3',
    };
  }

  // 视频：选目标清晰度视频流 + 最高码率音频流
  const video = dash.video.find((v) => v.id === actualQn) || pickHighest(dash.video);
  const audio = pickHighest(dash.audio);
  if (!video) throw new Error('未找到视频流');

  if (!audio) {
    // 极少数情况无独立音频流，退回只下视频流
    return {
      title,
      qualityLabel: label,
      ext: 'mp4',
      filename: `${safeTitle}_${label}_视频.mp4`,
      inputs: [{ url: video.baseUrl || video.base_url, filename: 'v.m4s' }],
      ffmpegArgs: ['-y', '-i', 'v.m4s', '-c', 'copy', 'out.mp4'],
      output: 'out.mp4',
    };
  }

  return {
    title,
    qualityLabel: label,
    ext: 'mp4',
    filename: `${safeTitle}_${label}_视频.mp4`,
    inputs: [
      { url: video.baseUrl || video.base_url, filename: 'v.m4s' },
      { url: audio.baseUrl || audio.base_url, filename: 'a.m4s' },
    ],
    ffmpegArgs: ['-y', '-i', 'v.m4s', '-i', 'a.m4s', '-c', 'copy', 'out.mp4'],
    output: 'out.mp4',
  };
}

// 获取视频可用清晰度（qn 列表，降序）。用于初始化清晰度下拉与默认选中。
export async function fetchBilibiliQualities(url) {
  const bvid = extractBvid(url);
  if (!bvid) return [];

  let viewResp;
  try {
    viewResp = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
      credentials: 'include',
    });
  } catch {
    return [];
  }
  const viewData = await viewResp.json();
  if (viewData.code !== 0) return [];
  const cid = viewData.data.cid;

  let playResp;
  try {
    playResp = await fetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=120&fnval=16&fourk=1`,
      { credentials: 'include' }
    );
  } catch {
    return [];
  }
  const playData = await playResp.json();
  if (playData.code !== 0) return [];
  const accept = playData.data.accept_quality;
  return Array.isArray(accept) ? accept : [];
}
