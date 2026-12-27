const typeMarker = '__type';

const typedArrayConstructors = Object.freeze({
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array
});

class SerializationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SerializationError';
  }
}

class Serializer {
  /**
   * Serialize value to string
   * @param {any} value Value to serialize
   * @returns {string} Serialized value
   */
  static serialize(value) {
    const storable = this.toStorable(value);
    let json;
    try {
      json = JSON.stringify(storable);
    } catch (error) {
      if (error && typeof error.message === 'string' && error.message.includes('circular')) {
        throw new SerializationError('Circular references are not supported');
      }
      throw new SerializationError(`Value cannot be serialized: ${error.message}`);
    }
    if (typeof json !== 'string') {
      throw new SerializationError('Value cannot be serialized');
    }
    return json;
  }

  /**
   * Convert a value into something JSON can represent without losing its type.
   * Objects and arrays are walked, so a Date, RegExp, Set, Map, Buffer, typed
   * array, BigInt, NaN, Infinity, Error, undefined or null keeps its type at any
   * depth, not only at the top level.
   * @param {any} value Value to convert
   * @param {WeakSet} [ancestors] Containers on the current path
   * @returns {any} JSON-safe representation
   */
  static toStorable(value, ancestors) {
    if (value === null) {
      return { [typeMarker]: 'null' };
    }

    if (value === undefined) {
      return { [typeMarker]: 'undefined' };
    }

    if (typeof value === 'function') {
      throw new SerializationError('Functions cannot be serialized');
    }

    if (typeof value === 'symbol') {
      throw new SerializationError('Symbols cannot be serialized');
    }

    if (typeof value === 'bigint') {
      return { [typeMarker]: 'BigInt', value: value.toString() };
    }

    if (typeof value !== 'object') {
      if (typeof value === 'number') {
        if (Number.isNaN(value)) {
          return { [typeMarker]: 'NaN' };
        }
        if (value === Infinity) {
          return { [typeMarker]: 'Infinity' };
        }
        if (value === -Infinity) {
          return { [typeMarker]: '-Infinity' };
        }
      }
      return value;
    }

    if (Buffer.isBuffer(value)) {
      return { [typeMarker]: 'Buffer', value: value.toString('base64') };
    }

    if (value instanceof Error) {
      return {
        [typeMarker]: 'Error',
        name: value.name,
        message: value.message,
        stack: value.stack
      };
    }

    if (value instanceof Date) {
      if (isNaN(value.getTime())) {
        throw new SerializationError('Invalid Date object');
      }
      return { [typeMarker]: 'Date', value: value.toISOString() };
    }

    if (value instanceof RegExp) {
      return { [typeMarker]: 'RegExp', source: value.source, flags: value.flags };
    }

    if (value instanceof ArrayBuffer) {
      return { [typeMarker]: 'ArrayBuffer', value: Buffer.from(value).toString('base64') };
    }

    if (value instanceof DataView) {
      const buffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      return {
        [typeMarker]: 'DataView',
        value: Buffer.from(buffer).toString('base64')
      };
    }

    if (ArrayBuffer.isView(value)) {
      return {
        [typeMarker]: 'TypedArray',
        arrayType: value.constructor.name,
        value: Array.from(value, item => this.toStorable(item, ancestors))
      };
    }

    const seen = ancestors || new WeakSet();

    if (seen.has(value)) {
      throw new SerializationError('Circular references are not supported');
    }

    seen.add(value);

    try {
      if (value instanceof Set) {
        return {
          [typeMarker]: 'Set',
          value: Array.from(value, item => this.toStorable(item, seen))
        };
      }

      if (value instanceof Map) {
        return {
          [typeMarker]: 'Map',
          value: Array.from(value, entry => [this.toStorable(entry[0], seen), this.toStorable(entry[1], seen)])
        };
      }

      if (Array.isArray(value)) {
        return value.map(item => this.toStorable(item, seen));
      }

      const encoded = this.encodeObject(value, seen);

      // A plain object that happens to carry an own "__type" property would be
      // mistaken for a type marker when it is read back, so it gets wrapped in
      // an explicit plain-object marker instead.
      if (Object.prototype.hasOwnProperty.call(value, typeMarker)) {
        return { [typeMarker]: 'Object', value: encoded };
      }

      return encoded;
    } finally {
      seen.delete(value);
    }
  }

  /**
   * Encode every own enumerable property of an object.
   * @param {Object} value Object to encode
   * @param {WeakSet} seen Containers on the current path
   * @returns {Object} JSON-safe object
   */
  static encodeObject(value, seen) {
    const encoded = {};
    for (const key of Object.keys(value)) {
      encoded[key] = this.toStorable(value[key], seen);
    }
    return encoded;
  }

  /**
   * Decode every own enumerable property of a JSON-safe object.
   * @param {Object} value Object to decode
   * @returns {Object} Decoded object
   */
  static decodeObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }

    const decoded = {};
    for (const key of Object.keys(value)) {
      decoded[key] = this.fromStorable(value[key]);
    }
    return decoded;
  }

  /**
   * Deep copy a value without losing any type the serializer supports.
   * @param {any} value Value to copy
   * @returns {any} Copy that shares no object with the original
   */
  static clone(value, ancestors) {
    if (value === null || typeof value !== 'object') {
      return value;
    }

    if (Buffer.isBuffer(value)) {
      return Buffer.from(value);
    }

    if (value instanceof Date) {
      return new Date(value.getTime());
    }

    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags);
    }

    if (value instanceof Error) {
      const copy = new Error(value.message);
      if (typeof value.name === 'string' && value.name !== copy.name) {
        Object.defineProperty(copy, 'name', {
          value: value.name,
          configurable: true,
          writable: true,
          enumerable: false
        });
      }
      if (typeof value.stack === 'string') copy.stack = value.stack;
      return copy;
    }

    if (value instanceof ArrayBuffer) {
      return value.slice(0);
    }

    if (value instanceof DataView) {
      const bytes = Buffer.from(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    if (ArrayBuffer.isView(value)) {
      return new value.constructor(value);
    }

    const seen = ancestors || new WeakSet();

    if (seen.has(value)) {
      throw new SerializationError('Circular references are not supported');
    }

    seen.add(value);

    try {
      if (value instanceof Set) {
        const copy = new Set();
        for (const item of value) {
          copy.add(this.clone(item, seen));
        }
        return copy;
      }

      if (value instanceof Map) {
        const copy = new Map();
        for (const [key, item] of value) {
          copy.set(this.clone(key, seen), this.clone(item, seen));
        }
        return copy;
      }

      if (Array.isArray(value)) {
        return value.map(item => this.clone(item, seen));
      }

      const copy = {};
      for (const key of Object.keys(value)) {
        copy[key] = this.clone(value[key], seen);
      }
      return copy;
    } finally {
      seen.delete(value);
    }
  }

  /**
   * Deserialize string to value
   * @param {string} str Serialized string
   * @returns {any} Deserialized value
   */
  static deserialize(str) {
    if (typeof str !== 'string') {
      // A row can only hold text; anything else means the row was written by
      // something other than this library.
      throw new SerializationError('Stored value is not text');
    }

    let parsed;

    try {
      parsed = JSON.parse(str);
    } catch (error) {
      throw new SerializationError('Stored value is not valid JSON');
    }

    return this.fromStorable(parsed);
  }

  /**
   * Turn a JSON-safe representation back into the value it stands for.
   * @param {any} parsed JSON-safe representation
   * @returns {any} Original value
   */
  static fromStorable(parsed) {
    if (parsed === null || typeof parsed !== 'object') {
      return parsed;
    }

    if (Array.isArray(parsed)) {
      return parsed.map(item => this.fromStorable(item));
    }

    if (!Object.prototype.hasOwnProperty.call(parsed, typeMarker)) {
      return this.decodeObject(parsed);
    }

    switch (parsed[typeMarker]) {
      case 'null':
        return null;
      case 'undefined':
        return undefined;
      case 'NaN':
        return NaN;
      case 'Infinity':
        return Infinity;
      case '-Infinity':
        return -Infinity;
      case 'Object':
        return this.decodeObject(parsed.value);
      case 'Error': {
        const error = new Error(typeof parsed.message === 'string' ? parsed.message : '');
        if (typeof parsed.name === 'string' && parsed.name !== error.name) {
          Object.defineProperty(error, 'name', {
            value: parsed.name,
            configurable: true,
            writable: true,
            enumerable: false
          });
        }
        if (typeof parsed.stack === 'string') error.stack = parsed.stack;
        return error;
      }
      case 'Date': {
        const date = new Date(parsed.value);
        if (isNaN(date.getTime())) {
          throw new SerializationError('Stored Date value is invalid');
        }
        return date;
      }
      case 'RegExp': {
        if (typeof parsed.source !== 'string') {
          throw new SerializationError('Stored RegExp is missing its source');
        }
        const flags = typeof parsed.flags === 'string' ? parsed.flags : '';
        try {
          return new RegExp(parsed.source, flags);
        } catch (error) {
          throw new SerializationError('Stored RegExp is invalid');
        }
      }
      case 'Set': {
        if (!Array.isArray(parsed.value)) {
          throw new SerializationError('Stored Set is missing its values');
        }
        return new Set(parsed.value.map(item => this.fromStorable(item)));
      }
      case 'Map': {
        if (!Array.isArray(parsed.value)) {
          throw new SerializationError('Stored Map is missing its entries');
        }
        const entries = [];
        for (const entry of parsed.value) {
          if (!Array.isArray(entry) || entry.length !== 2) {
            throw new SerializationError('Stored Map contains an invalid entry');
          }
          entries.push([this.fromStorable(entry[0]), this.fromStorable(entry[1])]);
        }
        return new Map(entries);
      }
      case 'Buffer': {
        if (typeof parsed.value !== 'string') {
          throw new SerializationError('Stored Buffer is missing its data');
        }
        return Buffer.from(parsed.value, 'base64');
      }
      case 'DataView': {
        if (typeof parsed.value !== 'string') {
          throw new SerializationError('Stored DataView is missing its data');
        }
        const buffer = Buffer.from(parsed.value, 'base64');
        return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      }
      case 'ArrayBuffer': {
        if (typeof parsed.value !== 'string') {
          throw new SerializationError('Stored ArrayBuffer is missing its data');
        }
        const buffer = Buffer.from(parsed.value, 'base64');
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      }
      case 'TypedArray': {
        const TypedArrayConstructor = typedArrayConstructors[parsed.arrayType];
        if (!TypedArrayConstructor) {
          throw new SerializationError('Stored typed array has an unknown type');
        }
        if (!Array.isArray(parsed.value)) {
          throw new SerializationError('Stored typed array is missing its values');
        }
        return new TypedArrayConstructor(parsed.value.map(item => this.fromStorable(item)));
      }
      case 'BigInt': {
        try {
          return BigInt(parsed.value);
        } catch (error) {
          throw new SerializationError('Stored BigInt value is invalid');
        }
      }
      default:
        // Unknown marker: keep the object as it was stored rather than guessing.
        return this.decodeObject(parsed);
    }
  }

  /**
   * Check if value is serializable
   * @param {any} value Value to check
   * @returns {boolean} True if serializable
   */
  static isSerializable(value) {
    try {
      this.toStorable(value);
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = Serializer;
module.exports.SerializationError = SerializationError;
module.exports.typeMarker = typeMarker;
