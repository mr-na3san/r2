function decodeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function pickTag(text, tag) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(text);
  return match ? decodeXml(match[1]) : null;
}

function matchAll(text, tag) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const pattern = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g');
  const found = [];
  let match = pattern.exec(text);
  while (match) {
    found.push(match[1]);
    match = pattern.exec(text);
  }
  return found;
}

function stripQuotes(value) {
  if (value === undefined || value === null) return null;
  return String(value).replace(/^"|"$/g, '');
}

module.exports = { decodeXml, escapeXml, pickTag, matchAll, stripQuotes };
