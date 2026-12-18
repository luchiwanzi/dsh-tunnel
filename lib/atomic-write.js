/**
 * 原子替换一个文件：rename 到目标，遇到 Windows 的瞬时占用退避重试。
 *
 * rename 会在外部程序（杀毒软件、索引器）正好扫到刚写完的临时文件时抛
 * EPERM/EBUSY/EACCES。state.json 是用户唯一的一份本地状态，为一次瞬时占用
 * 把整次设置丢掉不值得，但也不能无限重试：三次之后仍失败就如实抛错。
 *
 * 这一层单独成模块，是为了让重试分支**真的能被测试走过**：本机造不出「目标
 * 被临时占用」，只有注入一个前几次抛 EPERM 的 rename 才测得准。之前那条用例
 * 名叫「rename 遇到瞬时占用会重试」，实际只是连写 30 次正常写盘 —— 把重试
 * 循环整个删掉，它也照样绿。
 */

import { rename } from 'node:fs/promises';

/** Windows 上「过一会儿再试」的错误码；其余错误重试没有意义。 */
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** 总共 3 次尝试，退避 20 / 40 ms。 */
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} from
 * @param {string} to
 * @param {{
 *   renameImpl?: (from: string, to: string) => Promise<void>,
 *   delay?: (ms: number) => Promise<void>,
 *   attempts?: number,
 *   beforeAttempt?: () => void | Promise<void>,
 * }} [options] 仅测试注入用；生产路径一律用默认实现。
 * @returns {Promise<void>}
 */
export async function renameWithRetry(from, to, options = {}) {
  const renameImpl = typeof options.renameImpl === 'function' ? options.renameImpl : rename;
  const delay = typeof options.delay === 'function' ? options.delay : sleep;
  const attempts =
    Number.isInteger(options.attempts) && options.attempts > 0 ? options.attempts : RETRY_ATTEMPTS;
  for (let attempt = 0; ; attempt += 1) {
    // 每次真正尝试 rename 前复核（包括退避重试之间）：重载发生在重试等待里时，
    // 旧实例必须在下一发 syscall 之前停手。钩子抛出的错误原样向上传递。
    if (typeof options.beforeAttempt === 'function') await options.beforeAttempt();
    try {
      await renameImpl(from, to);
      return;
    } catch (error) {
      const code = error?.code;
      if (attempt >= attempts - 1 || !RETRYABLE_CODES.has(code)) throw error;
      await delay(RETRY_BASE_DELAY_MS * (attempt + 1));
    }
  }
}
