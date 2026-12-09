const SECRET_ASSIGNMENT =
  /(^|[\s,{])(["']?)((?:authorization|bearer|password|passwd|pwd|secret|token|api[-_.]?key|client[-_.]?secret|refresh[-_.]?token|access[-_.]?token|credential|cookie|private[-_.]?key|signature))\2(?:\s*[:=]\s*)/gi;
const PRIVATE_ASSIGNMENT =
  /(^|[\s,{])(["']?)((?:private[-_.]?message(?:[-_.]?content)?|private[-_.]?content|message[-_.]?content|discord[-_.]?(?:message[-_.]?)?content|request[-_.]?body|response[-_.]?body|private[-_.]?payload|raw[-_.]?payload|embed|attachment))\2(?:\s*[:=]\s*)/gi;
const URL_CREDENTIALS = /((?:https?|postgres(?:ql)?):\/\/)([^\s/@:]+):([^\s/@]+)@/gi;
const URL_SECRET_PARAMETER = /([?&](?:token|access_token|refresh_token|client_secret|api_key|password)=)([^&#\s]+)/gi;
const DISCORD_TOKEN_URL =
  /((?:https?:\/\/)?(?:canary\.|ptb\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/(?:webhooks\/\d+|interactions\/\d+))\/([^/?#\s"']+)(?=\/|[?#\s"']|$)/gi;
const PEM_BLOCK = /(-----BEGIN [^-]+-----)[\s\S]*?(-----END [^-]+-----)/g;
const JWT = /(^|[\s"'=])((?:eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?=$|[\s"'])/g;

function consumeStructuredValue(input: string, start: number): number {
  let index = start;
  while (/\s/.test(input[index] ?? "")) index += 1;
  const first = input[index];
  if (first === "'" || first === '"') {
    const quote = first;
    index += 1;
    while (index < input.length) {
      if (input[index] === "\\") {
        index += 2;
        continue;
      }
      if (input[index] === quote) return index + 1;
      index += 1;
    }
    return input.length;
  }
  if (first === "{" || first === "[") {
    const closing = first === "{" ? "}" : "]";
    let depth = 0;
    let quote: string | null = null;
    for (; index < input.length; index += 1) {
      const character = input[index];
      if (quote) {
        if (character === "\\") index += 1;
        else if (character === quote) quote = null;
        continue;
      }
      if (character === "'" || character === '"') {
        quote = character;
        continue;
      }
      if (character === first) depth += 1;
      if (character === closing && --depth === 0) return index + 1;
    }
    return input.length;
  }
  while (index < input.length && !/[\s,;}]/.test(input[index])) index += 1;
  return index;
}

function redactAssignments(input: string, assignment: RegExp, replacement: string, consumeBearerPair = false): string {
  let output = "";
  let cursor = 0;
  assignment.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = assignment.exec(input))) {
    const valueStart = match.index + match[0].length;
    let valueEnd = consumeStructuredValue(input, valueStart);
    const rawValue = input.slice(valueStart, valueEnd).trim();
    if (
      consumeBearerPair &&
      /^(?:Bearer|Bot|Basic)(?:\s|$)/i.test(input.slice(valueStart)) &&
      !['"', "{", "["].includes(rawValue[0] ?? "")
    ) {
      valueEnd = consumeStructuredValue(input, valueEnd);
    }
    const quote = input[valueStart];
    const renderedReplacement = quote === '"' || quote === "'" ? `${quote}${replacement}${quote}` : replacement;
    output += input.slice(cursor, valueStart);
    output += renderedReplacement;
    cursor = valueEnd;
    assignment.lastIndex = valueEnd;
  }
  return output + input.slice(cursor);
}

/**
 * Redact only credential/authentication material and explicitly private payload
 * fields. Operational text, identifiers, timings, and exception details remain
 * intact so logs stay useful for private operations.
 */
export function redactLogText(value: unknown): string {
  // Control characters cannot carry useful operational detail and can corrupt JSONL.
  // eslint-disable-next-line no-control-regex
  let output = String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ");
  output = redactAssignments(output, SECRET_ASSIGNMENT, "[REDACTED_SECRET]", true);
  output = redactAssignments(output, PRIVATE_ASSIGNMENT, "[REDACTED_PRIVATE_PAYLOAD]");
  output = output.replace(URL_CREDENTIALS, "$1[REDACTED_CREDENTIALS]@");
  output = output.replace(URL_SECRET_PARAMETER, "$1[REDACTED_SECRET]");
  output = output.replace(DISCORD_TOKEN_URL, "$1/[REDACTED_AUTH]");
  output = output.replace(PEM_BLOCK, "$1[REDACTED_KEY]$2");
  output = output.replace(JWT, "$1[REDACTED_AUTH]");
  return output;
}
