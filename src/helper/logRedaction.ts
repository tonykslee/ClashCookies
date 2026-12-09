const SECRET_VALUE_KEY =
  /(^|[\s,{])((?:authorization|bearer|password|passwd|pwd|secret|token|api[-_.]?key|client[-_.]?secret|refresh[-_.]?token|access[-_.]?token|credential|cookie|private[-_.]?key|signature))(?:\s*[:=]\s*)([^\s,;}]+)/gi;
const JSON_SECRET_VALUE =
  /("(?:authorization|bearer|password|passwd|pwd|secret|token|api[-_.]?key|client[-_.]?secret|refresh[-_.]?token|access[-_.]?token|credential|cookie|private[-_.]?key|signature)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\s]+)/gi;
const PRIVATE_PAYLOAD_KEY =
  /(^|[\s,{])((?:private[-_.]?message(?:[-_.]?content)?|private[-_.]?content|message[-_.]?content|discord[-_.]?(?:message[-_.]?)?content|request[-_.]?body|response[-_.]?body|private[-_.]?payload|raw[-_.]?payload|embed|attachment))(?:\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const JSON_PRIVATE_PAYLOAD =
  /("(?:private[-_.]?message(?:[-_.]?content)?|private[-_.]?content|message[-_.]?content|discord[-_.]?(?:message[-_.]?)?content|request[-_.]?body|response[-_.]?body|private[-_.]?payload|raw[-_.]?payload|embed|attachment)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\s]+)/gi;
const URL_CREDENTIALS = /((?:https?|postgres(?:ql)?):\/\/)([^\s/@:]+):([^\s/@]+)@/gi;
const URL_SECRET_PARAMETER = /([?&](?:token|access_token|refresh_token|client_secret|api_key|password)=)([^&#\s]+)/gi;
const PEM_BLOCK = /(-----BEGIN [^-]+-----)[\s\S]*?(-----END [^-]+-----)/g;
const JWT = /(^|[\s"'=])((?:eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?=$|[\s"'])/g;

/**
 * Redact only credential/authentication material and explicitly private payload
 * fields. Operational text, identifiers, timings, and exception details remain
 * intact so logs stay useful for private operations.
 */
export function redactLogText(value: unknown): string {
  // Control characters cannot carry useful operational detail and can corrupt JSONL.
  // eslint-disable-next-line no-control-regex
  let output = String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ");
  output = output.replace(SECRET_VALUE_KEY, (_match, prefix: string, key: string) => `${prefix}${key}=[REDACTED_SECRET]`);
  output = output.replace(JSON_SECRET_VALUE, "$1\"[REDACTED_SECRET]\"");
  output = output.replace(
    PRIVATE_PAYLOAD_KEY,
    (_match, prefix: string, key: string) => `${prefix}${key}=[REDACTED_PRIVATE_PAYLOAD]`,
  );
  output = output.replace(JSON_PRIVATE_PAYLOAD, "$1\"[REDACTED_PRIVATE_PAYLOAD]\"");
  output = output.replace(URL_CREDENTIALS, "$1[REDACTED_CREDENTIALS]@");
  output = output.replace(URL_SECRET_PARAMETER, "$1[REDACTED_SECRET]");
  output = output.replace(PEM_BLOCK, "$1[REDACTED_KEY]$2");
  output = output.replace(JWT, "$1[REDACTED_AUTH]");
  return output;
}
