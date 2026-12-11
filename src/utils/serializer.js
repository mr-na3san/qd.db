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
   * Plain objects and arrays come back unchanged; everything else is wrapped in
   * a type marker that deserialize() unwraps.
   * @param {any} value Value to convert
   * @returns {any} JSON-safe representation
   */
  static toStorable(value) {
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

    if (typeof value === 'object' && value !== null && !Buffer.isBuffer(value)) {
      if (this.hasCircularReference(value)) {
        throw new SerializationError('Circular references are not supported');
      }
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

    if (value instanceof RegExp) {
      return { [typeMarker]: 'RegExp', source: value.source, flags: value.flags };
    }

    if (value instanceof Set) {
      return { [typeMarker]: 'Set', value: Array.from(value) };
    }

    if (value instanceof Map) {
      return { [typeMarker]: 'Map', value: Array.from(value.entries()) };
    }

    if (Buffer.isBuffer(value)) {
      return { [typeMarker]: 'Buffer', value: value.toString('base64') };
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
        value: Array.from(value)
      };
    }

    if (value instanceof ArrayBuffer) {
      return { [typeMarker]: 'ArrayBuffer', value: Buffer.from(value).toString('base64') };
    }

    if (typeof value === 'bigint') {
      return { [typeMarker]: 'BigInt', value: value.toString() };
    }

    // A plain object that happens to carry an own "__type" property would be
    // mistaken for a type marker when it is read back, so it gets wrapped in an
    // explicit plain-object marker instead.
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.prototype.hasOwnProperty.call(value, typeMarker)
    ) {
      return { [typeMarker]: 'Object', value };
    }

    // Plain objects, arrays and primitives are already JSON-safe.
    return value;
  }

  /**
   * True when the value contains a reference back to one of its own ancestors.
   * A value that merely appears twice (a shared child, a DAG) is not circular
   * and is serialized normally.
   * @param {any} obj Value to inspect
   * @param {WeakSet} [ancestors] Nodes on the current path
   * @returns {boolean}
   */
  static hasCircularReference(obj, ancestors = new WeakSet()) {
    if (typeof obj !== 'object' || obj === null) {
      return false;
    }

    if (ancestors.has(obj)) {
      return true;
    }

    ancestors.add(obj);

    let circular = false;

    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (this.hasCircularReference(item, ancestors)) {
          circular = true;
          break;
        }
      }
    } else if (Buffer.isBuffer(obj) || obj instanceof Date || obj instanceof RegExp || obj instanceof Map || obj instanceof Set) {
      // Leaf containers handled by their own serializers; a Set or Map that
      // contains itself is caught when its entries are converted.
      circular = false;
    } else {
      for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          if (this.hasCircularReference(obj[key], ancestors)) {
            circular = true;
            break;
          }
        }
      }
    }

    ancestors.delete(obj);
    return circular;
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
    if (parsed === null || typeof parsed !== 'object' || !Object.prototype.hasOwnProperty.call(parsed, typeMarker)) {
      return parsed;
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
        return parsed.value;
      case 'Error': {
        const error = new Error(typeof parsed.message === 'string' ? parsed.message : '');
        if (typeof parsed.name === 'string') error.name = parsed.name;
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
        return new Set(parsed.value);
      }
      case 'Map': {
        if (!Array.isArray(parsed.value)) {
          throw new SerializationError('Stored Map is missing its entries');
        }
        for (const entry of parsed.value) {
          if (!Array.isArray(entry) || entry.length !== 2) {
            throw new SerializationError('Stored Map contains an invalid entry');
          }
        }
        return new Map(parsed.value);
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
        return new TypedArrayConstructor(parsed.value);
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
        return parsed;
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
