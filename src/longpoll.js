/**
 * Long-poll helper: run `fetch`; if the result is not "done", sleep until the doorbell rings (optionally for
 * one key only) or `waitSec` passes, then fetch again. The waiter is registered BEFORE each fetch, so a change
 * between fetch and wait is never missed.
 */
export async function waitFor({ fetch, isDone, waitSec, reply, bell, key }) {
  const deadline = Date.now() + waitSec * 1000;
  let waiter = null;
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    waiter?.cancel();
  };
  reply.raw.once('close', onClose);
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      waiter = remaining > 0 && !clientGone ? bell.wait(remaining, key) : null;
      const result = await fetch();
      if (isDone(result) || !waiter) return result;
      if (!(await waiter.promise)) return result;
    }
  } finally {
    waiter?.cancel();
    reply.raw.off('close', onClose);
  }
}
