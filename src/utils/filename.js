// 文件名清洗：去除非法字符、压缩空白、限制长度。
export function sanitizeFilename(name) {
  return (name || 'video')
    .replace(/[\\/:*?"<>|\n\r\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}
