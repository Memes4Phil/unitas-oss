// Secret and personal-data scanner for brain content. Every brain file is injected into
// five people's agents, so anything that looks like a credential or client/customer data is rejected.

export interface Finding {
  line: number; // 1-based
  rule: string;
  reason: string;
  excerpt: string; // masked
}

interface Rule {
  id: string;
  reason: string;
  re: RegExp;
  /** Return false to ignore this match (a known placeholder or safe value). */
  keep?: (match: RegExpExecArray, line: string) => boolean;
}

const PLACEHOLDER = /^(?:<[^>]*>|\$\{?[A-Za-z_][\w]*\}?|\$env:\w+|%\w+%|x{3,}|\*{3,}|\.{3,}|changeme|example\w*|your[-_]\w+|redacted|placeholder|none|null|true|false|secrets\.\w+)$/i;

function looksLikeRealValue(v: string): boolean {
  const value = v.replace(/^["'`]|["'`,;]$/g, "");
  if (value.length < 8) return false;
  if (PLACEHOLDER.test(value)) return false;
  if (/^\$\{\{.*\}\}$/.test(value) || value.includes("${{")) return false; // GitHub Actions expression
  if (/^[a-z]+(?:[-_ ][a-z]+)*$/i.test(value)) return false; // plain words like "per-user"
  return /\d/.test(value) && /[A-Za-z]/.test(value);
}

const SAFE_EMAIL = /(?:@users\.noreply\.github\.com|@example\.(?:com|org|net)|@localhost|^git@github\.com|^noreply@|\.test$|\.invalid$)/i;

export const RULES: Rule[] = [
  { id: "private-key", reason: "private key block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { id: "github-token", reason: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { id: "anthropic-key", reason: "Anthropic API key or Claude OAuth token", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { id: "sk-key", reason: "API key (sk-..., the format several AI providers use)", re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { id: "aws-key", reason: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "google-key", reason: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: "slack-token", reason: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "discord-webhook", reason: "Discord webhook URL (it works as a password)", re: /discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]{20,}/gi },
  { id: "discord-token", reason: "Discord bot token", re: /\b[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,}\b/g },
  { id: "jwt", reason: "JSON web token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    id: "url-credentials",
    reason: "URL with a password in it",
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/gi,
    keep: (m) => !PLACEHOLDER.test(m[1]) && !m[1].startsWith("$"),
  },
  {
    id: "assignment",
    reason: "password, secret, token or key assigned a value",
    re: /(?<![A-Za-z])(?:password|passwd|pwd|secret|client[_-]?secret|token|api[_-]?key|access[_-]?key|auth[_-]?key)\b["']?\s*[:=]\s*(["'`]?[^\s"'`]+["'`]?)/gi,
    keep: (m) => looksLikeRealValue(m[1]),
  },
  // Customer data: the brain only ever holds totals.
  { id: "amazon-order-id", reason: "order ID (Amazon format; customer data must stay out of the brain, use totals)", re: /\b\d{3}-\d{7}-\d{7}\b/g },
  {
    id: "email",
    reason: "email address (personal data)",
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    keep: (m) => !SAFE_EMAIL.test(m[0]),
  },
  { id: "phone", reason: "phone number (personal data)", re: /(?<![\w.])\+\d{1,3}[ -]?\(?\d{2,4}\)?[ -]?\d{3,4}[ -]?\d{3,5}\b/g },
  { id: "cn-mobile", reason: "mobile number, China format (personal data)", re: /(?<![\w.-])1[3-9]\d{9}(?![\w.-])/g },
];

function mask(s: string): string {
  if (s.length <= 8) return "*".repeat(s.length);
  return s.slice(0, 4) + "…" + "*".repeat(Math.min(8, s.length - 4));
}

export function scan(text: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(line))) {
        if (rule.keep && !rule.keep(m, line)) continue;
        findings.push({ line: i + 1, rule: rule.id, reason: rule.reason, excerpt: mask(m[0]) });
        if (m[0].length === 0) rule.re.lastIndex++;
      }
    }
  });
  // One finding per line and rule is enough; a broad rule (sk-key) also matching a narrow one (anthropic-key) is noise.
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = `${f.line}:${f.rule === "anthropic-key" ? "sk-key" : f.rule}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
