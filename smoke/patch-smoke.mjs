/**
 * apply_patch_remote 回归冒烟：内存桩驱动真实 src/apply-patch.ts，无需 ssh 与完整宿主依赖。
 * 覆盖：
 * 1. 语法错误与符号链接拒绝抛出 HarnessError 子类并保留 PATCH_SYNTAX / PATCH_SYMLINK_SOURCE；
 * 2. 预检失败零写入；
 * 3. 多文件 add / update / move / delete 提交、renderPatch、patchPresentationMeta 与 presentPatchCall；
 * 4. 写入已开始后遇 FS_IO_ERROR 时的 unknown 与 failed 区分。
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: 'data:text/javascript,export const defineTool = (x) => x', shortCircuit: true }
    }
    if (specifier === '@deepseek-ai/dsh-llm') {
      return {
        url: 'data:text/javascript,export class HarnessError extends Error { constructor(m, c) { super(m); this.name = new.target.name; this.code = c } }',
        shortCircuit: true,
      }
    }
    if (specifier === '@deepseek-ai/dsh-fs') {
      return {
        url: 'data:text/javascript,import { HarnessError } from "@deepseek-ai/dsh-llm"; export class FsError extends HarnessError {} export const FsTargetKey = (s) => s; export const FsVersion = (s) => s',
        shortCircuit: true,
      }
    }
    return next(specifier, context)
  },
})

const { HarnessError } = await import('@deepseek-ai/dsh-llm')
const { FsError, FsTargetKey, FsVersion } = await import('@deepseek-ai/dsh-fs')
const { applyHunks } = await import('@deepseek-ai/dsh-fs-patch')
const {
  PatchToolError,
  createApplyPatchRemoteTool,
  executeRemotePatch,
  patchPresentationMeta,
  patchToolValue,
  presentPatchCall,
  presentPatchResult,
  renderPatch,
} = await import('../src/apply-patch.ts')

function makeMockFs(initialFiles, options = {}) {
  const store = new Map(initialFiles)
  const versions = new Map([...initialFiles.keys()].map((k) => [k, 1]))
  const symlinks = new Set(options.symlinks ?? [])
  const staleKeys = new Set(options.staleKeys ?? [])
  const bump = (key) => {
    const next = (versions.get(key) ?? 0) + 1
    versions.set(key, next)
    return FsVersion('v:' + next)
  }
  return {
    store,
    async resolve(p) {
      const idx = p.indexOf(':')
      if (idx <= 0) throw new FsError('bad path', 'FS_IO_ERROR')
      const alias = p.slice(0, idx)
      const raw = p.slice(idx + 1)
      return { targetKey: FsTargetKey(alias + '::' + raw), displayPath: alias + ':' + raw }
    },
    async stat(t) {
      if (options.statErrorOn?.has(t.targetKey)) throw new FsError('stat io error', 'FS_IO_ERROR')
      if (symlinks.has(t.targetKey)) return { type: 'other', version: FsVersion('o') }
      if (!store.has(t.targetKey)) return undefined
      return { type: 'file', version: FsVersion('v:' + (versions.get(t.targetKey) ?? 1)) }
    },
    async lstat(t) {
      if (symlinks.has(t.targetKey)) return { type: 'symlink' }
      if (!store.has(t.targetKey)) return undefined
      return { type: 'file' }
    },
    async readTextUnobserved(t) {
      if (!store.has(t.targetKey)) throw new FsError('not found', 'FS_NOT_FOUND')
      return store.get(t.targetKey)
    },
    isStale(t) {
      return staleKeys.has(t.targetKey)
    },
    async writeText(t, content) {
      if (options.writeIoErrorAfterChange?.has(t.targetKey)) {
        store.set(t.targetKey, content)
        bump(t.targetKey)
        throw new FsError('timeout and verify failed', 'FS_IO_ERROR')
      }
      if (options.writeIoErrorUnchanged?.has(t.targetKey)) {
        throw new FsError('io error before write', 'FS_IO_ERROR')
      }
      if (store.has(t.targetKey)) throw new FsError('exists', 'FS_NOT_OBSERVED')
      store.set(t.targetKey, content)
      return { operation: 'create', version: bump(t.targetKey), before: null, after: content }
    },
    async patchText(t, hunks) {
      const before = store.get(t.targetKey)
      const res = applyHunks(before, hunks)
      if (!res.ok) throw new FsError('mismatch', 'FS_PATCH_MISMATCH')
      store.set(t.targetKey, res.after)
      return { version: bump(t.targetKey), before, after: res.after }
    },
    async deleteFile(t) {
      const before = store.get(t.targetKey)
      store.delete(t.targetKey)
      versions.delete(t.targetKey)
      return { before }
    },
    async moveFile(src, dst, hunks) {
      const before = store.get(src.targetKey)
      const res = applyHunks(before, hunks)
      if (!res.ok) throw new FsError('mismatch', 'FS_PATCH_MISMATCH')
      store.set(dst.targetKey, res.after)
      const destVer = bump(dst.targetKey)
      store.delete(src.targetKey)
      versions.delete(src.targetKey)
      return {
        destination: { operation: 'create', version: destVer, before: null, after: res.after },
        sourceBefore: before,
        sourceDeleted: true,
      }
    },
  }
}

const signal = new AbortController().signal

// 1. 语法错误保留 PATCH_SYNTAX 且继承 HarnessError
{
  const fs = makeMockFs([])
  const report = await executeRemotePatch(fs, 'not a patch', signal)
  assert.equal(report.phase, 'syntax')
  assert.throws(() => patchToolValue(report), (err) => {
    assert.ok(err instanceof PatchToolError)
    assert.ok(err instanceof HarnessError)
    assert.equal(err.code, 'PATCH_SYNTAX')
    return true
  })
}

// 2. 符号链接拒绝零写入且继承 HarnessError
{
  const fs = makeMockFs([], { symlinks: ['wsl::/tmp/link.txt'] })
  const patch = '*** Begin Patch\n*** Add File: wsl:/tmp/new.txt\n+x\n*** Delete File: wsl:/tmp/link.txt\n*** End Patch'
  const report = await executeRemotePatch(fs, patch, signal)
  assert.equal(report.phase, 'preflight')
  assert.equal(fs.store.has('wsl::/tmp/new.txt'), false)
  assert.throws(() => patchToolValue(report), (err) => {
    assert.ok(err instanceof PatchToolError)
    assert.ok(err instanceof HarnessError)
    assert.equal(err.code, 'PATCH_SYMLINK_SOURCE')
    return true
  })
}

// 3. 多文件 add + move + delete 正常提交与元数据回放
{
  const fs = makeMockFs([
    ['wsl::/tmp/a.txt', 'hello\nworld\n'],
    ['wsl::/tmp/del.txt', 'bye\n'],
  ])
  const patch = [
    '*** Begin Patch',
    '*** Add File: wsl:/tmp/created.txt',
    '+line1',
    '+line2',
    '*** Update File: wsl:/tmp/a.txt',
    '*** Move to: wsl:/tmp/moved.txt',
    '@@',
    ' hello',
    '-world',
    '+dsh',
    '*** Delete File: wsl:/tmp/del.txt',
    '*** End Patch',
  ].join('\n')
  const val = patchToolValue(await executeRemotePatch(fs, patch, signal))
  assert.equal(val.phase, 'commit')
  assert.equal(fs.store.get('wsl::/tmp/created.txt'), 'line1\nline2\n')
  assert.equal(fs.store.get('wsl::/tmp/moved.txt'), 'hello\ndsh\n')
  assert.equal(fs.store.has('wsl::/tmp/a.txt'), false)
  assert.equal(fs.store.has('wsl::/tmp/del.txt'), false)
  const out = renderPatch(val)
  assert.match(out, /A wsl:\/tmp\/created\.txt/)
  assert.match(out, /M wsl:\/tmp\/moved\.txt/)
  assert.match(out, /D wsl:\/tmp\/del\.txt/)
  const meta = patchPresentationMeta(val)
  assert.equal(meta.stopped, false)
  assert.ok(meta.diffs.length >= 2)
  assert.equal(presentPatchCall(patch)?.card, 'diff')
  assert.equal(presentPatchResult({ isError: false, meta })?.title, 'Apply patch')
  assert.equal(createApplyPatchRemoteTool(fs).name, 'apply_patch_remote')
}

// 4. 写入已开始且无法确认目标未变时返回 unknown，目标未变时返回 failed
{
  const fsUnknown = makeMockFs([], { writeIoErrorAfterChange: new Set(['wsl::/tmp/u.txt']) })
  const patch = '*** Begin Patch\n*** Add File: wsl:/tmp/u.txt\n+x\n*** Add File: wsl:/tmp/v.txt\n+y\n*** End Patch'
  const val = patchToolValue(await executeRemotePatch(fsUnknown, patch, signal))
  assert.equal(val.operations[0].status, 'unknown')
  assert.equal(val.operations[1].status, 'skipped')
  assert.match(renderPatch(val), /Outcome unknown:/)
  assert.equal(patchPresentationMeta(val).stopped, true)

  const fsUnchanged = makeMockFs([], { writeIoErrorUnchanged: new Set(['wsl::/tmp/u.txt']) })
  const reportUnchanged = await executeRemotePatch(fsUnchanged, patch, signal)
  assert.equal(reportUnchanged.phase, 'commit')
  assert.equal(reportUnchanged.outcomes[0].status, 'failed')
  assert.throws(() => patchToolValue(reportUnchanged), (err) => err instanceof FsError && err.code === 'FS_IO_ERROR')
}

console.log('patch-smoke 通过')
