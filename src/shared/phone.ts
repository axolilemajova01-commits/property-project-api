/**
 * A phone number in one form (+27821234567), or undefined if it can't be one. South African numbers
 * can be typed as 082 123 4567; any other country's needs its code, such as +44.
 */
export function parsePhone(text: string) {
  const typed = text.trim().replace(/[\s().-]/g, '')
  const full = typed
    .replace(/^00/, '+')
    .replace(/^27(?=\d{9}$)/, '+27')
    .replace(/^0(?=\d{9}$)/, '+27')
  const valid = full.startsWith('+27') ? /^\+27[1-9]\d{8}$/ : /^\+[1-9]\d{7,14}$/
  return valid.test(full) ? full : undefined
}
/** How people read it: 082 123 4567 for South African numbers, unchanged for others. */
export function phoneLabel(phone: string) {
  return phone.replace(/^\+27(\d{2})(\d{3})(\d{4})$/, '0$1 $2 $3')
}
