import { ApprovalJobs, type ApprovalJobOptions } from './approval-jobs.js';
import { createdPullRequestPrefix, publicationRequest, pullRequestInspection } from './pull-request.js';

type Options = Pick<ApprovalJobOptions, 'timeoutMs' | 'valid' | 'authorize' | 'send' | 'notify' | 'report'> & {
  execute: (input: ReturnType<typeof publicationRequest>, ...args: Parameters<ApprovalJobOptions['execute']> extends [unknown, ...infer Rest] ? Rest : never) => Promise<string>;
};
export class PublicationJobs extends ApprovalJobs {
  constructor(path: string, options: Options) {
    super(path, { ...options, kind: 'publication', label: 'Publication', idField: 'publication_id', validate: publicationRequest,
      interruptedHint: input => {
        const request = publicationRequest(input);
        if (!('pull_request' in request)) return;
        return 'GitHub may have created the PR. ' + pullRequestInspection(request.pull_request);
      },
      journalInput: input => {
        const request = publicationRequest(input);
        if (!('pull_request' in request)) return request;
        const { body: _body, ...metadata } = request.pull_request;
        return { ...request, pull_request: metadata };
      },
      authorize: target => options.authorize(target), notify: (...args) => options.notify(...args),
      execute: (input, ...args) => options.execute(publicationRequest(input), ...args),
      outcome: result => (result.startsWith('Published ') || result.startsWith(createdPullRequestPrefix)) ? 'succeeded' : 'declined',
      receipt: 'Publication is owned by the connector and survives this model turn. Wait for its background result; do not submit it again or change the reviewed repository before the result arrives. The human can use !status and !cancel in this conversation.',
      guidance: 'This is not new approval. Check the destination before retrying. Correct a failed audit before submitting the outstanding update again from an authorized owner turn. Continue the original task after success. A decline or explicit cancellation requires renewed human permission before another publication.',
    });
  }
}
