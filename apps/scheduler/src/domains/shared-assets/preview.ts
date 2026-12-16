/**
 * 共享资产有界文本预览投影（纯函数，无数据库依赖）。
 * 二进制与压缩归档明确拒绝在线文本预览；文本类资产按完整 UTF-8 字符边界截断。
 */
export const SHARED_ASSET_PREVIEW_MAX_BYTES = 131_072;

export type SharedAssetPreviewFormat = "markdown" | "json" | "text" | "binary";

export type SharedAssetPreviewMeta = {
  version: number;
  content_sha256: string;
  content_type: string;
  total_bytes: number;
} & (
  | { id: string; logical_key: string; metadata_etag: string }
  | { version_id: string; filename: string }
);

export type SharedAssetPreviewResult = SharedAssetPreviewMeta & {
  previewable: boolean;
  format: SharedAssetPreviewFormat;
  truncated: boolean;
  preview_bytes: number;
  reason: string | null;
  content: string | null;
};

const BINARY_EXTENSIONS = new Set([
  ".tar", ".gz", ".tgz", ".zip", ".7z", ".rar", ".bz2", ".xz", ".zst",
  ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
  ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4", ".mov", ".avi",
  ".exe", ".dll", ".so", ".dylib", ".apk", ".ipa", ".jar", ".war",
  ".class", ".wasm", ".bin", ".pyc", ".sqlite", ".db", ".pcap", ".pcapng",
]);

const BINARY_MIME_PREFIXES = ["image/", "audio/", "video/", "font/"];

const BINARY_MIME_EXACT = new Set([
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-xz",
  "application/x-7z-compressed",
  "application/pdf",
  "application/wasm",
  "application/vnd.android.package-archive",
  "application/java-archive",
]);

function lowerExtension(logicalKey: string): string {
  const base = logicalKey.split("/").at(-1)?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

function isExplicitBinary(logicalKey: string, contentType: string): boolean {
  const ext = lowerExtension(logicalKey);
  if (BINARY_EXTENSIONS.has(ext)) return true;
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (BINARY_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) return true;
  return BINARY_MIME_EXACT.has(mime);
}

/** 按 UTF-8 字符边界截取最多 maxBytes 字节，避免截断多字节中文或符号。 */
function sliceUtf8Boundary(bytes: Buffer, maxBytes: number): Buffer {
  if (bytes.byteLength <= maxBytes) return bytes;
  let end = maxBytes;
  // 跳过位于末尾的 UTF-8 续字节（10xxxxxx），最多回退 3 字节。
  let walked = 0;
  while (end > 0 && walked < 3 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
    walked += 1;
  }
  if (end > 0) {
    const lead = bytes[end - 1]!;
    const expectedLen =
      (lead & 0x80) === 0 ? 1
        : (lead & 0xe0) === 0xc0 ? 2
          : (lead & 0xf0) === 0xe0 ? 3
            : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (expectedLen > 1 && end - 1 + expectedLen > maxBytes) {
      end -= 1;
    }
  }
  return bytes.subarray(0, Math.max(0, end));
}

function detectFormat(logicalKey: string, contentType: string): Exclude<SharedAssetPreviewFormat, "binary"> {
  const ext = lowerExtension(logicalKey);
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (ext === ".md" || ext === ".markdown" || mime === "text/markdown") return "markdown";
  if (ext === ".json" || mime === "application/json" || mime.endsWith("+json")) return "json";
  return "text";
}

export function buildSharedAssetPreview(
  meta: SharedAssetPreviewMeta,
  bytes: Buffer,
  maxBytes = SHARED_ASSET_PREVIEW_MAX_BYTES,
): SharedAssetPreviewResult {
  const name = "filename" in meta ? meta.filename : meta.logical_key;
  if (isExplicitBinary(name, meta.content_type)) {
    return {
      ...meta,
      previewable: false,
      format: "binary",
      truncated: false,
      preview_bytes: 0,
      reason: "二进制或压缩归档不支持在线文本预览，请下载查看。",
      content: null,
    };
  }
  const truncated = bytes.byteLength > maxBytes;
  const slice = sliceUtf8Boundary(bytes, maxBytes);
  if (slice.includes(0)) {
    return {
      ...meta,
      previewable: false,
      format: "binary",
      truncated: false,
      preview_bytes: 0,
      reason: "检测到二进制内容，不支持在线文本预览，请下载查看。",
      content: null,
    };
  }
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    return {
      ...meta,
      previewable: false,
      format: "binary",
      truncated: false,
      preview_bytes: 0,
      reason: "文件不是有效的 UTF-8 文本，不支持在线预览，请下载查看。",
      content: null,
    };
  }
  return {
    ...meta,
    previewable: true,
    format: detectFormat(name, meta.content_type),
    truncated,
    preview_bytes: slice.byteLength,
    reason: null,
    content,
  };
}
