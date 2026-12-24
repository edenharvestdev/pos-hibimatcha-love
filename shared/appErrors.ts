/**
 * Stable codes the server attaches to some errors as `error.data.appCode`, so
 * the client can show its own EN/TH text. The server's English message stays
 * as the fallback.
 */
export type AppErrorCode =
  | "PIN_SHARED_AT_BRANCH"
  | "PIN_UNAVAILABLE"
  | "PIN_CHECK_LIMIT"
  | "PIN_ALREADY_SET"
  | "PIN_IS_DEFAULT";
