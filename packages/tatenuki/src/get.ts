type UnknownObject = Record<PropertyKey, unknown>;
type UnknownFactory<T extends UnknownObject> = (dependencies: T) => unknown;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

function createVisitPlan(
  graph: Record<PropertyKey, readonly PropertyKey[]>,
  resolved: UnknownObject,
  roots: readonly PropertyKey[],
): readonly PropertyKey[] {
  const visiting = new Set<PropertyKey>();
  const visited = new Set<PropertyKey>();

  const visit = (dependencyKey: PropertyKey): boolean => {
    if (Object.hasOwn(resolved, dependencyKey)) {
      return false;
    }

    visiting.add(dependencyKey);

    const dependencies = Object.hasOwn(graph, dependencyKey) ? graph[dependencyKey] : undefined;
    if (dependencies === undefined) {
      throw new Error(`No factory for ${String(dependencyKey)}`);
    }

    for (const next of dependencies) {
      if (!visiting.has(next) && !visited.has(next)) {
        if (visit(next)) {
          return true;
        }
      } else if (visiting.has(next)) {
        return true;
      }
    }

    visiting.delete(dependencyKey);
    visited.add(dependencyKey);
    return false;
  };

  for (const key of roots) {
    if (visited.has(key) || Object.hasOwn(resolved, key)) {
      continue;
    }

    if (visit(key)) {
      throw new Error("Circular dependency");
    }
  }

  return [...visited];
}

export function createGetPlan<K extends PropertyKey>(
  graph: Record<PropertyKey, readonly PropertyKey[]>,
  resolved: UnknownObject,
  key: K,
): readonly PropertyKey[] {
  return createVisitPlan(graph, resolved, [key]);
}

export function createResolveAllPlan(
  graph: Record<PropertyKey, readonly PropertyKey[]>,
  resolved: UnknownObject,
): readonly PropertyKey[] {
  return createVisitPlan(graph, resolved, Reflect.ownKeys(graph));
}

export function runGetPlan<T extends UnknownObject>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  plan: readonly PropertyKey[],
  pending?: Map<PropertyKey, Promise<unknown>>,
  onFactoryResult?: (value: unknown) => void,
  beforeEach?: () => void,
  startIndex = 0,
): void | Promise<void> {
  let pendingMap = pending;

  for (let index = startIndex; index < plan.length; index += 1) {
    const dependencyKey = plan[index];
    beforeEach?.();
    if (Object.hasOwn(resolved, dependencyKey)) {
      continue;
    }

    if (pendingMap !== undefined && pendingMap.size > 0) {
      const pendingValue = pendingMap.get(dependencyKey);
      if (pendingValue) {
        return continueGetPlanAfterPending(
          resolved,
          factories,
          plan,
          pendingMap,
          onFactoryResult,
          beforeEach,
          index,
          pendingValue,
        );
      }
    }

    const factory = factories[dependencyKey as keyof T];
    if (!factory) {
      throw new Error(`No factory for ${String(dependencyKey)}`);
    }

    const factoryResult = factory(resolved as T);
    if (isThenable(factoryResult)) {
      const pendingResult = Promise.resolve(factoryResult);
      pendingMap ??= new Map();
      pendingMap.set(dependencyKey, pendingResult);
      return continueGetPlanAfterFactory(
        resolved,
        factories,
        plan,
        pendingMap,
        onFactoryResult,
        beforeEach,
        index,
        pendingResult,
      );
    }

    onFactoryResult?.(factoryResult);
    resolved[dependencyKey as keyof T] = factoryResult as T[keyof T];
  }
}

async function continueGetPlanAfterPending<T extends UnknownObject>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  plan: readonly PropertyKey[],
  pendingMap: Map<PropertyKey, Promise<unknown>>,
  onFactoryResult: ((value: unknown) => void) | undefined,
  beforeEach: (() => void) | undefined,
  index: number,
  pendingValue: Promise<unknown>,
): Promise<void> {
  const dependencyKey = plan[index];
  resolved[dependencyKey as keyof T] = (await pendingValue) as T[keyof T];
  const pendingWork = runGetPlan(
    resolved,
    factories,
    plan,
    pendingMap,
    onFactoryResult,
    beforeEach,
    index + 1,
  );
  if (pendingWork) {
    await pendingWork;
  }
}

async function continueGetPlanAfterFactory<T extends UnknownObject>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  plan: readonly PropertyKey[],
  pendingMap: Map<PropertyKey, Promise<unknown>>,
  onFactoryResult: ((value: unknown) => void) | undefined,
  beforeEach: (() => void) | undefined,
  index: number,
  pendingResult: Promise<unknown>,
): Promise<void> {
  const dependencyKey = plan[index];
  try {
    const value = await pendingResult;
    onFactoryResult?.(value);
    resolved[dependencyKey as keyof T] = value as T[keyof T];
  } finally {
    pendingMap.delete(dependencyKey);
  }
  const pendingWork = runGetPlan(
    resolved,
    factories,
    plan,
    pendingMap,
    onFactoryResult,
    beforeEach,
    index + 1,
  );
  if (pendingWork) {
    await pendingWork;
  }
}

export async function resolveWithPlan<T extends UnknownObject>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  plan: readonly PropertyKey[],
  pending?: Map<PropertyKey, Promise<unknown>>,
  onFactoryResult?: (value: unknown) => void,
  beforeEach?: () => void,
): Promise<void> {
  const pendingWork = runGetPlan(resolved, factories, plan, pending, onFactoryResult, beforeEach);
  if (pendingWork) {
    await pendingWork;
  }
}

export type StartedAsyncFactory = {
  readonly key: PropertyKey;
  readonly result: Promise<unknown>;
};

export function createSyncAsyncFactoryError(key: PropertyKey): Error {
  return new Error(`Async factory for ${String(key)} cannot be resolved synchronously`);
}

/**
 * Runs the plan synchronously. When a factory turns out to be async, its work has already
 * started, so it is returned for the caller to adopt or discard; the caller then throws
 * `createSyncAsyncFactoryError`. Returning it keeps the regular path free of callbacks.
 */
export function startGetPlanSync<T extends UnknownObject>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  plan: readonly PropertyKey[],
  onFactoryResult?: (value: unknown) => void,
  pending?: ReadonlyMap<PropertyKey, Promise<unknown>>,
): StartedAsyncFactory | undefined {
  for (let index = 0; index < plan.length; index += 1) {
    const dependencyKey = plan[index];
    if (Object.hasOwn(resolved, dependencyKey)) {
      continue;
    }

    // Async work for this key is already running, so starting the factory again would
    // create a second instance and leave two completions racing for the same slot.
    if (pending !== undefined && pending.size > 0 && pending.has(dependencyKey)) {
      throw createSyncAsyncFactoryError(dependencyKey);
    }

    const factory = factories[dependencyKey as keyof T];
    if (!factory) {
      throw new Error(`No factory for ${String(dependencyKey)}`);
    }

    const factoryResult = factory(resolved as T);
    if (isThenable(factoryResult)) {
      return { key: dependencyKey, result: Promise.resolve(factoryResult) };
    }

    onFactoryResult?.(factoryResult);
    resolved[dependencyKey as keyof T] = factoryResult as T[keyof T];
  }
  return undefined;
}

export function runGetPlanSync<T extends UnknownObject>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  plan: readonly PropertyKey[],
  onFactoryResult?: (value: unknown) => void,
): void {
  const started = startGetPlanSync(resolved, factories, plan, onFactoryResult);
  if (started) {
    // Nothing here can finish the work, so the result is unreachable and only its
    // rejection is silenced.
    started.result.catch(() => undefined);
    throw createSyncAsyncFactoryError(started.key);
  }
}

export function getSync<T extends UnknownObject, K extends keyof T>(
  graph: Record<PropertyKey, readonly PropertyKey[]>,
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  key: K,
  onFactoryResult?: (value: unknown) => void,
): T[K] {
  if (Object.hasOwn(resolved, key)) {
    return resolved[key] as T[K];
  }

  const plan = createGetPlan(graph, resolved, key);
  return getSyncWithPlan(resolved, factories, key, plan, onFactoryResult);
}

export function getSyncWithPlan<T extends UnknownObject, K extends keyof T>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  key: K,
  plan: readonly PropertyKey[],
  onFactoryResult?: (value: unknown) => void,
): T[K] {
  runGetPlanSync(resolved, factories, plan, onFactoryResult);
  return resolved[key] as T[K];
}

export async function get<T extends UnknownObject, K extends keyof T>(
  graph: Record<PropertyKey, readonly PropertyKey[]>,
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  key: K,
  pending?: Map<PropertyKey, Promise<unknown>>,
  onFactoryResult?: (value: unknown) => void,
): Promise<T[K]> {
  if (Object.hasOwn(resolved, key)) {
    return resolved[key] as T[K];
  }

  const plan = createGetPlan(graph, resolved, key);
  return getWithPlan(resolved, factories, key, plan, pending, onFactoryResult);
}

export async function getWithPlan<T extends UnknownObject, K extends keyof T>(
  resolved: Partial<T>,
  factories: Partial<Record<keyof T, UnknownFactory<T>>>,
  key: K,
  plan: readonly PropertyKey[],
  pending?: Map<PropertyKey, Promise<unknown>>,
  onFactoryResult?: (value: unknown) => void,
): Promise<T[K]> {
  const pendingWork = runGetPlan(resolved, factories, plan, pending, onFactoryResult);
  if (pendingWork) {
    await pendingWork;
  }
  return resolved[key] as T[K];
}
