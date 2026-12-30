/**
 * apply_patch_remote 工具定义。
 * 语义对齐官方 apply_patch：支持新增、更新、删除与移动远程 UTF-8 文本文件，先全量解析与只读预检，预检任一失败则零写入；
 * 进入提交阶段后按序执行，遇错即停且不回滚。所有路径沿用「别名:路径」形式；新增与移动目标遵循仅新建约束。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { DiffCallView, DiffResultView, FileDiff, InferValue, ToolResult } from '@deepseek-ai/dsh-tools'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsErrorCode, FsInfo, FsTarget, FsTargetKey } from '@deepseek-ai/dsh-fs'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { applyHunks, parsePatch, PatchParseError } from '@deepseek-ai/dsh-fs-patch'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import type { RemoteFileSystem } from './remote-fs.ts'
import { computeHunkDiffs, diffsFromMeta, stoppedFromMeta } from './render.ts'

/** 规范化补丁输出 schema，与官方 apply_patch 同构。 */
export const patchOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    phase: { type: 'string', const: 'commit', required: true },
    cancelled: { type: 'boolean', required: true },
    operations: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          index: { type: 'integer', required: true },
          kind: { type: 'string', enum: ['add', 'update', 'delete', 'move'], required: true },
          path: { type: 'string', required: true },
          destination: { type: 'string' },
          patchLine: { type: 'integer', required: true },
          status: { type: 'string', enum: ['completed', 'failed', 'unknown', 'skipped'], required: true },
          code: { type: 'string' },
          message: { type: 'string' },
          hunkLine: { type: 'integer' },
          changes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                before: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                after: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
            },
          },
        },
      },
    },
    affectedPaths: { type: 'array', items: { type: 'string' }, required: true },
  },
} as const

/** 补丁提交阶段的规范化结果。 */
export type PatchToolValue = InferValue<typeof patchOutputSchema>

/** 补丁语法错误与符号链接源拒绝的稳定错误码。 */
export type PatchFailureCode = FsErrorCode | 'PATCH_SYNTAX' | 'PATCH_SYMLINK_SOURCE'

/** 补丁语法或符号链接拒绝抛出的结构化异常，继承 HarnessError 以保留框架 errorInfo 的 name 与 code。 */
export class PatchToolError extends HarnessError {}

interface PatchOperationRecord {
  index: number
  kind: 'add' | 'update' | 'delete' | 'move'
  path: string
  destination?: string
  patchLine: number
}

interface PatchFileChange {
  path: string
  before: string | null
  after: string | null
}

interface PatchFailure {
  code: PatchFailureCode
  message: string
  hunkLine?: number
}

interface PatchRefusal {
  operation: PatchOperationRecord
  failure: PatchFailure
}

type PatchOperationOutcome =
  | { status: 'completed'; operation: PatchOperationRecord; changes: PatchFileChange[] }
  | { status: 'failed'; operation: PatchOperationRecord; failure: PatchFailure; changes: PatchFileChange[] }
  | { status: 'unknown'; operation: PatchOperationRecord; failure: PatchFailure }
  | { status: 'skipped'; operation: PatchOperationRecord }

type PatchExecutionReport =
  | { phase: 'syntax'; failure: PatchFailure }
  | { phase: 'preflight'; refusals: [PatchRefusal, ...PatchRefusal[]] }
  | { phase: 'commit'; outcomes: PatchOperationOutcome[]; affectedPaths: string[]; cancelled: boolean }

type PlannedOperation = {
  record: PatchOperationRecord
  target: FsTarget
} & (
  | { kind: 'add'; content: string }
  | { kind: 'update'; hunks: readonly PatchHunk[] }
  | { kind: 'delete' }
  | { kind: 'move'; destination: FsTarget; hunks: readonly PatchHunk[] }
)

interface SimulatedFile {
  exists: boolean
  info: FsInfo | undefined
  content?: string
  touched: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rejection(code: PatchFailureCode, message: string): FsError | PatchToolError {
  return code === 'PATCH_SYNTAX' || code === 'PATCH_SYMLINK_SOURCE'
    ? new PatchToolError(message, code)
    : new FsError(message, code)
}

function refusalError(first: PatchRefusal, ...rest: PatchRefusal[]): FsError | PatchToolError {
  const refusals = [first, ...rest]
  const lines = refusals.map(({ operation, failure }) =>
    '- operation ' + (operation.index + 1) + ' (' + operation.kind + ' ' + operation.path + ', patch line ' + operation.patchLine + '): ' + failure.message)
  return rejection(first.failure.code, 'Patch rejected before any change (' + refusals.length + ' problems):\n' + lines.join('\n'))
}

function truncatePreview(text: string): string {
  const chars = Array.from(text)
  return chars.length > 80 ? chars.slice(0, 80).join('') + '…' : text
}

/** 解析补丁并把所有远程路径解析为稳定的 FsTarget。 */
async function planRemotePatch(
  fs: RemoteFileSystem,
  patch: string,
): Promise<{ operations: PlannedOperation[]; refusals: PatchRefusal[] }> {
  const parsed = parsePatch(patch)
  const targets = new Map<FsTargetKey, FsTarget>()
  const resolve = async (path: string): Promise<FsTarget> => {
    const target = await fs.resolve(path)
    const prior = targets.get(target.targetKey)
    if (prior !== undefined) return prior
    targets.set(target.targetKey, target)
    return target
  }
  const operations: PlannedOperation[] = []
  const refusals: PatchRefusal[] = []
  for (const [index, operation] of parsed.entries()) {
    const moveTo = operation.kind === 'update' ? operation.moveTo : undefined
    const record: PatchOperationRecord = {
      index,
      kind: moveTo === undefined ? operation.kind : 'move',
      path: operation.path,
      patchLine: operation.lineNumber,
      ...(moveTo === undefined ? {} : { destination: moveTo }),
    }
    try {
      const target = await resolve(operation.path)
      record.path = target.displayPath
      if (operation.kind === 'add') {
        operations.push({ record, target, kind: 'add', content: operation.content })
      } else if (operation.kind === 'delete') {
        operations.push({ record, target, kind: 'delete' })
      } else if (operation.moveTo === undefined) {
        operations.push({ record, target, kind: 'update', hunks: operation.hunks })
      } else {
        const destination = await resolve(operation.moveTo)
        record.destination = destination.displayPath
        operations.push({ record, target, kind: 'move', destination, hunks: operation.hunks })
      }
    } catch (error) {
      if (!(error instanceof FsError)) throw error
      refusals.push({ operation: record, failure: { code: error.code, message: errorMessage(error) } })
    }
  }
  return { operations, refusals }
}

/** 只读模拟全部操作，预检路径存在性、仅新建约束、指纹陈旧性与 hunk 匹配；不写入 observed。 */
async function preflightRemotePatch(
  fs: RemoteFileSystem,
  operations: readonly PlannedOperation[],
  signal: AbortSignal,
): Promise<PatchRefusal[]> {
  const states = new Map<FsTargetKey, SimulatedFile>()
  const refusals: PatchRefusal[] = []

  const stateOf = async (target: FsTarget): Promise<SimulatedFile> => {
    const known = states.get(target.targetKey)
    if (known !== undefined) return known
    const info = await fs.stat(target)
    const entry: SimulatedFile = { exists: info !== undefined, info, touched: false }
    states.set(target.targetKey, entry)
    return entry
  }

  const assertRegular = (state: SimulatedFile, target: FsTarget): void => {
    if (state.info !== undefined && state.info.type !== 'file') {
      throw new FsError('cannot modify "' + target.displayPath + '": not a regular file', 'FS_NOT_REGULAR_FILE')
    }
  }

  const assertCreateDestination = (state: SimulatedFile, target: FsTarget): void => {
    assertRegular(state, target)
    if (state.exists) {
      throw new FsError('目标已存在，远程补丁新增与移动目标只允许新建：' + target.displayPath, 'FS_NOT_OBSERVED')
    }
  }

  const readContent = async (state: SimulatedFile, target: FsTarget): Promise<string> => {
    if (state.content === undefined) {
      const raw = await fs.readTextUnobserved(target)
      if (raw.includes('\0')) throw new FsError('cannot patch "' + target.displayPath + '": binary file', 'FS_NOT_TEXT')
      if (!state.touched && fs.isStale(target, raw)) {
        throw new FsError('文件在读取后已被修改，请先重新读取再应用补丁：' + target.displayPath, 'FS_STALE_VERSION')
      }
      state.content = raw.replace(/\r\n/g, '\n')
    }
    return state.content
  }

  const publish = (target: FsTarget, content?: string): void => {
    states.set(target.targetKey, {
      exists: content !== undefined,
      info: undefined,
      touched: true,
      ...(content === undefined ? {} : { content }),
    })
  }

  for (const operation of operations) {
    if (signal.aborted) throw new FsError('cancelled', 'FS_ABORTED')
    try {
      if (operation.kind === 'move' && operation.target.targetKey === operation.destination.targetKey) {
        throw new FsError('cannot move "' + operation.target.displayPath + '" to itself', 'FS_SAME_TARGET')
      }
      const state = await stateOf(operation.target)
      if ((operation.kind === 'delete' || operation.kind === 'move') && !state.touched) {
        const info = await fs.lstat(operation.target)
        if (info?.type === 'symlink') {
          refusals.push({
            operation: operation.record,
            failure: {
              code: 'PATCH_SYMLINK_SOURCE',
              message: 'cannot ' + operation.kind + ' "' + operation.target.displayPath + '": path is a symbolic link — operate on its target path instead',
            },
          })
          continue
        }
      }
      if (operation.kind === 'add') {
        assertCreateDestination(state, operation.target)
        publish(operation.target, operation.content)
      } else if (operation.kind === 'delete') {
        if (!state.exists) throw new FsError('cannot delete "' + operation.target.displayPath + '": not found', 'FS_NOT_FOUND')
        assertRegular(state, operation.target)
        if (!state.touched) await readContent(state, operation.target)
        publish(operation.target)
      } else {
        if (!state.exists) {
          throw new FsError('cannot ' + (operation.kind === 'move' ? 'move' : 'edit') + ' "' + operation.target.displayPath + '": not found', 'FS_NOT_FOUND')
        }
        assertRegular(state, operation.target)
        if (operation.kind === 'move') {
          assertCreateDestination(await stateOf(operation.destination), operation.destination)
        }
        const before = await readContent(state, operation.target)
        const applied = applyHunks(before, operation.hunks)
        if (!applied.ok) {
          const preview = truncatePreview(applied.failure.pattern.slice(0, 1).join(''))
          refusals.push({
            operation: operation.record,
            failure: {
              code: 'FS_PATCH_MISMATCH',
              hunkLine: applied.failure.hunkLineNumber,
              message: 'cannot patch "' + operation.target.displayPath + '": hunk at patch line '
                + applied.failure.hunkLineNumber + ' (' + applied.failure.stage + ') does not match — ' + preview,
            },
          })
          continue
        }
        if (operation.kind === 'move') {
          publish(operation.destination, applied.after)
          publish(operation.target)
        } else {
          publish(operation.target, applied.after)
        }
      }
    } catch (error) {
      if (!(error instanceof FsError)) throw error
      refusals.push({ operation: operation.record, failure: { code: error.code, message: errorMessage(error) } })
    }
  }
  return refusals
}

interface BeforeTarget {
  target: FsTarget
  info: FsInfo | undefined
}

function mutationTargets(operation: PlannedOperation): FsTarget[] {
  return operation.kind === 'move' ? [operation.destination, operation.target] : [operation.target]
}

async function unchanged(fs: RemoteFileSystem, before: readonly BeforeTarget[]): Promise<boolean> {
  try {
    for (const entry of before) {
      const after = await fs.stat(entry.target)
      if (after?.version !== entry.info?.version) return false
    }
    return true
  } catch (error) {
    if (!(error instanceof FsError)) throw error
    return false
  }
}

/** 按序提交通过预检的操作，首个失败即停止且不回滚；写入已开始且无法确认目标未变时标为 unknown。 */
async function commitRemotePatch(
  fs: RemoteFileSystem,
  operations: readonly PlannedOperation[],
  signal: AbortSignal,
): Promise<PatchExecutionReport> {
  const outcomes: PatchOperationOutcome[] = operations.map((operation) => ({ status: 'skipped', operation: operation.record }))
  let cancelled = false
  for (const [index, operation] of operations.entries()) {
    if (signal.aborted) { cancelled = true; break }
    let started = false
    let before: BeforeTarget[] = []
    let outcome: PatchOperationOutcome
    try {
      before = await Promise.all(mutationTargets(operation).map(async (target) => ({ target, info: await fs.stat(target) })))
      if (operation.kind === 'add') {
        started = true
        const result = await fs.writeText(operation.target, operation.content, { kind: 'createIfAbsent' })
        outcome = {
          status: 'completed',
          operation: operation.record,
          changes: [{ path: operation.target.displayPath, before: result.before, after: result.after }],
        }
      } else if (operation.kind === 'update') {
        started = true
        const result = await fs.patchText(operation.target, operation.hunks)
        outcome = {
          status: 'completed',
          operation: operation.record,
          changes: [{ path: operation.target.displayPath, before: result.before, after: result.after }],
        }
      } else if (operation.kind === 'delete') {
        started = true
        const result = await fs.deleteFile(operation.target)
        outcome = {
          status: 'completed',
          operation: operation.record,
          changes: [{ path: operation.target.displayPath, before: result.before, after: null }],
        }
      } else {
        started = true
        const result = await fs.moveFile(operation.target, operation.destination, operation.hunks)
        const changes: PatchFileChange[] = [{
          path: operation.destination.displayPath,
          before: result.destination.before,
          after: result.destination.after,
        }]
        if (result.sourceDeleted) {
          outcome = {
            status: 'completed',
            operation: operation.record,
            changes: [...changes, { path: operation.target.displayPath, before: result.sourceBefore, after: null }],
          }
        } else {
          outcome = {
            status: 'failed',
            operation: operation.record,
            failure: { code: result.sourceFailure.code, message: result.sourceFailure.message },
            changes,
          }
        }
      }
    } catch (error) {
      if (!(error instanceof FsError)) throw error
      const message = errorMessage(error)
      const uncertain = started && (error.code === 'FS_ABORTED' || (error.code === 'FS_IO_ERROR' && !(await unchanged(fs, before))))
      outcome = uncertain
        ? { status: 'unknown', operation: operation.record, failure: { code: error.code, message: message + ' — re-read the affected files before retrying' } }
        : { status: 'failed', operation: operation.record, failure: { code: error.code, message }, changes: [] }
    }
    outcomes[index] = outcome
    if (outcome.status !== 'completed') { cancelled = signal.aborted; break }
  }
  const affectedPaths = [...new Set(outcomes.flatMap((outcome) => 'changes' in outcome ? outcome.changes.map((c) => c.path) : []))]
  return { phase: 'commit', outcomes, affectedPaths, cancelled }
}

/** 执行远程补丁：解析、预检、提交。 */
export async function executeRemotePatch(
  fs: RemoteFileSystem,
  patch: string,
  signal: AbortSignal,
): Promise<PatchExecutionReport> {
  if (signal.aborted) throw new FsError('cancelled', 'FS_ABORTED')
  let plan: { operations: PlannedOperation[]; refusals: PatchRefusal[] }
  try {
    plan = await planRemotePatch(fs, patch)
  } catch (error) {
    if (error instanceof PatchParseError) {
      return { phase: 'syntax', failure: { code: 'PATCH_SYNTAX', message: error.message } }
    }
    throw error
  }
  const preflightRefusals = await preflightRemotePatch(fs, plan.operations, signal)
  const refusals = [...plan.refusals, ...preflightRefusals]
  if (refusals.length > 0) {
    refusals.sort((left, right) => left.operation.index - right.operation.index)
    return { phase: 'preflight', refusals: refusals as [PatchRefusal, ...PatchRefusal[]] }
  }
  return commitRemotePatch(fs, plan.operations, signal)
}

/** 把执行报告转换为规范化输出值，零写入拒绝时抛出错误。 */
export function patchToolValue(report: PatchExecutionReport): PatchToolValue {
  if (report.phase === 'syntax') throw rejection(report.failure.code, report.failure.message)
  if (report.phase === 'preflight') throw refusalError(...report.refusals)
  const [first, ...rest] = report.outcomes
  if (first?.status === 'failed' && first.changes.length === 0 && rest.every((outcome) => outcome.status === 'skipped')) {
    throw refusalError(first)
  }
  return {
    phase: 'commit',
    cancelled: report.cancelled,
    affectedPaths: report.affectedPaths,
    operations: report.outcomes.map((outcome) => ({
      ...outcome.operation,
      status: outcome.status,
      ...('failure' in outcome ? outcome.failure : {}),
      ...('changes' in outcome ? { changes: outcome.changes } : {}),
    })),
  }
}

/** 判断补丁提交是否中途停止。 */
export function patchStopped(value: PatchToolValue): boolean {
  return value.cancelled || value.operations.some((operation) => operation.status !== 'completed')
}

function completedLines(operations: PatchToolValue['operations']): string[] {
  return ['add', 'update', 'delete'].flatMap((kind) => operations
    .filter((operation) => operation.status === 'completed' && (operation.kind === 'move' ? 'update' : operation.kind) === kind)
    .map((operation) => (kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M') + ' ' + (operation.destination ?? operation.path)))
}

/** 渲染模型可见的补丁结果摘要，格式与官方 apply_patch 一致。 */
export function renderPatch(value: PatchToolValue): string {
  if (!patchStopped(value)) {
    return value.operations.length === 0
      ? 'Success. No operations in patch.'
      : ['Success. Updated the following files:', ...completedLines(value.operations)].join('\n')
  }
  const completed = value.operations.filter((operation) => operation.status === 'completed').length
  const lines = ['Patch stopped after ' + completed + ' of ' + value.operations.length + ' operations.']
  if (completed > 0) lines.push('Completed:', ...completedLines(value.operations))
  for (const [status, title] of [['failed', 'Failed:'], ['unknown', 'Outcome unknown:'], ['skipped', 'Not executed:']] as const) {
    const ops = value.operations.filter((operation) => operation.status === status)
    if (ops.length === 0) continue
    lines.push(title)
    for (const operation of ops) {
      const label = '- operation ' + (operation.index + 1) + ' (' + operation.kind + ' ' + operation.path
      if (status === 'skipped') { lines.push(label + ')'); continue }
      const destination = operation.destination === undefined ? '' : ' -> ' + operation.destination
      lines.push(label + destination + ', patch line ' + operation.patchLine + '): ' + operation.message)
      if (status === 'failed' && operation.kind === 'move' && operation.changes?.length) {
        lines.push('  destination ' + operation.destination + ' was written; source ' + operation.path + ' remains')
      }
    }
  }
  return lines.join('\n')
}

/** 由提交结果派生回放元数据，供内置卡片与 dsh-edit-diff 使用。 */
export function patchPresentationMeta(value: PatchToolValue): {
  diffs: { path: string; oldText: string | null; newText: string }[]
  stopped: boolean
} {
  const diffs = value.operations.flatMap((operation) => {
    if (operation.status !== 'completed' && operation.status !== 'failed') return []
    return (operation.changes ?? []).flatMap(({ path, before, after }): FileDiff[] => {
      if (before === null) return []
      if (after === null) return [{ path, oldText: before, newText: '' }]
      return computeHunkDiffs(path, before, after)
    })
  })
  return { diffs: diffs.map(({ path, oldText, newText }) => ({ path, oldText, newText })), stopped: patchStopped(value) }
}

/** 预览未执行的补丁调用，供无 dsh-edit-diff 时的原生卡片回退。 */
export function presentPatchCall(patch: string): DiffCallView | undefined {
  let operations
  try { operations = parsePatch(patch) } catch (error) {
    if (!(error instanceof PatchParseError)) throw error
    return undefined
  }
  const diffs = operations.flatMap((operation): FileDiff[] => {
    const path = operation.path
    if (operation.kind === 'add') return [{ path, oldText: null, newText: operation.content }]
    if (operation.kind === 'delete') return []
    return [{
      path,
      oldText: operation.hunks.flatMap((hunk) => hunk.oldLines).join('\n') || null,
      newText: operation.hunks.flatMap((hunk) => hunk.newLines).join('\n'),
    }]
  })
  const paths = new Set(operations.flatMap((operation) =>
    operation.kind === 'update' && operation.moveTo !== undefined ? [operation.path, operation.moveTo] : [operation.path]))
  return {
    card: 'diff',
    title: 'Apply patch (' + paths.size + ' ' + (paths.size === 1 ? 'file' : 'files') + ')',
    diffs,
    locations: [...paths].map((path) => ({ path })),
  }
}

/** 渲染已落盘的补丁结果元数据。 */
export function presentPatchResult(result: ToolResult): DiffResultView | undefined {
  if (result.isError) return undefined
  const diffs = diffsFromMeta(result.meta)
  if (diffs === undefined) return undefined
  return { card: 'diff', title: stoppedFromMeta(result.meta) ? 'Apply patch (stopped)' : 'Apply patch', diffs }
}

/** 创建 apply_patch_remote 工具定义。 */
export function createApplyPatchRemoteTool(fs: RemoteFileSystem): ReturnType<typeof defineTool> {
  return defineTool({
    name: 'apply_patch_remote',
    description: 'Create, update, delete, or move UTF-8 text files on remote hosts over ssh with one patch; '
      + 'prefer it over multiple edit_remote calls when a change spans several files or separated regions.',
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Patch text: start with *** Begin Patch and end with *** End Patch. '
          + 'Use *** Add File: alias:path with + lines (target must not already exist); '
          + '*** Update File: alias:path, optionally followed by *** Move to: alias:path, '
          + 'with @@ or @@ context and space-prefixed context, + added, or - removed lines; '
          + '*** End of File anchors the last hunk to the file end. Use *** Delete File: alias:path to delete. '
          + 'Every path must use alias:path form, e.g. wsl:~/x.md or winbox:D:/work/test.txt.',
      },
    },
    output: {
      schema: patchOutputSchema,
      render: (_args, value) => [{ type: 'text', text: renderPatch(value) }],
      presentationMeta: (_args, value) => patchPresentationMeta(value),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const a = args as { input: string }
      return patchToolValue(await executeRemotePatch(fs, a.input, exec.signal))
    },
    presentCall: (args) => presentPatchCall((args as { input: string }).input),
    presentResult: (_args, result) => presentPatchResult(result),
  })
}
