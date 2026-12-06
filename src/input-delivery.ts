import type { Backend } from './bridge.js';

const transient = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET',
  'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']);

function temporaryFailure(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const e = error as { code?: string; name?: string; cause?: unknown };
    if (transient.has(e.code ?? '') || e.name === 'TimeoutError') return true;
    error = e.cause;
  }
  return false;
}

// Each adapter marks the boundary immediately before it can submit the human
// input. A failure after that point (even a lost acknowledgement) is ambiguous.
export function retryUnsentInput(run: Backend): Backend {
  return async (mode, prompt, key, signal, sender, attachments, interact, publish, hooks) => {
    let submitted = false;
    const attempt = () => run(mode, prompt, key, signal, sender, attachments, interact, publish,
      { ...hooks, submittingInput: () => { submitted = true; hooks?.submittingInput?.(); } });
    try { return await attempt(); }
    catch (error) {
      if (submitted || signal.aborted || !temporaryFailure(error)) throw error;
      await hooks?.beforeInputRetry?.();
      signal.throwIfAborted();
      return attempt();
    }
  };
}
