const env = require('../../config/env');
const logger = require('../../utils/logger');

// Suggestions for the name of a role in the other languages of the app. Somebody reads them before they are saved.
//  1. Titles that schools use often, from this list: right, and without asking anybody.
//  2. Google Cloud Translation, when GOOGLE_TRANSLATE_KEY is set (500,000 characters a month are free).
//  3. The address that Google's own small tools use: free, no key, good, but Google promises nothing about it and at times answers with a
//     page for robots instead.
//  4. MyMemory: free and without a key, some 5,000 characters a day for each server.
// Only the name of a role is ever sent, nothing about a person or a school.
const LANGUAGES = ['en', 'hi', 'mr', 'gu'];
const TITLES = [
  { en: 'Project Head', mr: 'प्रकल्प प्रमुख', hi: 'परियोजना प्रमुख', gu: 'પ્રોજેક્ટ વડા' },
  { en: 'Project Coordinator', mr: 'प्रकल्प समन्वयक', hi: 'परियोजना समन्वयक', gu: 'પ્રોજેક્ટ સંયોજક' },
  { en: 'Coordinator', mr: 'समन्वयक', hi: 'समन्वयक', gu: 'સંયોજક' },
  { en: 'Principal', mr: 'मुख्याध्यापक', hi: 'प्रधानाचार्य', gu: 'આચાર્ય' },
  { en: 'Vice Principal', mr: 'उपमुख्याध्यापक', hi: 'उप प्रधानाचार्य', gu: 'ઉપાચાર્ય' },
  { en: 'Teacher', mr: 'शिक्षक', hi: 'शिक्षक', gu: 'શિક્ષક' },
  { en: 'Assistant Teacher', mr: 'सहाय्यक शिक्षक', hi: 'सहायक शिक्षक', gu: 'સહાયક શિક્ષક' },
  { en: 'Supervisor', mr: 'पर्यवेक्षक', hi: 'पर्यवेक्षक', gu: 'નિરીક્ષક' },
  { en: 'Accountant', mr: 'लेखापाल', hi: 'लेखापाल', gu: 'હિસાબનીશ' },
  { en: 'Volunteer', mr: 'स्वयंसेवक', hi: 'स्वयंसेवक', gu: 'સ્વયંસેવક' },
  { en: 'Counsellor', mr: 'समुपदेशक', hi: 'परामर्शदाता', gu: 'સલાહકાર' },
  { en: 'Librarian', mr: 'ग्रंथपाल', hi: 'पुस्तकालयाध्यक्ष', gu: 'ગ્રંથપાલ' },
];
const plain = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');

// The language a name is written in: its letters say so. Marathi and Hindi share theirs; then it is the one the person reads.
function languageOf(text, reads) {
  if (/\p{Script=Gujarati}/u.test(text)) return 'gu';
  if (/\p{Script=Devanagari}/u.test(text)) return reads === 'hi' ? 'hi' : 'mr';
  return 'en';
}

const ask = async (url, options) => {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
};
async function googleCloud(text, from, to) {
  const body = await ask('https://translation.googleapis.com/language/translate/v2', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GOOGLE_TRANSLATE_KEY },
    body: JSON.stringify({ q: text, source: from, target: to, format: 'text' }),
  });
  return body.data.translations[0].translatedText;
}
async function googleFree(text, from, to) {
  const query = new URLSearchParams({ client: 'gtx', sl: from, tl: to, dt: 't', q: text });
  const [parts] = await ask(`https://translate.googleapis.com/translate_a/single?${query}`);
  return parts.map(([part]) => part).join('');
}
async function myMemory(text, from, to) {
  const body = await ask(`https://api.mymemory.translated.net/get?${new URLSearchParams({ q: text, langpair: `${from}|${to}` })}`);
  // When the free amount of the day is used up it answers with a warning in the place of the translation.
  if (Number(body.responseStatus) !== 200 || /MYMEMORY WARNING/i.test(body.responseData?.translatedText)) throw new Error(`status ${body.responseStatus}`);
  return body.responseData.translatedText;
}

// The answer in the letters of its language, short enough to be a title; anything else is no translation.
const LETTERS = { en: /\p{Script=Latin}/u, hi: /\p{Script=Devanagari}/u, mr: /\p{Script=Devanagari}/u, gu: /\p{Script=Gujarati}/u };
const usable = (s, to) => (typeof s === 'string' && s.trim().length <= 60 && LETTERS[to].test(s) ? s.trim() : null);

const known = new Map(); // asked once, not again until the next start
async function one(text, from, to) {
  const key = `${from}|${to}|${plain(text)}`;
  if (known.has(key)) return known.get(key);
  for (const service of [env.GOOGLE_TRANSLATE_KEY && googleCloud, googleFree, myMemory].filter(Boolean)) {
    try {
      const found = usable(await service(text, from, to), to);
      if (!found) continue;
      if (known.size >= 1000) known.clear();
      known.set(key, found);
      return found;
    } catch (err) {
      logger.warn({ service: service.name, reason: err.message, to }, 'no translation'); // never the text
    }
  }
  return null;
}

// { mr, hi, gu, en } without the language of `text` itself, and without those for which nothing was found.
async function suggest(text, reads) {
  const from = languageOf(text, reads);
  const title = TITLES.find((x) => plain(x[from]) === plain(text));
  const others = LANGUAGES.filter((to) => to !== from);
  const found = await Promise.all(others.map(async (to) => [to, title ? title[to] : await one(text, from, to)]));
  return Object.fromEntries(found.filter(([, s]) => s));
}

module.exports = { LANGUAGES, languageOf, suggest };
