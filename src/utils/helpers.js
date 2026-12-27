const { InvalidKey, InvalidValue } = require('./errors');

const maxKeyLength = 256;

// Keys that would land on Object.prototype when used as a property name.
// Assigning them into a plain object silently rewrites that object's prototype
// instead of storing data, so such a key can never be read back reliably.
const reservedKeyNames = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

// Quotes, slashes, null bytes and control characters are rejected because keys
// travel through SQL, JSON files and backup files, and a key containing any of
// them can break those encodings.
const invalidKeyPattern = /["';\\\/\x00-\x1F\x7F]/;

// Printable ASCII only: no normalisation and no surrogate checks needed.
const asciiKeyPattern = /^[\x20-\x7e]*$/;

function validateKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new InvalidKey('Key must be a non-empty string');
  }

  // ASCII keys cannot be re-normalised, so the Unicode checks below only need
  // to run for keys that actually contain non-ASCII text.
  const isAscii = asciiKeyPattern.test(key);

  if (!isAscii && key.normalize('NFC') !== key) {
    throw new InvalidKey('Key must be in Unicode NFC normalized form');
  }

  if (reservedKeyNames.has(key)) {
    throw new InvalidKey(`Key "${key}" is reserved`);
  }

  if (invalidKeyPattern.test(key)) {
    throw new InvalidKey('Key contains invalid characters (quotes, slashes, null bytes, or control characters)');
  }

  if (key.length > maxKeyLength) {
    throw new InvalidKey('Key is too long (max 256 chars)');
  }

  if (isAscii) {
    return;
  }

  for (const char of key) {
    const code = char.codePointAt(0);
    // A lone surrogate cannot be encoded as UTF-8, so the storage layer would
    // silently replace it and the key could never be read back.
    if (code >= 0xD800 && code <= 0xDFFF) {
      throw new InvalidKey('Key contains an unpaired surrogate code unit');
    }
    if (code >= 0xFDD0 && code <= 0xFDEF) {
      throw new InvalidKey('Key contains non-character Unicode code points');
    }
    if ((code & 0xFFFF) >= 0xFFFE) {
      throw new InvalidKey('Key contains invalid Unicode code points');
    }
  }
}

function validatePrefix(prefix) {
  if (typeof prefix !== 'string' || !prefix.trim()) {
    throw new InvalidKey('Prefix must be a non-empty string');
  }

  if (prefix.includes('\u0000')) {
    throw new InvalidKey('Prefix contains a null byte');
  }
}

function validateValue(value) {
  if (value === undefined) {
    throw new InvalidValue('Value cannot be undefined');
  }

  if (typeof value === 'function') {
    throw new InvalidValue('Value cannot be a function');
  }

  if (typeof value === 'symbol') {
    throw new InvalidValue('Value cannot be a symbol');
  }
}

function isValidKeyName(key) {
  return typeof key === 'string' && key.length > 0 && !reservedKeyNames.has(key);
}

/**
 * Replace absolute filesystem paths inside an error message with their basename.
 * Error messages end up in logs and in bug reports; the directory layout of the
 * machine that produced them is not part of the failure.
 * @param {string} message Message to redact
 * @param {string[]} [paths] Known paths to redact
 * @returns {string} Redacted message
 */
function basenameOf(value) {
  const parts = String(value).split(/[\\/]/);
  return parts[parts.length - 1];
}

function redactPaths(message, paths = []) {
  if (typeof message !== 'string' || message.length === 0) {
    return String(message);
  }

  let output = message;
  const known = new Set(paths.filter(p => typeof p === 'string' && p.length > 1));

  for (const target of known) {
    output = output.split(target).join(basenameOf(target));
  }

  // Quoted paths can contain spaces, so they are reduced as a whole before the
  // unquoted pass below.
  output = output.replace(/'([^']*)'|"([^"]*)"/g, (match, single, double) => {
    const value = single === undefined ? double : single;

    if (!/[\\/]/.test(value)) {
      return match;
    }

    const quote = single === undefined ? '"' : "'";
    return `${quote}${basenameOf(value)}${quote}`;
  });

  // Any remaining absolute path (unix or windows) is reduced to its basename so
  // SQLite and Node error strings cannot leak the working directory either.
  output = output.replace(/(?:\/[^\s'":()\[\]]+)+/g, match => basenameOf(match));
  output = output.replace(/[A-Za-z]:\\[^\s'":()\[\]]+/g, match => basenameOf(match));

  return output;
}

module.exports = {
  validateKey,
  validatePrefix,
  validateValue,
  isValidKeyName,
  redactPaths,
  reservedKeyNames,
  maxKeyLength
};
