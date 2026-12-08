import { readFile, mkdir, open, unlink, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from './claude.mjs';
import { targetSessionId } from './convert.mjs';
import { loadRuntime, findRuntime, withStore, exists, TESTED_DSH_VERSION } from './runtime.mjs';
import { check, ToolError, errorInfo } from './errors.mjs';
import { connectApp, inspectApp, appIsRunning } from './app.mjs';
import { prepareAttachments, publishAttachments, verifyAttachments } from './attachments.mjs';
import { recoverLegacy } from './legacy.mjs';
import { sourceAdapter } from './sources.mjs';
import { snapshotDigest, checkSnapshot, backupExternalFile, parseByteLimit, verifyFileBackups, sourceFilesState } from './snapshot.mjs';
import { resolveWorkspaceCwd, syncWorkspace, workspaceOptions, pinImportedSession } from './workspace.mjs';
import { evaluateUpdate, forkSessionId, defaultSegments, inferStoredPrefix, hasUnchangedSourcePrefix } from './update.mjs';

export const APP_RESTART_HINT = '请重启 DeepSeek Harness 应用';

export function defaults(options = {}) {
  const dshHome = resolve(options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'));
  return {
    ...options,
    claudeRoot: resolve(options.claudeRoot || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')),
    codebuddyRoot: resolve(options.codebuddyRoot || join(homedir(), '.codebuddy', 'projects')),
    agyRoot: resolve(options.agyRoot || join(homedir(), '.gemini', 'antigravity-cli')),
    dshHome, targetRoot: resolve(options.targetRoot || join(dshHome, 'sessions')),
    attachmentHome: resolve(options.attachmentHome || (options.targetRoot ? join(resolve(options.targetRoot), '..', 'attachment-home') : dshHome)),
    workspaceStorageRoot: resolve(options.workspaceStorageRoot || join(dshHome, 'storages')),
    workspaceSync: options.workspaceSync ?? !options.targetRoot,
    dataDir: resolve(options.dataDir || fileURLToPath(new URL('../data', import.meta.url))),
    appLog: resolve(options.appLog || join(dshHome, 'web-launcher.log')),
    externalCopyLimit: parseByteLimit(options.externalCopyLimit),
  };
}
function recordPath(options, id) {
  check(/^session-[a-f0-9-]{36}$/.test(id), 'SESSION_ID', '会话 ID 格式无效。');
  return join(options.dataDir, 'imports', sha256(options.targetRoot).slice(0, 12), id);
}
async function writeExclusive(path, bytes) {
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}
async function replaceAtomic(path, bytes) {
  const temporary = `${path}.next`;
  const handle = await open(temporary, 'w', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, path);
}
async function writeAtomic(path, object) {
  const temporary = `${path}.next`;
  try { await writeExclusive(temporary, JSON.stringify(object, null, 2) + '\n'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Finish our own interrupted receipt commit only when every stable field
    // matches. A stale .next can never replace unrelated import metadata.
    let pending;
    try { pending = JSON.parse(await readFile(temporary, 'utf8')); }
    catch { throw new ToolError('MANIFEST_PENDING', `未完成的清单写入需要检查：${temporary}`); }
    check(isDeepStrictEqual({ ...pending, publishedAt: null }, { ...object, publishedAt: null }),
      'MANIFEST_PENDING', `未完成的清单与本次导入不同，请检查：${temporary}`);
  }
  await rename(temporary, path);
}
async function readStored(store, id) {
  const snapshot = (await store.list()).find(item => item.header.id === id);
  if (!snapshot) return null;
  check(snapshot.formatStatus !== 'migration-required', 'TARGET_FORMAT', '目标会话需要格式迁移；工具不会自动迁移现有数据。');
  const handle = await store.open(id, 'read');
  try { return { header: handle.header, ...(await handle.read()) }; }
  finally { await handle.close(); }
}
const targetStore = (runtime, options, callback) => options._store ? callback(options._store) : withStore(runtime, options.targetRoot, callback);
function matchesPrefix(stored, plan) {
  check(isDeepStrictEqual(stored.header, plan.header) && isDeepStrictEqual(stored.events.slice(0, plan.events.length), plan.events),
    'TARGET_CONFLICT', '目标 ID 已存在，但历史前缀不同。源会话可能已增长、选项不同或数据已被修改；未覆盖任何目标记录。');
}
function publicPlan(input, plan, options, duplicate) {
  return { source: input.source, sourceKind: input.sourceKind || 'claude', sourceSessionId: input.sourceSessionId, agentId: input.agentId, sourceSha256: input.sourceSha256,
    id: plan.header.id, title: plan.title, cwd: plan.header.cwd, ...(plan.workspace ? { originalCwd: plan.workspace.sourceCwd, workspace: plan.workspace } : {}), targetRoot: options.targetRoot,
    dshVersion: options.dshVersion, duplicate, eventCount: plan.events.length, counts: plan.counts,
    ...(plan.compactions?.length ? { compactions: plan.compactions } : {}),
    skippedRows: plan.skipped.length, conversions: plan.conversions, warnings: plan.warnings,
    limitations: plan.limitations, ...(options.messages ? { messages: plan.preview } : {}),
    ...(options.bestEffort ? { bestEffort: true } : {}) };
}

export async function planImport(path, supplied = {}) {
  const options = defaults(supplied);
  check(!options.onConflict || options.update, 'USAGE', '--on-conflict 需要配合 --update 使用。');
  const onConflict = options.onConflict || 'skip';
  check(['skip', 'new'].includes(onConflict), 'USAGE', '--on-conflict 仅支持 skip 或 new。');
  const adapter = sourceAdapter(options);
  check(!options.reuseReceipt || adapter.kind === 'claude', 'REUSE_RECEIPT', '--reuse-receipt 仅适用于旧 Claude 试验。');
  check(!options.compaction || (adapter.kind === 'agy' && ['replace', 'keep'].includes(options.compaction)),
    'USAGE', '--compaction 仅适用于 agy 来源，可选 replace 或 keep。');
  const input = await adapter.read(path, options);
  if (options.expectSha) check(input.sourceSha256 === options.expectSha, 'SOURCE_CHANGED', '源文件已变化，与 --expect-sha 不匹配。');
  const runtime = await loadRuntime(options.runtime);
  const attachments = await prepareAttachments(input, runtime);
  const baseId = targetSessionId(input);
  const managedManifestPath = join(recordPath(options, baseId), 'manifest.json');
  const managed = await exists(managedManifestPath) ? JSON.parse(await readFile(managedManifestPath, 'utf8')) : null;
  if (managed) {
    check(managed.id === baseId && managed.targetRoot === options.targetRoot && managed.header?.id === managed.id,
      'MANIFEST', '已有导入记录的 ID 或目标路径不匹配。');
    check(!options.cwd || options.cwd === managed.header.cwd || options.cwd === managed.workspace?.sourceCwd,
      'TARGET_CONFLICT', '已有导入记录使用不同的 cwd；不会修改已发布会话或忽略显式覆盖。');
  }
  const sourceCwd = options.cwd || input.cwd || input.rows?.find(row => row.cwd)?.cwd || input.records?.find(row => row.cwd)?.cwd;
  // Existing imports keep their recorded cwd even if today's default directory
  // has disappeared. Only new imports use the current fallback policy.
  const workspacePlan = managed ? { cwd: managed.header.cwd } : await resolveWorkspaceCwd(sourceCwd, workspaceOptions(options));
  let plan = await adapter.convert(input, runtime, { ...options, ...(workspacePlan.cwd ? { cwd: workspacePlan.cwd } : {}), attachments });
  if (runtime.version !== TESTED_DSH_VERSION) plan.warnings.push(`dsh ${runtime.version} 与本适配器验证过的 ${TESTED_DSH_VERSION} 不同；已通过 v4 会话格式校验，写入格式以格式版本为准。`);
  if (managed) {
    plan.header = managed.header;
    if (managed.workspace) plan.workspace = managed.workspace;
  } else if (workspacePlan.workspace) {
    plan.workspace = workspacePlan.workspace;
    if (workspacePlan.warning) plan.warnings.push(workspacePlan.warning);
  }
  runtime.Session.create(plan.header.id, plan.events, plan.header);
  const sourceFiles = (input.files || []).map(({ bytes, ...file }) => file);
  const snap = snapshotDigest(input);
  if (options.expectSnapshotSha) check(snap === options.expectSnapshotSha, 'SOURCE_CHANGED', '来源 JSONL 或外置结果与审阅的完整快照 SHA 不一致。');
  let duplicate = false;
  let managedLegacy = false;
  let updatePlan = null;
  const existingRecord = recordPath(options, plan.header.id);
  if (await exists(join(existingRecord, 'manifest.json'))) {
    const manifest = JSON.parse(await readFile(join(existingRecord, 'manifest.json'), 'utf8'));
    if (manifest.legacyArtifact) {
      check(manifest.sourceSha256 === input.sourceSha256 && manifest.targetRoot === options.targetRoot && manifest.header.cwd === plan.header.cwd &&
        (!options.title || options.title === manifest.title), 'SOURCE_CHANGED', '已登记旧会话的来源或导入选项已变化。');
      const backup = await readFile(join(existingRecord, 'events.json'));
      check(sha256(backup) === manifest.eventsSha256 && sha256(await readFile(join(existingRecord, 'source.jsonl'))) === input.sourceSha256 &&
        sha256(await readFile(join(existingRecord, 'legacy-original.v4.jsonl.zstd'))) === manifest.legacyArtifact.sha256, 'BACKUP_CHANGED', '已登记旧会话的备份校验失败。');
      plan.events = JSON.parse(backup); plan.header = manifest.header; plan.title = manifest.title;
      plan.mapping = manifest.mapping; plan.conversions = manifest.conversions; plan.legacyArtifact = manifest.legacyArtifact;
      runtime.Session.create(plan.header.id, plan.events, plan.header);
      managedLegacy = true;
    }
  }
  if (options.reuseReceipt && !managedLegacy) {
    const receipt = JSON.parse(await readFile(options.reuseReceipt, 'utf8'));
    if (!input.agentId && receipt.sourceSessionId === input.sourceSessionId) {
      check(receipt.sourceSha256 === input.sourceSha256 && receipt.root === options.targetRoot, 'REUSE_RECEIPT', '旧导入凭据的来源 SHA 或目标根目录不匹配。');
      let stored;
      try { stored = await targetStore(runtime, options, store => readStored(store, receipt.id)); }
      catch (error) {
        check(error.message.includes('system/message requires a protected first surface head'), 'REUSE_CONFLICT', '旧会话读取失败，且不是已验证的系统头问题。');
        await recoverLegacy(receipt, plan, runtime, options.targetRoot);
      }
      if (!plan.legacyBackup) {
      check(stored && Number.isSafeInteger(receipt.events) && receipt.events > 0, 'REUSE_RECEIPT', '旧凭据对应目标不存在或事件数无效。');
      const prefix = stored.events.slice(0, receipt.events);
      const previous = runtime.Session.create(receipt.id, prefix, stored.header);
      const generated = runtime.Session.create(plan.header.id, plan.events, plan.header);
      const payloads = session => session.deriveMessages().filter(m => m.role !== 'system').map(({ role, content }) => ({ role, content }));
      check(stored.header.cwd === plan.header.cwd && stored.header.createdAt === plan.header.createdAt && isDeepStrictEqual(payloads(previous), payloads(generated)),
        'REUSE_CONFLICT', '旧目标的原始消息、工具参数/结果或时间边界不匹配，拒绝登记。');
      plan.header = stored.header; plan.events = prefix; plan.title = receipt.title;
      plan.conversions.push({ type: 'verified legacy receipt → preserve existing native prefix and continuation', receipt: resolve(options.reuseReceipt) });
      }
    }
  }
  if (await exists(options.targetRoot)) await targetStore(runtime, options, async store => {
    const stored = await readStored(store, plan.header.id);
    if (!stored) return;
    // Previously updated sessions store their exact target prefix in events.json.
    if (managed && !managedLegacy && Array.isArray(managed.segments) && managed.segments.length > 1 &&
      managed.sourceSha256 === input.sourceSha256 && (!managed.snapshotSha256 || managed.snapshotSha256 === snap)) {
      const savedBytes = await readFile(join(existingRecord, 'events.json'), 'utf8');
      check(sha256(savedBytes) === managed.eventsSha256, 'BACKUP_CHANGED', '已有转换事件备份校验失败。');
      plan.events = JSON.parse(savedBytes);
      matchesPrefix(stored, plan);
      duplicate = true;
      return;
    }
    if (!options.update) { matchesPrefix(stored, plan); duplicate = true; return; }
    let evaluation;
    let adoptedUnmanaged = false;
    if (managed && await exists(join(existingRecord, 'events.json'))) {
      const savedText = await readFile(join(existingRecord, 'events.json'), 'utf8');
      check(sha256(savedText) === managed.eventsSha256, 'BACKUP_CHANGED', '已有转换事件备份校验失败，拒绝原地更新。');
      const oldEvents = JSON.parse(savedText);
      let sourcePrefixUnchanged = managed.sourceSha256 === input.sourceSha256;
      if (!sourcePrefixUnchanged && await exists(join(existingRecord, 'source.jsonl'))) {
        sourcePrefixUnchanged = hasUnchangedSourcePrefix(await readFile(join(existingRecord, 'source.jsonl')), input.bytes);
      }
      if (sourcePrefixUnchanged && Array.isArray(managed.sourceFiles) && managed.sourceFiles.length) {
        const currentFiles = input.files || [];
        for (const oldFile of managed.sourceFiles) {
          const matched = currentFiles.find(f => f.backup === oldFile.backup || f.source === oldFile.source);
          if (!matched || matched.sha256 !== oldFile.sha256) { sourcePrefixUnchanged = false; break; }
        }
      }
      evaluation = evaluateUpdate({ stored, oldEvents, manifest: managed, plan, runtime, sourcePrefixUnchanged });
    } else if (isDeepStrictEqual(stored.header, plan.header) && isDeepStrictEqual(stored.events.slice(0, plan.events.length), plan.events)) {
      evaluation = { action: 'unchanged' };
    } else {
      adoptedUnmanaged = true;
      evaluation = evaluateUpdate({ stored, oldEvents: inferStoredPrefix(stored), manifest: null, plan, runtime });
    }
    if (evaluation.action === 'unchanged') {
      if (managed && await exists(join(existingRecord, 'events.json'))) {
        plan.events = JSON.parse(await readFile(join(existingRecord, 'events.json'), 'utf8'));
      }
      duplicate = true;
      return;
    }
    if (evaluation.action === 'update') {
      plan.events = evaluation.combinedEvents;
      const storedTitle = stored.events.find(e => e.type === 'session/title')?.data?.title;
      plan.title = managed?.title || storedTitle || plan.title;
      updatePlan = { ...evaluation, adoptedUnmanaged };
      return;
    }
    if (onConflict === 'skip') {
      updatePlan = { action: 'conflict-skip', reason: evaluation.reason, message: evaluation.message };
      return;
    }
    const forkId = forkSessionId(input, snap);
    const forkTitle = options.title || `${plan.title} [快照 ${snap.slice(0, 8)}]`;
    const forkWorkspacePlan = await resolveWorkspaceCwd(sourceCwd, workspaceOptions(options));
    const forkedPlan = await adapter.convert(input, runtime, {
      ...options, ...(forkWorkspacePlan.cwd ? { cwd: forkWorkspacePlan.cwd } : {}), attachments,
      targetIdOverride: forkId, title: forkTitle,
    });
    if (runtime.version !== TESTED_DSH_VERSION) forkedPlan.warnings.push(`dsh ${runtime.version} 与本适配器验证过的 ${TESTED_DSH_VERSION} 不同；已通过 v4 会话格式校验，写入格式以格式版本为准。`);
    if (forkWorkspacePlan.workspace) {
      forkedPlan.workspace = forkWorkspacePlan.workspace;
      if (forkWorkspacePlan.warning) forkedPlan.warnings.push(forkWorkspacePlan.warning);
    }
    runtime.Session.create(forkedPlan.header.id, forkedPlan.events, forkedPlan.header);
    const existingFork = await readStored(store, forkId);
    plan = forkedPlan;
    if (existingFork) {
      matchesPrefix(existingFork, plan);
      duplicate = true;
      updatePlan = { action: 'fork-existing', forkedFrom: baseId, reason: evaluation.reason };
    } else {
      updatePlan = { action: 'fork', forkedFrom: baseId, reason: evaluation.reason, message: evaluation.message };
    }
  });
  const imageCount = [...attachments.values()].filter(a => a.kind !== 'file').length;
  const fileAttachmentCount = [...attachments.values()].filter(a => a.kind === 'file').length;
  return { input, runtime, plan, options, attachments, updatePlan, summary: { ...publicPlan(input, plan, { ...options, dshVersion: runtime.version }, duplicate), images: imageCount,
    ...(fileAttachmentCount ? { fileAttachments: fileAttachmentCount } : {}),
    ...(adapter.kind === 'codebuddy' || adapter.kind === 'agy' ? { sourceFiles, snapshotSha256: snap } : {}),
    ...(updatePlan?.action === 'update' ? { appendedEvents: updatePlan.deltaEvents.length } : {}),
    ...(updatePlan?.forkedFrom ? { forkedFrom: updatePlan.forkedFrom } : {}),
    ...(updatePlan?.reason ? { conflictReason: updatePlan.reason } : {}),
    ...(updatePlan?.message ? { conflictMessage: updatePlan.message } : {}),
    ...(plan.legacyBackup || plan.legacyArtifact ? { legacyArtifact: plan.legacyArtifact || { source: plan.legacyBackup.path, sha256: plan.legacyBackup.sha256 } } : {}) } };
}

async function backupExternalFiles(directory, input, attachments, copyLimit) {
  const sourceFiles = [];
  const warnings = [];
  for (const file of input.files || []) {
    const entry = attachments.get(`file:${file.reference}`);
    const isVerbatimFile = entry?.kind === 'file';
    const meta = await backupExternalFile({
      directory,
      file,
      copyLimit,
      attachmentPath: isVerbatimFile ? entry.publishedPath : undefined,
      attachmentRef: isVerbatimFile ? entry.ref : undefined,
      writeExclusive,
    });
    const { bytes: _bytes, ...base } = file;
    const record = { ...base, size: meta.size, backupMode: meta.backupMode };
    if (meta.linkTarget) record.linkTarget = meta.linkTarget;
    if (meta.attachmentRef) record.attachmentRef = meta.attachmentRef;
    sourceFiles.push(record);
    if (meta.warning) warnings.push(meta.warning);
  }
  return { sourceFiles, warnings };
}

export async function importSession(path, supplied = {}) {
  const prepared = await planImport(path, supplied);
  const { input, runtime, plan, options, summary, attachments, updatePlan } = prepared;
  if (updatePlan?.action === 'conflict-skip') {
    return { status: 'skipped-conflict', ok: true, ...summary, hint: '检测到历史差异或目标已续聊，已跳过；如需新建会话请加 --on-conflict new。' };
  }
  if (!options.write) {
    if (updatePlan?.action === 'update') return { status: 'preview-update', ...summary, hint: '未写入任何文件。添加 --write --update 执行原地增量更新。' };
    if (updatePlan?.action === 'fork') return { status: 'preview-fork', ...summary, hint: '未写入任何文件。添加 --write --update --on-conflict new 新建会话。' };
    return { status: 'preview', ...summary, hint: '未写入任何文件。添加 --write 执行导入。' };
  }
  const directory = recordPath(options, plan.header.id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'import.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new ToolError('IMPORT_LOCKED', `有导入正在执行，或上次运行被中断：${lockPath}。先核对锁内 PID，确认进程已结束后再移除该锁。`); throw error; }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const manifestPath = join(directory, 'manifest.json');
    if (updatePlan?.action === 'update') {
      let manifest = null;
      if (await exists(manifestPath)) {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        check(sha256(await readFile(join(directory, 'source.jsonl'))) === manifest.sourceSha256 &&
          sha256(await readFile(join(directory, 'events.json'))) === manifest.eventsSha256,
          'BACKUP_CHANGED', '已有来源备份或转换事件校验失败，拒绝更新。');
        await verifyFileBackups(directory, manifest.sourceFiles, { attachmentHome: manifest.attachmentHome || options.attachmentHome, runtime });
      }
      await checkSnapshot(input);
      await publishAttachments(attachments, runtime, options.attachmentHome);
      const externalBackup = await backupExternalFiles(directory, input, attachments, options.externalCopyLimit);
      await targetStore(runtime, options, async store => {
        const current = await readStored(store, plan.header.id);
        check(current, 'TARGET_MISSING', '目标会话不存在，无法更新。');
        check(current.events.length === updatePlan.combinedEvents.length - updatePlan.deltaEvents.length,
          'TARGET_CONFLICT', '目标会话在更新期间发生变化；未写入增量事件。');
        const writer = await store.open(plan.header.id, 'write');
        try { await writer.append(updatePlan.deltaEvents); await writer.flush(); } finally { await writer.close(); }
        const published = await readStored(store, plan.header.id);
        check(published, 'PUBLISH_FAILED', '更新后未发现目标会话。');
        matchesPrefix(published, plan);
      });
      const eventsBytes = Buffer.from(JSON.stringify(plan.events));
      await replaceAtomic(join(directory, 'source.jsonl'), input.bytes);
      await replaceAtomic(join(directory, 'events.json'), eventsBytes);
      const now = new Date().toISOString();
      const updatedManifest = manifest
        ? {
          ...manifest, ...summary, ...(summary.sourceFiles ? { sourceFiles: externalBackup.sourceFiles } : {}), status: 'published',
          updatedAt: now, updateCount: (manifest.updateCount || 0) + 1,
          header: plan.header, eventsSha256: sha256(eventsBytes),
          mapping: plan.mapping, skipped: plan.skipped, segments: updatePlan.nextSegments,
        }
        : {
          schemaVersion: 1, adapterVersion: 2, status: 'published', createdAt: now, publishedAt: now,
          updatedAt: now, updateCount: 1, adoptedUnmanaged: true,
          ...summary, ...(summary.sourceFiles ? { sourceFiles: externalBackup.sourceFiles } : {}), attachmentHome: options.attachmentHome, header: plan.header,
          eventsSha256: sha256(eventsBytes), mapping: plan.mapping, skipped: plan.skipped,
          segments: updatePlan.nextSegments,
          ...(plan.workspace ? { workspace: { ...plan.workspace, status: 'attached' } } : {}),
        };
      await writeAtomic(manifestPath, updatedManifest);
      const result = { status: 'updated', ...summary, ...(summary.sourceFiles ? { sourceFiles: externalBackup.sourceFiles } : {}), duplicate: false, backup: directory };
      if (externalBackup.warnings.length) result.warnings = [...(result.warnings || []), ...externalBackup.warnings];
      if (!options._suppressAppRestartHint &&
        (options._appRunning === undefined ? await appIsRunning(options.appLog) : options._appRunning)) {
        result.warnings = [...(result.warnings || []), APP_RESTART_HINT];
      }
      if (options.app) {
        try {
          const rpc = options._rpc || await connectApp(options.appLog);
          result.application = await inspectApp(rpc, plan.header.id, plan.events);
        } catch (error) { result.application = { ok: false, ...errorInfo(error), hint: '原生会话已更新；运行中的应用需重启后重新验证。' }; }
      }
      result.ok = result.application?.ok !== false;
      return result;
    }
    if (plan.legacyBackup) {
      const old = plan.legacyBackup, path = join(directory, 'legacy-original.v4.jsonl.zstd');
      check(sha256(await readFile(old.path)) === old.sha256, 'SOURCE_CHANGED', '旧会话在导入前发生变化。');
      if (await exists(path)) check(sha256(await readFile(path)) === old.sha256, 'BACKUP_CONFLICT', '旧会话备份已变化。');
      else await writeExclusive(path, old.bytes);
    }
    let manifest;
    let backupWarnings = [];
    let backedUpSourceFiles = null;
    if (await exists(manifestPath)) {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      check(manifest.sourceSha256 === input.sourceSha256 && manifest.eventsSha256 === sha256(JSON.stringify(plan.events)),
        'SOURCE_CHANGED', '同一会话已有不同的导入记录。拒绝覆盖备份或重新导入增长后的源会话。');
      check(sha256(await readFile(join(directory, 'source.jsonl'))) === manifest.sourceSha256 &&
        sha256(await readFile(join(directory, 'events.json'))) === manifest.eventsSha256,
      'BACKUP_CHANGED', '已有来源备份或转换事件校验失败，请先检查备份。');
      await verifyFileBackups(directory, manifest.sourceFiles, { attachmentHome: manifest.attachmentHome || options.attachmentHome, runtime });
      // Source changing during conversion must not create a stale snapshot import.
      await checkSnapshot(input);
      await publishAttachments(attachments, runtime, options.attachmentHome);
    } else {
      // Source changing during conversion must not create a stale snapshot import.
      await checkSnapshot(input);
      await publishAttachments(attachments, runtime, options.attachmentHome);
      // A previous interrupted backup write can be reused only when identical.
      for (const [name, bytes] of [['source.jsonl', input.bytes], ['events.json', Buffer.from(JSON.stringify(plan.events))]]) {
        const target = join(directory, name);
        if (await exists(target)) check((await readFile(target)).equals(bytes), 'BACKUP_CONFLICT', `备份不同：${target}`);
        else await writeExclusive(target, bytes);
      }
      const externalBackup = await backupExternalFiles(directory, input, attachments, options.externalCopyLimit);
      backupWarnings = externalBackup.warnings;
      backedUpSourceFiles = externalBackup.sourceFiles;
      manifest = { schemaVersion: 1, adapterVersion: 2, status: 'prepared', createdAt: new Date().toISOString(),
        ...summary, ...(summary.sourceFiles ? { sourceFiles: backedUpSourceFiles } : {}), attachmentHome: options.attachmentHome, header: plan.header, eventsSha256: sha256(JSON.stringify(plan.events)),
        mapping: plan.mapping, skipped: plan.skipped, segments: defaultSegments(plan.events) };
      if (plan.workspace) manifest.workspace = { ...plan.workspace, status: 'pending' };
      await writeExclusive(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    }
    let alreadyPresent = false;
    await targetStore(runtime, options, async store => {
      const stored = await readStored(store, plan.header.id);
      if (stored) { matchesPrefix(stored, plan); alreadyPresent = true; return; }
      const writer = await store.create(plan.header);
      try { await writer.append(plan.events); await writer.flush(); } finally { await writer.close(); }
      const published = await readStored(store, plan.header.id);
      check(published, 'PUBLISH_FAILED', '写入后未发现目标会话；请保留备份和诊断记录。');
      matchesPrefix(published, plan);
    });
    manifest.status = 'published'; manifest.publishedAt ||= new Date().toISOString();
    if (summary.legacyArtifact) manifest.legacyArtifact = summary.legacyArtifact;
    let workspaceResult = null;
    if (manifest.workspace && manifest.workspace.status !== 'attached') {
      try {
        workspaceResult = await syncWorkspace(plan.workspace ? plan : { ...plan, workspace: manifest.workspace }, options, runtime);
        if (workspaceResult) manifest.workspace = { ...workspaceResult, status: 'attached' };
      } catch (error) {
        manifest.workspace = { ...manifest.workspace, status: 'failed', error: error.message, code: errorInfo(error).code };
        workspaceResult = { ...manifest.workspace, ok: false };
      }
    }
    await writeAtomic(manifestPath, manifest);
    const finalStatus = alreadyPresent ? 'already-imported' : updatePlan?.action === 'fork' ? 'forked' : 'imported';
    const result = { status: finalStatus, ...summary, ...(backedUpSourceFiles && summary.sourceFiles ? { sourceFiles: backedUpSourceFiles } : {}), duplicate: alreadyPresent, backup: directory };
    if (backupWarnings.length) result.warnings = [...(result.warnings || []), ...backupWarnings];
    if (workspaceResult) result.workspace = workspaceResult;
    if (options.pin) {
      try { result.pin = await pinImportedSession(plan.header.id, options, runtime); }
      catch (error) { result.pin = { ok: false, ...errorInfo(error) }; }
    }
    if ((workspaceResult?.ok === true || result.pin?.changed) && !options._suppressAppRestartHint &&
      (options._appRunning === undefined ? await appIsRunning(options.appLog) : options._appRunning)) {
      result.warnings = [...(result.warnings || []), APP_RESTART_HINT];
    }
    if (options.app || options.pin) {
      try {
        const rpc = options._rpc || await connectApp(options.appLog);
        result.application = await inspectApp(rpc, plan.header.id, plan.events);
      } catch (error) { result.application = { ok: false, ...errorInfo(error), hint: '原生会话已导入；应用验证失败不回滚历史。' }; }
    }
    result.ok = result.workspace?.ok !== false && result.pin?.ok !== false && result.application?.ok !== false;
    return result;
  } finally { await lock.close(); await unlink(lockPath); }
}

export async function verifySession(id, supplied = {}) {
  const options = defaults(supplied);
  const directory = recordPath(options, id);
  let manifest;
  try { manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw new ToolError('NOT_MANAGED', '没有该会话的导入记录；请核对 --target-root 和 --data-dir。'); throw error; }
  check(manifest.id === id && manifest.targetRoot === options.targetRoot, 'MANIFEST', '导入记录的 ID 或目标路径不匹配。');
  const source = await readFile(join(directory, 'source.jsonl'));
  const eventsText = await readFile(join(directory, 'events.json'), 'utf8');
  check(sha256(source) === manifest.sourceSha256 && sha256(eventsText) === manifest.eventsSha256, 'BACKUP_CHANGED', '来源备份或转换事件校验失败。');
  const events = JSON.parse(eventsText);
  const runtime = await loadRuntime(options.runtime);
  await verifyFileBackups(directory, manifest.sourceFiles, { attachmentHome: manifest.attachmentHome || options.attachmentHome, runtime });
  if (manifest.legacyArtifact) check(sha256(await readFile(join(directory, 'legacy-original.v4.jsonl.zstd'))) === manifest.legacyArtifact.sha256,
    'BACKUP_CHANGED', '旧原生会话备份校验失败。');
  const plan = { header: manifest.header, events };
  const stored = await targetStore(runtime, options, store => readStored(store, id));
  check(stored, 'TARGET_MISSING', '目标会话不存在。'); matchesPrefix(stored, plan);
  runtime.Session.create(id, events, manifest.header);
  const verifiedAttachments = await verifyAttachments(events, runtime, manifest.attachmentHome || options.attachmentHome);
  const imagesVerified = verifiedAttachments.images;
  const filesVerified = verifiedAttachments.files;
  let sourceState = 'missing';
  try { sourceState = sha256(await readFile(manifest.source)) === manifest.sourceSha256 ? 'unchanged' : 'changed'; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const externalState = await sourceFilesState(manifest.sourceFiles);
  if (sourceState !== 'changed' && externalState !== 'unchanged') sourceState = externalState;
  const result = { status: 'verified', id, title: manifest.title, importedEvents: events.length, currentEvents: stored.events.length,
    sourceState, backupMatches: true, imagesVerified, ...(filesVerified ? { filesVerified } : {}), importedPrefixMatches: true, continued: stored.events.length > events.length, backup: directory };
  if (options.app) result.application = await inspectApp(await connectApp(options.appLog), id, events);
  return result;
}

export async function listSessions(supplied = {}) {
  const options = defaults(supplied);
  const source = typeof options.from === 'string' ? options.from.trim() : '';
  check(source.length > 0, 'SOURCE', '必须通过 --from 指定来源：claude、codebuddy、agy 或 dsh。');
  if (source !== 'dsh') { const adapter = sourceAdapter(options); return adapter.list(adapter.root, options); }
  if (!(await exists(options.targetRoot))) return [];
  const runtime = await loadRuntime(options.runtime);
  return withStore(runtime, options.targetRoot, async store => (await store.list()).map(item => ({
    id: item.header.id, cwd: item.header.cwd, createdAt: new Date(item.header.createdAt).toISOString(), format: item.formatStatus, bytes: item.sizeBytes,
  })));
}

export async function doctor(supplied = {}) {
  const options = defaults(supplied);
  let installation;
  try { installation = await findRuntime(options.runtime); await loadRuntime(options.runtime); }
  catch (error) { return { ok: false, node: process.version, ...errorInfo(error), installation, paths: options }; }
  return { ok: true, node: process.version, dshVersion: installation.version, verifiedWith: TESTED_DSH_VERSION, runtime: installation.root,
    ...(installation.version === TESTED_DSH_VERSION ? {} : { warning: `dsh ${installation.version} 与本适配器验证过的 ${TESTED_DSH_VERSION} 不同；兼容性以 v4 会话格式为准。` }),
    claudeRoot: options.claudeRoot, claudeFound: await exists(options.claudeRoot), targetRoot: options.targetRoot,
    codebuddyRoot: options.codebuddyRoot, codebuddyFound: await exists(options.codebuddyRoot),
    agyRoot: options.agyRoot, agyFound: await exists(options.agyRoot),
    targetFound: await exists(options.targetRoot), dataDir: options.dataDir, appLogFound: await exists(options.appLog) };
}
