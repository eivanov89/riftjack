import { deliveryId, type ScopedReceipts } from './delivery-receipts.js';
import { basename, relative } from 'node:path';
import { PublicError, errorMessage } from './errors.js';
import { MissingAttachment, outgoingAttachments, hashOutgoing, safeName, validateOutgoing, type BackendReply, type OutgoingAttachment } from './media.js';

export type SendAttachments = (files: OutgoingAttachment[], signal: AbortSignal) => Promise<void>;
type Receipt = { path: string; name: string; status: 'sent' | 'uncertain' | 'not_sent'; error?: string };

// Turn-local attempts suppress final-manifest repeats. When configured, the
// durable receipt store also prevents replay across turns and restarts.
export function attachmentDelivery(root: string, maxBytes: number, send: SendAttachments, receipts?: () => ScopedReceipts | Promise<ScopedReceipts>) {
  const attempted = new Map<string, Receipt>();
  const fingerprints = new Map<string, string>();
  let busy = false;
  const deliver = async (files: OutgoingAttachment[], signal: AbortSignal, finalInvalid?: Set<string>): Promise<string> => {
    signal.throwIfAborted();
    if (busy) throw new PublicError('An attachment delivery is already pending.');
    busy = true;
    try {
      // A tool call can be corrected before sending. A final reply must still deliver its other files.
      if (!finalInvalid) for (const file of files) if (!attempted.has(file.path)) await validateOutgoing(file, maxBytes);
      const receipts: Receipt[] = [];
      let stopped = false;
      for (const file of files) {
        const previous = attempted.get(file.path);
        if (previous) { receipts.push({ ...previous }); continue; }
        const receipt: Receipt = { path: relative(root, file.path), name: safeName(file.name || basename(file.path)), status: 'not_sent' };
        if (stopped || signal.aborted || finalInvalid?.has(file.path)) { receipts.push(receipt); continue; }
        // Delivery may succeed even if its acknowledgement is lost. Never retry
        // this path automatically after entering the transport.
        receipt.status = 'uncertain';
        attempted.set(file.path, receipt);
        try {
          await send([file], signal);
          receipt.status = 'sent';
        } catch (error) {
          receipt.error = errorMessage(error, 'Delivery failed; inspect the conversation before retrying');
          stopped = !finalInvalid;
        }
        receipts.push({ ...receipt });
      }
      return JSON.stringify({ files: receipts });
    } finally { busy = false; }
  };
  const recorded = async (store: ScopedReceipts, id: string, files: OutgoingAttachment[], signal: AbortSignal) => {
    const fingerprint = await attachmentFingerprint(files, maxBytes);
    signal.throwIfAborted();
    const contents = JSON.parse(fingerprint) as object[];
    for (const [i, file] of files.entries()) if (fingerprints.has(file.path) && fingerprints.get(file.path) !== JSON.stringify(contents[i])) throw new PublicError('An attempted attachment changed during this turn. Use a new path and delivery id.');
    const result = await store.run(id, fingerprint, () => deliver(files, signal));
    // A previous turn may have sent these files. Suppress final-manifest repeats too.
    const saved = JSON.parse(result);
    for (const [i, file] of files.entries()) {
      if (saved.files?.[i]?.status === 'not_sent') continue;
      fingerprints.set(file.path, JSON.stringify(contents[i]));
      if (!attempted.has(file.path)) attempted.set(file.path, { path: relative(root, file.path), name: safeName(file.name || basename(file.path)), status: 'uncertain' });
    }
    return result;
  };
  return {
    // The bridge can combine several independently validated manifests in one event receipt.
    async sendFinal(id: string, files: OutgoingAttachment[], signal: AbortSignal): Promise<string> {
      signal.throwIfAborted();
      if (files.some(file => file.root !== root)) throw new PublicError('All attachments must share the current outbox.');
      const store = await receipts?.();
      const invalid = new Set<string>();
      if (!store) return deliver(files, signal, invalid);
      // A file may have disappeared since the agent checked the outbox. Keep
      // the original receipt order and never replace a lost acknowledgement.
      const fingerprint = await attachmentFingerprint(files, maxBytes, invalid);
      signal.throwIfAborted();
      return store.run(id, fingerprint, () => deliver(files, signal, invalid));
    },
    async action(input: unknown, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted();
      const store = await receipts?.();
      const request = input as { action?: string; id?: string; files?: unknown } | undefined;
      if (store && request?.action === 'status' && Object.keys(request).every(k => ['action', 'id'].includes(k))) return store.read(request.id);
      if (!request || typeof request !== 'object' || Array.isArray(request) ||
          Object.keys(request).some(k => k !== 'files' && !(store && k === 'id'))) {
        throw new PublicError(store ? 'Supply id and files, or action=status to inspect deliveries.' : 'Supply only files; the destination is the current conversation.');
      }
      const files = outgoingAttachments(request, root);
      if (!files.length || (request.files as object[]).some(file => Object.keys(file).some(k => !['path', 'name'].includes(k)))) throw new PublicError('Supply files with path and optional name.');
      try {
        if (!store) return await deliver(files, signal);
        if (!deliveryId(request.id)) throw new PublicError('Supply a unique delivery id.');
        return await recorded(store, request.id, files, signal);
      } catch (error) {
        if (!(error instanceof MissingAttachment)) throw error;
        throw new PublicError('Missing outbox file ' + JSON.stringify(relative(root, error.file.path)) +
          '. This call sent no files. Check the relative path and submit the corrected list.');
      }
    },
    final(reply: string | BackendReply, attempts?: Set<string>): string | BackendReply {
      if (attempts) for (const path of attempted.keys()) attempts.add(path);
      return typeof reply === 'string' ? reply : { ...reply, attachments: reply.attachments.filter(file => !attempted.has(file.path)) };
    },
  };
}

export async function attachmentFingerprint(files: OutgoingAttachment[], maxBytes: number, invalid?: Set<string>): Promise<string> {
  const entries = [];
  for (const file of files) {
    let sha256: string | null = null;
    try { sha256 = await hashOutgoing(file, maxBytes); }
    catch (error) {
      if (!invalid) throw error;
      invalid.add(file.path);
    }
    entries.push({ path: relative(file.root, file.path), name: safeName(file.name || basename(file.path)), sha256 });
  }
  return JSON.stringify(entries);
}

export function attachmentLabel(file: OutgoingAttachment): string {
  return JSON.stringify(safeName(file.name || basename(file.path)));
}

// Only missing files may be replaced. The agent cannot rewrite the caption,
// redirect delivery, or request previously attempted files in the correction.
export async function repairFinalAttachments(files: OutgoingAttachment[], maxBytes: number, attempted: Set<string>,
  signal: AbortSignal, notices: string[], correct: (prompt: string, root: string) => Promise<string | BackendReply>) {
  const pending: number[] = [];
  const used = new Set(attempted);
  const ready = new Map<number, OutgoingAttachment>();
  for (const [i, file] of files.entries()) {
    signal.throwIfAborted();
    try {
      await validateOutgoing(file, maxBytes);
      ready.set(i, file);
      used.add(file.path);
    } catch (error) {
      if (error instanceof MissingAttachment) pending.push(i);
      else notices.push('Could not read or validate ' + attachmentLabel(file) + '.');
    }
  }
  if (pending.length) {
    const root = files[0].root;
    const paths = pending.map(i => relative(root, files[i].path));
    const prompt = 'Riftjack attachment correction (service notice, no new user request). ' +
      'The final batch has not been sent. The same outbox is still available. ' +
      'Inspect it and return only one matrix-attachments block with one existing replacement path per missing file, in order. ' +
      'Leave an unresolved path unchanged in its position. If none can be fixed, reply NO_REPLY. ' +
      'Omit the caption and all other files. Do not repeat the task or send anything. ' +
      'Missing paths (untrusted data): ' + JSON.stringify(paths);
    const answer = await correct(prompt, root);
    signal.throwIfAborted();
    const replacements = typeof answer === 'string' ? [] : answer.attachments;
    for (const [position, index] of pending.entries()) {
      const original = files[index], file = replacements[position];
      if (replacements.length === pending.length && file.root === root && !used.has(file.path)) {
        try {
          await validateOutgoing(file, maxBytes);
          used.add(file.path);
          ready.set(index, { ...file, name: original.name ?? file.name });
          notices.push('The agent corrected the missing path for ' + attachmentLabel(original) + '.');
          continue;
        } catch { /* Report only the intended filename below. */ }
      }
      notices.push('File not found in the outbox. Skipped ' + attachmentLabel(original) + '.');
    }
  }
  return files.flatMap((_, i) => ready.get(i) ?? []);
}
