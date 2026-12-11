// Password rules shared by the sign-up form (live feedback) and the API (enforcement),
// so the two can never disagree about what counts as strong.

export const passwordMinLength = 8
export const passwordMaxLength = 128

export type PasswordRule = {
  id: 'length' | 'case' | 'number' | 'symbol' | 'personal'
  label: string
  error: string
  met: boolean
}
export type PasswordStrength = 'Too weak' | 'Weak' | 'Fair' | 'Good' | 'Strong'
export type PasswordCheck = {
  rules: PasswordRule[]
  ok: boolean
  score: 0 | 1 | 2 | 3 | 4
  strength: PasswordStrength
}

// Passwords that appear at the top of breach lists, plus obvious site-specific ones.
const common = new Set([
  'password',
  'password1',
  'password12',
  'password123',
  'passw0rd',
  'p@ssw0rd',
  'p@ssword',
  'qwerty',
  'qwerty123',
  'qwertyuiop',
  'abc123',
  'abcd1234',
  'letmein',
  'welcome',
  'welcome1',
  'welcome123',
  'admin',
  'admin123',
  'iloveyou',
  'monkey',
  'dragon',
  'football',
  'sunshine',
  'princess',
  'trustno1',
  'starwars',
  'whatever',
  'baseball',
  'master',
  'superman',
  'changeme',
  '12345678',
  '123456789',
  '1234567890',
  '11111111',
  '00000000',
  '87654321',
  '1q2w3e4r',
  'zaq12wsx',
  'ntlo',
  'ntlo123',
  'ntlo2026',
  'southafrica',
  'johannesburg',
  'pretoria',
  'capetown',
  'durban',
])

/** Strips separators and common letter-for-number swaps so "P@ssw0rd!" still matches "password". */
function normalise(value: string) {
  return value
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/3/g, 'e')
    .replace(/[1!|]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[5$]/g, 's')
    .replace(/7/g, 't')
    .replace(/[^a-z0-9]/g, '')
}

// Words that make a password guessable wherever they appear, e.g. "MyPassword#7".
const commonRoots = [
  'password',
  'qwerty',
  'letmein',
  'welcome',
  'iloveyou',
  'admin',
  '12345',
  'abc123',
  'ntlo',
]

function isPersonal(password: string, context: { name?: string; email?: string }) {
  const lower = password.toLowerCase()
  const plain = normalise(password)
  // People often pad a common password with digits and symbols: "Password123!" is still "password".
  const core = lower.replace(/[^\p{L}]+$/u, '')
  if (common.has(lower) || common.has(plain) || common.has(core) || common.has(normalise(core))) return true
  if (commonRoots.some(root => lower.includes(root) || plain.includes(root))) return true
  if (/^(.)\1+$/.test(password)) return true
  const words = [
    ...(context.name ?? '').toLowerCase().split(/\s+/),
    (context.email ?? '').toLowerCase().split('@')[0] ?? '',
  ]
    .map(word => word.replace(/[^a-z0-9]/g, ''))
    .filter(word => word.length >= 3)
  return words.some(word => lower.includes(word) || plain.includes(word))
}

export function checkPassword(
  password: string,
  context: { name?: string; email?: string } = {},
): PasswordCheck {
  const rules: PasswordRule[] = [
    {
      id: 'length',
      label: `At least ${passwordMinLength} characters`,
      error: `Use at least ${passwordMinLength} characters.`,
      met: password.length >= passwordMinLength && password.length <= passwordMaxLength,
    },
    {
      id: 'case',
      label: 'Upper and lowercase letters',
      error: 'Use both uppercase and lowercase letters.',
      met: /\p{Lu}/u.test(password) && /\p{Ll}/u.test(password),
    },
    {
      id: 'number',
      label: 'At least one number',
      error: 'Add at least one number.',
      met: /\d/.test(password),
    },
    {
      id: 'symbol',
      label: 'At least one symbol, like ! ? # or @',
      error: 'Add at least one symbol, like ! ? # or @.',
      met: /[^\p{L}\d]/u.test(password),
    },
    {
      id: 'personal',
      label: 'Not a common password or your name or email',
      error: 'Avoid common passwords and your name or email.',
      met: password.length > 0 && !isPersonal(password, context),
    },
  ]
  if (password.length > passwordMaxLength)
    rules[0] = { ...rules[0], error: `Use ${passwordMaxLength} characters or fewer.` }

  const ok = rules.every(rule => rule.met)
  const met = rules.filter(rule => rule.met).length
  // Required rules get you to "Good"; extra length is what makes a password "Strong".
  const score = (
    !password ? 0 : !ok ? Math.min(2, Math.max(0, met - 2)) : password.length >= 12 ? 4 : 3
  ) as PasswordCheck['score']
  const strength = (['Too weak', 'Weak', 'Fair', 'Good', 'Strong'] as const)[score]
  return { rules, ok, score, strength }
}
