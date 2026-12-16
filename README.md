# MediaGrab - 音视频下载助手

一个 Chrome 浏览器扩展，用于下载 B站、抖音等平台的视频与音频。纯浏览器端处理，无需后端服务。

## 功能特性

- **B站视频下载**：支持多档清晰度（360P / 480P / 720P / 1080P / 4K 等，以实际可用档位为准）
- **B站音频下载**：抽取音频并统一导出为 MP3
- **抖音下载**：粘贴分享链接，后台解析后下载视频或音频（音频导出 MP3）
- **清晰度自适应**：自动识别视频页并拉取可用档位
- **防盗链处理**：通过 `declarativeNetRequest` 自动为媒体请求注入 Referer
- **本地转码**：基于 ffmpeg.wasm 在浏览器内完成抽取、合并与转码，文件不上传服务器

## 安装

1. 打开 Chrome，访问 `chrome://extensions/`
2. 右上角开启「开发者模式」
3. 点击「加载已解压的扩展程序」，选择本项目根目录（含 `manifest.json` 的目录）

## 使用说明

1. 打开一个 B站或抖音视频页面，点击浏览器工具栏上的扩展图标（会自动填充当前页链接）；或手动粘贴视频链接 / 抖音分享链接
2. 选择「视频」或「音频」
3. B站视频可进一步选择清晰度
4. 点击「下载」，等待进度完成即可

> 音频将统一导出为 MP3 格式。

## 技术架构

扩展采用 Manifest V3，由三个上下文协作完成下载：

| 上下文 | 职责 |
| ------ | ---- |
| popup | 交互界面，链接输入、平台识别、清晰度选择、进度展示 |
| background (Service Worker) | 消息编排、平台解析器调度、防盗链规则注入、触发下载 |
| offscreen | 运行 ffmpeg.wasm，抓取媒体流、转码/合并、生成产物 |

**核心依赖**：ffmpeg.wasm（单线程 core，约 32MB），位于 `lib/ffmpeg/`。

## 目录结构

```
.
├── manifest.json          # 扩展清单（MV3）
├── popup.html / popup.js  # 弹窗界面
├── src/
│   ├── background.js      # Service Worker：编排与防盗链
│   ├── offscreen.js       # Offscreen 文档：ffmpeg 处理
│   ├── offscreen.html
│   ├── parsers/
│   │   ├── bilibili.js    # B站解析
│   │   └── douyin.js      # 抖音分享链接解析
│   └── utils/
│       └── filename.js    # 文件名清洗
├── lib/ffmpeg/            # ffmpeg.wasm 运行时
├── icons/                 # 扩展图标
└── doc/                   # 需求与设计文档
```

## 免责声明

本工具仅供学习与技术研究使用，请勿用于侵犯版权或违反平台服务条款的行为。下载内容请遵守相关平台规定与当地法律法规。
