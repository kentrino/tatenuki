import type {
  DependenciesOf,
  Factory,
  PartialFactories,
  PartialSyncFactories,
  PartialValues,
  SyncFactory,
} from "./type.ts";

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

function push(heap: number[], index: number): void {
  let position = heap.length;
  heap.push(index);
  while (position > 0) {
    const parent = (position - 1) >> 1;
    if (heap[parent] <= index) {
      break;
    }
    heap[position] = heap[parent];
    position = parent;
  }
  heap[position] = index;
}

function pop(heap: number[]): number {
  const first = heap[0];
  const last = heap.pop()!;
  if (heap.length === 0) {
    return first;
  }

  let position = 0;
  while (true) {
    const left = position * 2 + 1;
    if (left >= heap.length) {
      break;
    }
    const right = left + 1;
    const child = right < heap.length && heap[right] < heap[left] ? right : left;
    if (heap[child] >= last) {
      break;
    }
    heap[position] = heap[child];
    position = child;
  }
  heap[position] = last;
  return first;
}

function collectInitialResolved<
  T extends Record<PropertyKey, unknown>,
  D extends DependenciesOf<D, keyof T>,
  ValueKeys extends keyof D,
>(keys: readonly (keyof D)[], values: PartialValues<T, ValueKeys>): Set<keyof T> {
  const resolved = new Set<keyof T>();
  for (const key of keys) {
    if (Object.hasOwn(values, key)) {
      resolved.add(key as keyof T);
    }
  }
  return resolved;
}

function getRequiredFactory<F>(factories: Partial<Record<PropertyKey, F>>, key: PropertyKey): F {
  const factory = factories[key];
  if (!factory) {
    throw new Error(`Factory for \`${String(key)}\` not found`);
  }
  return factory;
}

function buildDeferredGraph<
  T extends Record<PropertyKey, unknown>,
  D extends DependenciesOf<D, keyof T>,
>(keys: readonly (keyof D)[], dependencies: D, resolved: ReadonlySet<keyof T>) {
  const remaining = new Int32Array(keys.length);
  remaining.fill(-1);
  const dependents = new Map<keyof T, number[]>();
  const ready: number[] = [];

  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (resolved.has(key as keyof T)) {
      continue;
    }

    let count = 0;
    for (const dependency of dependencies[key]) {
      if (resolved.has(dependency)) {
        continue;
      }
      count += 1;
      const dependencyDependents = dependents.get(dependency);
      if (dependencyDependents) {
        dependencyDependents.push(index);
      } else {
        dependents.set(dependency, [index]);
      }
    }
    remaining[index] = count;
    if (count === 0) {
      push(ready, index);
    }
  }

  return { remaining, dependents, ready };
}

function notifyDependents<K>(
  dependents: ReadonlyMap<K, number[]>,
  remaining: Int32Array,
  ready: number[],
  next: number[],
  key: K,
  currentIndex: number,
): void {
  const keyDependents = dependents.get(key);
  if (!keyDependents) {
    return;
  }

  for (const dependent of keyDependents) {
    remaining[dependent] -= 1;
    if (remaining[dependent] === 0) {
      push(dependent > currentIndex ? ready : next, dependent);
    }
  }
}

export async function resolve<
  T extends Record<PropertyKey, unknown>,
  D extends DependenciesOf<D, keyof T>,
  FactoryKeys extends keyof D,
  ValueKeys extends keyof D = never,
>(
  dependencies: D,
  factories: PartialFactories<T, D, FactoryKeys>,
  values: PartialValues<T, ValueKeys>,
): Promise<T> {
  const result = values as T;
  const keys = Reflect.ownKeys(dependencies) as (keyof D)[];
  const resolved = collectInitialResolved<T, D, ValueKeys>(keys, values);
  if (resolved.size >= keys.length) {
    return result;
  }

  const factoryMap = factories as Partial<Record<PropertyKey, Factory<T, D, FactoryKeys>>>;
  const initialSize = resolved.size;
  for (const key of keys) {
    if (resolved.has(key as keyof T)) {
      continue;
    }

    if (dependencies[key].every((dependency) => resolved.has(dependency))) {
      result[key as keyof T] = await getRequiredFactory(factoryMap, key)(result);
      resolved.add(key as keyof T);
    }
  }

  if (resolved.size >= keys.length) {
    return result;
  }
  if (resolved.size === initialSize) {
    throw new Error("Circular dependency");
  }

  const {
    remaining,
    dependents,
    ready: initialReady,
  } = buildDeferredGraph(keys, dependencies, resolved);
  let ready = initialReady;

  while (resolved.size < keys.length) {
    if (ready.length === 0) {
      throw new Error("Circular dependency");
    }

    const deferred: number[] = [];
    while (ready.length > 0) {
      const index = pop(ready);
      const key = keys[index];
      result[key as keyof T] = await getRequiredFactory(factoryMap, key)(result);
      resolved.add(key as keyof T);
      notifyDependents(dependents, remaining, ready, deferred, key as keyof T, index);
    }
    ready = deferred;
  }

  return result;
}

export function resolveSync<
  T extends Record<PropertyKey, unknown>,
  D extends DependenciesOf<D, keyof T>,
  FactoryKeys extends keyof D,
  ValueKeys extends keyof D = never,
>(
  dependencies: D,
  factories: PartialSyncFactories<T, D, FactoryKeys>,
  values: PartialValues<T, ValueKeys>,
): T {
  const result = values as T;
  const keys = Reflect.ownKeys(dependencies) as (keyof D)[];
  const resolved = collectInitialResolved<T, D, ValueKeys>(keys, values);
  if (resolved.size >= keys.length) {
    return result;
  }

  const factoryMap = factories as Partial<Record<PropertyKey, SyncFactory<T, D, FactoryKeys>>>;
  const invokeSync = (key: keyof D): T[keyof T] => {
    const value = getRequiredFactory(factoryMap, key)(result);
    if (isThenable(value)) {
      Promise.resolve(value).catch(() => undefined);
      throw new Error(`Async factory for \`${String(key)}\` cannot be resolved synchronously`);
    }
    return value as T[keyof T];
  };

  const initialSize = resolved.size;
  for (const key of keys) {
    if (resolved.has(key as keyof T)) {
      continue;
    }

    if (dependencies[key].every((dependency) => resolved.has(dependency))) {
      result[key as keyof T] = invokeSync(key);
      resolved.add(key as keyof T);
    }
  }

  if (resolved.size >= keys.length) {
    return result;
  }
  if (resolved.size === initialSize) {
    throw new Error("Circular dependency");
  }

  const {
    remaining,
    dependents,
    ready: initialReady,
  } = buildDeferredGraph(keys, dependencies, resolved);
  let ready = initialReady;

  while (resolved.size < keys.length) {
    if (ready.length === 0) {
      throw new Error("Circular dependency");
    }

    const deferred: number[] = [];
    while (ready.length > 0) {
      const index = pop(ready);
      const key = keys[index];
      result[key as keyof T] = invokeSync(key);
      resolved.add(key as keyof T);
      notifyDependents(dependents, remaining, ready, deferred, key as keyof T, index);
    }
    ready = deferred;
  }

  return result;
}
