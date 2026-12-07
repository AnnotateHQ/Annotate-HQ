/**
 * The codes the server puts next to a refusal's message ("code" in the JSON
 * body), which the app reads instead of the wording, so the server's messages
 * can change freely. Read them with errorCode (lib/apiErrors.ts). The server's
 * list, with what each code means, is backend/src/error_codes.py; only the
 * codes the app acts on are here.
 */
export const ErrorCode = {
  /** 401: no session token, or one that is invalid, expired or revoked. */
  NOT_AUTHENTICATED: 'not_authenticated',
  /** 403: the user is not a member of the organization. */
  NOT_MEMBER: 'not_member',
  /** 403: the user's role in the organization is not high enough. */
  INSUFFICIENT_ROLE: 'insufficient_role',
  /** 403: only the organization's owner may do this. */
  OWNER_ONLY: 'owner_only',
  /** 403: the action needs the user's password, and none was sent. */
  PASSWORD_REQUIRED: 'password_required',
  /** 404: the organization, workspace or dataset does not exist. */
  ORGANIZATION_NOT_FOUND: 'organization_not_found',
  WORKSPACE_NOT_FOUND: 'workspace_not_found',
  DATASET_NOT_FOUND: 'dataset_not_found',
  /** 409: the sample is under review, or approved, so its annotators are fixed. */
  SAMPLE_IN_REVIEW: 'sample_in_review',
  SAMPLE_APPROVED: 'sample_approved',
  /** 409: the annotations changed since the page loaded them. */
  STALE_SAVE: 'stale_save',
  /** 400: a label is no longer in the workspace, or its type has changed. */
  LABEL_GONE: 'label_gone',
  LABEL_KIND_CHANGED: 'label_kind_changed',
  /** 409: the dataset's video is already being processed. */
  ALREADY_PROCESSING: 'already_processing',
  /** 503: the server had no database connection free; retry in a moment. */
  SERVER_BUSY: 'server_busy',
  /** 503: the AI service has no memory free right now; retry later. */
  AI_BUSY: 'ai_busy',
  /** 404: the fine-tuned model or detector named no longer exists. */
  MODEL_NOT_FOUND: 'model_not_found',
  /** 422, on the entry of an email field: why the address was refused. */
  EMAIL_DOUBLE_DOT: 'email_double_dot',
  EMAIL_EDGE_DOT: 'email_edge_dot',
  EMAIL_RESERVED: 'email_reserved',
  EMAIL_TOO_LONG: 'email_too_long',
  EMAIL_INVALID: 'email_invalid',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
