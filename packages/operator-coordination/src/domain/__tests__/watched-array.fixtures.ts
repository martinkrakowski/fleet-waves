/** The array as it is, but with every traversal (its own-key list, or a read of an index) noted and refused. */
export function watchedArray(target: unknown[]): { readonly array: unknown[]; readonly traversals: string[] } {
  const traversals: string[] = [];
  const note = (key: PropertyKey): void => {
    if (typeof key !== 'string' || !/^\d+$/.test(key)) return;
    traversals.push(key);
    throw new Error('traversed');
  };
  const array = new Proxy(target, {
    ownKeys() {
      traversals.push('own keys');
      throw new Error('traversed');
    },
    has(from, key) {
      note(key);
      return Reflect.has(from, key);
    },
    get(from, key, receiver) {
      note(key);
      return Reflect.get(from, key, receiver) as unknown;
    },
    getOwnPropertyDescriptor(from, key) {
      note(key);
      return Reflect.getOwnPropertyDescriptor(from, key);
    },
  });
  return { array, traversals };
}
