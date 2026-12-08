import { link, lstat, mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { sha256 } from './claude.mjs';
import { check, ToolError } from './errors.mjs';

export const DEFAULT_EXTERNAL_COPY_LIMIT = 1024 * 1024;

const BYTE_UNITS = {
  '': 1, b: 1,
  k: 1024, kb: 1024, kib: 1024,
  m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2,
  g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3,
};

export function parseByteLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_EXTERNAL_COPY_LIMIT;
  if (typeof value === 'number') {
    check(value === Infinity || (Number.isSafeInteger(value) && value >= 0),
      'USAGE', '--external-copy-limit 必须是非负字节数（支持 K/M/G 后缀）或 infinity。');
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'infinity' || trimmed === 'all') return Infinity;
    const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/.exec(trimmed);
    check(match, 'USAGE', '--external-copy-limit 必须是非负字节数（支持 K/M/G 后缀）或 infinity。');
    const bytes = Math.floor(Number(match[1]) * BYTE_UNITS[match[2] || '']);
    check(Number.isSafeInteger(bytes) && bytes >= 0, 'USAGE', '--external-copy-limit 数值超出有效范围。');
    return bytes;
  }
  throw new ToolError('USAGE', '--external-copy-limit 必须是非负字节数（支持 K/M/G 后缀）或 infinity。');
}

export function snapshotDigest(input) {
  return sha256(JSON.stringify({ source: input.sourceSha256, files: (input.files || []).map(f => ({ backup: f.backup, sha256: f.sha256 })) }));
}

export async function checkSnapshot(input) {
  check(sha256(await readFile(input.source)) === input.sourceSha256, 'SOURCE_CHANGED', '源文件在准备期间被写入；请等待源会话结束。');
  for (const f of input.files || []) {
    check(await realpath(f.reference) === f.source && sha256(await readFile(f.source)) === f.sha256, 'SOURCE_CHANGED', '外置工具结果在准备期间发生变化。');
  }
}

export function backupFilePath(directory, name) {
  check(/^external\/[a-f0-9]{64}\.[a-z0-9]{1,10}$/.test(name), 'MANIFEST', '外置来源备份名称不合法。');
  return resolve(join(directory, name));
}

async function statOrNull(path) {
  try { return await lstat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP']);
const SYMLINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP']);

export async function backupExternalFile({
  directory, file, copyLimit = DEFAULT_EXTERNAL_COPY_LIMIT, attachmentPath, attachmentRef, writeExclusive,
}) {
  const size = file.bytes.byteLength;
  const target = backupFilePath(directory, file.backup);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const existing = await statOrNull(target);
  if (existing) {
    let existingBytes;
    try { existingBytes = await readFile(target); }
    catch { throw new ToolError('BACKUP_CONFLICT', '外置结果已有损坏的备份链接或文件。'); }
    check(sha256(existingBytes) === file.sha256, 'BACKUP_CONFLICT', '外置结果已有不同备份。');
    if (size <= copyLimit) return { size, backupMode: 'copy' };
    return { size, backupMode: existing.isSymbolicLink() ? 'symlink' : 'hardlink', linkTarget: attachmentPath || file.source };
  }
  if (size <= copyLimit) {
    await writeExclusive(target, file.bytes);
    return { size, backupMode: 'copy' };
  }
  const linkSource = attachmentPath || file.source;
  try {
    await link(linkSource, target);
    return { size, backupMode: 'hardlink', linkTarget: linkSource };
  } catch (error) {
    if (!LINK_FALLBACK_CODES.has(error.code)) throw error;
  }
  try {
    await symlink(linkSource, target, 'file');
    return { size, backupMode: 'symlink', linkTarget: linkSource };
  } catch (error) {
    if (!SYMLINK_FALLBACK_CODES.has(error.code)) throw error;
  }
  if (attachmentRef) {
    return {
      size, backupMode: 'attachment-ref', attachmentRef,
      warning: `大文件 ${file.name || file.backup}（${size} B）无法创建链接，已改为引用 dsh 不可变附件库，未重复拷贝到 data/。`,
    };
  }
  return {
    size, backupMode: 'source-ref',
    warning: `大文件 ${file.name || file.backup}（${size} B）无法创建链接，已改为记录源文件引用，未重复拷贝到 data/。`,
  };
}

export async function verifyFileBackups(directory, files = [], options = {}) {
  let fileStore;
  for (const f of files) {
    if (f.backupMode === 'attachment-ref') {
      check(options.runtime && options.attachmentHome && f.attachmentRef, 'BACKUP_CHANGED', '外置附件引用缺少校验上下文。');
      fileStore ??= new options.runtime.attachment.LocalAttachmentStore(new options.runtime.Context(), { dshHome: options.attachmentHome });
      let bytes;
      try { bytes = await readFile(fileStore.fileHostPath(f.attachmentRef)); }
      catch { throw new ToolError('BACKUP_CHANGED', '外置附件引用指向的文件缺失或不可读。'); }
      check(sha256(bytes) === f.sha256, 'BACKUP_CHANGED', '外置附件引用校验失败。');
    } else if (f.backupMode === 'source-ref') {
      let bytes;
      try { bytes = await readFile(f.source); }
      catch { throw new ToolError('BACKUP_CHANGED', '外置源文件引用缺失或不可读。'); }
      check(sha256(bytes) === f.sha256, 'BACKUP_CHANGED', '外置源文件引用校验失败。');
    } else {
      let bytes;
      try { bytes = await readFile(backupFilePath(directory, f.backup)); }
      catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError('BACKUP_CHANGED', '外置工具结果备份缺失或不可读。');
      }
      check(sha256(bytes) === f.sha256, 'BACKUP_CHANGED', '外置工具结果备份校验失败。');
    }
  }
}

export async function sourceFilesState(files = []) {
  let missing = false;
  for (const f of files) {
    try {
      if (await realpath(f.reference || f.source) !== f.source || sha256(await readFile(f.source)) !== f.sha256) return 'changed';
    } catch (e) { if (e.code === 'ENOENT') missing = true; else throw e; }
  }
  return missing ? 'missing' : 'unchanged';
}
