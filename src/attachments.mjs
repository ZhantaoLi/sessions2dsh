import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { check } from './errors.mjs';
import { sha256 } from './claude.mjs';

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function isWindowsDeviceName(name) {
  const dot = name.indexOf('.');
  const stem = (dot < 0 ? name : name.slice(0, dot)).replace(/[. ]+$/u, '');
  return WINDOWS_DEVICE_NAME.test(stem);
}

function utf8Prefix(value, maxBytes) {
  let bytes = 0;
  let prefix = '';
  for (const ch of Buffer.from(value).toString('utf8')) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > maxBytes) break;
    prefix += ch;
    bytes += n;
  }
  return prefix;
}

export function fileLeafName(value) {
  if (value === undefined) return 'file';
  const leaf = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1);
  let clean = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '');
  if (isWindowsDeviceName(clean)) clean = `_${clean}`;
  clean = utf8Prefix(clean, 255).replace(/[. ]+$/u, '');
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean;
}

// Native preparation decodes and normalizes in memory. Preview never publishes.
export async function prepareAttachments(input, runtime) {
  const api = runtime.attachment;
  const ctx = new runtime.Context();
  const service = new api.LocalAttachmentStore(ctx, { dshHome: '/' });
  const attachments = new Map();
  async function walk(blocks) {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (block.type === 'image') {
        const key = sha256(JSON.stringify(block));
        if (attachments.has(key)) continue;
        const source = block.source;
        check(source?.type === 'base64' && typeof source.data === 'string' && source.data.length > 0,
          'ATTACHMENT_UNSUPPORTED', '仅支持来源内嵌的 base64 图片，不自动访问外部 URL。');
        const data = Buffer.from(source.data, 'base64');
        check(data.toString('base64') === source.data, 'ATTACHMENT_ENCODING', '图片不是规范 base64。');
        const prepared = await api.prepareImageFile({ data, mediaType: source.media_type }, service.imageLimits, service.normalizationPolicy);
        attachments.set(key, { kind: 'image', ...prepared });
      }
      if (block.type === 'tool_result') await walk(block.content);
    }
  }
  for (const row of input.records) await walk(row.message?.content);
  for (const file of input.files || []) {
    if (!file.mediaType && !file.attachmentKind) continue;
    const key = `file:${file.reference}`;
    if (attachments.has(key)) continue;
    if (file.attachmentKind === 'file') {
      const name = fileLeafName(file.name || basename(file.reference || file.source || 'file'));
      const digest = file.sha256 || sha256(file.bytes);
      const ref = { attachmentId: `sha256:${digest}`, name, bytes: file.bytes.byteLength };
      attachments.set(key, { kind: 'file', data: file.bytes, name, mediaType: file.mediaType || 'application/octet-stream', ref });
    } else {
      const prepared = await api.prepareImageFile({ data: file.bytes, mediaType: file.mediaType }, service.imageLimits, service.normalizationPolicy);
      attachments.set(key, { kind: 'image', ...prepared });
    }
  }
  return attachments;
}

export async function publishAttachments(attachments, runtime, dshHome) {
  const root = join(dshHome, 'attachments', 'v1');
  let fileStore;
  for (const entry of attachments.values()) {
    if (entry.kind === 'file') {
      fileStore ??= new runtime.attachment.LocalAttachmentStore(new runtime.Context(), { dshHome });
      const saved = await fileStore.saveFile({ data: entry.data, name: entry.name });
      check(isDeepStrictEqual(saved, entry.ref), 'ATTACHMENT_REF_MISMATCH', '原生文件附件引用与预览不一致。');
      const hostPath = fileStore.fileHostPath(saved);
      const stored = await readFile(hostPath);
      check(stored.byteLength === saved.bytes && sha256(stored) === saved.attachmentId.slice('sha256:'.length),
        'ATTACHMENT_VERIFY', '文件附件写入后校验失败。');
      entry.publishedPath = hostPath;
    } else {
      await runtime.attachment.commitPreparedImageFile(root, entry);
      await runtime.attachment.readImageFile(root, entry.ref);
    }
  }
}

export async function verifyAttachments(events, runtime, dshHome) {
  const imageRefs = new Map();
  const fileRefs = new Map();
  for (const event of events) for (const block of (event.data?.message || event.data)?.content || []) {
    if (block.type === 'image') imageRefs.set(block.attachment.attachmentId, block.attachment);
    else if (block.type === 'file') fileRefs.set(`${block.attachment.attachmentId}/${block.attachment.name}`, block.attachment);
  }
  for (const ref of imageRefs.values()) await runtime.attachment.readImageFile(join(dshHome, 'attachments', 'v1'), ref);
  if (fileRefs.size > 0) {
    const fileStore = new runtime.attachment.LocalAttachmentStore(new runtime.Context(), { dshHome });
    for (const ref of fileRefs.values()) {
      const hostPath = fileStore.fileHostPath(ref);
      let stored;
      try { stored = await readFile(hostPath); }
      catch { throw new Error(`文件附件缺失或不可读：${hostPath}`); }
      check(stored.byteLength === ref.bytes && `sha256:${sha256(stored)}` === ref.attachmentId,
        'ATTACHMENT_VERIFY', `文件附件内容校验失败：${ref.name}`);
    }
  }
  return { images: imageRefs.size, files: fileRefs.size };
}
