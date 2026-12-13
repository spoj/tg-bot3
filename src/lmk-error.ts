// Only the two definitive pre-submission rejections are safe to retry.
// Child-process error messages can contain argv or arbitrary diagnostic output.
export type LmkRejection = "unknown_member" | "invalid_reply_reference";

export function lmkErrorCode(error: unknown): LmkRejection | undefined {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr !== "string") return;
  const diagnostic = stderr.trim();
  try {
    const result = JSON.parse(diagnostic);
    if (result?.code === "unknown_member" || result?.code === "invalid_reply_reference") return result.code;
  } catch {
    // Compatibility with 0.29.0 and 0.29.1 drivers. Match complete diagnostics only.
    if (/^letmeknow: no member of [\w-]+ has a fingerprint that begins [\w-]+$/.test(diagnostic)) return "unknown_member";
    if (/^letmeknow: (?:no message has an id that begins [a-f\d]+|[a-f\d]+ is a message of another group)$/.test(diagnostic)) {
      return "invalid_reply_reference";
    }
  }
}
