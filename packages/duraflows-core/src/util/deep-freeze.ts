function throwMutation(type: string): () => never {
  return () => {
    throw new TypeError(`Cannot mutate a frozen ${type} inside a workflow execution context`);
  };
}

const MAP_MUTATORS = ['set', 'delete', 'clear'] as const;
const SET_MUTATORS = ['add', 'delete', 'clear'] as const;

export function deepFreeze<T>(obj: T): Readonly<T> {
  return freezeRecursive(obj, new WeakSet());
}

function freezeRecursive<T>(obj: T, seen: WeakSet<object>): Readonly<T> {
  // `seen` alone terminates cycles. An object that is already frozen is still walked: being
  // frozen says nothing about its children (Object.freeze is shallow), so skipping it would
  // leave a frozen container's mutable children mutable.
  if (obj === null || typeof obj !== 'object' || seen.has(obj)) {
    return obj;
  }
  seen.add(obj);

  // Object.freeze does not stop Map/Set mutation (it works on internal slots,
  // not properties), so the mutator methods are replaced before freezing to
  // uphold the "mutations throw" contract. A Map/Set frozen externally BEFORE
  // reaching deepFreeze cannot have its mutators replaced (defineProperty on a
  // frozen object throws), so its entries are frozen best-effort while its own
  // mutators stay callable — in practice unreachable from the runtime, which
  // always clones via structuredClone first (clones are never frozen).
  if (obj instanceof Map) {
    neutralizeMutators(obj, MAP_MUTATORS, 'Map');
    Object.freeze(obj);
    for (const [key, value] of obj) {
      freezeRecursive(key, seen);
      freezeRecursive(value, seen);
    }
    return obj;
  }
  if (obj instanceof Set) {
    neutralizeMutators(obj, SET_MUTATORS, 'Set');
    Object.freeze(obj);
    for (const value of obj) {
      freezeRecursive(value, seen);
    }
    return obj;
  }

  Object.freeze(obj);
  for (const value of Object.values(obj as Record<string, unknown>)) {
    freezeRecursive(value, seen);
  }
  return obj;
}

function neutralizeMutators(obj: object, methods: readonly string[], typeName: string): void {
  // A frozen collection is either one this function already neutralized (deepFreeze freezes it
  // right after) or one frozen elsewhere, whose properties can no longer change. Any other
  // collection gets every mutator replaced: an own property of the same name proves nothing
  // (the object may define its own mutator), and one that cannot be replaced throws here
  // rather than leaving the collection silently mutable.
  if (Object.isFrozen(obj)) return;
  for (const method of methods) {
    Object.defineProperty(obj, method, { value: throwMutation(typeName) });
  }
}
