// Browser-only matching. Rules emit fixed phrases, never captured text.
type Rule = readonly [string, RegExp]
const symptoms: Rule[] = [
  ['Sign-in fails', /\b(?:(?:can(?:not|'t)|unable to|failed to) (?:log|sign) ?in|(?:login|log in|sign in|authentication) (?:fail(?:ed|s|ure)?|error|not working)|locked out)\b/],
  ['Permission denied', /\b(?:(?:access|permission|permissions) (?:is |are )?denied|insufficient permissions|forbidden)\b/],
  ['Connection lost', /\b(?:(?:network|wi ?fi|internet|vpn|connection) (?:is |keeps )?(?:down|offline|unavailable|lost|dropping|disconnected|outage)|lost (?:my |the )?connection|no (?:internet|connectivity)|can(?:not|'t) connect)\b/],
  ['Network is slow', /\b(?:slow (?:internet|network|wi ?fi|vpn)|(?:internet|network|wi ?fi|vpn) (?:is )?slow|high latency|packet loss)\b/],
  ['Application crashes', /\b(?:crashes|crashed|keeps crashing|app crash|application crash|crash on startup|closes unexpectedly)\b/],
  ['Unexpected application behavior', /\b(?:unexpected (?:behavior|behaviour|error)|app freezes|application freezes|software bug)\b/],
  ['Device will not start', /\b(?:device|laptop|desktop|computer|pc) (?:won't|will not|cannot|does not|doesn't) (?:boot|start|turn on|power on)\b/],
  ['Peripheral malfunction', /\b(?:printer|mouse|keyboard|monitor|scanner) (?:is |has )?(?:broken|offline|jammed|not working|stopped working|malfunctioning)\b/],
  ['Service unavailable', /\b(?:service (?:is )?(?:unavailable|down|offline|outage))\b/],
]

function onlyMatch(text: string, rules: Rule[]): string {
  const matches = rules.filter(([, pattern]) => pattern.test(text))
  return matches.length === 1 ? matches[0][0] : ''
}

const scopes: Rule[] = [
  ['One person', /\b(?:(?:one|single|1) (?:person|user|employee)|only me|just me|i (?:can't|cannot|can still|am unable to) work)\b/],
  ['A team', /\b(?:(?:our|my|the|a|entire|whole|one|single) team|team (?:cannot|can't|is blocked|can still))\b/],
  ['Multiple teams', /\b(?:(?:multiple|several|both|all|two|three) teams|company wide|organization wide|entire company)\b/],
]

function impactPhrase(text: string) {
  const scope = onlyMatch(text, scopes)
  if (!scope || /\b(?:impact unknown|unknown impact|unaffected|not affected|not blocked|no impact)\b/.test(text)) return ''
  const blocked = /\b(?:(?:cannot|can't|unable to) (?:work|continue|proceed)|(?:is |are |completely |team )blocked|work (?:has )?stopped)\b/.test(text)
  const workaround = /\b(?:with (?:a |the )?workaround|using (?:a |the )?workaround|workaround (?:is )?(?:available|works))\b/.test(text)
  if (blocked === workaround || (blocked && /\bcan still work\b/.test(text))) return ''
  return scope + (blocked ? ' cannot work' : ' can continue with a workaround')
}

export function suggestTriage(title: string, description: string, options: { symptoms: string[]; impacts: string[] }) {
  const text = [title, description].map(value =>
    value.toLowerCase().replace(/\u2019/g, "'").replace(/[-\s]+/g, ' '),
  ).join('. ')
  const symptom = /\b(?:no longer|resolved|fixed|not (?:a |an )?(?:network|slow|down|crashing|unavailable|offline)|no (?:crashes|issues))\b/.test(text)
    ? '' : onlyMatch(text, symptoms)
  const impact = impactPhrase(text)
  return {
    symptom: options.symptoms.includes(symptom) ? symptom : '',
    impact: options.impacts.includes(impact) ? impact : '',
  }
}
