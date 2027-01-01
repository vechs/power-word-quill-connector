// Pure syntax shared with the optional link checker. No Foundry globals.
export const WIKI = /\[\[((?![dD][0-9])\p{L}[\p{L}\p{M}\p{N} '‘’&.,:()–—-]{0,79})(?:\|([a-zA-Z][a-zA-Z0-9-]{0,31}))?\]\]/gu;

// Keep inline rolls and malformed/nested links out of the wire format. The
// caller still applies the normal plain-text restrictions to the entire field.
export function validWiki(text) {
  if (typeof text !== "string" || /\[\[\[|\]\][\]{]/.test(text)) return false;
  return !/\[\[|\]\]/.test(text.replace(WIKI, (token, name) => name.endsWith(" ") ? token : ""));
}
