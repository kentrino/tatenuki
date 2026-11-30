import {
  createGetPlan,
  createResolveAllPlan,
  resolveWithPlan,
  runGetPlan,
  runGetPlanSync,
} from "./get.ts";
import { resolve, resolveSync } from "./resolve.ts";
import type {
  AsyncFactoryKeys,
  DependenciesOf,
  Factory,
  PartialFactories,
  PartialSyncFactories,
  PartialValues,
  SyncKeys,
} from "./type.ts";

type DisposableValue = {
  [Symbol.asyncDispose]?: () => PromiseLike<void>;
  [Symbol.dispose]?: () => void;
};

type GetPlanEntry = {
  readonly resolvedKeys: readonly PropertyKey[];
  readonly plan: readonly PropertyKey[];
};

type GetPlanCache = Map<PropertyKey, GetPlanEntry[]>;

type DisposeFailure = {
  readonly error: unknown;
};

// `undefined` while the container is live. Every other value means disposal has started, so
// a truthiness check is enough to reject further use.
type ContainerLifecycle = {
  state: undefined | "disposing" | "disposed" | DisposeFailure;
};

type HasAsyncDispose<V> = 0 extends 1 & V
  ? true
  : [V] extends [never]
    ? false
    : V extends { readonly [Symbol.asyncDispose]: (...arguments_: never[]) => unknown }
      ? true
      : false;

type CanSyncAll<T extends Record<PropertyKey, unknown>, Sync extends keyof T> = [
  Exclude<keyof T, Sync>,
] extends [never]
  ? true
  : false;

type CanSyncDispose<T extends Record<PropertyKey, unknown>, Sync extends keyof T = keyof T> = [
  Exclude<keyof T, Sync>,
] extends [never]
  ? true extends HasAsyncDispose<T[keyof T]>
    ? false
    : true
  : false;

export type ResolvedContainer<T extends Record<PropertyKey, unknown>> = {
  get<K extends keyof T>(key: K): T[K];
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
} & (CanSyncDispose<T> extends true
  ? {
      disposeSync(): void;
      [Symbol.dispose](): void;
    }
  : unknown);

export type FullyDefinedContainer<
  T extends Record<PropertyKey, unknown>,
  Sync extends keyof T = never,
> = {
  readonly resolved: Partial<T>;
  get<K extends keyof T>(key: K): Promise<T[K]>;
  getSync<K extends Sync>(key: K): T[K];
  resolveAll(): Promise<ResolvedContainer<T>>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
} & (CanSyncAll<T, Sync> extends true
  ? {
      resolveAllSync(): ResolvedContainer<T>;
    }
  : unknown) &
  (CanSyncDispose<T, Sync> extends true
    ? {
        disposeSync(): void;
        [Symbol.dispose](): void;
      }
    : unknown);

const KNOWN_VALUE_ARRAY_LIMIT = 8;
const RESOLVE_ALL_PLAN_KEY = Symbol("resolveAll");
const dependencySnapshots = new WeakSet<object>();

function snapshotDependencies<D extends Record<PropertyKey, readonly PropertyKey[]>>(
  dependencies: D,
): D {
  if (dependencySnapshots.has(dependencies)) {
    return dependencies;
  }

  const snapshot = Object.create(null) as Record<PropertyKey, readonly PropertyKey[]>;
  for (const key of Reflect.ownKeys(dependencies)) {
    snapshot[key] = Object.freeze([...dependencies[key]]);
  }
  const frozenSnapshot = Object.freeze(snapshot) as D;
  dependencySnapshots.add(frozenSnapshot);
  return frozenSnapshot;
}

function hasSameKeys(left: readonly PropertyKey[], right: readonly PropertyKey[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function isDisposable(value: unknown): value is DisposableValue {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    (Symbol.asyncDispose in value || Symbol.dispose in value)
  );
}

class ResolvedContainerImpl<T extends Record<PropertyKey, unknown>> {
  private readonly values: T;
  private readonly lifecycle: ContainerLifecycle;
  private readonly disposeContainer: () => Promise<void>;
  private readonly disposeContainerSync: () => void;

  constructor(
    values: T,
    lifecycle: ContainerLifecycle,
    disposeContainer: () => Promise<void>,
    disposeContainerSync: () => void,
  ) {
    this.values = values;
    this.lifecycle = lifecycle;
    this.disposeContainer = disposeContainer;
    this.disposeContainerSync = disposeContainerSync;
  }

  get<K extends keyof T>(key: K): T[K] {
    if (this.lifecycle.state) {
      throw new Error("Container is disposed");
    }
    return this.values[key];
  }

  dispose(): Promise<void> {
    return this.disposeContainer();
  }

  disposeSync(): void {
    this.disposeContainerSync();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  [Symbol.dispose](): void {
    this.disposeSync();
  }
}

class FullyDefinedContainerImpl<
  T extends Record<PropertyKey, unknown>,
  D extends DependenciesOf<D, keyof T>,
  FactoryKeys extends keyof D = never,
  ValueKeys extends keyof D = never,
  Sync extends keyof T = never,
> {
  private readonly dependencies: D;
  private readonly registeredFactories: PartialFactories<T, D, FactoryKeys>;
  private pending: Map<PropertyKey, Promise<unknown>> | undefined;
  private pendingRootKey: PropertyKey | undefined;
  private pendingRootWork: Promise<void> | undefined;
  private pendingRoots: Map<PropertyKey, Promise<void>> | undefined;
  private known: unknown[] | Set<unknown> | undefined;
  private owned: DisposableValue[] | undefined;
  private inflight: Promise<unknown> | Set<Promise<unknown>> | undefined;
  private handleFactoryResult: ((value: unknown) => void) | undefined;
  private handleAsyncFactory: ((key: PropertyKey, result: Promise<unknown>) => void) | undefined;
  private disposePromise: Promise<void> | undefined;
  private readonly planCache: GetPlanCache;
  private readonly initialResolvedKeys: readonly PropertyKey[];
  private initialResolvedForPlan: Partial<T> | undefined;
  private hasFactoryResult = false;
  private readonly lifecycle: ContainerLifecycle = { state: undefined };
  readonly resolved: Partial<T>;

  constructor(
    dependencies: D,
    factories: PartialFactories<T, D, FactoryKeys>,
    values: PartialValues<T, ValueKeys>,
    overrides: Partial<T>,
    planCache: GetPlanCache,
  ) {
    this.dependencies = dependencies;
    this.registeredFactories = factories;
    this.resolved = { ...values, ...overrides } as Partial<T>;
    this.planCache = planCache;
    this.initialResolvedKeys = Reflect.ownKeys(this.resolved);
  }

  async get<K extends keyof T>(key: K): Promise<T[K]> {
    if (this.lifecycle.state) {
      throw new Error("Container is disposed");
    }

    if (Object.hasOwn(this.resolved, key)) {
      return this.resolved[key] as T[K];
    }

    const pendingRoot =
      this.pendingRootKey === key ? this.pendingRootWork : this.pendingRoots?.get(key);
    if (pendingRoot) {
      await pendingRoot;
      return this.resolved[key] as T[K];
    }

    const pendingWork = runGetPlan(
      this.resolved,
      this.registeredFactories as unknown as Partial<Record<keyof T, (dependencies: T) => unknown>>,
      this.getPlan(key),
      (this.pending ??= new Map()),
      (this.handleFactoryResult ??= (value) => this.onFactoryResult(value)),
    );
    if (!pendingWork) {
      return this.resolved[key] as T[K];
    }

    this.trackPendingRoot(key, pendingWork);
    try {
      await pendingWork;
      return this.resolved[key] as T[K];
    } finally {
      this.untrackPendingRoot(key, pendingWork);
    }
  }

  getSync<K extends Sync>(key: K): T[K] {
    if (this.lifecycle.state) {
      throw new Error("Container is disposed");
    }

    if (Object.hasOwn(this.resolved, key)) {
      return this.resolved[key] as T[K];
    }

    runGetPlanSync(
      this.resolved,
      this.registeredFactories as unknown as Partial<Record<keyof T, (dependencies: T) => unknown>>,
      this.getPlan(key),
      (this.handleFactoryResult ??= (value) => this.onFactoryResult(value)),
      (this.handleAsyncFactory ??= (key, result) => this.adoptAsyncFactory(key, result)),
      this.pending,
    );
    return this.resolved[key] as T[K];
  }

  async resolveAll(): Promise<ResolvedContainer<T>> {
    if (this.lifecycle.state) {
      throw new Error("Container is disposed");
    }

    const plan = this.getResolveAllPlan();
    if (plan.length > 0) {
      const promise = resolveWithPlan(
        this.resolved,
        this.registeredFactories as unknown as Partial<
          Record<keyof T, (dependencies: T) => unknown>
        >,
        plan,
        (this.pending ??= new Map()),
        (this.handleFactoryResult ??= (value) => this.onFactoryResult(value)),
        () => {
          if (this.lifecycle.state) {
            throw new Error("Container is disposed");
          }
        },
      );
      this.trackInflight(promise);
      try {
        await promise;
      } finally {
        this.untrackInflight(promise);
      }
    }

    return new ResolvedContainerImpl(
      this.resolved as T,
      this.lifecycle,
      () => this.dispose(),
      () => this.disposeSync(),
    ) as ResolvedContainer<T>;
  }

  resolveAllSync(): ResolvedContainer<T> {
    if (this.lifecycle.state) {
      throw new Error("Container is disposed");
    }

    const plan = this.getResolveAllPlan();
    if (plan.length > 0) {
      runGetPlanSync(
        this.resolved,
        this.registeredFactories as unknown as Partial<
          Record<keyof T, (dependencies: T) => unknown>
        >,
        plan,
        (this.handleFactoryResult ??= (value) => this.onFactoryResult(value)),
        (this.handleAsyncFactory ??= (key, result) => this.adoptAsyncFactory(key, result)),
        this.pending,
      );
    }

    return new ResolvedContainerImpl(
      this.resolved as T,
      this.lifecycle,
      () => this.dispose(),
      () => this.disposeSync(),
    ) as ResolvedContainer<T>;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }

    const state = this.lifecycle.state;
    if (state === undefined) {
      this.disposePromise = this.disposeAll();
    } else if (state === "disposed") {
      this.disposePromise = Promise.resolve();
    } else {
      // Only disposeSync() settles the state without creating the promise, so "disposing"
      // cannot reach here and the remaining case is its recorded failure.
      const rejected = Promise.reject((state as DisposeFailure).error);
      rejected.catch(() => undefined);
      this.disposePromise = rejected;
    }
    return this.disposePromise;
  }

  disposeSync(): void {
    const state = this.lifecycle.state;
    if (state === "disposed") {
      return;
    }
    if (state === "disposing") {
      throw new Error("Cannot dispose container synchronously while async disposal is in progress");
    }
    if (state !== undefined) {
      throw state.error;
    }

    if (this.inflight !== undefined) {
      throw new Error("Cannot dispose container synchronously while async resolution is in flight");
    }

    const owned = this.owned;
    if (owned?.some((value) => typeof value[Symbol.asyncDispose] === "function")) {
      throw new Error("Cannot dispose async resource synchronously");
    }

    this.lifecycle.state = "disposed";
    this.owned = undefined;
    if (!owned) {
      return;
    }

    const errors: unknown[] = [];
    for (const value of owned.toReversed()) {
      try {
        value[Symbol.dispose]?.();
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length > 0) {
      const aggregateError = new AggregateError(errors, "Failed to dispose container resources");
      this.lifecycle.state = { error: aggregateError };
      throw aggregateError;
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  [Symbol.dispose](): void {
    this.disposeSync();
  }

  private getPlan(key: PropertyKey): readonly PropertyKey[] {
    return this.planFromCache(key, () =>
      createGetPlan(this.dependencies, this.resolvedForPlan(), key),
    );
  }

  private getResolveAllPlan(): readonly PropertyKey[] {
    return this.planFromCache(RESOLVE_ALL_PLAN_KEY, () =>
      createResolveAllPlan(this.dependencies, this.resolvedForPlan()),
    );
  }

  private planFromCache(
    key: PropertyKey,
    createPlan: () => readonly PropertyKey[],
  ): readonly PropertyKey[] {
    const entries = this.planCache.get(key);
    const cached = entries?.find(({ resolvedKeys }) =>
      hasSameKeys(resolvedKeys, this.initialResolvedKeys),
    );
    if (cached) {
      return cached.plan;
    }

    const plan = createPlan();
    const entry = { resolvedKeys: this.initialResolvedKeys, plan };
    if (entries) {
      entries.push(entry);
    } else {
      this.planCache.set(key, [entry]);
    }
    return plan;
  }

  private resolvedForPlan(): Partial<T> {
    if (!this.hasFactoryResult) {
      return this.resolved;
    }

    if (this.initialResolvedForPlan) {
      return this.initialResolvedForPlan;
    }

    const snapshot = Object.create(null) as Partial<T>;
    for (const key of this.initialResolvedKeys) {
      snapshot[key as keyof T] = this.resolved[key as keyof T];
    }
    this.initialResolvedForPlan = snapshot;
    return snapshot;
  }

  private onFactoryResult(value: unknown): void {
    this.hasFactoryResult = true;
    if (!this.addKnownValue(value)) {
      return;
    }

    if (isDisposable(value)) {
      (this.owned ??= []).push(value);
    }
  }

  private addKnownValue(value: unknown): boolean {
    let known = (this.known ??= this.initialResolvedKeys.map(
      (key) => this.resolved[key as keyof T],
    ));

    if (Array.isArray(known)) {
      if (known.includes(value)) {
        return false;
      }

      if (known.length < KNOWN_VALUE_ARRAY_LIMIT) {
        known.push(value);
        return true;
      }

      known = new Set(known);
      this.known = known;
    }

    if (known.has(value)) {
      return false;
    }

    known.add(value);
    return true;
  }

  private trackPendingRoot(key: PropertyKey, promise: Promise<void>): void {
    if (!this.pendingRootWork) {
      this.pendingRootKey = key;
      this.pendingRootWork = promise;
    } else {
      (this.pendingRoots ??= new Map()).set(key, promise);
    }
    this.trackInflight(promise);
  }

  private untrackPendingRoot(key: PropertyKey, promise: Promise<void>): void {
    if (this.pendingRootWork === promise) {
      this.pendingRootKey = undefined;
      this.pendingRootWork = undefined;
    } else {
      this.pendingRoots!.delete(key);
    }
    this.untrackInflight(promise);
  }

  private trackInflight(promise: Promise<unknown>): void {
    if (!this.inflight) {
      this.inflight = promise;
      return;
    }

    if (this.inflight instanceof Set) {
      this.inflight.add(promise);
      return;
    }

    this.inflight = new Set([this.inflight, promise]);
  }

  private untrackInflight(promise: Promise<unknown>): void {
    if (this.inflight === promise) {
      this.inflight = undefined;
      return;
    }

    if (this.inflight instanceof Set) {
      this.inflight.delete(promise);
      if (this.inflight.size === 0) {
        this.inflight = undefined;
      }
    }
  }

  private adoptAsyncFactory(key: PropertyKey, result: Promise<unknown>): void {
    const pending = (this.pending ??= new Map());
    pending.set(key, result);
    // One reaction on `result` clears the bookkeeping, so it is gone before any get() that
    // joined this work resumes; dispose() still waits on `work` until the value is recorded.
    const work: Promise<void> = result.then(
      (value) => {
        try {
          this.onFactoryResult(value);
          this.resolved[key as keyof T] = value as T[keyof T];
        } finally {
          pending.delete(key);
          this.untrackInflight(work);
        }
      },
      () => {
        pending.delete(key);
        this.untrackInflight(work);
      },
    );
    this.trackInflight(work);
  }

  private async disposeAll(): Promise<void> {
    this.lifecycle.state = "disposing";
    try {
      await this.disposeOwned();
      this.lifecycle.state = "disposed";
    } catch (error) {
      this.lifecycle.state = { error };
      throw error;
    }
  }

  private async disposeOwned(): Promise<void> {
    const inflight = this.inflight;
    if (inflight) {
      await Promise.allSettled(inflight instanceof Set ? inflight : [inflight]);
    }

    const owned = this.owned;
    this.owned = undefined;
    if (!owned) {
      return;
    }

    const errors: unknown[] = [];
    for (const value of owned.toReversed()) {
      try {
        const asyncDispose = value[Symbol.asyncDispose];
        if (asyncDispose) {
          await asyncDispose.call(value);
        } else {
          value[Symbol.dispose]?.();
        }
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to dispose container resources");
    }
  }
}

export class Container<
  T extends Record<PropertyKey, unknown>,
  D extends DependenciesOf<D, keyof T>,
  FactoryKeys extends keyof D = never,
  ValueKeys extends keyof D = never,
  AsyncKeys extends keyof D = FactoryKeys,
> {
  private readonly dependencies: D;
  private readonly registeredFactories: PartialFactories<T, D, FactoryKeys>;
  private readonly values: PartialValues<T, ValueKeys>;
  private readonly overrides: Partial<T>;
  private readonly planCache = new Map<PropertyKey, GetPlanEntry[]>();

  constructor(
    dependencies: D,
    factories: PartialFactories<T, D, FactoryKeys> = {} as PartialFactories<T, D, FactoryKeys>,
    values: PartialValues<T, ValueKeys> = {} as PartialValues<T, ValueKeys>,
    overrides: Partial<T> = {},
  ) {
    this.dependencies = snapshotDependencies(dependencies);
    this.registeredFactories = factories;
    this.values = values;
    this.overrides = overrides;
  }

  factory<F extends { [P in keyof D]?: Factory<T, D, P> }>(
    factories: F & { [P in keyof F]: P extends keyof D ? Factory<T, D, P> : never },
  ): Container<
    T,
    D,
    FactoryKeys | (keyof F & keyof D),
    ValueKeys,
    Exclude<AsyncKeys, keyof F> | AsyncFactoryKeys<T, D, F>
  > {
    return new Container<
      T,
      D,
      FactoryKeys | (keyof F & keyof D),
      ValueKeys,
      Exclude<AsyncKeys, keyof F> | AsyncFactoryKeys<T, D, F>
    >(
      this.dependencies,
      {
        ...this.registeredFactories,
        ...factories,
      } as PartialFactories<T, D, FactoryKeys | (keyof F & keyof D)>,
      this.values,
      this.overrides,
    );
  }

  factories<F extends { [P in keyof D]?: Factory<T, D, P> }>(
    factories: F & { [P in keyof F]: P extends keyof D ? Factory<T, D, P> : never },
  ): Container<
    T,
    D,
    FactoryKeys | (keyof F & keyof D),
    ValueKeys,
    Exclude<AsyncKeys, keyof F> | AsyncFactoryKeys<T, D, F>
  > {
    return this.factory(factories);
  }

  override(overrides: Partial<T>): Container<T, D, FactoryKeys, ValueKeys, AsyncKeys> {
    return new Container(this.dependencies, this.registeredFactories, this.values, {
      ...this.overrides,
      ...overrides,
    });
  }

  value(
    values: PartialValues<T, Exclude<keyof D, FactoryKeys>>,
  ): FullyDefinedContainer<T, SyncKeys<T, D, AsyncKeys>> {
    return new FullyDefinedContainerImpl<
      T,
      D,
      FactoryKeys,
      Exclude<keyof D, FactoryKeys>,
      SyncKeys<T, D, AsyncKeys>
    >(
      this.dependencies,
      this.registeredFactories,
      values,
      this.overrides,
      this.planCache,
    ) as FullyDefinedContainer<T, SyncKeys<T, D, AsyncKeys>>;
  }

  build(
    values: PartialValues<T, Exclude<keyof D, FactoryKeys>>,
  ): FullyDefinedContainer<T, SyncKeys<T, D, AsyncKeys>> {
    return this.value(values);
  }

  async resolve(values: PartialValues<T, Exclude<keyof D, FactoryKeys>>): Promise<T> {
    const valuesWithOverrides = {
      ...values,
      ...this.overrides,
    } as PartialValues<T, Exclude<keyof D, FactoryKeys>>;
    return resolve<T, D, FactoryKeys, Exclude<keyof D, FactoryKeys>>(
      this.dependencies,
      this.registeredFactories,
      valuesWithOverrides,
    );
  }

  resolveSync(
    this: [AsyncKeys] extends [never] ? Container<T, D, FactoryKeys, ValueKeys, AsyncKeys> : never,
    values: PartialValues<T, Exclude<keyof D, FactoryKeys>>,
  ): T {
    const valuesWithOverrides = {
      ...values,
      ...this.overrides,
    } as PartialValues<T, Exclude<keyof D, FactoryKeys>>;
    return resolveSync<T, D, FactoryKeys, Exclude<keyof D, FactoryKeys>>(
      this.dependencies,
      this.registeredFactories as PartialSyncFactories<T, D, FactoryKeys>,
      valuesWithOverrides,
    );
  }
}

export function defineContainer<T extends Record<PropertyKey, unknown>>() {
  return {
    graph<const D extends DependenciesOf<D, keyof T>>(dependencies: D): Container<T, D> {
      return new Container<T, D>(dependencies);
    },
  };
}

export function inject<Input, Output>(
  constructor: new (dependencies: Input) => Output,
): (dependencies: Input) => Output;
export function inject<Input, Arguments extends unknown[], Output>(
  fn: (dependencies: Input, ...arguments_: Arguments) => Output,
): (dependencies: Input) => (...arguments_: Arguments) => Output;
export function inject(target: unknown): unknown {
  return (dependencies: unknown) => {
    if (/^class(?:\s|\{)/.test(Function.prototype.toString.call(target))) {
      const Constructor = target as new (dependencies: unknown) => unknown;
      return new Constructor(dependencies);
    }

    const fn = target as (dependencies: unknown, ...arguments_: unknown[]) => unknown;
    return (...arguments_: unknown[]) => fn(dependencies, ...arguments_);
  };
}

export function alias<K extends PropertyKey>(key: K) {
  return <T extends Record<K, unknown>>(dependencies: T): T[K] => dependencies[key];
}
