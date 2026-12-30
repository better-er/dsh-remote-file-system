/**
 * RemoteFileSystem — 远程文件后端层。
 *
 * 刻意不继承 @deepseek-ai/dsh-fs 的 FileSystem 与 cordis Service。
 * FileSystem 是 Service 子类，构造即注册为 ctx.fs，继承会污染会话级 ctx.fs，实测见 DESIGN §9.2。
 * 这里只借用 dsh-fs 的类型词表与 FsError，方法面同构 FileSystem，仅实现远程读写用到的子集。
 *
 * 实现走 ssh：host 进程内对同一 targetKey 加 per-target 锁，串行本 agent 读改写；远端发布用「同目录临时文件 + mv」近似原子，createIfAbsent 用 no-clobber 近似。
 * 原子性只保证 host 进程内与单条 ssh 命令内，跨连接与跨主机并发覆盖为已接受局限，见 DESIGN §7。
 */

import {
  FsError,
  FsTargetKey,
  FsVersion,
} from '@deepseek-ai/dsh-fs'
import type {
  FsEditRequest,
  FsEditOutcome,
  FsErrorCode,
  FsInfo,
  FsTarget,
  FsVersion as FsVersionType,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks } from '@deepseek-ai/dsh-fs-patch'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { createHash } from 'node:crypto'
import { b64, DEFAULT_TIMEOUT_MS, isSshTimeout, PATH_PROLOGUE, DIE_HELPER, B64_HELPER, STDIN_READ_PLACEHOLDER, sshOutcome } from './protocol.ts'

/** 每 targetKey 串行队列，维护每个 key 的尾 Promise。 */
const TAILS = new Map<string, Promise<unknown>>()
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = TAILS.get(key) ?? Promise.resolve()
  const run = prev.then(() => fn())
  TAILS.set(key, run.catch(() => {}))
  return run
}

/** 按字典序依次获取多个 targetKey 锁，避免 move 等双目标操作死锁。 */
async function withLocks<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  const unique = [...new Set(keys)].sort()
  const step = (index: number): Promise<T> => {
    const key = unique[index]
    if (key === undefined) return fn()
    return withLock(key, () => step(index + 1))
  }
  return step(0)
}

/** 远端 deleteFile 的返回：携带删除前的文本以供 diff 卡片回放。 */
export interface RemoteDeleteOutcome {
  before: string
}

/** 远端 moveFile 的返回：目标已写但删除源失败时保留部分结果。 */
export type RemoteMoveOutcome =
  | { destination: FsWriteOutcome; sourceBefore: string; sourceDeleted: true }
  | {
    destination: FsWriteOutcome
    sourceBefore: string
    sourceDeleted: false
    sourceFailure: { code: FsErrorCode; message: string }
  }

/** lstat 返回的远端条目类型，区分符号链接与其他非普通文件。 */
export interface RemotePathInfo {
  type: 'file' | 'directory' | 'symlink' | 'other'
}

const ALIAS_RE = /^[A-Za-z0-9._-]+$/

/** 生成 Windows 分支的公共前导：解码路径、展开 ~/、统一错误输出。 */
function winPrologue(rawPath: string): string {
  return [
    "$ErrorActionPreference='Stop'",
    'function Die($c,$m){ [Console]::Error.WriteLine("__ERR__"+$c+"__"+$m); exit 1 }',
    'function Decode($s){ [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }',
    "$P = Decode('" + b64(rawPath) + "')",
    "if ($P.StartsWith('~/')) { $P = Join-Path $env:USERPROFILE $P.Substring(2) }",
  ].join('\n')
}

/** 解析「别名:路径」。路径须绝对或 ~/ 开头，裸相对路径拒绝。 */
export function splitAliasPath(filePath: string): { alias: string; rawPath: string } {
  const idx = filePath.indexOf(':')
  if (idx <= 0) throw new FsError('file_path 须为「别名:路径」形式，缺少别名前缀：' + filePath, 'FS_IO_ERROR')
  const alias = filePath.slice(0, idx)
  const rawPath = filePath.slice(idx + 1)
  if (!ALIAS_RE.test(alias)) throw new FsError('非法的别名前缀：' + alias, 'FS_IO_ERROR')
  const winAbs = /^[A-Za-z]:[\\/]/.test(rawPath)
  if (!(rawPath.startsWith('/') || rawPath.startsWith('~/') || winAbs)) {
    throw new FsError('远程路径只接受绝对路径、~/ 或盘符开头，收到相对路径：' + rawPath, 'FS_IO_ERROR')
  }
  return { alias, rawPath }
}

/**
 * RemoteFileSystem 后端。普通类，不继承 FileSystem 与 cordis Service，不注册服务。
 */
export class RemoteFileSystem {
  /** 单次读取字节上限，超限拒绝且不做流式，见 DESIGN §7 资源上限。 */
  readonly readMaxBytes = 50 * 1024 * 1024

  /** 单条 ssh 命令的总超时，所有读写共用。 */
  private readonly timeoutMs: number

  /** 超时后内容核对的超时。核对是判定成败的最后一步，不跟随调小的总超时。 */
  private readonly verifyTimeoutMs: number

  /** 读过的内容指纹，供 editText 判断「读到之后又被改过」。只在 host 进程内有效。 */
  private readonly observed = new Map<string, string>()

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.verifyTimeoutMs = Math.max(this.timeoutMs, 30_000)
  }

  private fingerprint(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
  }

  /**
   * 超时后核对远端内容是否已经等于本次写入的文本。
   * 用远端 sha256 而非拉回全文，避免为大文件再付一次传输代价。
   * @param target - 目标文件。
   * @param content - 本次应当写入的文本。
   * @returns 远端当前内容的 sha256 是否与 content 一致。
   */
  private async remoteContentEquals(target: FsTarget, content: string): Promise<boolean> {
    const { alias, rawPath } = splitAliasPath(target.displayPath)
    const env = { RM_PATH: b64(rawPath) }
    const action = [
      PATH_PROLOGUE,
      DIE_HELPER,
      'if [ ! -f "$P" ]; then die FS_NOT_FOUND 文件不存在; exit 0; fi',
      'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$P" | cut -d" " -f1; else openssl dgst -sha256 -r "$P" | cut -d" " -f1; fi',
    ].join('\n')
    const winScript = [
      winPrologue(rawPath),
      "if (-not (Test-Path -LiteralPath $P)) { Die 'FS_NOT_FOUND' '文件不存在'; exit 0 }",
      '(Get-FileHash -LiteralPath $P -Algorithm SHA256).Hash.ToLower()',
    ].join('\n')
    const out = await sshOutcome(alias, env, action, { timeoutMs: this.verifyTimeoutMs }, { script: winScript })
    return out.stdout.trim().toLowerCase() === this.fingerprint(content)
  }

  /** 解析「别名:路径」为稳定 FsTarget。targetKey 含 alias 与 rawPath，displayPath 即原名。 */
  async resolve(path: string): Promise<FsTarget> {
    const { alias, rawPath } = splitAliasPath(path)
    const displayPath = alias + ':' + rawPath
    return { targetKey: FsTargetKey(alias + '::' + rawPath), displayPath }
  }

  /** FileSystem 同形占位：无进程内路径，返回 displayPath。 */
  processPath(target: FsTarget): string { return target.displayPath }

  /** stat：类型 + size + 版本依据，缺失返回 undefined。版本只作 host 进程内陈旧排序。 */
  async stat(target: FsTarget): Promise<FsInfo | undefined> {
    return withLock(target.targetKey, () => this.statLocked(target))
  }

  /** lstat：不跟随符号链接检查远端条目类型，缺失返回 undefined。 */
  async lstat(target: FsTarget): Promise<RemotePathInfo | undefined> {
    return withLock(target.targetKey, async () => {
      const info = await this.probeLocked(target)
      if (info === undefined) return undefined
      return { type: info.type }
    })
  }

  private async statLocked(target: FsTarget): Promise<FsInfo | undefined> {
    const info = await this.probeLocked(target)
    if (info === undefined) return undefined
    if (info.type !== 'file') {
      return info.type === 'directory'
        ? { version: FsVersion('dir:' + Date.now()), type: 'directory' }
        : { version: FsVersion('other:' + Date.now()), type: 'other' }
    }
    return {
      version: FsVersion('m:' + info.mtime + (info.size !== undefined ? ':' + info.size : '')),
      type: 'file',
      ...(info.size !== undefined ? { size: info.size } : {}),
    }
  }

  private async probeLocked(
    target: FsTarget,
  ): Promise<{ type: 'file'; size?: number; mtime: string } | { type: 'directory' | 'symlink' | 'other' } | undefined> {
    const { alias, rawPath } = splitAliasPath(target.displayPath)
    const env = { RM_PATH: b64(rawPath) }
    // 存在与否与类型判定在远端一次完成，把结果打进 stdout，失败则 die
    const action = [
      PATH_PROLOGUE,
      DIE_HELPER,
      'if [ ! -e "$P" ] && [ ! -L "$P" ]; then echo ABSENT; exit 0; fi',
      'if [ -L "$P" ]; then echo SYMLINK; exit 0; fi',
      'if [ -d "$P" ]; then echo DIR; exit 0; fi',
      'if [ ! -f "$P" ]; then echo OTHER; exit 0; fi',
      'SIZE=$(wc -c < "$P" 2>/dev/null | tr -d " ")',
      'MT=$(stat -c %Y "$P" 2>/dev/null || echo 0)',
      'echo "FILE:$SIZE:$MT"',
    ].join('\n')
    const winScript = [
      winPrologue(rawPath),
      'try {',
      '  $i = Get-Item -LiteralPath $P -Force -ErrorAction Stop',
      "  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { 'SYMLINK' }",
      "  elseif ($i.PSIsContainer) { 'DIR' }",
      "  elseif ($i -is [IO.FileInfo]) { 'FILE:' + $i.Length + ':' + ([DateTimeOffset]$i.LastWriteTimeUtc).ToUnixTimeSeconds() }",
      "  else { 'OTHER' }",
      "} catch { 'ABSENT' }",
    ].join('\n')
    const out = await sshOutcome(alias, env, action, { timeoutMs: this.timeoutMs }, { script: winScript })
    const s = out.stdout.trim()
    if (s === 'ABSENT') return undefined
    if (s === 'SYMLINK') return { type: 'symlink' }
    if (s === 'DIR') return { type: 'directory' }
    if (s === 'OTHER') return { type: 'other' }
    const m = /^FILE:(\d*):(\d*)$/.exec(s)
    const size = m && m[1] !== '' ? Number(m[1]) : undefined
    const mtime = m && m[2] !== '' ? m[2] : '0'
    return { type: 'file', ...(size !== undefined ? { size } : {}), mtime }
  }

  /** 读整文件 utf8。缺失归 FS_NOT_FOUND，非普通归 FS_NOT_REGULAR_FILE，超限归 FS_TOO_LARGE。 */
  async readText(target: FsTarget): Promise<string> {
    return withLock(target.targetKey, async () => {
      const text = await this.readTextLocked(target)
      this.observed.set(target.targetKey, this.fingerprint(text))
      return text
    })
  }

  /** 只读读取整文件 utf8，不写入 observed 指纹；供补丁预检使用。 */
  async readTextUnobserved(target: FsTarget): Promise<string> {
    return withLock(target.targetKey, () => this.readTextLocked(target))
  }

  /** 检查目标是否曾被读取且当前文本与上次观测指纹不一致。 */
  isStale(target: FsTarget, text: string): boolean {
    const seen = this.observed.get(target.targetKey)
    return seen !== undefined && seen !== this.fingerprint(text)
  }

  private async readTextLocked(target: FsTarget): Promise<string> {
    const { alias, rawPath } = splitAliasPath(target.displayPath)
    const env = { RM_PATH: b64(rawPath), RM_MAX: String(this.readMaxBytes) }
    const action = [
      PATH_PROLOGUE,
      DIE_HELPER,
      'if [ ! -e "$P" ] && [ ! -L "$P" ]; then die FS_NOT_FOUND 文件不存在; exit 0; fi',
      'if [ -d "$P" ]; then die FS_NOT_REGULAR_FILE 目标是一个目录; exit 0; fi',
      'if [ ! -f "$P" ]; then die FS_NOT_REGULAR_FILE 目标不是普通文件; exit 0; fi',
      'if [ ! -r "$P" ]; then die FS_PERMISSION_DENIED 没有读取权限; exit 0; fi',
      'SIZE=$(wc -c < "$P" 2>/dev/null | tr -d " ")',
      'if [ -n "$SIZE" ] && [ "$SIZE" -gt "$RM_MAX" ] 2>/dev/null; then die FS_TOO_LARGE 文件超过单次读取上限，不做流式; exit 0; fi',
      'base64 -w0 < "$P" 2>/dev/null || die FS_IO_ERROR 读取内容失败',
    ].join('\n')
    const winScript = [
      winPrologue(rawPath),
      "if (-not (Test-Path -LiteralPath $P)) { Die 'FS_NOT_FOUND' '文件不存在'; exit 0 }",
      "if (Test-Path -LiteralPath $P -PathType Container) { Die 'FS_NOT_REGULAR_FILE' '目标是目录'; exit 0 }",
      'try {',
      '  $b = [IO.File]::ReadAllBytes($P)',
      '} catch [System.UnauthorizedAccessException] {',
      "  Die 'FS_PERMISSION_DENIED' '没有权限'; exit 0",
      '} catch {',
      "  Die 'FS_IO_ERROR' $_.Exception.Message; exit 0",
      '}',
      'if ($b.Length -gt ' + this.readMaxBytes + ") { Die 'FS_TOO_LARGE' '文件超过单次读取上限'; exit 0 }",
      '[Convert]::ToBase64String($b)',
    ].join('\n')
    const out = await sshOutcome(alias, env, action, { timeoutMs: this.timeoutMs }, { script: winScript })
    const raw = Buffer.from(out.stdout.replace(/\s+$/u, ''), 'base64')
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(raw)
    } catch {
      throw new FsError('目标不是有效的 UTF-8 文本', 'FS_NOT_TEXT')
    }
  }

  /** readBytes：raw 读取，文本只读，返回 utf8 字节。 */
  async readBytes(target: FsTarget, maxBytes: number): Promise<Uint8Array> {
    const text = await this.readText(target)
    const buf = Buffer.from(text, 'utf8')
    if (buf.byteLength > maxBytes) throw new FsError('超出字节上限', 'FS_TOO_LARGE')
    return buf
  }

  /**
   * 全文件写，恒用 createIfAbsent，只新建。目标已存在即 FS_NOT_OBSERVED，绝无覆写。
   * 只接受 createIfAbsent 意图，其他拒绝。
   */
  async writeText(target: FsTarget, content: string, expected?: FsWriteIntent): Promise<FsWriteOutcome> {
    return withLock(target.targetKey, () => this.writeTextLocked(target, content, expected))
  }

  private async writeTextLocked(target: FsTarget, content: string, expected?: FsWriteIntent): Promise<FsWriteOutcome> {
    const { alias, rawPath } = splitAliasPath(target.displayPath)
    if (expected !== undefined && expected.kind !== 'createIfAbsent') {
      throw new FsError('write_remote 只允许新建，仅支持 createIfAbsent 意图', 'FS_NOT_OBSERVED')
    }
    const env = { RM_PATH: b64(rawPath) }
    const data = b64(content)
    const action = [
      PATH_PROLOGUE,
      DIE_HELPER,
      'D=$(dirname "$P")',
      'if [ ! -d "$D" ]; then die FS_NOT_FOUND 目标目录不存在; exit 0; fi',
      'if [ ! -w "$D" ]; then die FS_PERMISSION_DENIED 目标目录不可写; exit 0; fi',
      'TMP=$(mktemp "$P.XXXXXXXX.tmp" 2>/dev/null)',
      'if [ -z "$TMP" ]; then die FS_IO_ERROR 无法创建临时文件; exit 0; fi',
      `printf %s '${data}' | base64 -d > "$TMP" 2>/dev/null || { rm -f "$TMP"; die FS_IO_ERROR 写入临时文件失败; exit 0; }`,
      'if [ -e "$P" ] || [ -L "$P" ]; then rm -f "$TMP"; die FS_NOT_OBSERVED 文件已存在，write_remote 只允许新建; exit 0; fi',
      'mv -f "$TMP" "$P" 2>/dev/null || { rm -f "$TMP"; die FS_IO_ERROR mv 发布失败; exit 0; }',
      'echo OK',
    ].join('\n')
    const winScript = [
      winPrologue(rawPath),
      STDIN_READ_PLACEHOLDER,
      '$data = [Convert]::FromBase64String($in.Trim())',
      "if (Test-Path -LiteralPath $P) { Die 'FS_NOT_OBSERVED' '文件已存在，write_remote 只允许新建'; exit 0 }",
      '$dir = [IO.Path]::GetDirectoryName($P)',
      "if (-not $dir) { $dir = '.' }",
      "if (-not (Test-Path -LiteralPath $dir)) { Die 'FS_NOT_FOUND' '目标目录不存在'; exit 0 }",
      '$tmp = Join-Path $dir ([IO.Path]::GetRandomFileName())',
      'try {',
      '  [IO.File]::WriteAllBytes($tmp, $data)',
      '} catch [System.UnauthorizedAccessException] {',
      "  Die 'FS_PERMISSION_DENIED' '没有权限'; exit 0",
      '} catch {',
      "  Die 'FS_IO_ERROR' $_.Exception.Message; exit 0",
      '}',
      'try {',
      "  if (Test-Path -LiteralPath $P) { throw 'exists' }",
      '  Move-Item -LiteralPath $tmp -Destination $P -ErrorAction Stop',
      '} catch {',
      '  Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue',
      "  Die 'FS_NOT_OBSERVED' '文件已存在，write_remote 只允许新建'; exit 0",
      '}',
      "'OK'",
    ].join('\n')
    try {
      await sshOutcome(alias, env, action, { timeoutMs: this.timeoutMs }, { script: winScript, input: data })
    } catch (error) {
      // 超时不等于失败：远端可能已经 mv 完成，只是回执没回来。核对内容后按成功返回，不符再抛原超时。
      if (!isSshTimeout(error)) throw error
      if (!(await this.confirmAfterTimeout(target, content, error))) throw error
    }
    this.observed.set(target.targetKey, this.fingerprint(content))
    return { operation: 'create', version: FsVersion('w:' + Date.now()), before: null, after: content }
  }

  /** 编辑后写回，整块替换。 */
  private async writeReplaced(target: FsTarget, content: string): Promise<string> {
    const { alias, rawPath } = splitAliasPath(target.displayPath)
    const env = { RM_PATH: b64(rawPath) }
    const data = b64(content)
    const action = [
      PATH_PROLOGUE,
      DIE_HELPER,
      'D=$(dirname "$P")',
      'if [ ! -d "$D" ]; then die FS_NOT_FOUND 目标目录不存在; exit 0; fi',
      'TMP=$(mktemp "$P.XXXXXXXX.tmp" 2>/dev/null)',
      'if [ -z "$TMP" ]; then die FS_IO_ERROR 无法创建临时文件; exit 0; fi',
      `printf %s '${data}' | base64 -d > "$TMP" 2>/dev/null || { rm -f "$TMP"; die FS_IO_ERROR 写入临时文件失败; exit 0; }`,
      'if [ ! -e "$P" ]; then rm -f "$TMP"; die FS_NOT_FOUND 文件已不存在; exit 0; fi',
      'if [ ! -w "$P" ]; then rm -f "$TMP"; die FS_PERMISSION_DENIED 文件不可写; exit 0; fi',
      'mv -f "$TMP" "$P" 2>/dev/null || { rm -f "$TMP"; die FS_IO_ERROR mv 替换失败; exit 0; }',
      'echo OK',
    ].join('\n')
    const winScript = [
      winPrologue(rawPath),
      STDIN_READ_PLACEHOLDER,
      '$data = [Convert]::FromBase64String($in.Trim())',
      '$dir = [IO.Path]::GetDirectoryName($P)',
      "if (-not $dir) { $dir = '.' }",
      "if (-not (Test-Path -LiteralPath $dir)) { Die 'FS_NOT_FOUND' '目标目录不存在'; exit 0 }",
      '$tmp = Join-Path $dir ([IO.Path]::GetRandomFileName())',
      'try {',
      '  [IO.File]::WriteAllBytes($tmp, $data)',
      '} catch [System.UnauthorizedAccessException] {',
      "  Die 'FS_PERMISSION_DENIED' '没有权限'; exit 0",
      '} catch {',
      "  Die 'FS_IO_ERROR' $_.Exception.Message; exit 0",
      '}',
      "if (-not (Test-Path -LiteralPath $P)) { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue; Die 'FS_NOT_FOUND' '文件已不存在'; exit 0 }",
      'try { Move-Item -LiteralPath $tmp -Destination $P -Force -ErrorAction Stop } catch { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue; Die \'FS_IO_ERROR\' \'替换失败\'; exit 0 }',
      "'OK'",
    ].join('\n')
    try {
      await sshOutcome(alias, env, action, { timeoutMs: this.timeoutMs }, { script: winScript, input: data })
    } catch (error) {
      // 同 writeTextLocked：超时后远端可能已替换完成，按内容核对决定成败。
      if (!isSshTimeout(error)) throw error
      if (!(await this.confirmAfterTimeout(target, content, error))) throw error
    }
    return content
  }

  /**
   * 超时后的内容核对。核对本身失败时抛出带两条原因的 FsError，不静默降级。
   * @param target - 目标文件。
   * @param content - 应当写入的文本。
   * @param timeout - 原始超时错误，作为 cause 保留。
   * @returns 远端内容是否已等于 content。
   */
  private async confirmAfterTimeout(target: FsTarget, content: string, timeout: unknown): Promise<boolean> {
    try {
      return await this.remoteContentEquals(target, content)
    } catch (verifyError) {
      const detail = verifyError instanceof Error ? verifyError.message : String(verifyError)
      throw new FsError('远程执行超时，且无法核对远端内容：' + detail, 'FS_IO_ERROR', { cause: timeout })
    }
  }

  /**
   * 字面编辑：读原文 → host 内唯一匹配或全替换 → 写回。匹配类错误走原生词表，即 FS_AMBIGUOUS_EDIT 与 FS_EDIT_NOT_FOUND；远端失败归远程失败类。
   * 整块读改写，保留远端换行。
   */
  async editText(
    target: FsTarget,
    edit: FsEditRequest,
    _expected?: { version: FsVersionType } | undefined,
  ): Promise<FsEditOutcome> {
    return withLock(target.targetKey, async () => {
      const { alias, rawPath } = splitAliasPath(target.displayPath)
      // 先读原文，锁内读改写临界区，缺失即 FS_NOT_FOUND
      const readTarget: FsTarget = { targetKey: target.targetKey, displayPath: alias + ':' + rawPath }
      const before = await this.readTextLocked(readTarget)
      const seen = this.observed.get(target.targetKey)
      if (seen !== undefined && seen !== this.fingerprint(before)) {
        throw new FsError('文件在读取后已被修改，请先重新读取再编辑', 'FS_STALE_VERSION')
      }
      const matches = this.countMatches(before, edit.oldString)
      if (matches === 0) throw new FsError('old_string 未命中任何匹配', 'FS_EDIT_NOT_FOUND')
      if (!edit.replaceAll && matches > 1) {
        throw new FsError('old_string 出现 ' + matches + ' 次，需更精确或设 replace_all', 'FS_AMBIGUOUS_EDIT')
      }
      const after = edit.replaceAll
        ? before.split(edit.oldString).join(edit.newString)
        : before.replace(edit.oldString, edit.newString)
      await this.writeReplaced(readTarget, after)
      this.observed.set(target.targetKey, this.fingerprint(after))
      return { version: FsVersion('e:' + Date.now()), before, after }
    })
  }

  private countMatches(text: string, oldString: string): number {
    if (oldString === '') return 0
    let count = 0
    let idx = text.indexOf(oldString)
    while (idx !== -1) { count++; idx = text.indexOf(oldString, idx + oldString.length) }
    return count
  }

  /** 删除远端普通文件，拒绝目录与符号链接；超时后核对是否已不存在。 */
  private async removeFileLocked(target: FsTarget): Promise<void> {
    const { alias, rawPath } = splitAliasPath(target.displayPath)
    const env = { RM_PATH: b64(rawPath) }
    const action = [
      PATH_PROLOGUE,
      DIE_HELPER,
      'if [ ! -e "$P" ] && [ ! -L "$P" ]; then die FS_NOT_FOUND 文件不存在; exit 0; fi',
      'if [ -L "$P" ] || [ -d "$P" ] || [ ! -f "$P" ]; then die FS_NOT_REGULAR_FILE 目标不是普通文件; exit 0; fi',
      'rm -- "$P" 2>/dev/null || die FS_IO_ERROR 删除文件失败',
      'echo OK',
    ].join('\n')
    const winScript = [
      winPrologue(rawPath),
      "if (-not (Test-Path -LiteralPath $P)) { Die 'FS_NOT_FOUND' '文件不存在'; exit 0 }",
      '$i = Get-Item -LiteralPath $P -Force -ErrorAction Stop',
      "if ($i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Die 'FS_NOT_REGULAR_FILE' '目标不是普通文件'; exit 0 }",
      'try {',
      '  Remove-Item -LiteralPath $P -Force -ErrorAction Stop',
      '} catch [System.UnauthorizedAccessException] {',
      "  Die 'FS_PERMISSION_DENIED' '没有权限'; exit 0",
      '} catch {',
      "  Die 'FS_IO_ERROR' $_.Exception.Message; exit 0",
      '}',
      "'OK'",
    ].join('\n')
    try {
      await sshOutcome(alias, env, action, { timeoutMs: this.timeoutMs }, { script: winScript })
    } catch (error) {
      if (!isSshTimeout(error)) throw error
      const after = await this.probeLocked(target)
      if (after !== undefined) throw error
    }
  }

  /** 按 hunk 补丁更新远端文本文件：读原文、核对指纹、套用 hunk、写回。 */
  async patchText(target: FsTarget, hunks: readonly PatchHunk[]): Promise<FsEditOutcome> {
    return withLock(target.targetKey, async () => {
      const beforeRaw = await this.readTextLocked(target)
      if (beforeRaw.includes('\0')) {
        throw new FsError('目标包含 NUL 字节，不是纯文本文件：' + target.displayPath, 'FS_NOT_TEXT')
      }
      if (this.isStale(target, beforeRaw)) {
        throw new FsError('文件在读取后已被修改，请先重新读取再应用补丁', 'FS_STALE_VERSION')
      }
      const before = beforeRaw.replace(/\r\n/g, '\n')
      const applied = applyHunks(before, hunks)
      if (!applied.ok) {
        const first = applied.failure.pattern.slice(0, 1).join('')
        const chars = Array.from(first)
        const preview = chars.length > 80 ? chars.slice(0, 80).join('') + '…' : first
        throw new FsError(
          'cannot patch "' + target.displayPath + '": hunk at patch line ' + applied.failure.hunkLineNumber
            + ' ' + applied.failure.stage + ' does not match — ' + preview,
          'FS_PATCH_MISMATCH',
        )
      }
      await this.writeReplaced(target, applied.after)
      this.observed.set(target.targetKey, this.fingerprint(applied.after))
      return { version: FsVersion('p:' + Date.now()), before, after: applied.after }
    })
  }

  /** 删除远端文本文件并返回删除前内容，供补丁卡片回放。 */
  async deleteFile(target: FsTarget): Promise<RemoteDeleteOutcome> {
    return withLock(target.targetKey, async () => {
      const info = await this.probeLocked(target)
      if (info === undefined) throw new FsError('文件不存在：' + target.displayPath, 'FS_NOT_FOUND')
      if (info.type !== 'file') throw new FsError('目标不是普通文件：' + target.displayPath, 'FS_NOT_REGULAR_FILE')
      const beforeRaw = await this.readTextLocked(target)
      if (this.isStale(target, beforeRaw)) {
        throw new FsError('文件在读取后已被修改，请先重新读取再删除', 'FS_STALE_VERSION')
      }
      await this.removeFileLocked(target)
      this.observed.delete(target.targetKey)
      return { before: beforeRaw.replace(/\r\n/g, '\n') }
    })
  }

  /** 应用 hunk 并移动到新目标；目标遵循仅新建语义，写完目标后再删源文件。 */
  async moveFile(source: FsTarget, destination: FsTarget, hunks: readonly PatchHunk[]): Promise<RemoteMoveOutcome> {
    if (source.targetKey === destination.targetKey) {
      throw new FsError('cannot move "' + source.displayPath + '" to itself', 'FS_SAME_TARGET')
    }
    return withLocks([source.targetKey, destination.targetKey], async () => {
      const beforeRaw = await this.readTextLocked(source)
      if (beforeRaw.includes('\0')) {
        throw new FsError('目标包含 NUL 字节，不是纯文本文件：' + source.displayPath, 'FS_NOT_TEXT')
      }
      if (this.isStale(source, beforeRaw)) {
        throw new FsError('文件在读取后已被修改，请先重新读取再移动', 'FS_STALE_VERSION')
      }
      const before = beforeRaw.replace(/\r\n/g, '\n')
      const applied = applyHunks(before, hunks)
      if (!applied.ok) {
        const first = applied.failure.pattern.slice(0, 1).join('')
        const chars = Array.from(first)
        const preview = chars.length > 80 ? chars.slice(0, 80).join('') + '…' : first
        throw new FsError(
          'cannot patch "' + source.displayPath + '": hunk at patch line ' + applied.failure.hunkLineNumber
            + ' ' + applied.failure.stage + ' does not match — ' + preview,
          'FS_PATCH_MISMATCH',
        )
      }
      const destOutcome = await this.writeTextLocked(destination, applied.after, { kind: 'createIfAbsent' })
      try {
        await this.removeFileLocked(source)
        this.observed.delete(source.targetKey)
        return { destination: destOutcome, sourceBefore: before, sourceDeleted: true }
      } catch (error) {
        if (!(error instanceof FsError)) throw error
        const message = error instanceof Error ? error.message : String(error)
        return {
          destination: destOutcome,
          sourceBefore: before,
          sourceDeleted: false,
          sourceFailure: { code: error.code, message },
        }
      }
    })
  }
}
