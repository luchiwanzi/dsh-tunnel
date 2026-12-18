// rename 的重试分支。
//
// 本机造不出「目标正被占用」：Node 打开文件用的是共享删除语义，Windows 上
// 同样占用不出 EPERM。所以这里注入一个前几次抛 EPERM/EBUSY 的 rename ——
// 这是唯一能真的走一遍重试分支的办法。
//
// 之所以要有这组用例：原来那条名为「rename 遇到瞬时占用会重试，最终仍然落盘」
// 的用例只是连写 30 次正常写盘，把重试循环整个删掉它照样绿（变异体实测），
// 名字承诺的行为从来没有被执行过。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renameWithRetry } from '../lib/atomic-write.js';

const fsError = (code, message = code) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

test('rename 遇到瞬时占用会重试，最终仍然成功', async () => {
  const calls = [];
  const waits = [];
  await renameWithRetry('state.json.tmp', 'state.json', {
    renameImpl: async () => {
      calls.push(1);
      // 前两次是杀软/索引器的瞬时占用，第三次才放行。
      if (calls.length <= 2) throw fsError('EPERM', 'EPERM: operation not permitted, rename');
    },
    delay: async (ms) => { waits.push(ms); },
  });
  assert.equal(calls.length, 3, '两次 EPERM 之后必须再试一次');
  assert.deepEqual(waits, [20, 40], '退避应当是 20ms、40ms');
});

test('EBUSY 与 EACCES 同样是可重试的瞬时占用', async () => {
  for (const code of ['EBUSY', 'EACCES']) {
    let calls = 0;
    await renameWithRetry('a.tmp', 'a.json', {
      renameImpl: async () => {
        calls += 1;
        if (calls === 1) throw fsError(code);
      },
      delay: async () => {},
    });
    assert.equal(calls, 2, code + ' 必须重试一次');
  }
});

test('三次都失败时如实抛错，不能把写盘失败吞掉', async () => {
  let calls = 0;
  await assert.rejects(
    () => renameWithRetry('a.tmp', 'a.json', {
      renameImpl: async () => { calls += 1; throw fsError('EPERM', 'EPERM: still held'); },
      delay: async () => {},
    }),
    (error) => error.code === 'EPERM' && /still held/.test(error.message),
  );
  assert.equal(calls, 3, '总共尝试三次就放弃，不能无限重试');
});

test('非瞬时错误不重试', async () => {
  let calls = 0;
  await assert.rejects(
    () => renameWithRetry('a.tmp', 'a.json', {
      renameImpl: async () => { calls += 1; throw fsError('ENOENT', 'ENOENT: no such file'); },
      delay: async () => {},
    }),
    (error) => error.code === 'ENOENT',
  );
  assert.equal(calls, 1, 'ENOENT 重试没有意义，必须立刻失败');
});

test('beforeAttempt 在每次尝试前调用：退避期间过期后不得再发下一次 rename', async () => {
  const checks = [];
  let calls = 0;
  await assert.rejects(
    () => renameWithRetry('a.tmp', 'a.json', {
      beforeAttempt: () => {
        checks.push(1);
        if (checks.length === 2) throw new Error('插件已重新加载，本次状态写入已作废');
      },
      renameImpl: async () => {
        calls += 1;
        throw fsError('EPERM', 'EPERM: held');
      },
      delay: async () => {},
    }),
    /重新加载/,
  );
  assert.equal(calls, 1, '钩子拒绝后不能再发起第二次 rename');
  assert.equal(checks.length, 2, '第一次尝试前和退避后的下一次尝试前都要检查');
});
