// 抖音解析器：纯后台解析，用户粘贴分享链接 → iesdouyin 分享页 SSR 数据 → 无水印直链。

import { sanitizeFilename } from '../utils/filename.js';

// 从抖音 URL 提取 aweme_id（分享页/视频页/短链重定向后地址通用）。
export function extractAwemeId(url) {
  const m =
    /\/video\/(\d+)/.exec(url) ||
    /[?&](?:modal_id|aweme_id)=(\d+)/.exec(url);
  return m ? m[1] : null;
}

// 从一段文本中提取首个 URL（用户复制的分享口令里通常含短链）。
function extractUrlFromText(text) {
  const m = /https?:\/\/[^\s，。！？、"]+/.exec(text || '');
  return m ? m[0] : null;
}

// 从分享链接（短链/长链/纯数字）解析出 aweme_id。
async function resolveAwemeId(link) {
  const raw = (link || '').trim();
  if (/^\d{6,}$/.test(raw)) return raw; // 纯数字视频 ID
  const url = extractUrlFromText(raw);
  if (!url) throw new Error('未识别到有效的抖音分享链接');
  const direct = extractAwemeId(url);
  if (direct) return direct;
  // 短链：跟随重定向拿真实地址再提取
  const resp = await fetch(url);
  const id = extractAwemeId(resp.url);
  if (id) return id;
  throw new Error('无法从分享链接解析出视频 ID');
}

// 请求 iesdouyin 分享页，解析 window._ROUTER_DATA（移动端 UA 由 DNR 规则注入）。
async function fetchShareData(awemeId) {
  const url = `https://www.iesdouyin.com/share/video/${awemeId}/`;
  let html;
  try {
    html = await (await fetch(url)).text();
  } catch (e) {
    throw new Error(`请求分享页失败（网络）: ${e.message}`);
  }
  const m = /window\._ROUTER_DATA\s*=\s*(\{.*?\})\s*(?:;|<\/script>)/s.exec(html);
  if (!m) throw new Error('分享页未返回有效数据（视频可能已删除或触发风控）');
  try {
    return JSON.parse(m[1]);
  } catch {
    throw new Error('分享页数据解析失败');
  }
}

// 从 _ROUTER_DATA 提取标题 + 无水印播放地址。
function parseShareData(data) {
  const loader = data?.loaderData || {};
  const key = Object.keys(loader).find((k) => k.includes('video') && k.includes('page'));
  const item = key && loader[key]?.videoInfoRes?.item_list?.[0];
  if (!item) throw new Error('分享页数据中未找到视频信息');
  const playUrl = (item.video?.play_addr?.url_list || [])[0] || '';
  if (!playUrl) throw new Error('未找到播放地址');
  return {
    title: item.desc || '',
    playUrl: playUrl.replace(/playwm/g, 'play'), // 去水印
  };
}

// 后台解析：用户粘贴分享链接，纯后台获取无水印视频直链并生成下载任务（免登录、免 a_bogus 签名）。
export async function resolveDouyinByShareLink({ mediaType, link }) {
  const awemeId = await resolveAwemeId(link);
  const data = await fetchShareData(awemeId);
  const { title, playUrl } = parseShareData(data);
  const safeTitle = sanitizeFilename(title || '抖音视频');

  if (mediaType === 'audio') {
    // 音频：下载完整无水印视频后由 ffmpeg 抽取音轨并转 MP3。
    return {
      title,
      qualityLabel: '',
      ext: 'mp3',
      filename: `${safeTitle}_音频.mp3`,
      inputs: [{ url: playUrl, filename: 'v.mp4' }],
      ffmpegArgs: ['-y', '-i', 'v.mp4', '-vn', '-acodec', 'libmp3lame', '-q:a', '2', 'out.mp3'],
      output: 'out.mp3',
    };
  }

  // 视频：无水印完整 mp4 直链，remux 后下载。
  return {
    title,
    qualityLabel: '',
    ext: 'mp4',
    filename: `${safeTitle}_视频.mp4`,
    inputs: [{ url: playUrl, filename: 'v.mp4' }],
    ffmpegArgs: ['-y', '-i', 'v.mp4', '-c', 'copy', 'out.mp4'],
    output: 'out.mp4',
  };
}
