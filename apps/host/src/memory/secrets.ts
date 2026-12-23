// Nothing secret is written to memory: a line that looks like a key, token, password, one-time code, card number
// (Luhn) or Chinese ID number is dropped whole, so a partial redaction never becomes a fact.

function luhn(value: string): boolean {
  let sum = 0;
  let double = false;
  for (const digit of [...value].reverse()) {
    let n = Number(digit);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

function chineseId(value: string): boolean {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checksum = '10X98765432';
  return (
    checksum[[...value.slice(0, 17)].reduce((sum, digit, i) => sum + Number(digit) * weights[i]!, 0) % 11] ===
    value[17]!.toUpperCase()
  );
}

const ZH_SECRET = /(?:密码|验证码)\s*(?:是|为|[:=：])?\s*[\p{L}\p{N}_!@#$%^&*.-]+/u;

export function containsSecrets(text: string): boolean {
  if (/\bsk-[\w-]+|\beyJ[\w-]+(?:\.[\w-]+){0,2}|\bBearer\b/iu.test(text)) return true;
  if (
    /(?:password|passwd|verification\s*code|one[- ]time\s*(?:password|code)|otp)\s*(?:is\s+|[:=：]\s*|\s+)[^\s,;，；]+/iu.test(
      text,
    )
  )
    return true;
  if (ZH_SECRET.test(text)) return true;
  for (const match of text.matchAll(/(?<!\d)(\d{17}[\dXx])(?!\d)/gu)) if (chineseId(match[1]!)) return true;
  for (const match of text.matchAll(/(?<!\d)(\d(?:[ -]?\d){12,18})(?![ -]?\d)/gu))
    if (luhn(match[1]!.replace(/\D/gu, ''))) return true;
  return false;
}

export function scrubSecrets(text: string): string {
  return text
    .split(/\r?\n/u)
    .map(line => (containsSecrets(line) ? '[REDACTED]' : line))
    .join('\n');
}
