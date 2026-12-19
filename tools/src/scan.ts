// Secret and personal-data scanner for brain content. Every brain file is handed to every
// teammate's agent, so anything that looks like a credential or client/customer data is rejected.
// The token rules are anchored to a provider's own prefix (ghp_, sk_live_, glpat-, ...) or to a name
// that says "this is a secret" (PGPASSWORD=, Bearer). There are deliberately no card-number, IBAN or
// SSN rules: long digit strings in a brain are nearly always IDs, and a save blocked by a false alarm
// costs a team more than the rule would protect.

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

/** Code that reads the value from the environment ("process.env.API_TOKEN_V2"): the name of a secret, not the secret. */
const READS_ENV = /^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|System\.getenv|env|ENV)[.[(]/;

function looksLikeRealValue(v: string): boolean {
  const value = v.replace(/^["'`]|["'`,;]$/g, "");
  if (value.length < 8) return false;
  if (PLACEHOLDER.test(value)) return false;
  if (/^\$\{\{.*\}\}$/.test(value) || value.includes("${{")) return false; // GitHub Actions expression
  if (value.startsWith("$(")) return false; // shell command substitution: the value comes from a command, it isn't written here
  if (READS_ENV.test(value)) return false;
  if (/^[a-z]+(?:[-_ ][a-z]+)*$/i.test(value)) return false; // plain words like "per-user"
  return /\d/.test(value) && /[A-Za-z]/.test(value);
}

/** Only a few different characters ("xxxxxxxxxxxxxxxx", "0000000000000000"): what docs write where a key would go. */
function filler(key: string): boolean {
  return new Set(key).size < 5;
}

/**
 * What follows a provider's prefix looks like a key the provider made up: it has a digit or mixes upper
 * and lower case. "your-personal-access-token" or "YOURSECRETKEYGOESHERE" after the prefix is how people
 * write "the key goes here"; a generated key of this length is next to never all letters in one case.
 */
function generated(key: string): boolean {
  return !filler(key) && (/\d/.test(key) || (/[a-z]/.test(key) && /[A-Z]/.test(key)));
}

/**
 * Made of words and short numbers ("process.env.API_TOKEN_V2", "your-api-token-here"): the name of a
 * token, not a token. A generated token mixes digits into its letters.
 */
function wordLike(v: string): boolean {
  return v.split(/[._~+\/=-]+/).filter(Boolean).every((part) => /^(?:[A-Za-z]+\d{0,2}|\d{1,4})$/.test(part));
}

function looksLikeToken(v: string): boolean {
  return /\d/.test(v) && /[A-Za-z]/.test(v) && !filler(v) && !wordLike(v);
}

const SAFE_EMAIL = /(?:@users\.noreply\.github\.com|@example\.(?:com|org|net)|@localhost|^git@github\.com|^noreply@|\.test$|\.invalid$)/i;

export const RULES: Rule[] = [
  { id: "private-key", reason: "private key block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { id: "github-token", reason: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { id: "anthropic-key", reason: "Anthropic API key or Claude OAuth token", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { id: "sk-key", reason: "API key (sk-..., the format several AI providers use)", re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  // Provider prefixes followed by a key of real length that looks generated; "sk_test_xxx", a run of one
  // character and plain words after the prefix are how docs show the format.
  { id: "stripe-key", reason: "Stripe secret or restricted key", re: /\b[sr]k_(?:live|test)_([A-Za-z0-9]{16,})/g, keep: (m) => generated(m[1]) },
  { id: "stripe-webhook-secret", reason: "Stripe webhook secret", re: /\bwhsec_([A-Za-z0-9+\/]{20,})/g, keep: (m) => generated(m[1]) },
  { id: "gitlab-token", reason: "GitLab token", re: /\bglpat-([A-Za-z0-9_-]{20,})/g, keep: (m) => generated(m[1]) },
  { id: "npm-token", reason: "token for npm", re: /\bnpm_([A-Za-z0-9]{36,})/g, keep: (m) => generated(m[1]) },
  { id: "huggingface-token", reason: "Hugging Face token", re: /\bhf_([A-Za-z0-9]{30,})/g, keep: (m) => generated(m[1]) },
  { id: "sendgrid-key", reason: "SendGrid API key", re: /\bSG\.([A-Za-z0-9_-]{20,})\.([A-Za-z0-9_-]{40,})/g, keep: (m) => generated(m[1] + m[2]) },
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
  {
    // PGPASSWORD=..., AUTHTOKEN=...: the rule above wants a non-letter before "password", which an
    // environment variable written as one word doesn't have. Upper case only, so prose stays out of it.
    id: "env-secret",
    reason: "password, secret or token in an environment variable",
    re: /\b[A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN)\b["']?\s*[:=]\s*(["'`]?[^\s"'`]+["'`]?)/g,
    keep: (m) => looksLikeRealValue(m[1]),
  },
  {
    id: "bearer-token",
    reason: "bearer token",
    re: /\bBearer\s+["'`]?([A-Za-z0-9._~+\/-]{20,}=*)/gi,
    keep: (m) => looksLikeToken(m[1]),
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

/** A broad rule and the narrow one that says the same thing better: only one of the pair is reported per line. */
const SAME_AS: Record<string, string> = { "anthropic-key": "sk-key", "env-secret": "assignment" };

export function scan(text: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  lines.forEach((line, i) => {
    const hits: (Finding & { start: number; end: number })[] = [];
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(line))) {
        if (rule.keep && !rule.keep(m, line)) continue;
        hits.push({ line: i + 1, rule: rule.id, reason: rule.reason, excerpt: mask(m[0]), start: m.index, end: m.index + m[0].length });
        if (m[0].length === 0) rule.re.lastIndex++;
      }
    }
    // "Bearer <a token another rule knows by its prefix>": the other rule names it better.
    for (const h of hits) {
      if (h.rule === "bearer-token" && hits.some((o) => o.rule !== h.rule && o.start < h.end && h.start < o.end)) continue;
      findings.push({ line: h.line, rule: h.rule, reason: h.reason, excerpt: h.excerpt });
    }
  });
  // One finding per line and rule is enough; a broad rule (sk-key) also matching a narrow one (anthropic-key) is noise.
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = `${f.line}:${SAME_AS[f.rule] ?? f.rule}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
