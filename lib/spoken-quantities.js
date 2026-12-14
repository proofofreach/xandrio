'use strict';

const {
  integerToCardinalWords,
  integerToOrdinalWords,
  numericOrdinalToWords,
  yearToWords,
  scaledAmountToWords,
  currencyAmountToWords
} = require('./tts-number-words');

// Values stay decimal strings until the grammar accepts them. Never round a
// monetary amount to fit a supported currency or let part of an ID through.
const locales = {
  fr: () => require('n2words/fr-FR'),
  de: () => require('n2words/de-DE'),
  es: () => require('n2words/es-ES'),
  it: () => require('n2words/it-IT'),
  pt: () => require('n2words/pt-PT'),
  ja: () => require('n2words/ja-JP'),
  ru: () => require('n2words/ru-RU')
};
const currencies = new Map(
  Object.entries({
    $: 'USD',
    US$: 'USD',
    CA$: 'CAD',
    A$: 'AUD',
    '€': 'EUR',
    '£': 'GBP',
    '¥': 'JPY',
    'CN¥': 'CNY',
    'JP¥': 'JPY',
    RMB: 'CNY',
    '₽': 'RUB',
    '₹': 'INR'
  })
);
for (const code of [...currencies.values()]) currencies.set(code, code);
const money = [...currencies.keys()]
  .sort((a, b) => b.length - a.length)
  .map(RegExp.escape)
  .join('|');
const units = {
  kg: ['kilogram', 'kilograms'],
  km: ['kilometer', 'kilometers'],
  cm: ['centimeter', 'centimeters'],
  mm: ['millimeter', 'millimeters'],
  mg: ['milligram', 'milligrams'],
  ml: ['milliliter', 'milliliters'],
  mL: ['milliliter', 'milliliters'],
  lb: ['pound', 'pounds'],
  lbs: ['pound', 'pounds'],
  '°C': ['degree Celsius', 'degrees Celsius'],
  '°F': ['degree Fahrenheit', 'degrees Fahrenheit']
};
const percent = {
  en: 'percent',
  fr: 'pour cent',
  de: 'Prozent',
  es: 'por ciento',
  pt: 'por cento',
  it: 'per cento'
};
const amount = '[.,]\\d{1,8}|\\d{1,15}(?:(?:[.,]\\d{1,15})|(?:[ \\u00a0\\u202f]\\d{3}(?!\\d))){0,5}';
const sign = '[−+-]?';
const scales = ['thousand', 'million', 'billion', 'trillion'];
const wordSuffixes = [...scales, 'st', 'nd', 'rd', 'th'].flatMap(word => [word, word.toUpperCase()]);
const suffix = [money, '%', '¢', ...Object.keys(units), ...wordSuffixes].join('|');
const number = new RegExp(
  '(?<![\\p{L}\\p{N}_])(?<!\\d[.,/])' +
    '(?:' +
    '(?<iso>\\d{4}-\\d\\d-\\d\\d)|' +
    '(?:(?<mixed>\\d{1,4})[ \\t])?(?<fraction>\\d{1,3}/\\d{1,3})|' +
    '(?<sign>' +
    sign +
    ')(?:(?<currency>' +
    money +
    ')[ \\t\\u00a0\\u202f]*(?<innerSign>' +
    sign +
    '))?' +
    '(?<amount>' +
    amount +
    ')(?:[ \\t\\u00a0\\u202f]*(?<suffix>' +
    suffix +
    '))?' +
    ')(?![\\p{L}\\p{N}_]|[.,/]\\d)',
  'gu'
);

const decimalMarks = new Map();
function decimalMark(language) {
  if (!decimalMarks.has(language)) {
    const part = new Intl.NumberFormat(language).formatToParts(1.5).find(p => p.type === 'decimal');
    decimalMarks.set(language, part?.value || '.');
  }
  return decimalMarks.get(language);
}

function parseDecimal(input, language, monetary) {
  const raw = input.replace(/[\u00a0\u202f]/g, ' ');
  const mark = decimalMark(language);
  const last = raw.match(/([.,])(\d+)$/);
  // A single separator followed by three digits can be a thousands mark.
  // For money, two separators or an explicit minor unit disambiguate it.
  const decimal = last && (last[1] === mark || (monetary && last[2].length <= 2));
  const fraction = decimal ? last[2] : '';
  const whole = decimal ? raw.slice(0, -fraction.length - 1) || '0' : raw;
  const sep = whole.match(/\D/)?.[0];
  if (sep && ((decimal && sep === last[1]) || !/^\d{1,3}([., ])\d{3}(?:\1\d{3})*$/.test(whole))) return null;
  const digits = whole.replace(/[., ]/g, '');
  if (digits.length > 15 || fraction.length > 8) return null;
  return { digits, fraction, value: digits + (fraction ? '.' + fraction : '') };
}

function cardinal(parsed, language) {
  if (language !== 'en') return locales[language]().toCardinal(parsed.value);
  const first = integerToCardinalWords(parsed.digits);
  return first + (parsed.fraction ? ' point ' + [...parsed.fraction].map(integerToCardinalWords).join(' ') : '');
}

function speakMoney(parsed, symbol, language, scale) {
  const code = currencies.get(symbol) || symbol;
  const { value, digits, fraction } = parsed;
  if (language === 'en' && scale) {
    const words = scaledAmountToWords(value, scale);
    const name = {
      USD: 'dollars',
      EUR: 'euros',
      JPY: 'yen',
      GBP: 'pounds',
      CNY: 'yuan',
      CAD: 'Canadian dollars',
      AUD: 'Australian dollars'
    }[code];
    return words && name ? words + ' ' + (code === 'USD' && symbol !== '$' ? 'US ' : '') + name : null;
  }
  if (scale || fraction.length > 2 || (code === 'JPY' && fraction)) return null;
  if (language === 'en') {
    if (code === 'CNY') return cardinal(parsed, language) + ' yuan';
    if (code === 'INR' && !fraction) return cardinal(parsed, language) + (digits === '1' ? ' rupee' : ' rupees');
    const base = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€', JPY: '¥' }[code];
    if (!base) return null;
    const spoken = currencyAmountToWords(base, value);
    const qualifier = { USD: 'US', CAD: 'Canadian', AUD: 'Australian' }[code];
    return qualifier && symbol !== '$' ? spoken.replace(/\b(dollars?|cents?)\b/, qualifier + ' $1') : spoken;
  }
  const words = locales[language]();
  if (words.currencyValues?.currency.includes(code)) return words.toCurrency(value, { currency: code });
  if (language === 'fr' && code === 'USD') {
    const cents = Number(fraction.padEnd(2, '0'));
    const parts = [];
    if (Number(digits) || !cents)
      parts.push(
        words.toCardinal(digits) +
          ' dollar' +
          (Number(digits) > 1 ? 's' : '') +
          (symbol === '$' ? '' : Number(digits) > 1 ? ' américains' : ' américain')
      );
    if (cents) parts.push(words.toCardinal(cents) + ' cent' + (cents > 1 ? 's' : ''));
    return parts.join(' et ');
  }
  return null;
}

function dateWords(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.toISOString().slice(0, 10) !== iso) return null;
  return (
    date.toLocaleString('en-US', { timeZone: 'UTC', month: 'long' }) +
    ' ' +
    integerToOrdinalWords(day) +
    ', ' +
    yearToWords(year)
  );
}

function temporal(text, start, end) {
  const before = text.slice(Math.max(0, start - 32), start);
  if (start === 0 && end === text.length) return true;
  if (
    /^\s+(?:dollars?|pounds?|euros?|yen|bonds?|shares?|units?|people|miles?|met(?:er|re)s?|feet|kg|km|percent|million|billion|trillion)\b/i.test(
      text.slice(end, end + 28)
    )
  )
    return false;
  return /\b(?:in|since|during|before|after|until|by|from|to|through|between|and|of|year|circa|around|January|February|March|April|May|June|July|August|September|October|November|December)\s+$/i.test(
    before
  );
}

// The same glyph denotes two currencies. Explicit codes bypass inference.
// Consider only this clause, never another amount or a previous sentence.
function resolveYenOrYuan(text, start, end) {
  const boundary = /[¥.!?;,\n]|\b(?:and|but|or)\b/iu;
  const clause =
    text
      .slice(Math.max(0, start - 60), start)
      .split(boundary)
      .at(-1) +
    ' ' +
    text.slice(end, end + 60).split(boundary)[0];
  const china = /\b(?:CN[YH]|RMB|renminbi|yuan|Chinese|China|Shanghai|Beijing)\b/i.test(clause);
  const japan = /\b(?:JPY|yen|Japanese|Japan|Tokyo|Kyoto)\b/i.test(clause);
  if (china && japan) return null;
  return china ? 'CNY' : 'JPY';
}

function interpretation(match, text, language) {
  const { iso, mixed, fraction, currency, amount, suffix, innerSign } = match.groups;
  if (match.groups.sign && innerSign) return null;
  const sign = match.groups.sign || innerSign;
  const en = language === 'en',
    start = match.index,
    end = start + match[0].length;
  const prefix = text.slice(Math.max(0, start - 28), start);
  if (/\b(?:ISBN|invoice|code|version|docket|serial|ID|ref)\s*[:#]?\s*$/i.test(prefix)) return null;
  if (iso) return en && !/[-/]/.test(prefix.slice(-1)) ? ['date', dateWords(iso)] : null;
  if (fraction) {
    if (!en || /[-/]/.test(prefix.slice(-1)) || /\b(?:on|date|dated|page|pages|figure|section)\s+$/i.test(prefix))
      return null;
    const [a, b] = fraction.split('/').map(Number);
    if (
      !a ||
      a >= b ||
      ![2, 3, 4, 5, 6, 8, 10, 12, 16, 32, 64].includes(b) ||
      (!/^\s+of\b/i.test(text.slice(end, end + 10)) &&
        !/^\s+(?:cup|inch|mile|pound|teaspoon|tablespoon|hour|kg|km)s?\b/i.test(text.slice(end, end + 24)))
    )
      return null;
    const denominator = b === 2 ? 'half' : b === 4 ? 'quarter' : integerToOrdinalWords(b);
    const whole = mixed ? integerToCardinalWords(mixed) + ' and ' : '';
    return ['fraction', whole + integerToCardinalWords(a) + ' ' + denominator + (a > 1 ? 's' : '')];
  }
  const scale = scales.includes(suffix?.toLowerCase()) ? suffix.toLowerCase() : null;
  const tailCurrency = currencies.has(suffix);
  let symbol = currency || (tailCurrency && suffix);
  if (symbol === '¥' && en) symbol = resolveYenOrYuan(text, start, end);
  if ((currency && suffix && !scale) || (sign && (!en || /[\d./]/.test(prefix.slice(-1))))) return null;
  const parsed = parseDecimal(amount, language, Boolean(symbol));
  if (!parsed) return null;
  const signed = sign ? (sign === '+' ? 'plus ' : 'minus ') : '';
  if (currency || tailCurrency) {
    if (!symbol) return null;
    const rendered = speakMoney(parsed, symbol, language, scale);
    return rendered ? ['money', signed + rendered] : null;
  }
  if (suffix === '%')
    return percent[language] ? ['percent', signed + cardinal(parsed, language) + ' ' + percent[language]] : null;
  if (!en) return null;
  if (scale) return ['scale', signed + scaledAmountToWords(parsed.value, scale)];
  if (suffix === '¢')
    return parsed.fraction
      ? null
      : ['money', signed + cardinal(parsed, language) + (Number(parsed.value) === 1 ? ' cent' : ' cents')];
  if (Object.hasOwn(units, suffix))
    return [
      'measure',
      signed + cardinal(parsed, language) + ' ' + units[suffix][Number(parsed.value) !== 1 ? 1 : 0]
    ];
  if (sign) return null;
  if (suffix)
    return !parsed.fraction && match[0].endsWith(amount + suffix)
      ? ['ordinal', numericOrdinalToWords(parsed.digits, suffix)]
      : null;
  if (/^(?:1[1-9]\d{2}|20\d{2})$/.test(amount) && temporal(text, start, end)) return ['year', yearToWords(amount)];
  if (amount.includes(',') && !parsed.fraction) return ['cardinal', integerToCardinalWords(parsed.digits)];
  return null;
}

function recognizeQuantities(text, language, add) {
  if (!/\d/.test(text) || (language !== 'en' && !Object.hasOwn(locales, language))) return;
  for (const match of text.matchAll(number)) {
    const candidate = interpretation(match, text, language);
    if (candidate?.[1]) add(match.index, match[0].length, ...candidate);
  }
}

// A format such as €1.230,50 establishes both separators. Do not
// extrapolate from a single price or combine different currency markers.
function observeMoneyFormats(text, formats) {
  for (const {
    groups: { currency, amount, suffix }
  } of text.matchAll(number)) {
    const marker = currency || suffix;
    if (!currencies.has(marker)) continue;
    const match = amount?.match(/^\d{1,3}([.,])\d{3}(?:\1\d{3})*([.,])\d{2}$/);
    if (!match || match[1] === match[2]) continue;
    const prior = formats.get(marker);
    if (!prior) formats.set(marker, { separator: match[1], count: 1 });
    else if (prior.separator !== match[1]) prior.separator = null;
    else prior.count++;
  }
}

function applyMoneyFormats(text, formats, add) {
  if (!formats.size) return;
  for (const match of text.matchAll(number)) {
    const { currency, suffix, amount } = match.groups;
    const format = formats.get(currency || suffix);
    if (!format?.separator || format.count < 2 || !/^\d{1,3}([.,])\d{3}(?:\1\d{3})*$/.test(amount)) continue;
    if (!amount.includes(format.separator)) continue;
    const clarified = match[0].replaceAll(format.separator, '');
    add(match.index, match[0], 'currency-grouping', clarified);
  }
}

module.exports = { recognizeQuantities, observeMoneyFormats, applyMoneyFormats };
